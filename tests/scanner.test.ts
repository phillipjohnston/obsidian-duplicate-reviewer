import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildExclusionMap, filterExcludedCandidates, findTitleDuplicates, groupDuplicates, parseExclusionTargets, refineWithContent, shouldSkipPath } from "src/scanner";
import { makeFile, makeScanApp } from "./fake-app";

async function groupPaths(paths: string[], threshold = 0.8): Promise<string[][]> {
    const files = paths.map((p) => makeFile(p));
    return groupDuplicates(await findTitleDuplicates(files, threshold)).map((g) => g.files.map((f) => f.path));
}

describe("title scan and grouping", () => {
    it("groups notes with the same normalized title", async () => {
        assert.deepEqual(
            await groupPaths(["a/Loop Unrolling.md", "b/loop unrolling.md", "c/Something Else.md"]),
            [["a/Loop Unrolling.md", "b/loop unrolling.md"]]
        );
    });

    it("applies the threshold inclusively", async () => {
        const paths = ["a/one two three four.md", "b/one two three four five.md"];
        assert.equal((await groupPaths(paths, 0.8)).length, 1);
        assert.equal((await groupPaths(paths, 0.85)).length, 0);
    });

    it("lists larger groups first", async () => {
        const groups = await groupPaths(["a/X.md", "b/X.md", "a/Y.md", "b/Y.md", "c/Y.md"]);
        assert.deepEqual(groups.map((g) => g.length), [3, 2]);
    });

    it("stops when aborted", async () => {
        const controller = new AbortController();
        controller.abort();
        const files = [makeFile("a/X.md"), makeFile("b/X.md")];
        assert.deepEqual(await findTitleDuplicates(files, 0.8, controller.signal), []);
    });

    it("finds exactly the pairs a brute-force comparison finds", async () => {
        const words = ["ant", "bee", "cat", "dog", "eel", "fox", "gnu"];
        let seed = 7;
        const random = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
        const files = Array.from({ length: 300 }, (_, i) =>
            makeFile(`${i}/${Array.from({ length: 1 + random(6) }, () => words[random(words.length)]).join(" ")}.md`));
        for (const threshold of [0.5, 0.65, 0.8, 1]) {
            const expected = new Set<string>();
            files.forEach((a, i) => files.slice(i + 1).forEach((b) => {
                const x = new Set(a.basename.split(" "));
                const y = new Set(b.basename.split(" "));
                const shared = [...x].filter((w) => y.has(w)).length;
                if (shared / (x.size + y.size - shared) >= threshold) expected.add(`${a.path}|${b.path}`);
            }));
            const found = await findTitleDuplicates(files, threshold);
            assert.deepEqual(new Set(found.map((c) => `${c.file1.path}|${c.file2.path}`)), expected);
            assert.equal(found.length, expected.size);
        }
    });
});

describe("content refinement", () => {
    it("reads each note once, however many pairs it is in", async () => {
        const files = Array.from({ length: 10 }, (_, i) => makeFile(`${i}/X.md`));
        const { app, reads } = makeScanApp(files, {
            contents: Object.fromEntries(files.map((f) => [f.path, "text"])),
        });
        const pairs = await findTitleDuplicates(files, 0.8);
        assert.equal(pairs.length, 45);
        await refineWithContent(app, pairs, 0.6, 1000);
        assert.equal(reads.length, 10);
    });

    it("scores pairs and survives unreadable files", async () => {
        const files = [makeFile("a/X.md"), makeFile("b/X.md"), makeFile("c/X.md")];
        const { app } = makeScanApp(files, { contents: { "a/X.md": "one two", "b/X.md": "one two" } });
        const refined = await refineWithContent(app, await findTitleDuplicates(files, 0.8), 0.6, 1000);
        assert.equal(refined.length, 3);
        assert.equal(refined[0].contentSimilarity, 1);
        assert.equal(refined[1].contentSimilarity, undefined);
    });
});

describe("frontmatter exclusions", () => {
    it("extracts targets from strings, lists and unquoted links", () => {
        assert.deepEqual(parseExclusionTargets("[[Foo|alias]]"), ["Foo"]);
        assert.deepEqual(parseExclusionTargets(["[[Foo]]", "Bar"]), ["Foo", "Bar"]);
        assert.deepEqual(parseExclusionTargets([["Foo"]]), ["Foo"]);
        assert.deepEqual(parseExclusionTargets("[[Foo#Heading|alias]]"), ["Foo"]);
        assert.deepEqual(parseExclusionTargets(null), []);
    });

    it("drops the pair whichever note declares it", async () => {
        const files = [makeFile("a/one two three four.md"), makeFile("b/one two three four five.md")];
        const { app } = makeScanApp(files, {
            frontmatter: { "b/one two three four five.md": { "duplicate-exclusion": "[[One two three four]]" } },
        });
        const pairs = await findTitleDuplicates(files, 0.8);
        assert.equal(pairs.length, 1);
        assert.deepEqual(filterExcludedCandidates(pairs, buildExclusionMap(app, files)), []);
    });
});

describe("exclusions between notes of the same name", () => {
    const files = [makeFile("a/Foo.md"), makeFile("b/Foo.md"), makeFile("c/Foo.md")];
    const pairsLeft = async (path: string, link: string) => {
        const { app } = makeScanApp(files, { frontmatter: { [path]: { "duplicate-exclusion": link } } });
        const left = filterExcludedCandidates(await findTitleDuplicates(files, 0.8), buildExclusionMap(app, files));
        return left.map((c) => `${c.file1.path} ${c.file2.path}`);
    };

    it("does not resolve a bare name to the declaring note itself", async () => {
        assert.deepEqual(await pairsLeft("a/Foo.md", "[[Foo]]"), ["b/Foo.md c/Foo.md"]);
    });

    it("excludes only the linked note when given a path", async () => {
        assert.deepEqual(await pairsLeft("a/Foo.md", "[[b/Foo]]"), ["a/Foo.md c/Foo.md", "b/Foo.md c/Foo.md"]);
    });
});

describe("shouldSkipPath", () => {
    it("skips ignored and hidden folders", () => {
        assert.equal(shouldSkipPath("998 Readwise/Articles/X.md", ["998 Readwise"]), true);
        assert.equal(shouldSkipPath("a/.hidden/X.md", []), true);
        assert.equal(shouldSkipPath("a/X.md", ["998 Readwise"]), false);
    });

    it("matches whole folder names, not parts of them", () => {
        assert.equal(shouldSkipPath("git/A .gitmessage template.md", [".git"]), false);
        assert.equal(shouldSkipPath("Meta/tools-old/X.md", ["Meta/tools"]), false);
        assert.equal(shouldSkipPath("Meta/tools/sub/X.md", ["Meta/tools/"]), true);
    });
});
