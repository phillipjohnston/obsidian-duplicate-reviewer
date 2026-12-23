import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TFolder } from "obsidian";
import DuplicateReviewerPlugin from "src/main";
import { Modal } from "./obsidian-stub";
import type { FakeElement } from "./obsidian-stub";
import { FakeVault } from "./fake-app";

const root = { path: "/" } as TFolder;
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

(globalThis as Record<string, unknown>).window = globalThis;

async function startPlugin(vault: FakeVault, stored: unknown = null) {
    type Constructor = new (app: unknown, manifest: unknown) => DuplicateReviewerPlugin & { stored: string };
    const plugin = new (DuplicateReviewerPlugin as unknown as Constructor)(vault.app, {});
    plugin.stored = JSON.stringify(stored);
    await plugin.onload();
    const pane = () => (vault.leaves[0].view as { contentEl: FakeElement }).contentEl;
    return {
        plugin,
        pane,
        data: () => JSON.parse(plugin.stored) as Record<string, unknown>,
        groups: () => pane().all("nav-folder-title-content").map((e) => e.text),
        texts: (cls: string) => pane().all(cls).map((e) => e.text),
    };
}

describe("cache across a restart", () => {
    it("survives the create events of the initial vault load", async () => {
        const vault = new FakeVault({ "a/X.md": "", "b/X.md": "" });
        const first = await startPlugin(vault);
        vault.ready();
        await first.plugin.startDuplicateReview(root);
        assert.deepEqual(first.texts("duplicate-review-cached-badge"), []);

        const reopened = new FakeVault();
        const second = await startPlugin(reopened, first.data());
        for (const path of vault.files.keys()) {
            reopened.create(path, "").stat = { ...vault.file(path).stat };
        }
        reopened.ready();
        await second.plugin.startDuplicateReview(root);
        assert.deepEqual(second.texts("duplicate-review-cached-badge"), ["cached"]);
        assert.deepEqual(second.groups(), ["X (2 files)"]);
    });
});

describe("dismissals", () => {
    it("follow renames and stay hidden", async () => {
        const vault = new FakeVault({ "a/X.md": "", "b/X.md": "" });
        const { plugin, data, groups } = await startPlugin(vault, { dismissedGroups: [["a/X.md", "b/X.md"]] });
        vault.ready();
        vault.rename("a/X.md", "c/X.md");
        await plugin.startDuplicateReview(root);
        assert.deepEqual(groups(), []);
        await settle(1100);
        assert.deepEqual(data().dismissedGroups, [["b/X.md", "c/X.md"]]);
    });

    it("are not lost to a settings change saved at the same time", async () => {
        const vault = new FakeVault();
        const { plugin, data } = await startPlugin(vault, { dismissedGroups: [["old1", "old2"]] });
        await Promise.all([plugin.dismissGroup(["a", "b"]), plugin.saveSettings()]);
        assert.deepEqual(data().dismissedGroups, [["old1", "old2"], ["a", "b"]]);
        assert.equal(data().maxComparisonPanes, 3);
    });
});

describe("review pane", () => {
    const twoFolders = { "p/X.md": "", "p/s/X.md": "", "q/Y.md": "", "q/s/Y.md": "" };

    it("shows the folder asked for last, whichever scan ends last", async () => {
        const vault = new FakeVault(twoFolders);
        const { plugin, groups } = await startPlugin(vault);
        const folder = (path: string) => ({ path } as TFolder);
        await Promise.all([plugin.startDuplicateReview(folder("p")), plugin.startDuplicateReview(folder("q"))]);
        assert.deepEqual(groups(), ["Y (2 files)"]);
    });

    it("is not taken over by a background build of another folder", async () => {
        const vault = new FakeVault(twoFolders);
        const { plugin, groups } = await startPlugin(vault);
        await plugin.startDuplicateReview({ path: "p" } as TFolder);
        await plugin.buildCacheInBackground({ path: "q" } as TFolder);
        assert.deepEqual(groups(), ["X (2 files)"]);
    });

    it("stops showing progress when a scan fails", async () => {
        const vault = new FakeVault(twoFolders);
        const { plugin, texts } = await startPlugin(vault);
        vault.app.metadataCache.getFileCache = () => { throw new Error("broken"); };
        const logged = console.error;
        console.error = () => {};
        await plugin.startDuplicateReview(root).finally(() => { console.error = logged; });
        assert.deepEqual(texts("duplicate-review-scanning-text"), []);
        assert.match(texts("duplicate-review-empty-text")[0], /broken/);
    });

    it("drops notes deleted since the scan", async () => {
        const vault = new FakeVault({ ...twoFolders, "r/X.md": "" });
        const { plugin, groups } = await startPlugin(vault);
        await plugin.startDuplicateReview(root);
        assert.deepEqual(groups(), ["X (3 files)", "Y (2 files)"]);
        vault.remove("r/X.md");
        vault.remove("q/Y.md");
        await settle(250);
        assert.deepEqual(groups(), ["X (2 files)"]);
    });

    it("steps through every group, also when some are dismissed on the way", async () => {
        const vault = new FakeVault({ "1/A.md": "", "2/A.md": "", "1/B.md": "", "2/B.md": "", "1/C.md": "", "2/C.md": "" });
        const { plugin, pane } = await startPlugin(vault);
        await plugin.startDuplicateReview(root);
        const next = (plugin as unknown as { commands: Map<string, () => void> }).commands.get("review-next-duplicate-group")!;
        const open = () => pane().all("nav-folder").slice(1).flatMap((folder) =>
            folder.all("nav-folder-children")[0].style.display === "none"
                ? [] : folder.all("nav-folder-title-content").map((e) => e.text));
        next();
        assert.deepEqual(open(), ["A (2 files)"]);
        pane().all("duplicate-review-dismiss-btn")[0].click();
        await settle();
        next();
        assert.deepEqual(open(), ["B (2 files)"]);
    });
});


describe("merge button", () => {
    async function review(vault: FakeVault) {
        const started = await startPlugin(vault);
        await started.plugin.startDuplicateReview(root);
        const click = () => started.pane().all("duplicate-review-merge-btn")[0].click();
        const merge = () => {
            click();
            dialog().all("mod-warning")[0].click();
        };
        return { ...started, click, merge };
    }

    function dialog(): FakeElement {
        assert.ok(Modal.current, "no dialog is open");
        return Modal.current.contentEl;
    }

    it("asks first, and shows which note is kept", async () => {
        const vault = new FakeVault({ "a/X.md": "one", "b/X.md": "two", "c/X.md": "three" });
        const { click, groups } = await review(vault);
        click();
        assert.deepEqual(dialog().all("duplicate-review-merge-target").map((e) => e.text), ["a/X.md"]);
        assert.deepEqual(
            dialog().all("duplicate-review-merge-sources")[0].children.map((e) => e.text),
            ["b/X.md", "c/X.md"]
        );

        dialog().all("mod-cancel")[0].click();
        await settle();
        assert.equal(Modal.current, null);
        assert.equal(vault.text("a/X.md"), "one");
        assert.deepEqual(vault.trashed, []);
        assert.deepEqual(groups(), ["X (3 files)"]);
    });

    it("ignores a second click while the merge is running", async () => {
        const vault = new FakeVault({ "a/X.md": "one", "b/X.md": "two" });
        const { merge, groups } = await review(vault);
        vault.beforeTrash = async () => {
            vault.beforeTrash = () => {};
            merge();
            await settle(10);
        };
        merge();
        await settle(50);
        assert.equal(vault.text("a/X.md"), "one\n\n---\n\ntwo");
        assert.deepEqual(groups(), []);
    });

    it("keeps the group in the pane when the merge fails", async () => {
        const vault = new FakeVault({ "a/X.md": "one", "b/X.md": "two" });
        const { merge, groups } = await review(vault);
        vault.beforeWrite = () => { throw new Error("disk full"); };
        const logged = console.error;
        console.error = () => {};
        merge();
        await settle();
        console.error = logged;
        assert.deepEqual(groups(), ["X (2 files)"]);
        assert.deepEqual(vault.trashed, []);
    });
});
