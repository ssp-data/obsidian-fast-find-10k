import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import esbuild from 'esbuild';

globalThis.window = globalThis;
const abs = new URL('..', import.meta.url).pathname;
async function load(entry) {
	const b = await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, absWorkingDir: abs });
	return import('data:text/javascript;base64,' + Buffer.from(b.outputFiles[0].text).toString('base64'));
}
const { wasmExtractor, clampWasmWorkers, resultWords } = await load('src/extract/wasm.ts');

const DIR = 'p/ocr';
const NAMES = ['eng.traineddata.gz', 'deu.traineddata.gz', 'worker.min.js', 'tesseract-core-simd-lstm.wasm.js'];
const ab = (s) => new TextEncoder().encode(s).buffer;
/** Pinned table for the fake files: each file's content is its own name. */
const EXPECTED = NAMES.map((n) => ({ name: n, url: 'https://x/' + n, sha256: createHash('sha256').update(n).digest('hex'), bytes: n.length }));
function adapter(files = NAMES, overrides = {}) {
	const m = new Map(files.map((f) => [`${DIR}/${f}`, ab(overrides[f] ?? f)]));
	m.set('img/a.png', ab('png'));
	const a = {
		reads: [],
		exists: async (p) => m.has(p),
		readBinary: async (p) => (a.reads.push(p), m.has(p) ? m.get(p) : Promise.reject(new Error('ENOENT'))),
	};
	return a;
}

const result = (words) => ({ data: { blocks: [{ paragraphs: [{ lines: words.map((l) => ({ words: l.map(([text, confidence]) => ({ text, confidence })) })) }] }] } });

/** Fake createWorker: records options; `recognize` resolves when the test says so. */
function fakeTesseract() {
	const t = { created: [], terminated: 0, opts: null, langs: null, pending: [] };
	t.createWorker = async (langs, oem, opts) => {
		t.langs = langs;
		t.oem = oem;
		t.opts = opts;
		const w = {
			dead: false,
			recognize() {
				return new Promise((resolve, reject) => t.pending.push({ resolve, reject, w }));
			},
			async terminate() {
				w.dead = true;
				t.terminated++;
			},
		};
		t.created.push(w);
		return w;
	};
	return t;
}
const deps = (createWorker) => ({ createWorker, expected: EXPECTED });
const tick = () => new Promise((r) => setTimeout(r, 0));
const file = { path: 'img/a.png', mtime: 1, size: 5000 };
const unavailable = (re) => (e) => e.name === 'ExtractorUnavailableError' && re.test(e.message);

test('clamps workers to 1..4', () => {
	assert.deepEqual([0, 1, 3, 4, 9, NaN].map(clampWasmWorkers), [1, 1, 3, 4, 4, 1]);
});

test('result words: one line id per text line', () => {
	const w = resultWords(result([[['Hello', 90], ['world', 80]], [['again', 75]]]).data);
	assert.deepEqual(w.map((x) => x.line), [0, 0, 1]);
	assert.deepEqual(resultWords({ blocks: null }), []);
});

test('id, langs, local-only options, one eager worker, filtered words', async () => {
	const t = fakeTesseract();
	const ex = await wasmExtractor(DIR, adapter(), 'eng+fra+deu', 2, deps(t.createWorker));
	assert.equal(ex.id, 'tesseract.js 7.0.0');
	assert.equal(ex.langs, 'eng+deu');
	assert.equal(ex.kind, 'image');
	assert.equal(t.created.length, 1, 'one worker started eagerly, the rest lazily');
	assert.equal(t.langs, 'eng+deu');
	assert.equal(t.oem, 1);
	assert.equal(t.opts.cacheMethod, 'none');
	assert.match(t.opts.workerPath, /^blob:/);
	assert.match(t.opts.corePath, /^blob:.*\.js$/);
	assert.ok(!/^https?:/.test(t.opts.langPath));
	const p = ex.run(file, new AbortController().signal);
	await tick();
	t.pending[0].resolve(result([[['streaming', 95], ['xx', 99], ['junk', 20]], [['2025', 90]]]));
	assert.equal(await p, 'streaming\n2025');
	await ex.terminate();
});

test('tampered or truncated asset: extractor fails to start, nothing spawned', async () => {
	for (const [name, body] of [['worker.min.js', 'worker.min.jX'], ['tesseract-core-simd-lstm.wasm.js', 'tess'], ['eng.traineddata.gz', 'eng.traineddata.gx']]) {
		const t = fakeTesseract();
		await assert.rejects(wasmExtractor(DIR, adapter(NAMES, { [name]: body }), 'eng', 1, deps(t.createWorker)), unavailable(/SHA-256/));
		assert.equal(t.created.length, 0, name);
	}
	const t = fakeTesseract();
	const files = NAMES.filter((n) => n !== 'worker.min.js');
	await assert.rejects(wasmExtractor(DIR, adapter(files), 'eng', 1, deps(t.createWorker)), unavailable(/missing/));
});

test('blobs hold the verified bytes', async () => {
	const t = fakeTesseract();
	const ex = await wasmExtractor(DIR, adapter(), 'deu', 1, deps(t.createWorker));
	const core = await (await fetch(t.opts.corePath)).text();
	assert.equal(core, 'tesseract-core-simd-lstm.wasm.js');
	await ex.terminate();
});

test('worker script blocks every fetch except the language blobs', async () => {
	const t = fakeTesseract();
	const ex = await wasmExtractor(DIR, adapter(), 'deu', 1, deps(t.createWorker));
	const src = await (await fetch(t.opts.workerPath)).text();
	assert.ok(src.endsWith('worker.min.js'), 'prelude then the worker file');
	const calls = [];
	const self = { fetch: async (u) => (calls.push(u), 'ok'), XMLHttpRequest: null };
	new Function('self', src.slice(0, -'worker.min.js'.length))(self);
	assert.equal(await self.fetch(`ff10k-ocr/deu.traineddata.gz`), 'ok');
	assert.match(calls[0], /^blob:/);
	await assert.rejects(self.fetch('https://cdn.jsdelivr.net/npm/x/eng.traineddata.gz'), /no network/);
	await assert.rejects(self.fetch('https://evil.example/deu.traineddata.gz?x'), /no network/);
	await ex.terminate();
});

test('recognize failure gives null; worker is reused', async () => {
	const t = fakeTesseract();
	const ex = await wasmExtractor(DIR, adapter(), 'eng', 1, deps(t.createWorker));
	const p = ex.run(file, new AbortController().signal);
	await tick();
	t.pending[0].reject(new Error('Error in pixReadStream'));
	assert.equal(await p, null);
	const q = ex.run(file, new AbortController().signal);
	await tick();
	t.pending[1].resolve(result([[['hello', 99]]]));
	assert.equal(await q, 'hello');
	assert.equal(t.created.length, 1);
	await ex.terminate();
});

test('image is read only once a worker is free', async () => {
	const t = fakeTesseract();
	const ad = adapter();
	const ex = await wasmExtractor(DIR, ad, 'eng', 1, deps(t.createWorker));
	const a = ex.run(file, new AbortController().signal);
	const c = new AbortController();
	const b = ex.run(file, c.signal); // waits for the only worker
	await tick();
	const imageReads = () => ad.reads.filter((p) => p === file.path).length;
	assert.equal(imageReads(), 1);
	c.abort();
	t.pending[0].resolve(result([[['first', 99]]]));
	assert.equal(await a, 'first');
	assert.equal(await b, null);
	assert.equal(imageReads(), 1, 'the aborted waiter never read its image');
	await ex.terminate();
});

test('abort terminates that worker and replaces it; concurrency capped', async () => {
	const t = fakeTesseract();
	const ex = await wasmExtractor(DIR, adapter(), 'eng', 1, deps(t.createWorker));
	const c = new AbortController();
	const a = ex.run(file, c.signal);
	const b = ex.run(file, new AbortController().signal); // waits: one worker only
	await tick();
	assert.equal(t.created.length, 1);
	assert.equal(t.pending.length, 1);
	c.abort();
	assert.equal(await a, null);
	assert.ok(t.created[0].dead, 'aborted worker terminated');
	await tick();
	await tick();
	assert.equal(t.created.length, 2, 'a fresh worker takes the waiting job');
	t.pending[1].resolve(result([[['fresh', 99]]]));
	assert.equal(await b, 'fresh');
	await ex.terminate();
	assert.ok(t.created[1].dead);
});

test('terminate ends busy workers; their runs and later runs throw unavailable', async () => {
	const t = fakeTesseract();
	const ex = await wasmExtractor(DIR, adapter(), 'eng', 4, deps(t.createWorker));
	const runs = [1, 2, 3].map(() => ex.run(file, new AbortController().signal));
	await tick();
	await tick();
	assert.equal(t.created.length, 3);
	await ex.terminate();
	for (const r of runs) await assert.rejects(r, unavailable(/terminated/));
	assert.ok(t.created.every((w) => w.dead));
	await assert.rejects(ex.run(file, new AbortController().signal), unavailable(/terminated/));
});

test('missing language data or a core that cannot start: the factory rejects', async () => {
	await assert.rejects(wasmExtractor(DIR, adapter(['worker.min.js']), 'eng', 1, deps(fakeTesseract().createWorker)), unavailable(/language/));
	await assert.rejects(
		wasmExtractor(DIR, adapter(), 'eng', 2, deps(async () => {
			throw new Error('core failed');
		})),
		unavailable(/core failed/),
	);
});

test('a later worker start failure throws unavailable, without respawning per image', async () => {
	const t = fakeTesseract();
	let n = 0;
	const ex = await wasmExtractor(DIR, adapter(), 'eng', 2, deps(async (...a) => {
		if (++n > 1) throw new Error('out of memory');
		return t.createWorker(...a);
	}));
	const a = ex.run(file, new AbortController().signal); // the eager worker
	await assert.rejects(ex.run(file, new AbortController().signal), unavailable(/out of memory/));
	await assert.rejects(ex.run(file, new AbortController().signal), unavailable(/out of memory/));
	assert.equal(n, 2);
	t.pending[0].resolve(result([]));
	assert.equal(await a, '');
	await ex.terminate();
});

test('a worker that finishes starting after terminate is ended too', async () => {
	const t = fakeTesseract();
	let release;
	const gate = new Promise((r) => (release = r));
	let n = 0;
	const ex = await wasmExtractor(DIR, adapter(), 'eng', 2, deps(async (...a) => {
		if (++n > 1) await gate;
		return t.createWorker(...a);
	}));
	const a = ex.run(file, new AbortController().signal); // eager worker
	const b = ex.run(file, new AbortController().signal); // second, gated start
	await tick();
	await ex.terminate();
	release();
	await assert.rejects(a, unavailable(/terminated/));
	await assert.rejects(b, unavailable(/terminated/));
	await tick();
	assert.ok(t.created.every((w) => w.dead));
	assert.equal(t.created.length, 2);
});
