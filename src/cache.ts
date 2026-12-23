import { App, TFile } from "obsidian";
import type { PluginData } from "src/data-store";
import {
    CacheEntry,
    DuplicateGroup,
    DuplicateReviewerSettings,
} from "src/types";

const CACHE_KEY = "duplicateCache";

/** A scan in progress. Goes stale when a note in its folder changes. */
export interface ScanTicket {
    readonly folderPath: string;
    stale: boolean;
}

/**
 * Scan results by folder path, persisted in data.json.
 *
 * While Obsidian runs, vault events mark the affected entries stale. Entries
 * from an earlier session are checked against the number of files, the newest
 * modification time and the paths they refer to.
 */
export class CacheManager {
    private entries: Map<string, CacheEntry> = new Map();
    private staleFolders: Set<string> = new Set();
    private activeScans: Set<ScanTicket> = new Set();

    constructor(private app: App) {}

    // ── persistence ──────────────────────────────────────────────────────────

    load(data: PluginData): void {
        const saved = data[CACHE_KEY];
        if (saved && typeof saved === "object") {
            this.entries = new Map(Object.entries(saved as Record<string, CacheEntry>));
        }
    }

    /** Write the usable entries into the plugin data. */
    writeTo(data: PluginData): void {
        data[CACHE_KEY] = Object.fromEntries(
            [...this.entries].filter(([folderPath]) => !this.staleFolders.has(folderPath))
        );
    }

    // ── invalidation ─────────────────────────────────────────────────────────

    /**
     * Mark every entry and running scan whose folder contains `path` as stale.
     * Returns whether the persisted entries changed.
     */
    invalidate(path: string): boolean {
        for (const scan of this.activeScans) {
            if (contains(scan.folderPath, path)) scan.stale = true;
        }
        let changed = false;
        for (const folderPath of this.entries.keys()) {
            if (contains(folderPath, path) && !this.staleFolders.has(folderPath)) {
                this.staleFolders.add(folderPath);
                changed = true;
            }
        }
        return changed;
    }

    /** Start tracking changes for a scan. Pair with `endScan`. */
    beginScan(folderPath: string): ScanTicket {
        const scan = { folderPath, stale: false };
        this.activeScans.add(scan);
        return scan;
    }

    endScan(scan: ScanTicket): void {
        this.activeScans.delete(scan);
    }

    private isValid(entry: CacheEntry, currentFiles: TFile[], settings: DuplicateReviewerSettings): boolean {
        return (
            !this.staleFolders.has(entry.folderPath) &&
            currentFiles.length === entry.fileCount &&
            newestMtime(currentFiles) === entry.maxMtime &&
            entry.settings.titleThreshold === settings.titleSimilarityThreshold &&
            entry.settings.enableContent === settings.enableContentSimilarity &&
            entry.settings.contentThreshold === settings.contentSimilarityThreshold &&
            entry.settings.contentChars === settings.contentCharsToAnalyze
        );
    }

    // ── read / write ─────────────────────────────────────────────────────────

    /**
     * Store the result of a scan, unless a note changed while it ran.
     * Returns whether it was stored.
     */
    put(scan: ScanTicket, files: TFile[], groups: DuplicateGroup[], settings: DuplicateReviewerSettings): boolean {
        if (scan.stale) return false;
        const { folderPath } = scan;
        this.entries.set(folderPath, {
            folderPath,
            scanTimestamp: Date.now(),
            fileCount: files.length,
            maxMtime: newestMtime(files),
            groups: groups.map((g) => ({
                normalizedTitle: g.normalizedTitle,
                originalTitles: Array.from(g.originalTitles),
                filePaths: g.files.map((f) => f.path),
            })),
            settings: {
                titleThreshold: settings.titleSimilarityThreshold,
                enableContent: settings.enableContentSimilarity,
                contentThreshold: settings.contentSimilarityThreshold,
                contentChars: settings.contentCharsToAnalyze,
            },
        });
        this.staleFolders.delete(folderPath);
        return true;
    }

    /**
     * Retrieve cached groups for a folder.  Returns null if missing or stale.
     * Caller must pass the current file list of the folder.
     */
    get(folderPath: string, currentFiles: TFile[], settings: DuplicateReviewerSettings): DuplicateGroup[] | null {
        const entry = this.entries.get(folderPath);
        if (!entry) return null;
        const groups = this.isValid(entry, currentFiles, settings) ? this.deserialize(entry) : null;
        if (!groups) {
            this.entries.delete(folderPath);
            this.staleFolders.delete(folderPath);
        }
        return groups;
    }

    /** Number of cache entries. */
    get size(): number {
        return this.entries.size;
    }

    /** Timestamp of the most recent entry, or null if empty. */
    get lastBuilt(): number | null {
        return this.mostRecentEntry()?.scanTimestamp ?? null;
    }

    /** Return the folder-path key of the most recently built entry, or null. */
    getMostRecentFolderPath(): string | null {
        return this.mostRecentEntry()?.folderPath ?? null;
    }

    /** Remove all entries. */
    clear(): void {
        this.entries.clear();
        this.staleFolders.clear();
    }

    // ── internal ─────────────────────────────────────────────────────────────

    private mostRecentEntry(): CacheEntry | null {
        let latest: CacheEntry | null = null;
        for (const entry of this.entries.values()) {
            if (!latest || entry.scanTimestamp > latest.scanTimestamp) latest = entry;
        }
        return latest;
    }

    /** Returns null if a note has gone, for instance renamed while Obsidian was closed. */
    private deserialize(entry: CacheEntry): DuplicateGroup[] | null {
        const groups: DuplicateGroup[] = [];
        for (const { normalizedTitle, originalTitles, filePaths } of entry.groups) {
            const files: TFile[] = [];
            for (const path of filePaths) {
                const file = this.app.vault.getFileByPath(path);
                if (!file) return null;
                files.push(file);
            }
            groups.push({ normalizedTitle, originalTitles: new Set(originalTitles), files });
        }
        return groups;
    }
}

function contains(folderPath: string, path: string): boolean {
    return folderPath === "/" || path.startsWith(`${folderPath}/`);
}

function newestMtime(files: TFile[]): number {
    return files.reduce((newest, file) => Math.max(newest, file.stat.mtime), 0);
}
