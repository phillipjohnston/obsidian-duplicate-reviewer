import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contentSimilarity, normalizeTitle, titleSimilarity } from "src/similarity";

describe("normalizeTitle", () => {
    it("strips index prefixes, punctuation, case and extra spaces", () => {
        assert.equal(normalizeTitle("[EAD0043] Weekly Plan  Template"), "weekly plan template");
        assert.equal(normalizeTitle("EAD0105 - Plan"), "plan");
        assert.equal(normalizeTitle("250.25 Code Review: Notes.md"), "code review notes");
    });

    it("strips Johnny Decimal IDs of any depth", () => {
        assert.equal(normalizeTitle("221.24.85 Memory Testing"), "memory testing");
        assert.equal(normalizeTitle("250.25.30.20 Safety Standards"), "safety standards");
    });

    it("keeps a title that is only an index", () => {
        assert.equal(normalizeTitle("TLWS68"), "tlws68");
        assert.notEqual(normalizeTitle("399.2024"), normalizeTitle("299.2024"));
        assert.equal(normalizeTitle("[EAD0043]"), "ead0043");
    });

    it("tells C, C++ and C# apart", () => {
        assert.equal(normalizeTitle("Virtual Interfaces in C++"), "virtual interfaces in c++");
        assert.equal(normalizeTitle("Virtual Interfaces in C#"), "virtual interfaces in c#");
        assert.equal(normalizeTitle("Issue #12: A + B"), "issue 12 a b");
    });

    it("folds accents, in either Unicode form", () => {
        assert.equal(normalizeTitle("Caf\u00e9 Phở"), "cafe pho");
        assert.equal(normalizeTitle("Cafe\u0301 Phở"), "cafe pho");
    });

    it("treats other scripts as a gloss of a Latin title, but not as nothing", () => {
        assert.equal(normalizeTitle("Mapo Tofu (麻婆豆腐)"), "mapo tofu");
        assert.equal(normalizeTitle("麻婆豆腐"), "麻婆豆腐");
        assert.equal(normalizeTitle("Привет 2"), "привет 2");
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

    it("handles --- inside frontmatter values and as a rule in the text", () => {
        assert.equal(contentSimilarity("---\ntitle: a --- b\n---\nalpha", "alpha"), 1);
        assert.equal(contentSimilarity("--- alpha --- beta", "alpha beta"), 1);
    });

    it("compares text in any script", () => {
        assert.equal(contentSimilarity("привет мир", "привет мир"), 1);
    });

    it("only looks at the first maxChars characters", () => {
        assert.equal(contentSimilarity("alpha beta", "alpha gamma", 5), 1);
    });

    it("scores an empty note as unlike everything", () => {
        assert.equal(contentSimilarity("", ""), 0);
    });
});
