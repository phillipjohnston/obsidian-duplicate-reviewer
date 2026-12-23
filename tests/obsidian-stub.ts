// Runtime stand-ins for the parts of the Obsidian API that the tested modules
// use. Type checking still runs against the real obsidian.d.ts.
import yaml from "js-yaml";

export class TAbstractFile {
    path = "";
    name = "";
}

export class TFile extends TAbstractFile {
    basename = "";
    extension = "";
    stat = { ctime: 0, mtime: 0, size: 0 };
}

export class TFolder extends TAbstractFile {
    children: TAbstractFile[] = [];
}

export class Notice {
    /** Set by a test that wants to see the notices. */
    static log: string[] = [];
    constructor(message: string) {
        Notice.log.push(message);
    }
    setMessage(): void {}
    hide(): void {}
}

export function getLinkpath(linktext: string): string {
    const hash = linktext.indexOf("#");
    return hash === -1 ? linktext : linktext.slice(0, hash);
}

/** Same rules as Obsidian 1.15.1: opening fence on line 1, closing fence starting a later line. */
export function getFrontMatterInfo(content: string) {
    const match = /^---\r?\n([\s\S]*?)(?<=\n)---(?:\r?\n|$)/.exec(content);
    if (!match) return { exists: false, frontmatter: "", from: 0, to: 0, contentStart: 0 };
    const from = content.indexOf("\n") + 1;
    return {
        exists: true,
        frontmatter: match[1],
        from,
        to: from + match[1].length,
        contentStart: match[0].length,
    };
}

export function parseYaml(text: string): unknown {
    return yaml.load(text);
}

export function stringifyYaml(value: unknown): string {
    return yaml.dump(value);
}

export class Plugin {
    /** Stands in for data.json, serialized as Obsidian would. */
    stored: string | null | undefined = null;
    commands = new Map<string, () => unknown>();
    constructor(public app: unknown, public manifest: unknown) {}
    async loadData(): Promise<unknown> {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return this.stored ? JSON.parse(this.stored) : this.stored;
    }
    async saveData(data: unknown): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 1));
        this.stored = JSON.stringify(data);
    }
    addCommand(command: { id: string; callback: () => unknown }): void {
        this.commands.set(command.id, command.callback);
    }
    addSettingTab(): void {}
    registerEvent(): void {}
    registerView(type: string, create: (leaf: unknown) => unknown): void {
        (this.app as { views: Map<string, unknown> }).views.set(type, create);
    }
}

/** A DOM element reduced to what the review pane needs. */
export class FakeElement {
    children: FakeElement[] = [];
    listeners = new Map<string, (event: unknown) => void>();
    style: Record<string, string> = {};
    innerHTML = "";
    text = "";
    constructor(public cls = "") {}
    get childNodes(): FakeElement[] {
        return [new FakeElement()];
    }
    createDiv(options: string | { cls?: string; text?: string } = {}): FakeElement {
        return this.createEl("div", typeof options === "string" ? { cls: options } : options);
    }
    createEl(_tag: string, options: { cls?: string; text?: string } = {}): FakeElement {
        const child = new FakeElement(options.cls);
        child.text = options.text ?? "";
        this.children.push(child);
        return child;
    }
    empty(): void {
        this.children = [];
    }
    setText(text: string): void {
        this.text = text;
    }
    setAttribute(): void {}
    addEventListener(name: string, listener: (event: unknown) => void): void {
        this.listeners.set(name, listener);
    }
    onClickEvent(listener: (event: unknown) => void): void {
        this.addEventListener("click", listener);
    }
    /** All elements with this class, in document order. */
    all(cls: string): FakeElement[] {
        return this.children.flatMap((c) => [...(c.cls.split(" ").includes(cls) ? [c] : []), ...c.all(cls)]);
    }
    querySelector(selector: string): FakeElement | null {
        return this.all(selector.slice(1))[0] ?? null;
    }
    click(): void {
        this.listeners.get("click")?.({ stopPropagation() {}, preventDefault() {} });
    }
}

export class ItemView {
    contentEl = new FakeElement();
    app: unknown;
    constructor(leaf: { app: unknown }) {
        this.app = leaf.app;
    }
    get containerEl(): { children: FakeElement[] } {
        return { children: [new FakeElement(), this.contentEl] };
    }
    registerEvent(): void {}
}

export class Modal {
    /** The one opened last, or null once it is closed. */
    static current: Modal | null = null;
    contentEl = new FakeElement();
    constructor(public app: unknown) {}
    onOpen(): void {}
    onClose(): void {}
    open(): void {
        Modal.current = this;
        this.onOpen();
    }
    close(): void {
        Modal.current = null;
        this.onClose();
    }
}

export class TextFileView {}
export class PluginSettingTab {}
export class FuzzySuggestModal {}
export class Setting {}
export class Menu {}
