// Typing replaces a prefilled query ("Search (resume last)", editor selection) on every platform.
//
// `select()` alone does that on desktop and did on phones until Obsidian 1.16: on Android the
// selection is gone once the keyboard is up and the caret sits at the end, so typing was appended.

/** How long after opening a lost selection counts as the platform's doing and is restored. */
export const SETTLE_MS = 1500;

/** Keys that place the caret: the user wants to edit the query, not replace it. */
const CURSOR_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

type PrefillInput = Pick<HTMLInputElement, 'value' | 'selectionStart' | 'selectionEnd' | 'select' | 'ownerDocument' | 'addEventListener'>;

/** Call with the prefilled text selected, before other `input` listeners are added (they then see
 * the replaced value). Until the first edit, tap or cursor key: a selection lost while opening is
 * restored, and one lost later is restored right before the first text goes in. Text that is
 * appended all the same replaces the query. Returns a stop function. */
export function replaceOnType(input: PrefillInput, now: () => number = () => performance.now()): () => void {
	const prefill = input.value;
	const controller = new AbortController();
	const stop = () => controller.abort();
	if (!prefill) return stop;
	const { signal } = controller;
	const openedAt = now();
	const allSelected = () => input.selectionStart === 0 && input.selectionEnd === input.value.length;
	/** Whether the query was selected when the current edit began. Taken at `keydown`: by
	 * `beforeinput` a soft keyboard may have selected the word it is composing. */
	let selectedAtEdit: boolean | null = null;
	/** Selects again before the text goes in, so the browser replaces it itself: rewriting the
	 * value while a soft keyboard composes ends its composition. */
	const reselect = () => {
		if (input.value === prefill && input.selectionStart === input.selectionEnd) input.select();
	};

	input.addEventListener('pointerdown', stop, { signal });
	input.addEventListener('keydown', (e) => {
		if (CURSOR_KEYS.has(e.key)) stop();
		else {
			selectedAtEdit = allSelected();
			reselect();
		}
	}, { signal });
	for (const type of ['compositionstart', 'beforeinput']) {
		input.addEventListener(type, () => {
			selectedAtEdit ??= allSelected();
			reselect();
		}, { signal });
	}
	input.addEventListener('input', () => {
		stop();
		const { value } = input;
		if (selectedAtEdit === false && value.length > prefill.length && value.startsWith(prefill)) input.value = value.slice(prefill.length);
	}, { signal });
	// on the document: older web views do not fire it on the input itself
	input.ownerDocument.addEventListener('selectionchange', () => {
		if (input.value !== prefill || input.selectionStart !== input.selectionEnd) return;
		if (now() - openedAt <= SETTLE_MS) input.select();
		else if (input.selectionStart !== prefill.length) stop();
	}, { signal });
	return stop;
}
