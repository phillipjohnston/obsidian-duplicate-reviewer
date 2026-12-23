import { App, Modal, TFile } from "obsidian";

/** Most notes to list; a group can have hundreds. */
const MAX_LISTED = 100;

/** Asks before merging: shows which note is kept and which ones go to the trash. */
export class MergeConfirmModal extends Modal {
    constructor(app: App, private files: TFile[], private onConfirm: () => void) {
        super(app);
    }

    onOpen(): void {
        const { contentEl, files } = this;
        const [target, ...sources] = files;
        const count = `${sources.length} other ${sources.length === 1 ? "note" : "notes"}`;

        contentEl.createEl("h2", { text: `Merge ${files.length} notes?` });
        contentEl.createEl("p", { text: "This note is kept, with the text of the others added at the end:" });
        contentEl.createEl("p", { cls: "duplicate-review-merge-target", text: target.path });
        contentEl.createEl("p", { text: `Links to the ${count} will point to it, and these move to the trash:` });

        const list = contentEl.createEl("ul", { cls: "duplicate-review-merge-sources" });
        for (const file of sources.slice(0, MAX_LISTED)) list.createEl("li", { text: file.path });
        if (sources.length > MAX_LISTED) list.createEl("li", { text: `…and ${sources.length - MAX_LISTED} more` });

        const buttons = contentEl.createDiv("modal-button-container");
        buttons
            .createEl("button", { cls: "mod-warning", text: `Merge ${files.length} notes` })
            .addEventListener("click", () => {
                this.close();
                this.onConfirm();
            });
        buttons
            .createEl("button", { cls: "mod-cancel", text: "Cancel" })
            .addEventListener("click", () => this.close());
    }

    onClose(): void {
        this.contentEl.empty();
    }
}
