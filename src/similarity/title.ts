import { jaccard } from "./jaccard";

/** Index prefixes such as "EAD0001", "[EAD0043]", "250.25" or "221.24.85". */
const INDEX_PREFIX = /^(?:\[?[A-Z]{2,4}\d+\]?\s*)?(?:\d+(?:\.\d+)+\s*)?/;

/**
 * Normalize a title for comparison.
 * Removes common prefixes, punctuation, and converts to lowercase.
 */
export function normalizeTitle(title: string): string {
    const name = title.replace(/\.md$/i, "");
    // A title that is only an index ("TLWS68", "399.2024") is compared as it is
    return cleanWords(name.replace(INDEX_PREFIX, "")) || cleanWords(name);
}

/** Lowercase, drop accents and punctuation, and collapse whitespace. */
function cleanWords(text: string): string {
    const words = text
        .normalize("NFKD")
        .toLowerCase()
        // Keep the + and # that tell "C++" and "C#" from "C"
        .replace(/(?<![\p{L}\p{N}+#])[+#]+|[+#]+(?=[\p{L}\p{N}])|[^\p{L}\p{N}_\s+#]/gu, "");
    // Next to a Latin title, other scripts are usually a translation of it:
    // "Mapo Tofu (麻婆豆腐)" should match "Mapo Tofu"
    const latin = /\p{Script=Latin}/u.test(words)
        ? words.replace(/(?!\p{Script=Latin})\p{L}/gu, "")
        : words;
    return latin.split(/\s+/).filter(Boolean).join(" ");
}

/** The distinct words of a normalized title. */
export function titleWords(title: string): Set<string> {
    return new Set(normalizeTitle(title).split(" ").filter(Boolean));
}

/**
 * Calculate similarity between two titles using Jaccard similarity on words.
 * Returns a value between 0 and 1.
 */
export function titleSimilarity(title1: string, title2: string): number {
    return jaccard(titleWords(title1), titleWords(title2));
}
