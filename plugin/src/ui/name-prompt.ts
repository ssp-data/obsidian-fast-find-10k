// Small "New note" prompt: asks for a name when the mobile `+ new` pill is tapped with an empty
// search box. Calls `onSubmit` with the trimmed name; cancelling (Esc, ✕, tap outside) does nothing.

import { type App, Modal } from 'obsidian';

export class NamePromptModal extends Modal {
	constructor(
		app: App,
		private readonly onSubmit: (name: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText('New note');
		const input = this.contentEl.createEl('input', {
			cls: 'ff10k-name-input',
			type: 'text',
			attr: { placeholder: 'Note name', spellcheck: 'false', enterkeyhint: 'done' },
		});
		const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
		const ok = row.createEl('button', { cls: 'mod-cta', text: 'Create' });
		const submit = () => {
			const name = input.value.trim();
			if (!name) return;
			this.close();
			this.onSubmit(name);
		};
		ok.addEventListener('click', submit);
		input.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && !e.isComposing) {
				e.preventDefault();
				submit();
			}
		});
		window.setTimeout(() => input.focus(), 0);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
