import { App, TFile } from "obsidian";

/** A TFile as the vault would hand it out. */
export function makeFile(path: string, mtime = 1): TFile {
    const file = new (TFile as unknown as new () => TFile)();
    file.path = path;
    file.name = path.slice(path.lastIndexOf("/") + 1);
    const dot = file.name.lastIndexOf(".");
    file.basename = file.name.slice(0, dot);
    file.extension = file.name.slice(dot + 1);
    file.stat = { ctime: mtime, mtime, size: 0 };
    return file;
}

/** Just enough of an App to scan: a file list, contents and frontmatter. */
export function makeScanApp(
    files: TFile[],
    options: { contents?: Record<string, string>; frontmatter?: Record<string, Record<string, unknown>> } = {}
) {
    const reads: string[] = [];
    const byPath = new Map(files.map((f) => [f.path, f]));
    const app = {
        vault: {
            getMarkdownFiles: () => files,
            getFileByPath: (path: string) => byPath.get(path) ?? null,
            cachedRead: (file: TFile) => {
                reads.push(file.path);
                const content = options.contents?.[file.path];
                return content === undefined
                    ? Promise.reject(new Error(`cannot read ${file.path}`))
                    : Promise.resolve(content);
            },
        },
        metadataCache: {
            getFileCache: (file: TFile) => ({ frontmatter: options.frontmatter?.[file.path] }),
            getFirstLinkpathDest: (link: string) =>
                files.find((f) => f.path === link || f.path === `${link}.md` || f.path.endsWith(`/${link}.md`)) ?? null,
        },
    };
    return { app: app as unknown as App, reads };
}
