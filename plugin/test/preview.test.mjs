// Pure helpers of the preview pane and the similar panel (no Obsidian runtime).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';

const obsidianStub = {
	name: 'obsidian-stub',
	setup(build) {
		build.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'stub' }));
		build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
			contents: 'export class Modal {} export class Notice {} export class MarkdownView {} export class TFile {} export class Scope {} export const Platform = {};',
			loader: 'js',
		}));
	},
};

async function load(entry) {
	const built = await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, plugins: [obsidianStub], absWorkingDir: new URL('..', import.meta.url).pathname });
	return import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
}

const { Preview, classifyLines, segmentLine, queryTerms, imageEmbed, richBlocks, excalidrawExports, visibleLines, embeddedIn, createSettle, MAX_LINE_CHARS, MAX_LINE_STYLES } = await load('src/ui/preview.ts');

test('matches only: each match line with one line of context, bounds respected', () => {
	assert.deepEqual(visibleLines([2, 7], 10), [false, true, true, true, false, false, true, true, true, false]);
	assert.deepEqual(visibleLines([0, 9], 10), [true, true, false, false, false, false, false, false, true, true]);
	assert.deepEqual(visibleLines([], 3), [false, false, false]);
	assert.deepEqual(visibleLines([1], 3, 0), [false, true, false]);
});

test('rich blocks: mermaid fences are found with their bounds, other fences and nested markers are not', () => {
	const lines = ['# T', '```mermaid', 'graph TD;', 'A-->B;', '```', 'text', '```js', 'x', '```', '~~~ mermaid', 'pie', '~~~', '```mermaid', 'unterminated'];
	assert.deepEqual(richBlocks(lines), [
		{ start: 1, end: 4, lang: 'mermaid' },
		{ start: 9, end: 11, lang: 'mermaid' },
	]);
	assert.deepEqual(richBlocks(['no fences']), []);
});

test('excalidraw exports: png and svg next to the drawing, nothing for other files', () => {
	assert.deepEqual(excalidrawExports('a/venn.excalidraw'), ['a/venn.excalidraw.png', 'a/venn.excalidraw.svg']);
	assert.deepEqual(excalidrawExports('a/Venn.excalidraw.md'), ['a/Venn.excalidraw.png', 'a/Venn.excalidraw.svg']);
	assert.deepEqual(excalidrawExports('a/note.md'), []);
});

test('image embeds: a whole-line wiki or markdown image yields its target, anything else null', () => {
	assert.equal(imageEmbed('![[pic.png]]'), 'pic.png');
	assert.equal(imageEmbed('  ![[folder/Pic Name.JPG|300]]  '), 'folder/Pic Name.JPG');
	assert.equal(imageEmbed('![alt text](qecdqiiybk.png)'), 'qecdqiiybk.png');
	assert.equal(imageEmbed('![](https://example.com/a/b.webp?x=1 "title")'), 'https://example.com/a/b.webp?x=1');
	assert.equal(imageEmbed('![[note]]'), null);
	assert.equal(imageEmbed('![[doc.pdf]]'), null);
	assert.equal(imageEmbed('see ![[pic.png]] here'), null);
	assert.equal(imageEmbed('[link](pic.png)'), null);
});
const { reasonLabel } = await load('src/ui/similar.ts');

const seg = (text, style = null, mark = false) => ({ text, style, mark });

test('heading lines get h1-h3 kinds with markers stripped; fenced code stays plain', () => {
	const lines = ['# Title', '## Sub', '### Deep', '#### Four', '#tag line', '```js', '# not a heading', '```', '~~~', '## also code', '~~~', 'text'];
	assert.deepEqual(classifyLines(lines), [
		{ kind: 'h1', text: 'Title' },
		{ kind: 'h2', text: 'Sub' },
		{ kind: 'h3', text: 'Deep' },
		{ kind: 'text', text: '#### Four' },
		{ kind: 'text', text: '#tag line' },
		{ kind: 'code', text: '```js' },
		{ kind: 'code', text: '# not a heading' },
		{ kind: 'code', text: '```' },
		{ kind: 'code', text: '~~~' },
		{ kind: 'code', text: '## also code' },
		{ kind: 'code', text: '~~~' },
		{ kind: 'text', text: 'text' },
	]);
});

test('links, tags and query terms split a line into segments', () => {
	const budget = { marks: 200, styles: 2000 };
	assert.deepEqual(segmentLine('See [[Data Engineering]] and #ai for AI data', ['data', 'ai'], budget, false), [
		seg('See '),
		seg('[[', 'link'),
		seg('Data', 'link', true),
		seg(' Engineering]]', 'link'),
		seg(' and '),
		seg('#', 'tag'),
		seg('ai', 'tag', true),
		seg(' for '),
		seg('AI', null, true),
		seg(' '),
		seg('data', null, true),
	]);
	assert.equal(budget.marks, 196);
});

test('matches are case-insensitive, non-overlapping and prefer the longest term', () => {
	assert.deepEqual(segmentLine('datadata', ['data'], { marks: 200, styles: 2000 }, false), [seg('data', null, true), seg('data', null, true)]);
	assert.deepEqual(segmentLine('Database', ['data', 'database', 'base'], { marks: 200, styles: 2000 }, false), [seg('Database', null, true)]);
});

test('terms under 2 chars are ignored and the match budget caps marks', () => {
	assert.deepEqual(segmentLine('a b', ['a'], { marks: 200, styles: 2000 }, false), [seg('a b')]);
	const budget = { marks: 1, styles: 2000 };
	assert.deepEqual(segmentLine('ai ai', ['ai'], budget, false), [seg('ai', null, true), seg(' ai')]);
	assert.equal(budget.marks, 0);
});

test('plain lines (code) get marks but no link or tag tint', () => {
	assert.deepEqual(segmentLine('x = [[a]] #bb', ['bb'], { marks: 200, styles: 2000 }, true), [seg('x = [[a]] #'), seg('bb', null, true)]);
});

test('marks fold diacritics like the engine: cafe marks Café, both ways', () => {
	const b = () => ({ marks: 200, styles: 2000 });
	assert.deepEqual(segmentLine('Vienna Café', ['cafe'], b(), false), [seg('Vienna '), seg('Café', null, true)]);
	assert.deepEqual(segmentLine('## Café Sperl', ['cafe'], b(), false), [seg('## '), seg('Café', null, true), seg(' Sperl')]);
	assert.deepEqual(segmentLine('Ölmühle Müller', ['olmuhle', 'muller'], b(), false), [seg('Ölmühle', null, true), seg(' '), seg('Müller', null, true)]);
	// the query carries the accent, the note does not
	assert.deepEqual(segmentLine('a cafe here', queryTerms('Café'), b(), false), [seg('a '), seg('cafe', null, true), seg(' here')]);
	// decomposed text (e + combining acute) marks the whole original span
	assert.deepEqual(segmentLine('Café x', ['cafe'], b(), false), [seg('Café', null, true), seg(' x')]);
});

test('letters without a decomposition fold like the engine: strasse marks Straße', () => {
	const b = () => ({ marks: 200, styles: 2000 });
	assert.deepEqual(segmentLine('Die Straße', ['strasse'], b(), false), [seg('Die '), seg('Straße', null, true)]);
	assert.deepEqual(segmentLine('Søren in Łódź', ['soren', 'lodz'], b(), false), [seg('Søren', null, true), seg(' in '), seg('Łódź', null, true)]);
	assert.deepEqual(segmentLine('Æbleskiver', ['aeble'], b(), false), [seg('Æble', null, true), seg('skiver')]);
	// a match ending inside an expanded letter (`stras` ends in the first `s` of `ß`) stops before it
	assert.deepEqual(segmentLine('Straße', ['stras'], b(), false), [seg('Stra', null, true), seg('ße')]);
});

test('a line whose lowercase changes length still gets correct marks', () => {
	assert.deepEqual(segmentLine('İstanbul data', ['data'], { marks: 200, styles: 2000 }, false), [seg('İstanbul '), seg('data', null, true)]);
	assert.deepEqual(segmentLine('İstanbul data', ['istanbul'], { marks: 200, styles: 2000 }, false), [seg('İstanbul', null, true), seg(' data')]);
});

test('numeric-only hashes are not tags', () => {
	assert.deepEqual(segmentLine('issue #123 and #x1', [], { marks: 200, styles: 2000 }, false), [seg('issue #123 and '), seg('#x1', 'tag')]);
});

test('a huge line is cut at MAX_LINE_CHARS with a trailing ellipsis', () => {
	const out = segmentLine('a'.repeat(MAX_LINE_CHARS + 500), [], { marks: 200, styles: 2000 }, false);
	assert.deepEqual(out, [seg('a'.repeat(MAX_LINE_CHARS) + '…')]);
});

test('styled ranges are capped per line and by the per-note budget', () => {
	const line = Array.from({ length: 80 }, (_, i) => `#t${i}`).join(' ');
	const budget = { marks: 200, styles: 2000 };
	assert.equal(segmentLine(line, [], budget, false).filter((x) => x.style).length, MAX_LINE_STYLES);
	assert.equal(budget.styles, 2000 - MAX_LINE_STYLES);
	const small = { marks: 200, styles: 3 };
	assert.equal(segmentLine('#a #b #c #d #e', [], small, false).filter((x) => x.style).length, 3);
	assert.equal(small.styles, 0);
});

test('a 500 KB line of 75k tags segments fast and within the caps', () => {
	const tags = Array(75000).fill('#a').join(' ');
	const line = tags + ' ' + 'z'.repeat(500_000 - tags.length - 1);
	const t0 = performance.now();
	const out = segmentLine(line, ['a', 'zz'], { marks: 200, styles: 2000 }, false);
	const ms = performance.now() - t0;
	assert.ok(ms < 50, `took ${ms} ms`);
	assert.ok(out.filter((x) => x.style).length <= MAX_LINE_STYLES);
	assert.ok(out.reduce((n, x) => n + x.text.length, 0) <= MAX_LINE_CHARS + 1);
});

test('100k unclosed [[ segment fast with no links', () => {
	const line = '[['.repeat(100_000);
	const t0 = performance.now();
	const out = segmentLine(line, [], { marks: 200, styles: 2000 }, false);
	const ms = performance.now() - t0;
	assert.ok(ms < 20, `took ${ms} ms`);
	assert.equal(out.filter((x) => x.style).length, 0);
});

test('embeds, empty links and tags around links', () => {
	assert.deepEqual(segmentLine('![[img.png]] [[]] (#x) a#b [[n#h]]', [], { marks: 200, styles: 2000 }, false), [
		seg('![[img.png]]', 'link'),
		seg(' [[]] ('),
		seg('#x', 'tag'),
		seg(') a#b '),
		seg('[[n#h]]', 'link'),
	]);
});

test('query terms drop filters and quotes, lowercase and dedupe', () => {
	assert.deepEqual(queryTerms('Data  -draft #ai path:foo "exact phrase" ENG data'), ['data', 'exact', 'phrase', 'eng']);
	assert.deepEqual(queryTerms('   '), []);
	assert.deepEqual(queryTerms('- "" x'), ['x']);
});

test('similar reasons map to panel labels, including object variants', () => {
	assert.equal(reasonLabel('sameWordsReordered'), 'same words, different order');
	assert.equal(reasonLabel('copySuffix'), 'copy / punctuation variant');
	assert.equal(reasonLabel('sameTitleDifferentFolder'), 'same title, other folder');
	assert.equal(reasonLabel({ similarTitle: 0.65 }), 'similar title');
	assert.equal(reasonLabel({ semantic: 0.834 }), '0.83');
});

test('optional words are not highlighted; a query of only optional words keeps them', () => {
	assert.deepEqual(queryTerms('context as code', ['as', 'the']), ['context', 'code']);
	assert.deepEqual(queryTerms('Context AS code', ['as']), ['context', 'code']);
	assert.deepEqual(queryTerms('as the', ['as', 'the']), ['as', 'the']);
	assert.deepEqual(queryTerms('context as code'), ['context', 'as', 'code']);
});

test('terms of up to three letters mark whole words only; longer terms still mark substrings', () => {
	const b = () => ({ marks: 200, styles: 2000 });
	assert.deepEqual(segmentLine('basic cases as fast, as.', ['as'], b(), false), [seg('basic cases '), seg('as', null, true), seg(' fast, '), seg('as', null, true), seg('.')]);
	assert.deepEqual(segmentLine('aid ai AI-first', ['ai'], b(), false), [seg('aid '), seg('ai', null, true), seg(' '), seg('AI', null, true), seg('-first')]);
	assert.deepEqual(segmentLine('Straße 5', ['de'], b(), false), [seg('Straße 5')]);
	assert.deepEqual(segmentLine('codebase', ['code'], b(), false), [seg('code', null, true), seg('base')]);
});

test('embedded in: notes whose resolved links point at the file, sorted, the file itself excluded', () => {
	const links = {
		'z/Zettelkasten.md': { 'Assets/a.png': 2, 'Other.md': 1 },
		'Atomic notes.md': { 'Assets/a.png': 1 },
		'Unrelated.md': { 'Assets/b.png': 1 },
		'Empty.md': {},
	};
	assert.deepEqual(embeddedIn(links, 'Assets/a.png'), ['Atomic notes.md', 'z/Zettelkasten.md']);
	assert.deepEqual(embeddedIn(links, 'Assets/none.png'), []);
	assert.deepEqual(embeddedIn({}, 'Assets/a.png'), []);
});

test('settle: only the last scheduled job runs, after the delay; cancel drops it', () => {
	const timers = new Map();
	let next = 1;
	const fake = { set: (fn, ms) => { timers.set(next, { fn, ms }); return next++; }, clear: (id) => timers.delete(id) };
	const ran = [];
	const s = createSettle(250, fake);
	s.schedule(() => ran.push('a'));
	s.schedule(() => ran.push('b')); // selection moved: a is dropped
	assert.equal(timers.size, 1);
	const [[id, only]] = [...timers];
	assert.equal(only.ms, 250);
	timers.delete(id); // fired
	only.fn();
	assert.deepEqual(ran, ['b']);
	s.schedule(() => ran.push('c'));
	s.cancel();
	assert.equal(timers.size, 0);
	assert.deepEqual(ran, ['b']);
});

function fakeNode(tag = 'div', cls = '', text = '') {
	const listeners = new Map();
	const el = {
		tag,
		classes: new Set(cls ? cls.split(/\s+/) : []),
		text,
		attrs: {},
		children: [],
		scrollTop: 0,
		empty() { el.children = []; el.text = ''; },
		addClass(c) { el.classes.add(c); },
		removeClass(c) { el.classes.delete(c); },
		toggleClass(c, on) { on ? el.classes.add(c) : el.classes.delete(c); },
		setText(t) { el.text = t; },
		setAttr(k, v) { el.attrs[k] = v; },
		appendText(t) { el.text += t; },
		appendChild(c) { el.children.push(...(c.tag === '#fragment' ? c.children : [c])); return c; },
		createDiv(o = {}) { return el.createEl('div', o); },
		createSpan(o = {}) { return el.createEl('span', o); },
		createEl(t, o = {}) {
			const c = fakeNode(t, o.cls ?? '', o.text ?? '');
			if (o.attr) Object.assign(c.attrs, o.attr);
			el.children.push(c);
			return c;
		},
		addEventListener(ev, fn) { (listeners.get(ev) ?? listeners.set(ev, []).get(ev)).push(fn); },
		click() { for (const fn of listeners.get('click') ?? []) fn(); },
		scrollIntoView() {},
		querySelectorAll(sel) {
			const out = [];
			const walk = (n) => {
				for (const ch of n.children) {
					if (ch.tag === sel || ch.classes.has(sel.replace(/^\./, ''))) out.push(ch);
					walk(ch);
				}
			};
			walk(el);
			return out;
		},
	};
	return el;
}

test('image embeds panel renders outside the scrollable preview and collapses for regular notes', async () => {
	const prevCreateFragment = globalThis.createFragment;
	const prevWindow = globalThis.window;
	globalThis.createFragment = () => fakeNode('#fragment');
	globalThis.window = { setTimeout: () => 1, clearTimeout: () => {} };
	try {
		const previewEl = fakeNode('div', 'ff10k-preview');
		const embedsEl = fakeNode('div', 'ff10k-embeds is-collapsed');
		const p = new Preview(previewEl, null, null, embedsEl);
		const opened = [];
		const links = { 'Assets/shot.png': ['Notes/Claude.md', 'Notes/Pricing.md'], 'Assets/orphan.png': [] };
		p.embeds = (path) => links[path] ?? [];
		p.onOpenNote = (path) => opened.push(path);

		const longOcr = Array.from({ length: 80 }, (_, i) => `line ${i} claude instant`).join('\n');
		const engine = {
			docText: async (path) => (path.endsWith('.png') ? longOcr : '# Regular note\nhello'),
		};
		const hit = (path) => ({ path, title: path, titleNorm: path, tier: 3, score: 10, badge: 'Body', titleRanges: [], heading: null, excerpt: null, line: null, isGhost: false, ghostRefs: 0, similarCount: 0, expanded: false, fuzzy: false });

		await p.show(engine, hit('Assets/shot.png'), ['claude']);
		assert.equal(previewEl.querySelectorAll('.ff10k-embeds').length, 0);
		assert.ok(!embedsEl.classes.has('is-collapsed'));
		assert.equal(embedsEl.querySelectorAll('.ff10k-embeds-label')[0]?.text, 'Embedded in:');
		const rows = embedsEl.querySelectorAll('.ff10k-embeds-row');
		assert.deepEqual(rows.map((r) => r.text), ['Notes/Claude', 'Notes/Pricing']);
		rows[1].click();
		assert.deepEqual(opened, ['Notes/Pricing.md']);

		await p.show(engine, hit('Assets/orphan.png'), ['claude']);
		assert.ok(!embedsEl.classes.has('is-collapsed'));
		assert.equal(embedsEl.querySelectorAll('.ff10k-embeds-label')[0]?.text, 'Not embedded in any note');
		assert.equal(embedsEl.querySelectorAll('.ff10k-embeds-list').length, 0);

		await p.show(engine, hit('Notes/Claude.md'), ['claude']);
		assert.ok(embedsEl.classes.has('is-collapsed'));
		assert.equal(embedsEl.children.length, 0);

		await p.show(engine, hit('Assets/shot.png'), ['claude']);
		assert.ok(!embedsEl.classes.has('is-collapsed'));
		p.clear();
		assert.ok(embedsEl.classes.has('is-collapsed'));
		assert.equal(embedsEl.children.length, 0);
	} finally {
		globalThis.createFragment = prevCreateFragment;
		globalThis.window = prevWindow;
	}
});
