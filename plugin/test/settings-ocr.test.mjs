// "Image and PDF text" settings section: copy helpers, and that every OCR setting has a
// definition in the declarative tab (the legacy tab renders the same rows by hand).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';

globalThis.window = globalThis;
const stub = {
	name: 'obsidian-stub',
	setup(build) {
		build.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'stub' }));
		build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
			contents: `export class TFile {}; export class Notice {}; export class Modal {}; export class Setting {}; export class PluginSettingTab { constructor(app, plugin) { this.app = app; this.containerEl = null; } }
export const Platform = globalThis.__platform ??= { isDesktopApp: true, isMobile: false, isMacOS: false }; export const requireApiVersion = () => true;
export const loadPdfJs = async () => null; export const requestUrl = async () => { throw new Error('no network'); };`,
			loader: 'js',
		}));
	},
};
const abs = new URL('..', import.meta.url).pathname;
async function load(entry) {
	const b = await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, plugins: [stub], absWorkingDir: abs });
	return import('data:text/javascript;base64,' + Buffer.from(b.outputFiles[0].text).toString('base64'));
}
const ui = await load('src/ocr-ui.ts');
const { FastFindSettingTab } = await load('src/settings-tab.ts');
const { mergeSettings } = await load('src/settings.ts');

const flat = (items) => items.flatMap((i) => (i.type === 'group' ? flat(i.items) : [i]));
const tab = () => new FastFindSettingTab({}, { settings: mergeSettings(null), extract: null });

test('every OCR setting has a definition; the weight appears once with max 30', () => {
	const defs = flat(tab().getSettingDefinitions());
	const keys = defs.map((d) => d.control?.key).filter(Boolean);
	for (const k of ['ocrEnabled', 'tesseractPath', 'ocrLanguages', 'ocrWorkers', 'pdfText', 'weights.extracted']) assert.equal(keys.filter((x) => x === k).length, 1, k);
	assert.equal(defs.find((d) => d.control?.key === 'weights.extracted').control.max, 30);
	for (const n of ['OCR engine', 'OCR progress', 'Re-run OCR']) assert.ok(defs.some((d) => d.name === n), n);
	const heads = tab().getSettingDefinitions().filter((g) => g.type === 'group').map((g) => g.heading);
	assert.ok(heads.includes('Image and PDF text'));
	const enable = defs.find((d) => d.control?.key === 'ocrEnabled');
	assert.equal(enable.name, 'Image and PDF text on this device');
	assert.match(enable.desc, /OCR/);
	assert.match(enable.desc, /text layer of PDFs/);
	assert.match(defs.find((d) => d.control?.key === 'pdfText').desc, /while the switch above is on/);
});

test('the language field rejects what the settings merge rejects', () => {
	const d = flat(tab().getSettingDefinitions()).find((x) => x.control?.key === 'ocrLanguages');
	assert.equal(d.control.validate('eng+deu'), undefined);
	assert.ok(d.control.validate('English'));
});

test('workers slider: half the cores with native Tesseract, 4 for WASM', () => {
	assert.equal(ui.workersMax({ native: { version: '5', langs: [], bin: 't' }, wasmReady: false }, 16), 8);
	assert.equal(ui.workersMax({ native: { version: '5', langs: [], bin: 't' }, wasmReady: false }, 1), 1);
	assert.equal(ui.workersMax({ native: null, wasmReady: true }, 16), 4);
});

test('engine line and download label copy', () => {
	assert.equal(ui.engineLine({ native: { version: '5.5.0', langs: ['eng', 'deu'], bin: 't' }, wasmReady: false }, false), 'Native Tesseract 5.5.0 found (eng, deu)');
	assert.match(ui.engineLine({ native: null, wasmReady: false }, false), /Native Tesseract not found: using the built-in WASM version \(one-time download, 2–15 MB per language\)\. Install Tesseract/);
	assert.doesNotMatch(ui.engineLine({ native: null, wasmReady: false }, true), /Install Tesseract/);
	assert.match(ui.downloadLabel('eng+deu'), /^Download built-in OCR \(eng \+ deu ≈ \d+ MB\)$/);
});

test('progress line', () => {
	const st = { done: 12, total: 40, running: true, paused: false, etaSec: 540, engine: 'native', engineLabel: 'Native Tesseract 5.5.0', workers: 2, error: null };
	assert.equal(ui.progressLine(st), 'OCR: 12 / 40, about 9 min left, Native Tesseract 5.5.0, 2 workers');
	assert.match(ui.progressLine({ ...st, paused: true }), /^OCR: 12 \/ 40 \(paused\), Native/);
	assert.equal(ui.progressLine({ ...st, total: 0, done: 0, engineLabel: '' }), 'OCR: nothing to do');
});

test('legacy rows get their own description on mobile (the Tesseract path row is absent)', () => {
	globalThis.__platform.isMobile = true;
	try {
		const t = tab();
		const names = flat(t.getSettingDefinitions()).map((d) => d.name);
		assert.ok(!names.includes('Tesseract path'));
		assert.match(t.ocrDesc('OCR workers'), /Images read in parallel/);
		assert.match(t.ocrDesc('PDF text'), /text layer/);
		assert.match(t.ocrDesc('Image and PDF text weight'), /How much a match/);
		assert.match(t.ocrDesc('Re-run OCR'), /Deletes the extracted text/);
		assert.match(t.ocrDesc('Image and PDF text on this device'), /drains the battery/);
		assert.match(t.ocrDesc('Image and PDF text on this device'), /only if your sync copies .*extracted-text\.json/);
	} finally {
		globalThis.__platform.isMobile = false;
	}
});
