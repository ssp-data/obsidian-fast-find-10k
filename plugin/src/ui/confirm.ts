// Yes/no prompt used by the settings tab (OCR on a phone, Re-run OCR). Closing it any other way
// (Esc, tap outside) counts as no; `onCancel` lets the caller put a toggle back.

import { type App, Modal } from 'obsidian';

export class ConfirmModal extends Modal {
	private answered = false;

	constructor(
		app: App,
		private readonly title: string,
		private readonly message: string,
		private readonly confirmLabel: string,
		private readonly onConfirm: () => void,
		private readonly onCancel: () => void = () => {},
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText(this.title);
		this.contentEl.createEl('p', { text: this.message });
		const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
		const ok = row.createEl('button', { cls: 'mod-warning', text: this.confirmLabel });
		const no = row.createEl('button', { text: 'Cancel' });
		ok.addEventListener('click', () => {
			this.answered = true;
			this.close();
			this.onConfirm();
		});
		no.addEventListener('click', () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.answered) this.onCancel();
	}
}
