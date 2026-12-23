import { jaccard } from "./jaccard";

/** The distinct words in the first maxChars characters after the frontmatter. */
export function contentWords(content: string, maxChars: number): Set<string> {
    const body = extractBody(content).substring(0, maxChars);
    return new Set(body.toLowerCase().match(/[\p{L}\p{M}\p{N}_]+/gu) ?? []);
}

/**
 * Calculate similarity between two content strings.
 * Uses Jaccard similarity on word sets from the first maxChars characters.
 */
export function contentSimilarity(
    content1: string,
    content2: string,
    maxChars: number = 1000
): number {
    return jaccard(contentWords(content1, maxChars), contentWords(content2, maxChars));
}

/**
 * Extract the body content after YAML frontmatter.
 */
function extractBody(content: string): string {
    return content.replace(/^---\r?\n(?:[\s\S]*?\n)?---[ \t]*(?:\r?\n|$)/, "").trim();
}
