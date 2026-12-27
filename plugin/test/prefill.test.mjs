// A prefilled query is replaced by the first typing, also when the platform drops the selection
// after focus (Obsidian 1.16 on Android left the caret at the end, so typing was appended).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';

const built = await esbuild.build({ entryPoints: ['src/ui/prefill.ts'], bundle: true, format: 'esm', write: false, absWorkingDir: new URL('..', import.meta.url).pathname });
const { replaceOnType, SETTLE_MS } = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));

/** An input with a value and a selection; `ownerDocument` receives `selectionchange`. */
function setup(value) {
	const el = new EventTarget();
	let clock = 0;
	Object.assign(el, {
		value,
		selectionStart: value.length,
		selectionEnd: value.length,
		ownerDocument: new EventTarget(),
		select() {
			el.selectionStart = 0;
			el.selectionEnd = el.value.length;
		},
	});
	const fire = (type, props = {}) => el.dispatchEvent(Object.assign(new Event(type), props));
	const caret = (at) => {
		el.selectionStart = el.selectionEnd = at;
		el.ownerDocument.dispatchEvent(new Event('selectionchange'));
	};
	/** Types like a browser: replaces the current selection; soft keyboards report key "Unidentified". */
	const type = (text, { key = 'Unidentified', keydown = true } = {}) => {
		if (keydown) fire('keydown', { key });
		fire('beforeinput');
		el.value = el.value.slice(0, el.selectionStart) + text + el.value.slice(el.selectionEnd);
		el.selectionStart = el.selectionEnd = el.value.length;
		fire('input');
	};
	el.select();
	const stop = replaceOnType(el, () => clock);
	return { el, fire, caret, type, stop, wait: (ms) => (clock += ms) };
}

test('typing over the selected prefill is left to the browser', () => {
	const { el, type } = setup('double bubble');
	type('x');
	assert.equal(el.value, 'x');
	type('y');
	assert.equal(el.value, 'xy');
});

test('a selection dropped while the modal opens is restored', () => {
	const { el, caret } = setup('double bubble');
	caret(13);
	assert.deepEqual([el.selectionStart, el.selectionEnd], [0, 13]);
});

test('a selection lost later still gets replaced by the first typing, once', () => {
	const { el, caret, type, wait } = setup('double bubble');
	wait(SETTLE_MS + 1);
	caret(13);
	type('x');
	assert.equal(el.value, 'x');
	type('y');
	assert.equal(el.value, 'xy');
});

test('the lost selection is back before a composition inserts (no value rewrite under the keyboard)', () => {
	for (const type of ['keydown', 'compositionstart']) {
		const { el, fire, caret, wait } = setup('double bubble');
		wait(SETTLE_MS + 1);
		caret(13);
		fire(type, { key: 'Unidentified' });
		assert.deepEqual([el.selectionStart, el.selectionEnd], [0, 13], type);
	}
});

test('text appended although it was selected again is still cut to what was typed', () => {
	const { el, fire, caret, wait } = setup('double bubble');
	wait(SETTLE_MS + 1);
	caret(13);
	fire('keydown', { key: 'Unidentified' });
	fire('beforeinput');
	el.value = 'double bubblex';
	fire('input');
	assert.equal(el.value, 'x');
});

test('the input handler registered after the guard sees the replaced value', () => {
	const { el, caret, type, wait } = setup('double bubble');
	const seen = [];
	el.addEventListener('input', () => seen.push(el.value));
	wait(SETTLE_MS + 1);
	caret(13);
	type('x');
	assert.deepEqual(seen, ['x']);
});

test('a soft keyboard that selects the word it composes does not hide the lost selection', () => {
	const { el, fire, caret, wait } = setup('pandas');
	wait(SETTLE_MS + 1);
	caret(6);
	fire('keydown', { key: 'Unidentified' });
	el.select(); // the composition range is the whole one-word query
	fire('beforeinput');
	el.value = 'pandasx';
	fire('input');
	assert.equal(el.value, 'x');
});

test('replacing with text that starts with the old query keeps all of it', () => {
	const { el, type } = setup('double bubble');
	type('double bubble tea', { keydown: false });
	assert.equal(el.value, 'double bubble tea');
});

test('a tap in the field or a cursor key means editing: typing appends', () => {
	for (const act of [(s) => s.fire('pointerdown'), (s) => s.fire('keydown', { key: 'End' }), (s) => s.fire('keydown', { key: 'ArrowRight' })]) {
		const s = setup('double bubble');
		act(s);
		s.caret(13);
		assert.equal(s.el.selectionStart, 13, 'the caret stays where the user put it');
		s.type('x');
		assert.equal(s.el.value, 'double bubblex');
	}
});

test('a caret moved inside the text later means editing', () => {
	const { el, caret, type, wait } = setup('double bubble');
	wait(SETTLE_MS + 1);
	caret(6);
	caret(13);
	type('x');
	assert.equal(el.value, 'double bubblex');
});

test('stopped (modal closed) or with an empty query it does nothing', () => {
	const a = setup('double bubble');
	a.stop();
	a.caret(13);
	a.type('x');
	assert.equal(a.el.value, 'double bubblex');
	const b = setup('');
	b.type('x');
	assert.equal(b.el.value, 'x');
});
