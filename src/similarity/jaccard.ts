/** Jaccard index of two word sets, or 0 if either is empty. */
export function jaccard(a: Set<string>, b: Set<string>): number {
    if (a.size === 0 || b.size === 0) return 0;
    let shared = 0;
    for (const word of a) {
        if (b.has(word)) shared++;
    }
    return shared / (a.size + b.size - shared);
}
