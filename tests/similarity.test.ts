import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contentSimilarity, normalizeTitle, titleSimilarity } from "src/similarity";

describe("normalizeTitle", () => {
    it("strips index prefixes, punctuation, case and extra spaces", () => {
        assert.equal(normalizeTitle("[EAD0043] Weekly Plan  Template"), "weekly plan template");
        assert.equal(normalizeTitle("EAD0105 - Plan"), "plan");
        assert.equal(normalizeTitle("250.25 Code Review: Notes.md"), "code review notes");
    });
});

describe("titleSimilarity", () => {
    it("is the Jaccard index of the title words", () => {
        assert.equal(titleSimilarity("one two", "Two One"), 1);
        assert.equal(titleSimilarity("one two", "one three"), 1 / 3);
        assert.equal(titleSimilarity("one", "two"), 0);
    });
});

describe("contentSimilarity", () => {
    it("ignores frontmatter", () => {
        assert.equal(contentSimilarity("---\ntags: x\n---\nalpha beta", "alpha beta"), 1);
    });

    it("only looks at the first maxChars characters", () => {
        assert.equal(contentSimilarity("alpha beta", "alpha gamma", 5), 1);
    });

    it("scores an empty note as unlike everything", () => {
        assert.equal(contentSimilarity("", ""), 0);
    });
});
