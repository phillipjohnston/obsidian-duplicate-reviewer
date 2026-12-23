import { App, TFile, TFolder } from "obsidian";
import { contentWords, jaccard, normalizeTitle, titleWords } from "src/similarity";
import { DuplicateCandidate, DuplicateGroup, DuplicateReviewerSettings, ScanProgress } from "src/types";

/** Longest stretch of work between two chances for the UI to run. */
const WORK_SLICE_MS = 12;

/**
 * Returns a function that lets the event loop run once the current slice of
 * work is used up, and resolves to true when it did.
 *
 * Yielding on every item instead would cost far more than the scan itself:
 * browsers hold nested timers to at least 4 ms each.
 */
function createYielder(): () => Promise<boolean> {
    let sliceStart = performance.now();
    return async () => {
        if (performance.now() - sliceStart < WORK_SLICE_MS) return false;
        await new Promise((resolve) => setTimeout(resolve, 0));
        sliceStart = performance.now();
        return true;
    };
}

/**
 * Check if a path should be skipped: inside (or equal to) an ignored folder,
 * or below a hidden one. Ignored folders match whole path segments.
 */
export function shouldSkipPath(path: string, ignoredFolders: string[]): boolean {
    const bounded = `/${path}/`;
    return bounded.includes("/.") || ignoredFolders.some((folder) => {
        const name = folder.replace(/^\/+|\/+$/g, "");
        return name !== "" && bounded.includes(`/${name}/`);
    });
}

/**
 * Collect markdown files scoped to a folder, using vault.getMarkdownFiles().
 */
export function collectMarkdownFiles(
    app: App,
    folder: TFolder,
    ignoredFolders: string[]
): TFile[] {
    const prefix = folder.path === "/" ? "" : folder.path + "/";
    return app.vault.getMarkdownFiles().filter((file) =>
        (prefix === "" || file.path.startsWith(prefix)) &&
        !shouldSkipPath(file.path, ignoredFolders)
    );
}

/**
 * Find pairs of notes whose titles are at least `titleThreshold` similar
 * (Jaccard index of the normalized title words).
 *
 * Uses prefix filtering to avoid comparing every pair. With each title's words
 * ordered from rarest to most common, two titles can only reach the threshold
 * if they share one of their first `size - ceil(threshold * size) + 1` words.
 * Indexing and looking up just those words finds the same pairs while skipping
 * the huge buckets of words like "the" and "notes".
 */
export async function findTitleDuplicates(
    files: TFile[],
    titleThreshold: number,
    signal?: AbortSignal,
    onProgress?: (progress: ScanProgress) => void
): Promise<DuplicateCandidate[]> {
    const yieldIfNeeded = createYielder();

    const wordSets: Set<string>[] = [];
    const frequency = new Map<string, number>();
    for (const file of files) {
        const words = titleWords(file.basename);
        wordSets.push(words);
        for (const w of words) frequency.set(w, (frequency.get(w) ?? 0) + 1);
        if ((await yieldIfNeeded()) && signal?.aborted) return [];
    }

    const duplicates: DuplicateCandidate[] = [];
    // word → indices of the files already processed that have it in their prefix
    const index = new Map<string, number[]>();
    // the last file each file was considered against, to score a pair only once
    const lastSeenBy = new Int32Array(files.length).fill(-1);

    for (let i = 0; i < files.length; i++) {
        if (signal?.aborted) break;

        const words = wordSets[i];
        const byRarity = [...words].sort((a, b) =>
            frequency.get(a)! - frequency.get(b)! || (a < b ? -1 : 1)
        );
        // The epsilon keeps rounding (0.55 * 20 > 11) from shortening the prefix
        const required = Math.ceil(titleThreshold * words.size - 1e-9);
        const prefix = byRarity.slice(0, words.size - required + 1);

        const matches: { index: number; similarity: number }[] = [];
        for (const w of prefix) {
            for (const j of index.get(w) ?? []) {
                if (lastSeenBy[j] === i) continue;
                lastSeenBy[j] = i;
                const similarity = jaccard(words, wordSets[j]);
                if (similarity >= titleThreshold) matches.push({ index: j, similarity });
            }
        }
        matches.sort((a, b) => a.index - b.index);
        for (const { index: j, similarity } of matches) {
            duplicates.push({ file1: files[j], file2: files[i], titleSimilarity: similarity });
        }

        for (const w of prefix) {
            const bucket = index.get(w);
            if (bucket) bucket.push(i);
            else index.set(w, [i]);
        }

        if (await yieldIfNeeded()) {
            onProgress?.({ stage: "comparing", current: i + 1, total: files.length });
        }
    }

    duplicates.sort((a, b) => b.titleSimilarity - a.titleSimilarity);
    return duplicates;
}

/**
 * Refine duplicate candidates by adding content similarity scores.
 */
export async function refineWithContent(
    app: App,
    candidates: DuplicateCandidate[],
    contentThreshold: number,
    maxChars: number,
    signal?: AbortSignal,
    onProgress?: (progress: ScanProgress) => void
): Promise<DuplicateCandidate[]> {
    const yieldIfNeeded = createYielder();
    const refined: DuplicateCandidate[] = [];

    // A note in a group of n takes part in n - 1 pairs; read and split it once
    const wordsByPath = new Map<string, Promise<Set<string> | null>>();
    const wordsOf = (file: TFile): Promise<Set<string> | null> => {
        let words = wordsByPath.get(file.path);
        if (!words) {
            words = app.vault.cachedRead(file).then(
                (content) => contentWords(content, maxChars),
                () => null
            );
            wordsByPath.set(file.path, words);
        }
        return words;
    };

    for (let i = 0; i < candidates.length; i++) {
        if (signal?.aborted) break;

        const item = candidates[i];
        const words1 = await wordsOf(item.file1);
        const words2 = await wordsOf(item.file2);
        const similarity = words1 && words2 ? jaccard(words1, words2) : undefined;
        refined.push({
            ...item,
            contentSimilarity: similarity,
            likelyDuplicate: similarity !== undefined && similarity >= contentThreshold,
        });

        if (await yieldIfNeeded()) {
            onProgress?.({ stage: "refining", current: i + 1, total: candidates.length });
        }
    }

    refined.sort((a, b) => {
        const scoreA = a.titleSimilarity + (a.contentSimilarity || 0);
        const scoreB = b.titleSimilarity + (b.contentSimilarity || 0);
        return scoreB - scoreA;
    });

    return refined;
}

/**
 * Group duplicate candidates by the normalized title of their first file.
 */
export function groupDuplicates(candidates: DuplicateCandidate[]): DuplicateGroup[] {
    const filesByTitle = new Map<string, Set<TFile>>();
    // Large groups repeat the same file in many pairs
    const titles = new Map<TFile, string>();

    for (const { file1, file2 } of candidates) {
        let title = titles.get(file1);
        if (title === undefined) {
            title = normalizeTitle(file1.basename);
            titles.set(file1, title);
        }
        const files = filesByTitle.get(title);
        if (files) files.add(file1).add(file2);
        else filesByTitle.set(title, new Set([file1, file2]));
    }

    return Array.from(filesByTitle, ([normalizedTitle, files]) => ({
        normalizedTitle,
        originalTitles: new Set(Array.from(files, (f) => f.basename)),
        files: [...files],
    })).sort((a, b) => b.files.length - a.files.length);
}

/**
 * Find files matching a pattern (for pattern-based review).
 */
export function findByPattern(
    files: TFile[],
    patterns: string[]
): TFile[] {
    const lowerPatterns = patterns.map((p) => p.toLowerCase());

    return files.filter((file) => {
        const lowerName = file.basename.toLowerCase();
        return lowerPatterns.some((pattern) => lowerName.includes(pattern));
    });
}

// ── YAML exclusion helpers ────────────────────────────────────────────────

/**
 * Recursively extract every string leaf from an arbitrary parsed-YAML value.
 * Strips `[[` / `]]` wrappers and any `|alias` suffix so that both
 * `[[Foo]]` and plain `Foo` resolve to `"Foo"`.
 */
export function parseExclusionTargets(raw: unknown): string[] {
    const results: string[] = [];

    function walk(value: unknown): void {
        if (typeof value === "string") {
            let s = value.trim();
            // Strip [[ ]] wrappers (may be nested from YAML flow-sequence parsing)
            s = s.replace(/^\[\[/, "").replace(/\]\]$/, "");
            // Strip |alias suffix
            const pipeIdx = s.indexOf("|");
            if (pipeIdx !== -1) s = s.substring(0, pipeIdx);
            s = s.trim();
            if (s) results.push(s);
        } else if (Array.isArray(value)) {
            for (const item of value) walk(item);
        }
    }

    walk(raw);
    return results;
}

/**
 * Resolve a link target name to a vault file path.
 * Tries exact path match first, then case-insensitive basename match.
 * Returns the file's path, or null if not found.
 */
export function resolveLink(app: App, target: string): string | null {
    // 1. Exact path (with and without .md extension)
    const exact = app.vault.getFileByPath(target);
    if (exact) return exact.path;
    const exactMd = app.vault.getFileByPath(target + ".md");
    if (exactMd) return exactMd.path;

    // 2. Case-insensitive basename match (common [[Just a Name]] style)
    const lowerTarget = target.toLowerCase();
    for (const file of app.vault.getMarkdownFiles()) {
        const baseName = file.basename; // filename without .md
        if (baseName.toLowerCase() === lowerTarget) return file.path;
    }

    return null;
}

/**
 * Build a map: filePath → Set<filePath> of exclusion targets.
 * Reads the `duplicate-exclusion` frontmatter key from the metadata cache.
 */
export function buildExclusionMap(app: App, files: TFile[]): Map<string, Set<string>> {
    const map = new Map<string, Set<string>>();

    for (const file of files) {
        const cache = app.metadataCache.getFileCache(file);
        const raw = cache?.frontmatter?.["duplicate-exclusion"];
        if (raw == null) continue;

        const targets = parseExclusionTargets(raw);
        const resolved = new Set<string>();
        for (const target of targets) {
            const path = resolveLink(app, target);
            if (path) resolved.add(path);
        }

        if (resolved.size > 0) {
            map.set(file.path, resolved);
        }
    }

    return map;
}

/**
 * Remove candidates where either file excludes the other.
 * Exclusion is bidirectional: if A lists B, the A↔B pair is dropped
 * regardless of whether B lists A.
 */
export function filterExcludedCandidates(
    candidates: DuplicateCandidate[],
    exclusionMap: Map<string, Set<string>>
): DuplicateCandidate[] {
    return candidates.filter((c) => {
        const exc1 = exclusionMap.get(c.file1.path);
        if (exc1 && exc1.has(c.file2.path)) return false;
        const exc2 = exclusionMap.get(c.file2.path);
        if (exc2 && exc2.has(c.file1.path)) return false;
        return true;
    });
}

// ── full scan ──────────────────────────────────────────────────────────────

/**
 * Full scan for duplicates in a folder.
 */
export async function scanForDuplicates(
    app: App,
    folder: TFolder,
    settings: DuplicateReviewerSettings,
    refine: boolean = true,
    signal?: AbortSignal,
    onProgress?: (progress: ScanProgress) => void
): Promise<DuplicateGroup[]> {
    const files = collectMarkdownFiles(app, folder, settings.ignoredFolders);

    if (files.length < 2) {
        return [];
    }

    onProgress?.({ stage: "collecting", current: files.length, total: files.length });

    let candidates = await findTitleDuplicates(
        files,
        settings.titleSimilarityThreshold,
        signal,
        onProgress
    );

    if (signal?.aborted) return [];

    // Filter out pairs excluded via frontmatter before any content I/O
    const exclusionMap = buildExclusionMap(app, files);
    candidates = filterExcludedCandidates(candidates, exclusionMap);

    if (refine && candidates.length > 0) {
        candidates = await refineWithContent(
            app,
            candidates,
            settings.contentSimilarityThreshold,
            settings.contentCharsToAnalyze,
            signal,
            onProgress
        );
    }

    if (signal?.aborted) return [];

    onProgress?.({ stage: "grouping", current: 0, total: candidates.length });
    return groupDuplicates(candidates);
}
