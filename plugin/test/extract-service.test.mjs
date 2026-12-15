// ExtractService wiring with fakes: store → engine after indexing, re-push after a rebuild,
// image enqueueing only when enabled on this device, vault events, pauses, the per-device flag.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';

globalThis.window = globalThis;
const obsidianStub = {
	name: 'obsidian-stub',
	setup(build) {
		build.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'stub' }));
		build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
			contents: 'export class TFile {}; export const Platform = { isDesktopApp: true, isMobile: false }; export const loadPdfJs = async () => null; export const requestUrl = async () => { throw new Error("no network in tests"); };',
			loader: 'js',
		}));
	},
};
const abs = new URL('..', import.meta.url).pathname;
async function load(entry) {
	const b = await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, plugins: [obsidianStub], absWorkingDir: abs });
	return import('data:text/javascript;base64,' + Buffer.from(b.outputFiles[0].text).toString('base64'));
}
const { ExtractService, isOcrEnabled, setOcrEnabled } = await load('src/extract/index.ts');
const { DEFAULT_SETTINGS, mergeSettings } = await load('src/settings.ts');

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
	const t = Date.now();
	while (!fn()) {
		if (Date.now() - t > ms) throw new Error('timeout waiting');
		await tick(2);
	}
}

const DIR = '.obsidian/plugins/fast-find';
const STORE = `${DIR}/extracted-text.json`;
const ent = (o = {}) => ({ mtime: 1000, size: 5000, engine: 'x', langs: 'eng', status: 'ok', text: 'stored text', extractedAt: 1, ...o });

function fakeIndexer(done = false) {
	const listeners = new Set();
	return {
		status: { indexed: 0, total: 0, done },
		onStatus(cb) {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		set(done) {
			this.status = { ...this.status, done };
			for (const cb of listeners) cb(this.status);
		},
		excl: ['Private/'],
		isExcludedFile(p) {
			return p.startsWith('.') || p.includes('/.') || this.excl.some((x) => p.startsWith(x));
		},
		sink: null,
		setExtractSink(s) {
			this.sink = s;
		},
	};
}

function mk(over = {}) {
	const disk = new Map(Object.entries(over.disk ?? {}));
	const files = new Map((over.files ?? []).map((f) => [f.path, f]));
	const local = new Map();
	const saved = [];
	const app = {
		appId: 'test',
		loadLocalStorage: (k) => (local.has(k) ? local.get(k) : null),
		saveLocalStorage: (k, v) => (v === null ? local.delete(k) : local.set(k, v)),
		vault: {
			getFiles: () => [...files.values()].map((f) => ({ path: f.path, extension: f.path.split('.').pop(), stat: { mtime: f.mtime, size: f.size } })),
			getFileByPath(p) {
				const f = files.get(p);
				return f ? { path: f.path, extension: f.path.split('.').pop(), stat: { mtime: f.mtime, size: f.size } } : null;
			},
			adapter: {
				exists: async (p) => disk.has(p),
				read: async (p) => {
					if (!disk.has(p)) throw new Error('ENOENT');
					return disk.get(p);
				},
				write: async (p, d) => void disk.set(p, d),
				remove: async (p) => void disk.delete(p),
				rename: async (a, b) => {
					disk.set(b, disk.get(a));
					disk.delete(a);
				},
				getFullPath: (p) => `/vault/${p}`,
			},
		},
	};
	const indexer = over.indexer ?? fakeIndexer(over.indexDone ?? false);
	const settings = { ...DEFAULT_SETTINGS, ...(over.settings ?? {}) };
	const plugin = {
		settings,
		manifest: { dir: DIR },
		indexer,
		saveSettings: async () => void saved.push(JSON.parse(JSON.stringify(settings))),
	};
	const engine = {
		docs: new Map(),
		upserts: [],
		removes: [],
		upsertExtracted(docs) {
			this.upserts.push(...docs.map((d) => ({ ...d })));
			for (const d of docs) this.docs.set(d.path, d.text);
		},
		remove(paths) {
			this.removes.push(...paths);
			for (const p of paths) this.docs.delete(p);
		},
	};
	const ran = [];
	const gates = new Map();
	const extractor = (kind, id) => ({
		kind,
		id,
		langs: 'eng',
		async run(f, signal) {
			ran.push(f.path);
			if (over.block?.(f.path)) {
				await new Promise((resolve) => {
					gates.set(f.path, resolve);
					signal.addEventListener('abort', resolve, { once: true });
				});
				if (signal.aborted) return null;
			}
			return `text of ${f.path}`;
		},
	});
	const terminated = [];
	const deps = {
		isDesktop: over.isDesktop ?? true,
		cores: 8,
		detectTesseract: async () => (over.native === false ? null : { bin: 'tesseract', version: '5.5.0', langs: ['eng'] }),
		nativeExtractor: () => extractor('image', 'tesseract 5.5.0 native'),
		wasmAssetsPresent: async () => over.wasmPresent ?? false,
		wasmExtractor: async () => ({ ...extractor('image', 'tesseract.js 7.0.0'), terminate: async () => void terminated.push('wasm') }),
		pdfExtractor: () => extractor('pdf', 'pdf.js'),
		ensureAssets: async () => {},
	};
	const svc = new ExtractService(app, plugin, engine, deps);
	return { svc, app, plugin, engine, indexer, disk, files, ran, gates, saved, terminated, local };
}
const storeFile = (entries) => JSON.stringify({ version: 1, entries });
const img = (path, mtime = 1000, size = 5000) => ({ path, mtime, size });

test('stored text reaches the engine only after the indexer is done', async () => {
	const h = mk({ disk: { [STORE]: storeFile({ 'a.png': ent(), 'b.pdf': ent({ text: 'pdf words' }), 'c.png': ent({ status: 'empty', text: '' }) }) }, files: [img('a.png'), img('b.pdf'), img('c.png')] });
	const started = h.svc.start();
	await tick(20);
	assert.equal(h.engine.upserts.length, 0, 'nothing before done');
	h.indexer.set(true);
	await started;
	await until(() => h.engine.upserts.length === 2);
	assert.deepEqual(h.engine.upserts.map((d) => d.path).sort(), ['a.png', 'b.pdf']);
	assert.equal(h.engine.upserts.find((d) => d.path === 'a.png').text, 'stored text');
	assert.equal(h.engine.upserts[0].mtime, 1, 'engine mtime in seconds like notes');
	await h.svc.stop();
});

test('every completed rebuild re-pushes the stored text', async () => {
	const h = mk({ indexDone: true, disk: { [STORE]: storeFile({ 'a.png': ent() }) }, files: [img('a.png')] });
	await h.svc.start();
	assert.equal(h.engine.upserts.length, 1);
	h.indexer.set(false); // rebuild: engine.clear() then a full run
	await tick(10);
	assert.equal(h.engine.upserts.length, 1);
	h.indexer.set(true);
	await until(() => h.engine.upserts.length === 2);
	h.indexer.set(true); // a later progress emit while done is not a new run
	await tick(20);
	assert.equal(h.engine.upserts.length, 2);
	await h.svc.stop();
});

test('switch off: nothing is extracted (images or PDFs), stored text still loaded', async () => {
	const h = mk({ indexDone: true, disk: { [STORE]: storeFile({ 'old.png': ent() }) }, files: [img('old.png'), img('new.png'), img('doc.pdf')] });
	assert.equal(isOcrEnabled(h.app), false);
	assert.equal(h.plugin.settings.pdfText, true, 'PDF text is a sub-option of the switch');
	await h.svc.start();
	await tick(30);
	assert.deepEqual(h.ran, []);
	assert.ok(h.engine.upserts.some((d) => d.path === 'old.png'));
	assert.equal(h.svc.status.engine, 'none');
	assert.equal(h.svc.status.error, null);
	await h.svc.stop();
});

test('a user who never turns the switch on gets no store file', async () => {
	const h = mk({ indexDone: true, files: [img('a.png'), img('doc.pdf')] });
	await h.svc.start();
	await tick(30);
	h.files.set('b.pdf', img('b.pdf'));
	h.svc.onVaultEvent('upsert', 'b.pdf');
	await tick(30);
	await h.svc.stop();
	assert.deepEqual(h.ran, []);
	assert.equal(h.disk.has(STORE), false);
});

test('switch on, PDF text off: images only', async () => {
	const h = mk({ indexDone: true, settings: { pdfText: false }, files: [img('a.png'), img('doc.pdf')] });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	await until(() => h.ran.includes('a.png'));
	await tick(20);
	assert.deepEqual(h.ran, ['a.png']);
	await h.svc.stop();
});

test('startup: an entry whose file is missing here leaves the engine only, the store keeps it', async () => {
	const h = mk({ indexDone: true, disk: { [STORE]: storeFile({ 'a.png': ent(), 'away.png': ent({ text: 'other device' }), 'away.pdf': ent() }) }, files: [img('a.png'), img('new.png')] });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	await until(() => h.ran.includes('new.png'));
	assert.ok(!h.engine.docs.has('away.png'));
	assert.ok(!h.engine.docs.has('away.pdf'));
	await h.svc.stop(); // flushes new.png's result
	const disk = JSON.parse(h.disk.get(STORE)).entries;
	assert.equal(disk['new.png'].text, 'text of new.png');
	assert.equal(disk['away.png'].text, 'other device', 'extracting device keeps entries of files it lacks');
	assert.ok(disk['away.pdf']);
});

test('refresh: a disk copy missing entries held here is written back on the next flush', async () => {
	const h = mk({ indexDone: true, isDesktop: false, disk: { [STORE]: storeFile({ 'x.png': ent({ text: 'mine' }) }) }, files: [img('x.png')] });
	await h.svc.start();
	// a sync conflict replaced the file with another device's copy that lacks x.png
	h.disk.set(STORE, storeFile({ 'y.png': ent({ text: 'theirs', extractedAt: 5 }) }));
	await h.svc.refreshStore(true);
	await until(() => {
		const e = JSON.parse(h.disk.get(STORE)).entries;
		return !!e['x.png'] && !!e['y.png'];
	}, 4000);
	assert.equal(h.engine.docs.get('x.png'), 'mine');
	await h.svc.stop();
});

test('OCR on: images are enqueued with native Tesseract and results reach the engine', async () => {
	const h = mk({ indexDone: true, files: [img('new.png'), img('doc.pdf')] });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	await until(() => h.engine.upserts.some((d) => d.path === 'new.png'));
	assert.equal(h.svc.status.engine, 'native');
	assert.match(h.svc.status.engineLabel, /5\.5\.0/);
	await h.svc.stop();
	const disk = JSON.parse(h.disk.get(STORE));
	assert.equal(disk.entries['new.png'].text, 'text of new.png');
	assert.equal(disk.entries['doc.pdf'].text, 'text of doc.pdf');
});

test('no native and no WASM assets: images wait, status explains', async () => {
	const h = mk({ indexDone: true, native: false, wasmPresent: false, files: [img('new.png')] });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	await tick(20);
	assert.deepEqual(h.ran, []);
	assert.equal(h.svc.status.engine, 'none');
	assert.match(h.svc.status.error, /Install Tesseract or download the built-in OCR/);
	await h.svc.stop();
});

test('WASM when native is missing and assets are present; terminated on stop', async () => {
	const h = mk({ indexDone: true, native: false, wasmPresent: true, files: [img('new.png')] });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	await until(() => h.ran.includes('new.png'));
	assert.equal(h.svc.status.engine, 'wasm');
	await h.svc.stop();
	assert.deepEqual(h.terminated, ['wasm']);
});

test('forceEngine wasm skips native detection', async () => {
	const h = mk({ indexDone: true, wasmPresent: true, files: [img('new.png')] });
	setOcrEnabled(h.app, true);
	h.svc.forceEngine = 'wasm';
	await h.svc.start();
	await until(() => h.ran.includes('new.png'));
	assert.equal(h.svc.status.engine, 'wasm');
	await h.svc.stop();
});

test('delete event removes from engine and store', async () => {
	const h = mk({ indexDone: true, disk: { [STORE]: storeFile({ 'a.png': ent() }) }, files: [img('a.png')] });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	h.files.delete('a.png');
	h.svc.onVaultEvent('delete', 'a.png');
	assert.ok(h.engine.removes.includes('a.png'));
	await h.svc.stop();
	assert.equal(JSON.parse(h.disk.get(STORE)).entries['a.png'], undefined);
});

test('upsert event enqueues a new image; excluded paths are ignored', async () => {
	const h = mk({ indexDone: true, files: [] });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	h.files.set('Docs/shot.png', img('Docs/shot.png'));
	h.files.set('Private/x.png', img('Private/x.png'));
	h.svc.onVaultEvent('upsert', 'Docs/shot.png');
	h.svc.onVaultEvent('upsert', 'Private/x.png');
	await until(() => h.engine.upserts.some((d) => d.path === 'Docs/shot.png'));
	await tick(20);
	assert.ok(!h.ran.includes('Private/x.png'));
	await h.svc.stop();
});

test('rename moves the stored text without new OCR', async () => {
	const h = mk({ indexDone: true, disk: { [STORE]: storeFile({ 'a.png': ent() }) }, files: [img('a.png')] });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	h.files.delete('a.png');
	h.files.set('b.png', img('b.png'));
	h.svc.onVaultEvent('upsert', 'b.png', 'a.png');
	await tick(20);
	assert.deepEqual(h.ran, []);
	assert.ok(h.engine.removes.includes('a.png'));
	assert.equal(h.engine.upserts.at(-1).path, 'b.png');
	assert.equal(h.engine.upserts.at(-1).text, 'stored text');
	await h.svc.stop();
	const disk = JSON.parse(h.disk.get(STORE)).entries;
	assert.ok(disk['b.png'] && !disk['a.png']);
});

test('the indexer routes image events to the service', async () => {
	const h = mk({ indexDone: true, files: [] });
	await h.svc.start();
	assert.equal(typeof h.indexer.sink, 'function');
	await h.svc.stop();
	assert.equal(h.indexer.sink, null);
});

test('pause while searching: no new jobs, resumes on close; user pause survives a close', async () => {
	const h = mk({ indexDone: true, files: [img('a.png', 3), img('b.png', 2), img('c.png', 1)], block: (p) => p === 'a.png' });
	h.plugin.settings.ocrWorkers = 1;
	setOcrEnabled(h.app, true);
	await h.svc.start();
	await until(() => h.ran.includes('a.png'));
	h.svc.pauseForSearch(true);
	h.gates.get('a.png')();
	await until(() => h.engine.upserts.some((d) => d.path === 'a.png'));
	await tick(20);
	assert.deepEqual(h.ran, ['a.png'], 'running job finished, no new one');
	assert.equal(h.svc.status.paused, true);
	await h.svc.setUserPaused(true);
	h.svc.pauseForSearch(false);
	await tick(20);
	assert.deepEqual(h.ran, ['a.png'], 'user pause holds');
	await h.svc.setUserPaused(false);
	await until(() => h.ran.length === 3);
	await h.svc.stop();
});

test('disable mid-run: restart aborts running jobs', async () => {
	const h = mk({ indexDone: true, files: [img('a.png')], block: () => true });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	await until(() => h.gates.has('a.png'));
	setOcrEnabled(h.app, false);
	await h.svc.restart();
	assert.equal(h.svc.status.engine, 'none');
	assert.equal(h.svc.status.running, false);
	await h.svc.stop();
});

test('the enable flag is per device: local storage, never in saveData', async () => {
	const h = mk({ indexDone: true, files: [] });
	setOcrEnabled(h.app, true);
	assert.equal(isOcrEnabled(h.app), true);
	assert.equal(h.local.get('fast-find-ocr'), true);
	await h.svc.start();
	await h.svc.setUserPaused(true);
	await h.svc.stop();
	assert.ok(h.saved.length > 0);
	for (const s of h.saved) {
		const raw = JSON.stringify(s);
		assert.ok(!/fast-find-ocr|ocrEnabled/i.test(raw), raw);
	}
	assert.ok(!('ocrEnabled' in mergeSettings({ ocrEnabled: true })));
	setOcrEnabled(h.app, false);
	assert.equal(isOcrEnabled(h.app), false);
});

test('without app local storage the flag falls back to window.localStorage per app id', () => {
	const m = new Map();
	globalThis.localStorage = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
	const app = { appId: 'abc' };
	assert.equal(isOcrEnabled(app), false);
	setOcrEnabled(app, true);
	assert.equal(m.get('fast-find-ocr:abc'), 'true');
	assert.equal(isOcrEnabled(app), true);
	setOcrEnabled(app, false);
	assert.equal(isOcrEnabled(app), false);
	delete globalThis.localStorage;
});

test('an excluded file keeps its stored text; lifting the exclusion brings it back without OCR', async () => {
	const h = mk({ indexDone: true, disk: { [STORE]: storeFile({ 'Att/a.png': ent(), 'b.png': ent({ text: 'bee' }) }) }, files: [img('Att/a.png'), img('b.png')] });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	assert.ok(h.engine.docs.has('Att/a.png'));
	// ignore glob added → rebuild (engine cleared) → done
	h.indexer.excl.push('Att/');
	h.engine.docs.clear();
	h.indexer.set(false);
	h.indexer.set(true);
	await until(() => h.engine.docs.has('b.png'));
	await tick(20);
	assert.ok(!h.engine.docs.has('Att/a.png'), 'excluded: out of the engine');
	await h.svc.stop();
	assert.ok(JSON.parse(h.disk.get(STORE)).entries['Att/a.png'], 'kept in the store after flush');
	// the exclusion is lifted on the next start
	const h2 = mk({ indexDone: true, disk: Object.fromEntries(h.disk), files: [img('Att/a.png'), img('b.png')] });
	setOcrEnabled(h2.app, true);
	await h2.svc.start();
	await tick(20);
	assert.equal(h2.engine.docs.get('Att/a.png'), 'stored text');
	assert.deepEqual(h2.ran, [], 'no extractor call');
	await h2.svc.stop();
	setOcrEnabled(h.app, false);
});

test('un-excluding by a rename pushes the matching stored entry without OCR', async () => {
	const h = mk({ indexDone: true, disk: { [STORE]: storeFile({ 'Private/a.png': ent() }) }, files: [img('Private/a.png')] });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	await tick(20);
	assert.ok(!h.engine.docs.has('Private/a.png'));
	h.files.delete('Private/a.png');
	h.files.set('Docs/a.png', img('Docs/a.png'));
	h.svc.onVaultEvent('upsert', 'Docs/a.png', 'Private/a.png');
	assert.equal(h.engine.docs.get('Docs/a.png'), 'stored text');
	await tick(20);
	assert.deepEqual(h.ran, []);
	await h.svc.stop();
});

test('phone (OCR off): a not-yet-synced image keeps its entry; when the file arrives its text is pushed', async () => {
	const h = mk({ indexDone: true, isDesktop: false, disk: { [STORE]: storeFile({ 'late.png': ent({ text: 'from desktop' }) }) }, files: [] });
	await h.svc.start();
	assert.ok(!h.engine.docs.has('late.png'), 'gone file not in the engine');
	await h.svc.stop();
	assert.ok(JSON.parse(h.disk.get(STORE)).entries['late.png'], 'entry kept by a non-producing device');
	const h2 = mk({ indexDone: true, isDesktop: false, disk: Object.fromEntries(h.disk), files: [] });
	await h2.svc.start();
	h2.files.set('late.png', img('late.png', 2000)); // sync gave it another mtime
	h2.svc.onVaultEvent('upsert', 'late.png');
	assert.equal(h2.engine.docs.get('late.png'), 'from desktop');
	assert.deepEqual(h2.ran, []);
	await h2.svc.stop();
});

test('entries another device flushed are picked up on modal open, at most once per 30 s', async () => {
	const h = mk({ indexDone: true, isDesktop: false, disk: { [STORE]: storeFile({}) }, files: [img('x.png'), img('y.png')] });
	await h.svc.start();
	assert.equal(h.engine.docs.size, 0);
	h.disk.set(STORE, storeFile({ 'x.png': ent({ text: 'synced x', extractedAt: 5 }) }));
	h.svc.pauseForSearch(true);
	h.svc.pauseForSearch(false);
	await until(() => h.engine.docs.has('x.png'));
	h.disk.set(STORE, storeFile({ 'x.png': ent({ text: 'synced x', extractedAt: 5 }), 'y.png': ent({ text: 'synced y', extractedAt: 6 }) }));
	h.svc.pauseForSearch(true);
	await tick(20);
	assert.ok(!h.engine.docs.has('y.png'), 'throttled');
	await h.svc.refreshStore(true);
	assert.equal(h.engine.docs.get('y.png'), 'synced y');
	await h.svc.stop();
});

test('mobile without an engine: the hint offers only the download', async () => {
	const h = mk({ indexDone: true, isDesktop: false, wasmPresent: false, files: [] });
	setOcrEnabled(h.app, true);
	await h.svc.start();
	assert.match(h.svc.status.error, /^Download the built-in OCR/);
	await h.svc.stop();
	setOcrEnabled(h.app, false);
});

test('two download clicks share one download', async () => {
	const h = mk({ indexDone: true, files: [] });
	let n = 0;
	h.svc.deps.ensureAssets = async () => {
		n++;
		await tick(10);
	};
	await h.svc.start();
	await Promise.all([h.svc.ensureWasmAssets(() => {}), h.svc.ensureWasmAssets(() => {})]);
	assert.equal(n, 1);
	await h.svc.stop();
});
