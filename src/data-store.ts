import { Notice, Plugin } from "obsidian";

export type PluginData = Record<string, unknown>;

/**
 * All access to data.json, which holds the settings, the dismissals and the
 * scan cache side by side.
 *
 * Every change is a read-modify-write of the whole file, so changes run one at
 * a time: two that overlapped would both start from the old file, and the
 * second to finish would undo the first.
 */
export class DataStore {
    private queue: Promise<void> = Promise.resolve();
    private readable = true;

    constructor(private plugin: Pick<Plugin, "loadData" | "saveData">) {}

    async load(): Promise<PluginData> {
        const data = await this.read();
        if (data) return data;
        // Nothing may be written from here on: the settings and dismissals in
        // memory are defaults, and saving them would replace the real ones
        this.readable = false;
        new Notice(
            "Duplicate Reviewer: data.json could not be read. Using default settings; changes will not be saved.",
            0
        );
        return {};
    }

    /** Apply a change to the stored data, after all earlier changes. */
    update(change: (data: PluginData) => void): Promise<void> {
        this.queue = this.queue.then(() => this.apply(change));
        return this.queue;
    }

    private async apply(change: (data: PluginData) => void): Promise<void> {
        if (!this.readable) return;
        try {
            const data = await this.read();
            if (!data) throw new Error("data.json could not be read");
            change(data);
            await this.plugin.saveData(data);
        } catch (error) {
            console.error("Duplicate Reviewer: could not save", error);
            new Notice("Duplicate Reviewer: a change could not be saved. See the console for details.");
        }
    }

    /**
     * The stored data: empty if there is no file yet, null if there is one that
     * cannot be read or parsed. Obsidian reports these as null and undefined.
     */
    private async read(): Promise<PluginData | null> {
        const data = (await this.plugin.loadData()) as PluginData | null | undefined;
        return data === undefined ? null : data ?? {};
    }
}
