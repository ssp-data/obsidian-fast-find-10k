import { test } from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';

globalThis.window = globalThis;
const abs = new URL('..', import.meta.url).pathname;
async function load(entry) {
	const b = await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, absWorkingDir: abs });
	return import('data:text/javascript;base64,' + Buffer.from(b.outputFiles[0].text).toString('base64'));
}
const { wasmExtractor, clampWasmWorkers, resultWords } = await load('src/extract/wasm.ts');

const DIR = 'p/ocr';
const ab = (s) => new TextEncoder().encode(s).buffer;
function adapter(files = ['eng.traineddata.gz', 'deu.traineddata.gz', 'worker.min.js', 'tesseract-core-simd-lstm.wasm.js']) {
	const m = new Map(files.map((f) => [`${DIR}/${f}`, ab(f)]));
	m.set('img/a.png', ab('png'));
	return { exists: async (p) => m.has(p), readBinary: async (p) => (m.has(p) ? m.get(p) : Promise.reject(new Error('ENOENT'))) };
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
const tick = () => new Promise((r) => setTimeout(r, 0));
const file = { path: 'img/a.png', mtime: 1, size: 5000 };

test('clamps workers to 1..4', () => {
	assert.deepEqual([0, 1, 3, 4, 9, NaN].map(clampWasmWorkers), [1, 1, 3, 4, 4, 1]);
});

test('result words: one line id per text line', () => {
	const w = resultWords(result([[['Hello', 90], ['world', 80]], [['again', 75]]]).data);
	assert.deepEqual(w.map((x) => x.line), [0, 0, 1]);
	assert.deepEqual(resultWords({ blocks: null }), []);
});

test('id, langs, local-only options, filtered words', async () => {
	const t = fakeTesseract();
	const ex = await wasmExtractor(DIR, adapter(), 'eng+fra+deu', 2, t.createWorker);
	assert.equal(ex.id, 'tesseract.js 7.0.0');
	assert.equal(ex.langs, 'eng+deu');
	assert.equal(ex.kind, 'image');
	assert.equal(t.created.length, 0, 'workers are created lazily');
	const p = ex.run(file, new AbortController().signal);
	await tick();
	await tick();
	assert.equal(t.langs, 'eng+deu');
	assert.equal(t.oem, 1);
	assert.equal(t.opts.cacheMethod, 'none');
	assert.match(t.opts.workerPath, /^blob:/);
	assert.match(t.opts.corePath, /^blob:.*\.js$/);
	assert.ok(!/^https?:/.test(t.opts.langPath));
	t.pending[0].resolve(result([[['streaming', 95], ['xx', 99], ['junk', 20]], [['2025', 90]]]));
	assert.equal(await p, 'streaming\n2025');
	await ex.terminate();
});

test('worker script blocks every fetch except the language blobs', async () => {
	const t = fakeTesseract();
	const ex = await wasmExtractor(DIR, adapter(), 'deu', 1, t.createWorker);
	const p = ex.run(file, new AbortController().signal);
	await tick();
	await tick();
	const src = await (await fetch(t.opts.workerPath)).text();
	assert.ok(src.endsWith('worker.min.js'), 'prelude then the worker file');
	const calls = [];
	const self = { fetch: async (u) => (calls.push(u), 'ok'), XMLHttpRequest: null };
	new Function('self', src.slice(0, -'worker.min.js'.length))(self);
	assert.equal(await self.fetch(`ff10k-ocr/deu.traineddata.gz`), 'ok');
	assert.match(calls[0], /^blob:/);
	await assert.rejects(self.fetch('https://cdn.jsdelivr.net/npm/x/eng.traineddata.gz'), /no network/);
	await assert.rejects(self.fetch('https://evil.example/deu.traineddata.gz?x'), /no network/);
	t.pending[0].resolve(result([]));
	assert.equal(await p, '');
	await ex.terminate();
});

test('recognize failure gives null; worker is reused', async () => {
	const t = fakeTesseract();
	const ex = await wasmExtractor(DIR, adapter(), 'eng', 1, t.createWorker);
	const p = ex.run(file, new AbortController().signal);
	await tick();
	await tick();
	t.pending[0].reject(new Error('Error in pixReadStream'));
	assert.equal(await p, null);
	const q = ex.run(file, new AbortController().signal);
	await tick();
	await tick();
	t.pending[1].resolve(result([[['hello', 99]]]));
	assert.equal(await q, 'hello');
	assert.equal(t.created.length, 1);
	await ex.terminate();
});

test('abort terminates that worker and replaces it; concurrency capped', async () => {
	const t = fakeTesseract();
	const ex = await wasmExtractor(DIR, adapter(), 'eng', 1, t.createWorker);
	const c = new AbortController();
	const a = ex.run(file, c.signal);
	const b = ex.run(file, new AbortController().signal); // waits: one worker only
	await tick();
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

test('terminate ends busy workers and settles their runs', async () => {
	const t = fakeTesseract();
	const ex = await wasmExtractor(DIR, adapter(), 'eng', 4, t.createWorker);
	const runs = [1, 2, 3].map(() => ex.run(file, new AbortController().signal));
	await tick();
	await tick();
	assert.equal(t.created.length, 3);
	await ex.terminate();
	assert.deepEqual(await Promise.all(runs), [null, null, null]);
	assert.ok(t.created.every((w) => w.dead));
	assert.equal(await ex.run(file, new AbortController().signal), null);
});

test('missing language data or broken start', async () => {
	await assert.rejects(wasmExtractor(DIR, adapter(['worker.min.js']), 'eng', 1, fakeTesseract().createWorker), /language/);
	let n = 0;
	const ex = await wasmExtractor(DIR, adapter(), 'eng', 2, async () => {
		n++;
		throw new Error('core failed');
	});
	assert.equal(await ex.run(file, new AbortController().signal), null);
	assert.equal(await ex.run(file, new AbortController().signal), null);
	assert.equal(n, 1, 'no new worker per image after a failed start');
	await ex.terminate();
});

test('a worker that finishes starting after terminate is ended too', async () => {
	const t = fakeTesseract();
	let release;
	const gate = new Promise((r) => (release = r));
	const ex = await wasmExtractor(DIR, adapter(), 'eng', 1, async (...a) => {
		await gate;
		return t.createWorker(...a);
	});
	const p = ex.run(file, new AbortController().signal);
	await tick();
	await ex.terminate();
	release();
	assert.equal(await p, null);
	await tick();
	assert.ok(t.created[0].dead);
});
