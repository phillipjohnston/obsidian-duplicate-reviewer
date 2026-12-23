import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CacheManager } from "src/cache";
import { DataStore, PluginData } from "src/data-store";
import { Dismissals } from "src/dismissals";
import { DEFAULT_SETTINGS } from "src/types";
import { FakeVault } from "./fake-app";

/** A data.json whose reads and writes take a moment. */
function slowStorage(initial: PluginData | null | undefined) {
    const storage = {
        data: initial,
        loadData: async () => {
            await new Promise((resolve) => setTimeout(resolve, 2));
            return structuredClone(storage.data);
        },
        saveData: async (data: PluginData) => {
            await new Promise((resolve) => setTimeout(resolve, 2));
            storage.data = structuredClone(data);
        },
    };
    return storage;
}

describe("DataStore", () => {
    it("keeps every one of several overlapping changes", async () => {
        const storage = slowStorage({ kept: 1 });
        const store = new DataStore(storage);
        await Promise.all([store.update((d) => { d.a = 1; }), store.update((d) => { d.b = 2; })]);
        assert.deepEqual(storage.data, { kept: 1, a: 1, b: 2 });
    });

    it("starts from nothing when there is no file", async () => {
        const storage = slowStorage(null);
        const store = new DataStore(storage);
        assert.deepEqual(await store.load(), {});
        await store.update((d) => { d.a = 1; });
        assert.deepEqual(storage.data, { a: 1 });
    });

    it("never writes after failing to read the file at startup", async () => {
        const storage = slowStorage(undefined);
        const store = new DataStore(storage);
        assert.deepEqual(await store.load(), {});
        storage.data = { dismissedGroups: [["a", "b"]] };
        await store.update((d) => { d.dismissedGroups = []; });
        assert.deepEqual(storage.data, { dismissedGroups: [["a", "b"]] });
    });
});

describe("Dismissals", () => {
    it("round-trips the saved format", () => {
        const saved = [["a.md", "b.md"], ["a.md", "c.md", "d.md"]];
        assert.deepEqual(new Dismissals(saved).toJSON(), saved);
        assert.deepEqual(new Dismissals(undefined).toJSON(), []);
    });

    it("covers a dismissed group and what is left of it, but nothing new", () => {
        const dismissals = new Dismissals();
        dismissals.add(["c.md", "a.md", "b.md"]);
        assert.equal(dismissals.covers(["a.md", "b.md", "c.md"]), true);
        assert.equal(dismissals.covers(["b.md", "c.md"]), true);
        assert.equal(dismissals.covers(["a.md", "b.md", "c.md", "new.md"]), false);
        assert.equal(dismissals.covers([]), false);
    });

    it("does not combine separate dismissals", () => {
        const dismissals = new Dismissals([["a.md", "b.md"], ["b.md", "c.md"]]);
        assert.equal(dismissals.covers(["a.md", "c.md"]), false);
    });

    it("follows renamed notes in every group", () => {
        const dismissals = new Dismissals([["a.md", "b.md"], ["a.md", "c.md"]]);
        assert.equal(dismissals.rename("a.md", "x/a.md"), true);
        assert.equal(dismissals.rename("unknown.md", "y.md"), false);
        assert.deepEqual(dismissals.toJSON(), [["b.md", "x/a.md"], ["c.md", "x/a.md"]]);
        assert.equal(dismissals.covers(["b.md", "x/a.md"]), true);
        assert.equal(dismissals.covers(["a.md", "b.md"]), false);
    });
});

describe("CacheManager", () => {
    function cached(folders: string[]) {
        const vault = new FakeVault({ "x/A.md": "", "x/sub/A.md": "", "y/B.md": "" });
        const cache = new CacheManager(vault.app);
        const filesIn = (folder: string) =>
            [...vault.files.values()].filter((f) => folder === "/" || f.path.startsWith(`${folder}/`));
        const store = (folder: string, scan = cache.beginScan(folder)) => {
            const files = [vault.file("x/A.md"), vault.file("x/sub/A.md")];
            const group = { normalizedTitle: "a", originalTitles: new Set(["A"]), files };
            const stored = cache.put(scan, filesIn(folder), [group], DEFAULT_SETTINGS);
            cache.endScan(scan);
            return stored;
        };
        folders.forEach((folder) => store(folder));
        const hit = (folder: string) => cache.get(folder, filesIn(folder), DEFAULT_SETTINGS) !== null;
        return { vault, cache, hit, store };
    }

    it("invalidates the folders around a change, and only those", () => {
        const { cache, hit } = cached(["/", "x", "y"]);
        assert.equal(cache.invalidate("x/A.md"), true);
        assert.deepEqual(["/", "x", "y"].map(hit), [false, false, true]);
    });

    it("rescanning one folder does not revalidate the ones around it", () => {
        const { cache, hit, store } = cached(["/", "x"]);
        cache.invalidate("x/A.md");
        store("x");
        assert.equal(hit("x"), true);
        assert.equal(hit("/"), false);
    });

    it("does not store a scan that a change overtook", () => {
        const { cache, hit, store } = cached([]);
        const scan = cache.beginScan("x");
        cache.invalidate("x/sub/A.md");
        assert.equal(store("x", scan), false);
        assert.equal(hit("x"), false);
    });

    it("leaves stale entries out of the saved data", () => {
        const { cache } = cached(["/", "y"]);
        cache.invalidate("x/A.md");
        const data: PluginData = { other: 1 };
        cache.writeTo(data);
        assert.deepEqual(Object.keys(data.duplicateCache as object), ["y"]);
        assert.equal(data.other, 1);
    });

    it("checks saved entries against the vault", () => {
        const { vault, cache } = cached(["/"]);
        const data: PluginData = {};
        cache.writeTo(data);
        const reload = () => {
            const next = new CacheManager(vault.app);
            next.load(data);
            return next.get("/", [...vault.files.values()], DEFAULT_SETTINGS);
        };
        assert.equal(reload()?.length, 1);
        // Neither the count nor the newest mtime shows this rename
        vault.rename("x/A.md", "x/Z.md");
        assert.equal(reload(), null);
    });
});
