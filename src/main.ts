import {
    Notice,
    Plugin,
    TAbstractFile,
    TFile,
    TFolder,
    WorkspaceLeaf,
} from "obsidian";

import { DuplicateReviewerSettings, DEFAULT_SETTINGS, DuplicateGroup, ScanProgress } from "./types";
import { DuplicateReviewerSettingTab } from "./settings";
import { DuplicateReviewView, DUPLICATE_REVIEW_VIEW_TYPE } from "./views/DuplicateReviewView";
import { FolderSelectModal } from "./modals/FolderSelectModal";
import { PatternSelectModal } from "./modals/PatternSelectModal";
import {
    scanForDuplicates,
    collectMarkdownFiles,
    findByPattern,
    findTitleDuplicates,
    groupDuplicates,
    withoutMissingFiles,
    buildExclusionMap,
    filterExcludedCandidates,
} from "./scanner";
import { CacheManager } from "./cache";
import { DataStore, PluginData } from "./data-store";
import { Dismissals } from "./dismissals";
import { mergeNotes } from "./merge";

// Keys that live at the top level of data.json alongside the cache
const SETTINGS_KEYS: (keyof DuplicateReviewerSettings)[] = [
    "titleSimilarityThreshold",
    "enableContentSimilarity",
    "contentSimilarityThreshold",
    "contentCharsToAnalyze",
    "ignoredFolders",
    "commonPatterns",
    "maxComparisonPanes",
];

function isMarkdown(path: string): boolean {
    return path.endsWith(".md");
}

function displayPath(folder: TFolder): string {
    return folder.path === "/" ? "Entire vault" : folder.path;
}

function describeGroups(groups: DuplicateGroup[]): string {
    const files = groups.reduce((sum, g) => sum + g.files.length, 0);
    return `${groups.length} duplicate groups with ${files} files`;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export default class DuplicateReviewerPlugin extends Plugin {
    settings: DuplicateReviewerSettings = DEFAULT_SETTINGS;
    dismissals = new Dismissals();
    cacheManager = new CacheManager(this.app);
    private store = new DataStore(this);
    // One controller per in-flight scan, keyed by folder path
    private scanControllers: Map<string, AbortController> = new Map();
    // Counts the requests to show something in the pane; only the latest may
    private viewRequest = 0;
    // Parts of data.json changed by vault events and not written yet
    private unsaved: Set<"cache" | "dismissals"> = new Set();
    private saveTimer: number | null = null;
    private merging = false;

    async onload(): Promise<void> {
        const data = await this.store.load();
        this.loadSettings(data);
        this.dismissals = new Dismissals(data["dismissedGroups"]);
        this.cacheManager.load(data);

        // Register the sidebar view
        this.registerView(
            DUPLICATE_REVIEW_VIEW_TYPE,
            (leaf) => new DuplicateReviewView(leaf, this)
        );

        // Add settings tab
        this.addSettingTab(new DuplicateReviewerSettingTab(this.app, this));

        // Before the layout is ready, Obsidian reports every existing file as
        // created, which would throw away the whole saved cache
        this.app.workspace.onLayoutReady(() => this.registerVaultEvents());

        // ── context menu ───────────────────────────────────────────────────
        this.registerEvent(
            this.app.workspace.on("file-menu", (menu, fileish: TAbstractFile) => {
                if (fileish instanceof TFolder) {
                    menu.addItem((item) => {
                        item.setTitle("Find duplicates in folder")
                            .setIcon("files")
                            .onClick(() => {
                                void this.startDuplicateReview(fileish);
                            });
                    });
                }
            })
        );

        // ── commands ───────────────────────────────────────────────────────
        this.addCommand({
            id: "find-duplicates-in-vault",
            name: "Find duplicates in vault",
            callback: () => {
                new FolderSelectModal(this.app, this.settings, (folder) => {
                    void this.startDuplicateReview(folder);
                }).open();
            },
        });

        this.addCommand({
            id: "find-duplicates-by-pattern",
            name: "Find duplicates by pattern",
            callback: () => {
                new PatternSelectModal(this.app, this.settings, (pattern) => {
                    void this.startPatternReview(pattern);
                }).open();
            },
        });

        this.addCommand({
            id: "review-next-duplicate-group",
            name: "Review next duplicate group",
            callback: () => {
                this.getView()?.nextGroup();
            },
        });

        this.addCommand({
            id: "review-previous-duplicate-group",
            name: "Review previous duplicate group",
            callback: () => {
                this.getView()?.previousGroup();
            },
        });

        this.addCommand({
            id: "open-duplicate-review-pane",
            name: "Open duplicate review pane",
            callback: async () => {
                await this.activateView();
                this.loadMostRecentCache();
            },
        });

        this.addCommand({
            id: "build-duplicate-cache",
            name: "Build duplicate cache in background",
            callback: () => {
                new FolderSelectModal(this.app, this.settings, (folder) => {
                    void this.buildCacheInBackground(folder);
                }).open();
            },
        });
    }

    onunload(): void {
        // Abort any in-flight scans
        for (const ctrl of this.scanControllers.values()) {
            ctrl.abort();
        }
        void this.saveUnsaved();
        this.app.workspace.detachLeavesOfType(DUPLICATE_REVIEW_VIEW_TYPE);
    }

    // ── vault events ───────────────────────────────────────────────────────

    private registerVaultEvents(): void {
        const onChange = (file: TAbstractFile) => {
            if (isMarkdown(file.path)) this.invalidateCache(file.path);
        };
        this.registerEvent(this.app.vault.on("create", onChange));
        this.registerEvent(this.app.vault.on("delete", onChange));
        this.registerEvent(this.app.vault.on("modify", onChange));
        // Renaming a folder also reports each file in it
        this.registerEvent(
            this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
                if (!isMarkdown(file.path) && !isMarkdown(oldPath)) return;
                this.invalidateCache(file.path);
                this.invalidateCache(oldPath);
                if (this.dismissals.rename(oldPath, file.path)) this.saveSoon("dismissals");
            })
        );
    }

    private invalidateCache(path: string): void {
        if (this.cacheManager.invalidate(path)) this.saveSoon("cache");
    }

    // ── persistence (settings, dismissals and cache share data.json) ───────

    private loadSettings(data: PluginData): void {
        const saved = Object.fromEntries(
            SETTINGS_KEYS.filter((key) => key in data).map((key) => [key, data[key]])
        );
        this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    }

    async saveSettings(): Promise<void> {
        await this.store.update((data) => {
            for (const key of SETTINGS_KEYS) data[key] = this.settings[key];
        });
    }

    async saveDismissals(): Promise<void> {
        this.unsaved.delete("dismissals");
        await this.store.update((data) => {
            data["dismissedGroups"] = this.dismissals.toJSON();
        });
    }

    async saveCache(): Promise<void> {
        this.unsaved.delete("cache");
        await this.store.update((data) => this.cacheManager.writeTo(data));
    }

    /** Save after a short delay, so that a burst of vault events is one write. */
    private saveSoon(part: "cache" | "dismissals"): void {
        this.unsaved.add(part);
        this.saveTimer ??= window.setTimeout(() => void this.saveUnsaved(), 1000);
    }

    private async saveUnsaved(): Promise<void> {
        if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
        this.saveTimer = null;
        if (this.unsaved.has("cache")) await this.saveCache();
        if (this.unsaved.has("dismissals")) await this.saveDismissals();
    }

    // ── dismissals ─────────────────────────────────────────────────────────

    /** Persist a group dismissal. */
    public async dismissGroup(paths: string[]): Promise<void> {
        this.dismissals.add(paths);
        await this.saveDismissals();
    }

    /** Remove all persisted dismissals. */
    public async clearDismissals(): Promise<void> {
        this.dismissals.clear();
        await this.saveDismissals();
    }

    /**
     * The groups worth showing: without notes deleted since the scan, and
     * without groups that were dismissed.
     */
    private visibleGroups(groups: DuplicateGroup[]): DuplicateGroup[] {
        return withoutMissingFiles(this.app, groups).filter(
            (g) => !this.dismissals.covers(g.files.map((f) => f.path))
        );
    }

    // ── view activation ────────────────────────────────────────────────────

    private getView(): DuplicateReviewView | null {
        for (const leaf of this.app.workspace.getLeavesOfType(DUPLICATE_REVIEW_VIEW_TYPE)) {
            if (leaf.view instanceof DuplicateReviewView) return leaf.view;
        }
        return null;
    }

    async activateView(): Promise<DuplicateReviewView | null> {
        const { workspace } = this.app;

        let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(DUPLICATE_REVIEW_VIEW_TYPE)[0] ?? null;
        if (!leaf) {
            leaf = workspace.getRightLeaf(false);
            await leaf?.setViewState({ type: DUPLICATE_REVIEW_VIEW_TYPE, active: true });
        }
        // Also loads the view if Obsidian had deferred it
        if (leaf) await workspace.revealLeaf(leaf);
        return this.getView();
    }

    // ── auto-populate from cache ───────────────────────────────────────────

    /**
     * If the review pane is open but empty, load the most recently built
     * cache entry into it.  Used by "Open duplicate review pane" so that
     * a background-built cache is immediately visible.
     */
    loadMostRecentCache(): void {
        const view = this.getView();
        if (!view || view.hasData()) return;

        const recentPath = this.cacheManager.getMostRecentFolderPath();
        if (recentPath === null) return;

        const folder = recentPath === "/"
            ? this.app.vault.getRoot()
            : this.app.vault.getFolderByPath(recentPath);
        if (!folder) return;

        const files = collectMarkdownFiles(this.app, folder, this.settings.ignoredFolders);
        const cached = this.cacheManager.get(recentPath, files, this.settings);
        if (cached) view.setGroups(this.visibleGroups(cached), displayPath(folder), true);
    }

    // ── scanning ───────────────────────────────────────────────────────────

    /**
     * Scan a folder and cache the result (unfiltered: dismissals are applied
     * when showing it). Replaces a running scan of the same folder, whose
     * promise then resolves to null.
     */
    private async scan(
        folder: TFolder,
        onProgress: (progress: ScanProgress) => void
    ): Promise<{ groups: DuplicateGroup[]; stored: boolean } | null> {
        this.scanControllers.get(folder.path)?.abort();
        const controller = new AbortController();
        this.scanControllers.set(folder.path, controller);
        const ticket = this.cacheManager.beginScan(folder.path);

        try {
            const settings = { ...this.settings };
            const files = collectMarkdownFiles(this.app, folder, settings.ignoredFolders);
            const groups = await scanForDuplicates(this.app, files, settings, controller.signal, onProgress);
            if (controller.signal.aborted) return null;

            const stored = this.cacheManager.put(ticket, files, groups, settings);
            if (stored) await this.saveCache();
            return controller.signal.aborted ? null : { groups, stored };
        } catch (error) {
            if (controller.signal.aborted) return null;
            throw error;
        } finally {
            this.cacheManager.endScan(ticket);
            // A newer scan of the folder may have taken this one's place
            if (this.scanControllers.get(folder.path) === controller) {
                this.scanControllers.delete(folder.path);
            }
        }
    }

    // ── duplicate review (cache-aware) ─────────────────────────────────────

    async startDuplicateReview(folder: TFolder): Promise<void> {
        const request = ++this.viewRequest;
        const isCurrent = () => request === this.viewRequest;
        const folderPath = displayPath(folder);

        const view = await this.activateView();
        if (!isCurrent()) return;
        view?.showScanning(folderPath);

        const files = collectMarkdownFiles(this.app, folder, this.settings.ignoredFolders);
        const cached = this.cacheManager.get(folder.path, files, this.settings);
        if (cached) {
            const visible = this.visibleGroups(cached);
            view?.setGroups(visible, folderPath, true);
            new Notice(
                visible.length === 0
                    ? "No duplicates found (cached)."
                    : `Found ${describeGroups(visible)} (cached).`
            );
            return;
        }

        new Notice(`Scanning for duplicates in ${folderPath}...`);

        try {
            const result = await this.scan(folder, (progress) => {
                if (isCurrent()) this.getView()?.updateProgress(progress);
            });
            // The result is cached even if the pane has moved on to something else
            if (!result || !isCurrent()) return;

            const visible = this.visibleGroups(result.groups);
            this.getView()?.setGroups(visible, folderPath, false);
            new Notice(visible.length === 0 ? "No duplicates found." : `Found ${describeGroups(visible)}.`);
        } catch (error) {
            const message = `Error scanning for duplicates: ${errorMessage(error)}`;
            new Notice(message);
            console.error("Duplicate scan error:", error);
            if (isCurrent()) this.getView()?.showMessage(message);
        }
    }

    // ── background cache build ─────────────────────────────────────────────

    async buildCacheInBackground(folder: TFolder): Promise<void> {
        const folderPath = displayPath(folder);
        // Only touch the pane if it is empty or shows this folder
        const viewToRefresh = () => {
            const view = this.getView();
            return view && (!view.hasData() || view.folder === folderPath) ? view : null;
        };

        // Persistent notice that we update as progress comes in
        const notice = new Notice(`Building cache for ${folderPath}… Collecting files…`, 0);

        try {
            const result = await this.scan(folder, (progress) => {
                const pct = progress.total > 0
                    ? Math.round((progress.current / progress.total) * 100)
                    : 0;
                notice.setMessage(`Building cache for ${folderPath}… ${progress.stage} ${pct}%`);
                viewToRefresh()?.updateProgress(progress);
            });
            if (!result) return;

            const found = result.groups.length === 0 ? "no duplicates found" : describeGroups(result.groups);
            new Notice(
                result.stored
                    ? `Cache built for ${folderPath}: ${found}.`
                    : `Scanned ${folderPath}: ${found}. Not cached, because notes changed during the scan.`
            );
            viewToRefresh()?.setGroups(this.visibleGroups(result.groups), folderPath, false);
        } catch (error) {
            const message = `Cache build failed: ${errorMessage(error)}`;
            new Notice(message);
            console.error("Cache build error:", error);
            // This scan may have replaced one the pane was waiting for
            const view = viewToRefresh();
            if (view?.isScanning) view.showMessage(message);
        } finally {
            notice.hide();
        }
    }

    // ── pattern review ─────────────────────────────────────────────────────

    async startPatternReview(pattern: string): Promise<void> {
        const request = ++this.viewRequest;
        const label = `Pattern: ${pattern}`;
        await this.activateView();

        new Notice(`Finding notes matching "${pattern}"...`);

        try {
            const root = this.app.vault.getRoot();
            const files = collectMarkdownFiles(this.app, root, this.settings.ignoredFolders);
            const matchingFiles = findByPattern(files, [pattern]);

            if (matchingFiles.length === 0) {
                new Notice(`No files found matching "${pattern}".`);
                if (request === this.viewRequest) this.getView()?.setGroups([], label, false);
                return;
            }

            // Pattern scans are typically small — no caching, but still async + yielding
            let candidates = await findTitleDuplicates(
                matchingFiles,
                this.settings.titleSimilarityThreshold
            );

            // Apply YAML exclusions before grouping
            const exclusionMap = buildExclusionMap(this.app, matchingFiles);
            candidates = filterExcludedCandidates(candidates, exclusionMap);

            const groups = groupDuplicates(candidates);

            if (groups.length === 0 && matchingFiles.length > 1) {
                groups.push({
                    normalizedTitle: pattern.toLowerCase(),
                    originalTitles: new Set(matchingFiles.map((f) => f.basename)),
                    files: matchingFiles,
                });
            }

            if (request !== this.viewRequest) return;
            this.getView()?.setGroups(this.visibleGroups(groups), label, false);
            new Notice(`Found ${matchingFiles.length} files matching "${pattern}".`);
        } catch (error) {
            const message = `Error during pattern search: ${errorMessage(error)}`;
            new Notice(message);
            console.error("Pattern search error:", error);
            if (request === this.viewRequest) this.getView()?.showMessage(message);
        }
    }

    // ── merge duplicates ───────────────────────────────────────────────────

    /**
     * Merge all files in a group into the first file and move the others to
     * the trash. See `mergeNotes` for what happens to frontmatter and links.
     */
    async mergeGroup(files: TFile[]): Promise<void> {
        if (files.length < 2) return;
        if (this.merging) {
            new Notice("Another merge is still running.");
            return;
        }

        this.merging = true;
        try {
            const { removed, kept, relinked } = await mergeNotes(this.app, files);
            const name = files[0].basename;
            const links = relinked.length > 0 ? ` Updated links in ${relinked.length} file(s).` : "";
            if (kept.length === 0) {
                new Notice(`Merged ${files.length} files into "${name}". ${removed.length} file(s) moved to trash.${links}`);
            } else {
                const list = kept.map(({ file, reason }) => `- ${file.path}: ${reason}`).join("\n");
                new Notice(
                    `Merged ${files.length} files into "${name}", but ${kept.length} file(s) were not moved to trash. `
                        + `Merging again would add their content twice.${links}\n${list}`,
                    0
                );
            }
        } catch (error) {
            new Notice(`Merge failed: ${errorMessage(error)}`);
            console.error("Merge error:", error);
        } finally {
            this.merging = false;
        }
    }

    // ── multi-pane comparison ──────────────────────────────────────────────

    async openMultiPaneComparison(files: TFile[]): Promise<void> {
        const maxPanes = this.settings.maxComparisonPanes;
        const filesToOpen = files.slice(0, maxPanes);

        if (filesToOpen.length === 0) {
            return;
        }

        let leaf = this.app.workspace.getLeaf();
        await leaf.openFile(filesToOpen[0]);

        for (let i = 1; i < filesToOpen.length; i++) {
            leaf = this.app.workspace.getLeaf("split", "vertical");
            await leaf.openFile(filesToOpen[i]);
        }

        new Notice(`Opened ${filesToOpen.length} files for comparison.`);
    }
}
