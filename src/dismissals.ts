/**
 * Groups of notes that were reviewed and found not to be duplicates.
 * Persisted in data.json as arrays of sorted paths.
 */
export class Dismissals {
    private groups: Set<string>[] = [];
    private groupsByPath = new Map<string, Set<Set<string>>>();

    constructor(saved: unknown = []) {
        if (!Array.isArray(saved)) return;
        for (const paths of saved) {
            if (Array.isArray(paths)) this.insert(paths);
        }
    }

    get count(): number {
        return this.groups.length;
    }

    add(paths: string[]): void {
        if (!this.covers(paths)) this.insert(paths);
    }

    /**
     * True if these notes were all dismissed together. Being part of a larger
     * dismissed group counts, so a group stays dismissed when one of its notes
     * is deleted. A note that was not there before brings the group back.
     */
    covers(paths: string[]): boolean {
        if (paths.length === 0) return false;
        for (const group of this.groupsByPath.get(paths[0]) ?? []) {
            if (paths.every((path) => group.has(path))) return true;
        }
        return false;
    }

    /** Follow a renamed note. Returns whether anything changed. */
    rename(oldPath: string, newPath: string): boolean {
        const groups = this.groupsByPath.get(oldPath);
        if (!groups) return false;
        this.groupsByPath.delete(oldPath);
        for (const group of groups) {
            group.delete(oldPath);
            group.add(newPath);
            this.indexPath(newPath, group);
        }
        return true;
    }

    clear(): void {
        this.groups = [];
        this.groupsByPath.clear();
    }

    toJSON(): string[][] {
        return this.groups.map((group) => [...group].sort());
    }

    private insert(paths: string[]): void {
        const group = new Set(paths);
        this.groups.push(group);
        for (const path of group) this.indexPath(path, group);
    }

    private indexPath(path: string, group: Set<string>): void {
        const groups = this.groupsByPath.get(path);
        if (groups) groups.add(group);
        else this.groupsByPath.set(path, new Set([group]));
    }
}
