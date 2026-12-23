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
    static messages: string[] = [];
    constructor(message: string) {
        Notice.messages.push(message);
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
