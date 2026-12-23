import {
    App,
    CachedMetadata,
    TextFileView,
    TFile,
    getFrontMatterInfo,
    getLinkpath,
    parseYaml,
    stringifyYaml,
} from "obsidian";

export interface MergeResult {
    removed: TFile[];
    /** Notes merged into the first one but still in the vault, with the reason. */
    kept: { file: TFile; reason: string }[];
    /** Paths of the other files whose links now point to the first note. */
    relinked: string[];
}

/**
 * Merge notes into the first one: append the bodies, combine the frontmatter,
 * point links at the first note, and move the others to the trash.
 *
 * Nothing is trashed unless its content is in the first note and all links to
 * it have been updated. If the first note cannot be written, nothing changes.
 */
export async function mergeNotes(app: App, files: TFile[]): Promise<MergeResult> {
    const notes = [...new Set(files.map((f) => f.path))].map((path) => {
        const file = app.vault.getFileByPath(path);
        if (!file) throw new Error(`"${path}" is no longer in the vault.`);
        return file;
    });
    const [primary, ...sources] = notes;
    const result: MergeResult = { removed: [], kept: [], relinked: [] };
    if (sources.length === 0) return result;

    await saveOpenEditors(app, notes);
    const primaryText = await app.vault.read(primary);
    const sourceTexts: string[] = [];
    for (const file of sources) sourceTexts.push(await app.vault.read(file));

    const links = new LinkRedirect(app, primary, sources);
    const merged = mergeTexts(
        links.rewrite(primary, primaryText).text,
        sources.map((file, i) => ({ name: file.basename, text: links.rewriteMoved(file, sourceTexts[i]) }))
    );
    await app.vault.process(primary, (current) => {
        if (current.replace(/^\uFEFF/, "") !== primaryText) {
            throw new Error(`"${primary.basename}" changed during the merge. Nothing was merged.`);
        }
        return merged;
    });

    const failed = await links.updateOtherFiles(result.relinked);
    if (failed.length > 0) {
        console.warn("Duplicate Reviewer: could not update links in", failed);
        const reason = `links to it in ${failed.length} file(s) could not be updated`;
        result.kept = sources.map((file) => ({ file, reason }));
        return result;
    }

    await saveOpenEditors(app, sources);
    for (const [i, file] of sources.entries()) {
        const reason = await trashIfUnchanged(app, file, sourceTexts[i]);
        if (reason) result.kept.push({ file, reason });
        else result.removed.push(file);
    }
    return result;
}

/** Returns why the file is still there, or null if it was trashed. */
async function trashIfUnchanged(app: App, file: TFile, mergedText: string): Promise<string | null> {
    try {
        if ((await app.vault.read(file)) !== mergedText) return "it changed during the merge";
        // Unlike vault.trash, this does not fall back to moving the file into
        // .trash with a plain rename, which iCloud can undo
        const { path } = file;
        await app.fileManager.trashFile(file);
        return app.vault.getFileByPath(path) ? "it could not be moved to the trash" : null;
    } catch (error) {
        console.error("Duplicate Reviewer: could not trash", file.path, error);
        return "it could not be moved to the trash";
    }
}

/** Editors save with a delay; write out what is still pending in these files. */
async function saveOpenEditors(app: App, files: TFile[]): Promise<void> {
    const saves: Promise<void>[] = [];
    app.workspace.iterateAllLeaves(({ view }) => {
        if (view instanceof TextFileView && view.file && files.includes(view.file)) saves.push(view.save());
    });
    await Promise.all(saves);
}

// ── links ────────────────────────────────────────────────────────────────

/** Points links to the merged notes at the note they were merged into. */
class LinkRedirect {
    private sourcePaths: Set<string>;
    /** Whether the plain name of the primary note is unambiguous after the merge. */
    private primaryNameIsUnique: boolean;

    constructor(private app: App, private primary: TFile, sources: TFile[]) {
        this.sourcePaths = new Set(sources.map((f) => f.path));
        const name = primary.basename.toLowerCase();
        this.primaryNameIsUnique = !app.vault
            .getMarkdownFiles()
            .some((f) => f !== primary && f.basename.toLowerCase() === name && !this.sourcePaths.has(f.path));
    }

    /** Update the links to merged notes in a file that stays where it is. */
    rewrite(file: TFile, text: string): { text: string; missed: number } {
        return this.replaceLinks(file, text, (linkpath) => {
            const target = this.app.metadataCache.getFirstLinkpathDest(linkpath, file.path);
            return target && this.sourcePaths.has(target.path) ? this.primary : null;
        });
    }

    /**
     * Update the links in a note whose text moves into the primary note, so
     * that those depending on the note's own folder keep their targets.
     */
    rewriteMoved(file: TFile, text: string): string {
        return this.replaceLinks(file, text, (linkpath) => {
            const { metadataCache } = this.app;
            const target = metadataCache.getFirstLinkpathDest(linkpath, file.path);
            if (!target) return null;
            if (this.sourcePaths.has(target.path)) return this.primary;
            return metadataCache.getFirstLinkpathDest(linkpath, this.primary.path) === target ? null : target;
        }).text;
    }

    /**
     * Update every other note and canvas. Adds the changed paths to `updated`
     * and returns the paths of those with links that could not be changed.
     */
    async updateOtherFiles(updated: string[]): Promise<string[]> {
        const failed: string[] = [];
        const update = async (file: TFile, change: (text: string) => { text: string; missed: number }) => {
            try {
                let missed = 0;
                let changed = false;
                await this.app.vault.process(file, (text) => {
                    const result = change(text);
                    missed = result.missed;
                    changed = result.text !== text;
                    return result.text;
                });
                if (changed) updated.push(file.path);
                if (missed > 0) failed.push(file.path);
            } catch (error) {
                console.error("Duplicate Reviewer: could not update links in", file.path, error);
                failed.push(file.path);
            }
        };

        const sources = [...this.sourcePaths];
        for (const [path, targets] of Object.entries(this.app.metadataCache.resolvedLinks)) {
            if (path === this.primary.path || this.sourcePaths.has(path)) continue;
            if (!sources.some((source) => targets[source])) continue;
            const file = this.app.vault.getFileByPath(path);
            if (file?.extension === "md") await update(file, (text) => this.rewrite(file, text));
        }
        for (const file of this.app.vault.getFiles()) {
            if (file.extension !== "canvas") continue;
            const text = await this.app.vault.cachedRead(file);
            if (this.rewriteCanvas(text) !== text) {
                await update(file, (current) => ({ text: this.rewriteCanvas(current), missed: 0 }));
            }
        }
        return failed;
    }

    /** Canvas cards refer to notes by path. */
    private rewriteCanvas(text: string): string {
        return text.replace(/("file"\s*:\s*)("(?:[^"\\]|\\.)*")/g, (whole, key: string, path: string) =>
            this.sourcePaths.has(JSON.parse(path) as string) ? key + JSON.stringify(this.primary.path) : whole
        );
    }

    private replaceLinks(
        file: TFile,
        text: string,
        retarget: (linkpath: string) => TFile | null
    ): { text: string; missed: number } {
        const cache: CachedMetadata = this.app.metadataCache.getFileCache(file) ?? {};
        let missed = 0;

        const replacementFor = (ref: { original: string; link: string }): string | null => {
            const linkpath = getLinkpath(ref.link);
            const target = linkpath === "" ? null : retarget(linkpath);
            if (!target || this.leadsToPrimaryAnyway(linkpath, target)) return null;
            const replacement = withTarget(ref.original, target, this.linktext(target, file.path));
            if (replacement === null) missed++;
            return replacement;
        };

        // From the end, so that earlier offsets stay valid
        const refs = [...(cache.links ?? []), ...(cache.embeds ?? [])].sort(
            (a, b) => b.position.start.offset - a.position.start.offset
        );
        for (const ref of refs) {
            const replacement = replacementFor(ref);
            if (replacement === null) continue;
            const { original } = ref;
            const expected = ref.position.start.offset;
            // The metadata can lag behind the text
            const at = text.startsWith(original, expected) ? expected : text.indexOf(original);
            if (at === -1) missed++;
            else text = text.slice(0, at) + replacement + text.slice(at + original.length);
        }

        const inProperties = new Map((cache.frontmatterLinks ?? []).map((ref) => [ref.original, ref]));
        for (const [original, ref] of inProperties) {
            const replacement = replacementFor(ref);
            if (replacement === null) continue;
            const { contentStart } = getFrontMatterInfo(text);
            const properties = text.slice(0, contentStart);
            if (!properties.includes(original)) missed++;
            else text = properties.split(original).join(replacement) + text.slice(contentStart);
        }
        return { text, missed };
    }

    /** A bare link by the primary note's own name works once the others are gone. */
    private leadsToPrimaryAnyway(linkpath: string, target: TFile): boolean {
        return (
            target === this.primary &&
            this.primaryNameIsUnique &&
            linkpath.replace(/\.md$/i, "").toLowerCase() === this.primary.basename.toLowerCase()
        );
    }

    private linktext(target: TFile, sourcePath: string): string {
        return target === this.primary && this.primaryNameIsUnique
            ? target.basename
            : this.app.metadataCache.fileToLinktext(target, sourcePath, true);
    }
}

/**
 * Change where a link points, keeping its heading, alias, display text and
 * title. Returns null if the link has a form this does not know.
 */
function withTarget(original: string, target: TFile, linktext: string): string | null {
    const wiki = /^(!?\[\[)(.*?)((?:#[^|]*?)?(?:\\?\|.*)?\]\])$/s.exec(original);
    if (wiki) return wiki[1] + linktext + wiki[3];

    const markdown = /^(!?\[.*\]\()(<[^>]*>|(?:[^\s()]|\([^\s()]*\))+)(.*\))$/s.exec(original);
    if (!markdown) return null;
    const heading = /#[^>]*/.exec(markdown[2])?.[0] ?? "";
    const url = encodeURI(target.path).replace(/[()#?]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
    return markdown[1] + url + heading.replace(/ /g, "%20") + markdown[3];
}

// ── text ─────────────────────────────────────────────────────────────────

/**
 * Append notes to a primary note, each after a horizontal rule. Properties go
 * into the primary note's frontmatter: new ones are added and lists combined.
 * Where a single value differs, the primary note's is kept and the other is
 * shown above the appended text.
 */
export function mergeTexts(primary: string, sources: { name: string; text: string }[]): string {
    const info = getFrontMatterInfo(primary);
    let properties = splitProperties(info.frontmatter);
    let changed = false;
    let appended = "";

    for (const { name, text } of sources) {
        const { frontmatter, contentStart } = getFrontMatterInfo(text);
        let leftover = "";
        if (frontmatter.trim()) {
            const combined = properties && combineProperties(properties, splitProperties(frontmatter));
            if (combined) {
                changed ||= combined.changed;
                properties = combined.properties;
                leftover = combined.leftover;
            } else {
                leftover = frontmatter;
            }
        }
        const body = text.slice(contentStart).replace(/^(?:[ \t]*\r?\n)+/, "");
        const parts = [
            ...(leftover ? [describeLeftover(name, leftover)] : []),
            ...(body.trim() ? [body] : []),
        ];
        if (parts.length > 0) appended += `\n\n---\n\n${parts.join("\n\n")}`;
    }

    const start = changed && properties
        ? `---\n${[...properties.values()].join("")}---\n${primary.slice(info.contentStart)}`
        : primary;
    return start + appended;
}

function describeLeftover(name: string, yaml: string): string {
    const fence = yaml.includes("```") ? "````" : "```";
    return `Properties of "${name}" that differ:\n\n${fence}yaml\n${yaml.trimEnd()}\n${fence}`;
}

/** The source lines of each top-level property, by name. */
type Properties = Map<string, string>;

/**
 * Split frontmatter into properties without parsing the values, so that they
 * can be copied exactly as written. Returns null if that is not possible.
 */
function splitProperties(frontmatter: string): Properties | null {
    const properties: Properties = new Map();
    if (frontmatter.trim() === "") return properties;
    let key = "";
    for (const line of frontmatter.replace(/\r?\n$/, "").split(/\r?\n/)) {
        const start = /^(?:"([^"]+)"|'([^']+)'|([^\s#\-[\]{}"'][^#]*?|-[^\s#][^#]*?))\s*:(?:\s|$)/.exec(line);
        if (start) {
            key = start[1] ?? start[2] ?? start[3];
            if (properties.has(key)) return null;
        } else if (line.trim() !== "" && (key === "" ? !line.startsWith("#") : !/^[\s#\-\]}]/.test(line))) {
            return null;
        }
        properties.set(key, `${properties.get(key) ?? ""}${line}\n`);
    }
    return properties;
}

/** Properties holding lists, and how to split one written as a single string. */
const LIST_PROPERTIES = new Map<string, RegExp | null>([
    ["tags", /[,\s]+/],
    ["tag", /[,\s]+/],
    ["aliases", /\s*,\s*/],
    ["alias", /\s*,\s*/],
    ["cssclasses", /[,\s]+/],
    ["cssclass", /[,\s]+/],
    ["duplicate-exclusion", null],
]);

/** Returns null if the two cannot be combined into valid frontmatter. */
function combineProperties(
    target: Properties,
    source: Properties | null
): { properties: Properties; changed: boolean; leftover: string } | null {
    if (!source) return null;
    const properties = new Map(target);
    let changed = false;
    let leftover = "";
    try {
        for (const [key, lines] of source) {
            const existing = properties.get(key);
            if (existing === undefined) {
                properties.set(key, lines);
                changed = true;
                continue;
            }
            if (key === "" || existing.trim() === lines.trim()) continue;

            const [ours, theirs] = [propertyValue(existing), propertyValue(lines)];
            if (isEmpty(theirs) || JSON.stringify(ours) === JSON.stringify(theirs)) continue;
            if (isEmpty(ours)) {
                properties.set(key, lines);
                changed = true;
            } else if (LIST_PROPERTIES.has(key) || Array.isArray(ours) || Array.isArray(theirs)) {
                const items = asList(key, ours);
                const known = new Set(items.map((item) => JSON.stringify(item)));
                const added = asList(key, theirs).filter((item) => !known.has(JSON.stringify(item)));
                if (added.length === 0) continue;
                properties.set(key, stringifyYaml({ [key]: [...items, ...added] }));
                changed = true;
            } else {
                leftover += lines;
            }
        }
        if (changed) parseYaml([...properties.values()].join(""));
    } catch {
        return null;
    }
    return { properties, changed, leftover };
}

function propertyValue(lines: string): unknown {
    return Object.values(parseYaml(lines) as Record<string, unknown>)[0];
}

function isEmpty(value: unknown): boolean {
    return value == null || value === "" || (Array.isArray(value) && value.length === 0);
}

function asList(key: string, value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    const separator = LIST_PROPERTIES.get(key);
    return typeof value === "string" && separator ? value.split(separator).filter(Boolean) : [value];
}
