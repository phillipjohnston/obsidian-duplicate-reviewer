import { App, TFile } from "obsidian";

/** A TFile as the vault would hand it out. */
export function makeFile(path: string, mtime = 1): TFile {
    const file = new (TFile as unknown as new () => TFile)();
    file.path = path;
    file.name = path.slice(path.lastIndexOf("/") + 1);
    const dot = file.name.lastIndexOf(".");
    file.basename = file.name.slice(0, dot);
    file.extension = file.name.slice(dot + 1);
    file.stat = { ctime: mtime, mtime, size: 0 };
    return file;
}

/** Just enough of an App to scan: a file list, contents and frontmatter. */
export function makeScanApp(
    files: TFile[],
    options: { contents?: Record<string, string>; frontmatter?: Record<string, Record<string, unknown>> } = {}
) {
    const reads: string[] = [];
    const byPath = new Map(files.map((f) => [f.path, f]));
    const app = {
        vault: {
            getMarkdownFiles: () => files,
            getFileByPath: (path: string) => byPath.get(path) ?? null,
            cachedRead: (file: TFile) => {
                reads.push(file.path);
                const content = options.contents?.[file.path];
                return content === undefined
                    ? Promise.reject(new Error(`cannot read ${file.path}`))
                    : Promise.resolve(content);
            },
        },
        metadataCache: {
            getFileCache: (file: TFile) => ({ frontmatter: options.frontmatter?.[file.path] }),
            getFirstLinkpathDest: (link: string) =>
                files.find((f) => f.path === link || f.path === `${link}.md` || f.path.endsWith(`/${link}.md`)) ?? null,
        },
    };
    return { app: app as unknown as App, reads };
}

type Listener = (...args: unknown[]) => void;

/**
 * An in-memory vault with events, workspace leaves and links, for tests that
 * run the plugin itself. Contents live in `contents`; `trashed` collects
 * removed paths.
 */
export class FakeVault {
    contents = new Map<string, string>();
    files = new Map<string, TFile>();
    trashed: string[] = [];
    layoutReady: (() => void)[] = [];
    views = new Map<string, (leaf: unknown) => unknown>();
    leaves: { type: string; view: unknown; app: unknown }[] = [];
    /** Overridable hooks that run before an operation completes. */
    beforeWrite: (path: string) => void = () => {};
    beforeTrash: (path: string) => void = () => {};
    private listeners = new Map<string, Listener[]>();
    private clock = 1;

    constructor(contents: Record<string, string> = {}) {
        for (const [path, content] of Object.entries(contents)) this.create(path, content);
    }

    create(path: string, content: string): TFile {
        const file = makeFile(path, this.clock++);
        this.files.set(path, file);
        this.contents.set(path, content);
        this.emit("create", file);
        return file;
    }

    write(path: string, content: string): void {
        this.contents.set(path, content);
        const file = this.file(path);
        file.stat.mtime = this.clock++;
        this.emit("modify", file);
    }

    rename(oldPath: string, newPath: string): void {
        const file = this.file(oldPath);
        const content = this.text(oldPath);
        this.files.delete(oldPath);
        this.contents.delete(oldPath);
        const { stat } = file;
        Object.assign(file, makeFile(newPath), { stat });
        this.files.set(newPath, file);
        this.contents.set(newPath, content);
        this.emit("rename", file, oldPath);
    }

    remove(path: string): void {
        const file = this.file(path);
        this.files.delete(path);
        this.contents.delete(path);
        this.emit("delete", file);
    }

    file(path: string): TFile {
        const file = this.files.get(path);
        if (!file) throw new Error(`no such file: ${path}`);
        return file;
    }

    text(path: string): string {
        const text = this.contents.get(path);
        if (text === undefined) throw new Error(`no such file: ${path}`);
        return text;
    }

    ready(): void {
        this.layoutReady.forEach((callback) => callback());
    }

    private emit(name: string, ...args: unknown[]): void {
        this.listeners.get(name)?.forEach((listener) => listener(...args));
    }

    private async trash(file: TFile): Promise<void> {
        await Promise.resolve();
        this.beforeTrash(file.path);
        this.trashed.push(file.path);
        this.remove(file.path);
    }

    /** The `App` seen by the plugin. */
    get app(): App {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const vault = this;
        const app = {
            views: this.views,
            vault: {
                on: (name: string, listener: Listener) => {
                    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
                    return {};
                },
                getMarkdownFiles: () => [...this.files.values()].filter((f) => f.extension === "md"),
                getFiles: () => [...this.files.values()],
                getFileByPath: (path: string) => this.files.get(path) ?? null,
                getFolderByPath: (path: string) => ({ path }),
                getRoot: () => ({ path: "/" }),
                read: async (file: TFile) => {
                    await Promise.resolve();
                    return this.text(file.path);
                },
                cachedRead: async (file: TFile) => {
                    await Promise.resolve();
                    return this.text(file.path);
                },
                modify: async (file: TFile, content: string) => {
                    await Promise.resolve();
                    this.beforeWrite(file.path);
                    this.write(file.path, content);
                },
                process: async (file: TFile, change: (data: string) => string) => {
                    await Promise.resolve();
                    this.beforeWrite(file.path);
                    const content = change(this.text(file.path));
                    this.write(file.path, content);
                    return content;
                },
                trash: (file: TFile) => this.trash(file),
            },
            fileManager: {
                trashFile: (file: TFile) => this.trash(file),
            },
            metadataCache: {
                get resolvedLinks() {
                    return vault.resolvedLinks();
                },
                getFileCache: (file: TFile) => this.fileCache(file.path),
                getFirstLinkpathDest: (link: string, source: string) => this.resolve(link, source),
                fileToLinktext: (file: TFile, _source: string, omitMd: boolean) => {
                    const sameName = [...this.files.values()].filter((f) => f.name === file.name);
                    const text = sameName.length === 1 ? file.name : file.path;
                    return omitMd ? text.replace(/\.md$/, "") : text;
                },
            },
            workspace: {
                onLayoutReady: (callback: () => void) => this.layoutReady.push(callback),
                on: () => ({}),
                iterateAllLeaves: () => {},
                detachLeavesOfType: () => {},
                getLeavesOfType: (type: string) => this.leaves.filter((l) => l.type === type),
                getRightLeaf: () => {
                    const leaf = {
                        type: "",
                        view: null as unknown,
                        app,
                        setViewState: async ({ type }: { type: string }) => {
                            leaf.type = type;
                            leaf.view = this.views.get(type)?.(leaf);
                            await (leaf.view as { onOpen?: () => Promise<void> }).onOpen?.();
                        },
                    };
                    this.leaves.push(leaf);
                    return leaf;
                },
                revealLeaf: () => Promise.resolve(),
            },
        };
        Object.defineProperty(this, "app", { value: app });
        return app as unknown as App;
    }

    /** Links as Obsidian's metadata cache reports them. */
    private fileCache(path: string) {
        const text = this.text(path);
        const fmEnd = /^---\n[\s\S]*?\n---(\n|$)/.exec(text)?.[0].length ?? 0;
        const refs = [...text.matchAll(/!?\[\[([^\]]+?)\]\]|!?\[[^\]]*\]\((<[^>]+>|[^)\s]+)(?: "[^"]*")?\)/g)].map((m) => ({
            original: m[0],
            link: m[1] ? m[1].replace(/\\?\|.*/, "") : decodeURI(m[2].replace(/^<|>$/g, "")),
            position: { start: { offset: m.index ?? 0 }, end: { offset: (m.index ?? 0) + m[0].length } },
        }));
        const body = refs.filter((r) => r.position.start.offset >= fmEnd);
        return {
            links: body.filter((r) => !r.original.startsWith("!")),
            embeds: body.filter((r) => r.original.startsWith("!")),
            frontmatterLinks: refs.filter((r) => r.position.start.offset < fmEnd),
        };
    }

    private resolvedLinks(): Record<string, Record<string, number>> {
        const all: Record<string, Record<string, number>> = {};
        for (const path of this.files.keys()) {
            if (!path.endsWith(".md")) continue;
            const targets: Record<string, number> = (all[path] = {});
            const { links, embeds, frontmatterLinks } = this.fileCache(path);
            for (const { link } of [...links, ...embeds, ...frontmatterLinks]) {
                const dest = this.resolve(link.replace(/#.*/, ""), path);
                if (dest) targets[dest.path] = (targets[dest.path] ?? 0) + 1;
            }
        }
        return all;
    }

    /** Obsidian's order: exact path, then same folder, then anywhere. */
    private resolve(link: string, source: string): TFile | null {
        if (link === "") return this.files.get(source) ?? null;
        const folder = source.slice(0, source.lastIndexOf("/") + 1);
        const wanted = [link, `${link}.md`].map((l) => l.replace(/^\.\//, folder).toLowerCase());
        const files = [...this.files.values()];
        return (
            files.find((f) => wanted.includes(f.path.toLowerCase())) ??
            files.find((f) => wanted.some((w) => f.path.toLowerCase() === (folder + w).toLowerCase())) ??
            files.find((f) => wanted.some((w) => f.path.toLowerCase().endsWith(`/${w}`))) ??
            null
        );
    }
}
