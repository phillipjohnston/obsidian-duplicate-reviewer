import { ItemView, WorkspaceLeaf, Menu, TFile } from "obsidian";
import type DuplicateReviewerPlugin from "src/main";
import { MergeConfirmModal } from "src/modals/MergeConfirmModal";
import { withoutMissingFiles } from "src/scanner";
import { DuplicateGroup, ScanProgress } from "src/types";

export const DUPLICATE_REVIEW_VIEW_TYPE = "duplicate-review-view";

const COLLAPSE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>`;

export class DuplicateReviewView extends ItemView {
    private plugin: DuplicateReviewerPlugin;
    private groups: DuplicateGroup[] = [];
    private expandedGroups: Set<string> = new Set();
    // The group that "next" and "previous" move from; -1 is before the first
    private currentGroupIndex: number = -1;
    private scanInProgress: boolean = false;
    private message: string | null = null;
    private refreshTimer: number | null = null;
    private currentFolder: string = "";
    private resultFromCache: boolean = false;

    // Live-updated progress bar elements (kept across updateProgress calls)
    private progressBarFill: HTMLDivElement | null = null;
    private progressLabel: HTMLDivElement | null = null;

    constructor(leaf: WorkspaceLeaf, plugin: DuplicateReviewerPlugin) {
        super(leaf);
        this.plugin = plugin;
    }

    /** True once the view has been populated with a folder (even if 0 groups). */
    public hasData(): boolean {
        return this.currentFolder !== "";
    }

    /** The folder or pattern the view shows results for. */
    public get folder(): string {
        return this.currentFolder;
    }

    public get isScanning(): boolean {
        return this.scanInProgress;
    }

    protected onOpen(): Promise<void> {
        this.registerEvent(this.app.vault.on("delete", () => this.refreshSoon()));
        this.registerEvent(this.app.vault.on("rename", () => this.refreshSoon()));
        this.redraw();
        return Promise.resolve();
    }

    protected onClose(): Promise<void> {
        if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
        this.refreshTimer = null;
        return Promise.resolve();
    }

    /** Drop deleted notes and show new names, once a burst of changes is over. */
    private refreshSoon(): void {
        if (this.groups.length === 0) return;
        this.refreshTimer ??= window.setTimeout(() => {
            this.refreshTimer = null;
            this.keepGroups(withoutMissingFiles(this.app, this.groups));
        }, 200);
    }

    public getViewType(): string {
        return DUPLICATE_REVIEW_VIEW_TYPE;
    }

    public getDisplayText(): string {
        return "Duplicate Review";
    }

    public getIcon(): string {
        return "files";
    }

    public onHeaderMenu(menu: Menu): void {
        menu.addItem((item) => {
            item.setTitle("Close")
                .setIcon("cross")
                .onClick(() => {
                    this.app.workspace.detachLeavesOfType(DUPLICATE_REVIEW_VIEW_TYPE);
                });
        });
    }

    /**
     * Set the duplicate groups to display.
     */
    public setGroups(groups: DuplicateGroup[], folderPath: string, fromCache: boolean = false): void {
        this.groups = groups;
        this.currentFolder = folderPath;
        this.currentGroupIndex = -1;
        this.scanInProgress = false;
        this.message = null;
        this.resultFromCache = fromCache;
        this.clearProgressRefs();
        this.redraw();
    }

    /**
     * Show scanning progress indicator.
     */
    public showScanning(folderPath: string): void {
        this.scanInProgress = true;
        this.currentFolder = folderPath;
        this.resultFromCache = false;
        this.groups = [];
        this.clearProgressRefs();
        this.redraw();
    }

    /** Show a message in place of results, for instance after a failed scan. */
    public showMessage(message: string): void {
        this.setGroups([], this.currentFolder);
        this.message = message;
        this.redraw();
    }

    /**
     * Update the in-place progress bar.  Creates elements on first call
     * (during the scanning state rendered by showScanning); subsequent calls
     * just update text + bar width without touching the rest of the DOM.
     */
    public updateProgress(progress: ScanProgress): void {
        const pct = progress.total > 0
            ? Math.round((progress.current / progress.total) * 100)
            : 0;

        const stageLabel =
            progress.stage === "collecting" ? "Collecting files…" :
            progress.stage === "comparing" ? "Comparing titles…" :
            progress.stage === "refining"   ? "Refining with content…" :
                                              "Grouping results…";

        // If elements already exist, update in place
        if (this.progressLabel && this.progressBarFill) {
            this.progressLabel.setText(`${stageLabel} ${pct}%`);
            this.progressBarFill.style.width = `${pct}%`;
            return;
        }

        // Elements don't exist yet — find the scanning container and build them
        const scanningEl = this.contentEl.querySelector<HTMLDivElement>(".duplicate-review-scanning");
        if (!scanningEl) return;

        // Replace the static text with a label + bar
        scanningEl.empty();
        this.progressLabel = scanningEl.createDiv({
            cls: "duplicate-review-scanning-text",
            text: `${stageLabel} ${pct}%`,
        });
        this.progressBarFill = scanningEl
            .createDiv("duplicate-review-progress-bar")
            .createDiv("duplicate-review-progress-bar-fill");
        this.progressBarFill.style.width = `${pct}%`;
    }

    private clearProgressRefs(): void {
        this.progressBarFill = null;
        this.progressLabel = null;
    }

    /**
     * Redraw the view.
     */
    public redraw(): void {
        const { contentEl } = this;
        contentEl.empty();

        const rootEl = contentEl.createDiv("duplicate-review-root");

        // Header
        const headerEl = rootEl.createDiv("duplicate-review-header");
        headerEl.createEl("h4", { text: "Duplicate Review" });

        if (this.currentFolder) {
            const folderRowEl = headerEl.createDiv("duplicate-review-folder-row");
            folderRowEl.createEl("span", {
                cls: "duplicate-review-folder",
                text: `Folder: ${this.currentFolder}`,
            });
            if (this.resultFromCache) {
                folderRowEl.createEl("span", {
                    cls: "duplicate-review-cached-badge",
                    text: "cached",
                });
            }
        }

        // Show scanning state
        if (this.scanInProgress) {
            const scanningEl = rootEl.createDiv("duplicate-review-scanning");
            scanningEl.createEl("div", {
                cls: "duplicate-review-scanning-text",
                text: "Scanning for duplicates...",
            });
            return;
        }

        // No results
        if (this.groups.length === 0) {
            const emptyEl = rootEl.createDiv("duplicate-review-empty");
            if (this.hasData()) {
                emptyEl.createEl("div", {
                    cls: "duplicate-review-empty-text",
                    text: this.message ?? "No duplicates found.",
                });
            }
            emptyEl.createEl("div", {
                cls: "duplicate-review-empty-hint",
                text: "Use the command palette or right-click a folder to scan for duplicates.",
            });
            return;
        }

        // Summary
        const summaryEl = rootEl.createDiv("duplicate-review-summary");
        const totalFiles = this.groups.reduce((sum, g) => sum + g.files.length, 0);
        summaryEl.createEl("div", {
            text: `Found ${this.groups.length} groups with ${totalFiles} files`,
        });

        // Groups list
        const groupsEl = rootEl.createDiv("duplicate-review-groups nav-folder mod-root");
        const childrenEl = groupsEl.createDiv("nav-folder-children");

        for (const group of this.groups) {
            this.renderGroup(childrenEl, group);
        }
    }

    private renderGroup(parentEl: HTMLElement, group: DuplicateGroup): void {
        const isExpanded = this.expandedGroups.has(group.normalizedTitle);

        const folderEl = parentEl.createDiv("nav-folder");
        const folderTitleEl = folderEl.createDiv("nav-folder-title");
        const childrenEl = folderEl.createDiv("nav-folder-children");

        // Collapse icon
        const collapseIconEl = folderTitleEl.createDiv(
            "nav-folder-collapse-indicator collapse-icon"
        );
        collapseIconEl.innerHTML = COLLAPSE_ICON;
        if (!isExpanded) {
            (collapseIconEl.childNodes[0] as HTMLElement).style.transform = "rotate(-90deg)";
            childrenEl.style.display = "none";
        }

        // Title with file count
        const titles = Array.from(group.originalTitles).slice(0, 2).join(", ");
        const titleText = group.originalTitles.size > 2
            ? `${titles}... (${group.files.length} files)`
            : `${titles} (${group.files.length} files)`;

        folderTitleEl.createDiv("nav-folder-title-content").setText(titleText);

        // Toggle expand/collapse
        folderTitleEl.onClickEvent(() => {
            if (this.expandedGroups.has(group.normalizedTitle)) {
                this.expandedGroups.delete(group.normalizedTitle);
                (collapseIconEl.childNodes[0] as HTMLElement).style.transform = "rotate(-90deg)";
                childrenEl.style.display = "none";
            } else {
                this.expandedGroups.add(group.normalizedTitle);
                (collapseIconEl.childNodes[0] as HTMLElement).style.transform = "";
                childrenEl.style.display = "block";
            }
        });

        // Compare All button (only if 2-3 files)
        if (group.files.length >= 2 && group.files.length <= this.plugin.settings.maxComparisonPanes) {
            const compareBtn = folderTitleEl.createDiv("duplicate-review-compare-btn");
            compareBtn.setText("Compare");
            compareBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                void this.plugin.openMultiPaneComparison(group.files);
            });
        }

        // Merge button
        const mergeBtn = folderTitleEl.createDiv("duplicate-review-merge-btn");
        mergeBtn.setText("Merge");
        mergeBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            // The same list for the question and the merge, whatever happens to the group meanwhile
            const files = [...group.files];
            new MergeConfirmModal(this.app, files, () => {
                void this.plugin
                    .mergeGroup(files)
                    .then(() => this.keepGroups(withoutMissingFiles(this.app, this.groups)));
            }).open();
        });

        // Dismiss button (persists to ignore list)
        const dismissBtn = folderTitleEl.createDiv("duplicate-review-dismiss-btn");
        dismissBtn.setText("Dismiss");
        dismissBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void this.plugin
                .dismissGroup(group.files.map((f) => f.path))
                .then(() => this.removeGroup(group));
        });

        // × button (remove from view only, no persistence)
        const closeBtn = folderTitleEl.createDiv("duplicate-review-close-btn");
        closeBtn.setText("×");
        closeBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            this.removeGroup(group);
        });

        // Files in this group
        for (const file of group.files) {
            this.renderFile(childrenEl, file);
        }
    }

    private removeGroup(group: DuplicateGroup): void {
        this.keepGroups(this.groups.filter((g) => g.normalizedTitle !== group.normalizedTitle));
    }

    /**
     * Show only these groups. If the current one or any before it are gone,
     * "next" still continues with the first group not visited yet.
     */
    private keepGroups(remaining: DuplicateGroup[]): void {
        const titles = new Set(remaining.map((g) => g.normalizedTitle));
        const visited = this.groups.slice(0, this.currentGroupIndex + 1);
        this.currentGroupIndex = visited.filter((g) => titles.has(g.normalizedTitle)).length - 1;
        this.groups = remaining;
        this.redraw();
    }

    private renderFile(parentEl: HTMLElement, file: TFile): void {
        const navFileEl = parentEl.createDiv("nav-file");

        const navFileTitle = navFileEl.createDiv("nav-file-title");
        navFileTitle.createDiv("nav-file-title-content").setText(file.basename);

        // Show path hint on hover
        navFileTitle.setAttribute("aria-label", file.path);

        // Click to open
        navFileTitle.addEventListener("click", (e) => {
            e.preventDefault();
            void this.app.workspace.getLeaf().openFile(file);
        });

        // Right-click context menu
        navFileTitle.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            const fileMenu = new Menu();
            this.app.workspace.trigger("file-menu", fileMenu, file, "duplicate-review");
            fileMenu.showAtPosition({ x: e.pageX, y: e.pageY });
        });
    }

    /**
     * Advance to the next group.
     */
    public nextGroup(): void {
        if (this.currentGroupIndex < this.groups.length - 1) {
            this.currentGroupIndex++;
            const group = this.groups[this.currentGroupIndex];
            this.expandedGroups.add(group.normalizedTitle);
            this.redraw();
        }
    }

    /**
     * Go to the previous group.
     */
    public previousGroup(): void {
        if (this.currentGroupIndex > 0) {
            this.currentGroupIndex--;
            const group = this.groups[this.currentGroupIndex];
            this.expandedGroups.add(group.normalizedTitle);
            this.redraw();
        }
    }
}
