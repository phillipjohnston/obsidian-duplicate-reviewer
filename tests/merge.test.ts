import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeNotes, mergeTexts } from "src/merge";
import { FakeVault } from "./fake-app";

const note = (properties: string, body: string) => `---\n${properties}\n---\n${body}`;

function merge(vault: FakeVault, ...paths: string[]) {
    return mergeNotes(vault.app, paths.map((p) => vault.file(p)));
}

describe("mergeTexts", () => {
    it("appends plain notes after a rule, leaving the first one as it was", () => {
        assert.equal(
            mergeTexts("one\n", [{ name: "B", text: "two\n" }, { name: "C", text: "three" }]),
            "one\n\n\n---\n\ntwo\n\n\n---\n\nthree"
        );
    });

    it("moves properties into the frontmatter, exactly as written", () => {
        const source = note('id: 0012 # keep\nrelated:\n  - "[[X]]"\nsummary: |\n  one\n\n  two', "two");
        assert.equal(
            mergeTexts(note("created: 2024-01-01 # mine", "one"), [{ name: "B", text: source }]),
            note(
                'created: 2024-01-01 # mine\nid: 0012 # keep\nrelated:\n  - "[[X]]"\nsummary: |\n  one\n\n  two',
                "one\n\n---\n\ntwo"
            )
        );
    });

    it("gives a note without frontmatter that of the other", () => {
        assert.equal(mergeTexts("one", [{ name: "B", text: note("a: 1", "two") }]), note("a: 1", "one\n\n---\n\ntwo"));
    });

    it("combines lists, also when written as strings", () => {
        const merged = mergeTexts(note("tags: [x, y]\naliases: One, Uno", "one"), [
            { name: "B", text: note("tags: y z\naliases:\n  - Eins", "two") },
        ]);
        assert.equal(
            merged,
            note("tags:\n  - x\n  - 'y'\n  - z\naliases:\n  - One\n  - Uno\n  - Eins", "one\n\n---\n\ntwo")
        );
    });

    it("keeps a differing value visible instead of dropping it", () => {
        const merged = mergeTexts(note("status: done\nurl: a", "one"), [
            { name: "B", text: note("status: draft\nurl: a", "two") },
        ]);
        assert.equal(
            merged,
            note("status: done\nurl: a", 'one\n\n---\n\nProperties of "B" that differ:\n\n```yaml\nstatus: draft\n```\n\ntwo')
        );
    });

    it("fills in an empty property", () => {
        assert.equal(mergeTexts(note("status:", "one"), [{ name: "B", text: note("status: x", "") }]), note("status: x", "one"));
    });

    for (const [what, first, second] of [
        ["the first note's", "a: [unclosed", "b: 1"],
        ["the other note's", "a: 1", "just text, not a property"],
        ["a duplicated key in the other note's", "a: 1", "b: 1\nb: 2"],
        ["an unknown anchor in the other note's", "a: 1", "b: *missing"],
    ]) {
        it(`falls back to showing the properties when ${what} frontmatter is invalid`, () => {
            const merged = mergeTexts(note(first, "one"), [{ name: "B", text: note(second, "two") }]);
            assert.ok(merged.startsWith(note(first, "one")));
            assert.ok(merged.includes(`\`\`\`yaml\n${second}\n\`\`\``));
            assert.ok(merged.endsWith("two"));
        });
    }
});

describe("mergeNotes", () => {
    it("trashes the others only", async () => {
        const vault = new FakeVault({ "a/X.md": "one", "b/X.md": "two", "c/X.md": "three" });
        const { removed, kept } = await merge(vault, "a/X.md", "b/X.md");
        assert.deepEqual([removed.length, kept.length], [1, 0]);
        assert.deepEqual(vault.trashed, ["b/X.md"]);
        assert.equal(vault.text("a/X.md"), "one\n\n---\n\ntwo");
        assert.equal(vault.text("c/X.md"), "three");
    });

    it("points links at the merged note, keeping heading, alias and form", async () => {
        const vault = new FakeVault({
            "a/New name.md": "see [[Old]]",
            "b/Old.md": "",
            "links.md": note('up: "[[Old]]"', "[[Old]] ![[b/Old#H|x]] [t](b/Old.md#H) [[Other]] | [[Old\\|y]] |"),
            "Other.md": "",
            "board.canvas": '{"nodes":[{"type":"file","file":"b/Old.md"},{"type":"text","text":"b/Old.md"}]}',
        });
        const { relinked } = await merge(vault, "a/New name.md", "b/Old.md");
        assert.equal(
            vault.text("links.md"),
            note('up: "[[New name]]"', "[[New name]] ![[New name#H|x]] [t](a/New%20name.md#H) [[Other]] | [[New name\\|y]] |")
        );
        assert.equal(vault.text("a/New name.md"), "see [[New name]]");
        assert.equal(
            vault.text("board.canvas"),
            '{"nodes":[{"type":"file","file":"a/New name.md"},{"type":"text","text":"b/Old.md"}]}'
        );
        assert.deepEqual(relinked, ["links.md", "board.canvas"]);
    });

    it("leaves links alone that work without a change", async () => {
        const vault = new FakeVault({ "a/X.md": "", "b/X.md": "", "b/links.md": "[[X]] [[b/X]]" });
        const { relinked } = await merge(vault, "a/X.md", "b/X.md");
        assert.equal(vault.text("b/links.md"), "[[X]] [[X]]");
        assert.deepEqual(relinked, ["b/links.md"]);
    });

    it("is explicit when a third note has the same name", async () => {
        const vault = new FakeVault({ "a/X.md": "", "b/X.md": "", "c/X.md": "", "b/links.md": "[[X]]" });
        await merge(vault, "a/X.md", "b/X.md");
        assert.equal(vault.text("b/links.md"), "[[a/X]]");
    });

    it("keeps the targets of links that depend on the note's folder", async () => {
        const vault = new FakeVault({
            "a/X.md": "",
            "a/Local.md": "",
            "b/X.md": "[[Local]] ![pic](./img.png) [[Far]] [[#Heading]]",
            "b/Local.md": "",
            "b/img.png": "",
            "Far.md": "",
        });
        await merge(vault, "a/X.md", "b/X.md");
        assert.ok(vault.text("a/X.md").endsWith("[[b/Local]] ![pic](b/img.png) [[Far]] [[#Heading]]"));
    });

    it("changes nothing if a note is gone", async () => {
        const vault = new FakeVault({ "a/X.md": "one", "b/X.md": "two" });
        const files = ["a/X.md", "b/X.md"].map((p) => vault.file(p));
        vault.remove("b/X.md");
        await assert.rejects(mergeNotes(vault.app, files), /no longer in the vault/);
        assert.equal(vault.text("a/X.md"), "one");
    });

    it("changes nothing if the first note was edited meanwhile", async () => {
        const vault = new FakeVault({ "a/X.md": "one", "b/X.md": "two", "l.md": "[[b/X]]" });
        vault.beforeWrite = (path) => vault.contents.set(path, "edited");
        await assert.rejects(merge(vault, "a/X.md", "b/X.md"), /changed during the merge/);
        assert.equal(vault.text("a/X.md"), "edited");
        assert.equal(vault.text("l.md"), "[[b/X]]");
        assert.deepEqual(vault.trashed, []);
    });

    it("does not trash a note edited after it was read", async () => {
        const vault = new FakeVault({ "a/X.md": "one", "b/X.md": "two" });
        vault.beforeWrite = () => vault.contents.set("b/X.md", "two, edited");
        const { removed, kept } = await merge(vault, "a/X.md", "b/X.md");
        assert.deepEqual([removed.length, kept.length], [0, 1]);
        assert.equal(vault.text("b/X.md"), "two, edited");
    });

    it("does not trash anything while links still need it", async () => {
        const vault = new FakeVault({ "a/New.md": "", "b/Old.md": "two", "l.md": "[[Old]]" });
        vault.beforeWrite = (path) => { if (path === "l.md") throw new Error("read-only"); };
        const logged = [console.error, console.warn];
        console.error = console.warn = () => {};
        const { kept } = await merge(vault, "a/New.md", "b/Old.md").finally(() => { [console.error, console.warn] = logged; });
        assert.equal(kept.length, 1);
        assert.deepEqual(vault.trashed, []);
    });
});
