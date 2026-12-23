import { jaccard } from "./jaccard";

/**
 * Normalize a title for comparison.
 * Removes common prefixes, punctuation, and converts to lowercase.
 */
export function normalizeTitle(title: string): string {
    let normalized = title;

    // Remove file extension
    normalized = normalized.replace(/\.md$/i, "");

    // Remove common index prefixes like "EAD0001" or "250.25"
    normalized = normalized.replace(/^\[?[A-Z]{2,4}\d+\]?\s*/, "");
    normalized = normalized.replace(/^\d+\.\d+\s*/, "");

    // Convert to lowercase and remove punctuation
    normalized = normalized.toLowerCase();
    normalized = normalized.replace(/[^\w\s]/g, "");

    // Normalize whitespace
    normalized = normalized.split(/\s+/).filter(Boolean).join(" ");

    return normalized;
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
