// Runs the real worker bundle in a Node worker thread with a tiny `self`/`postMessage` shim.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { buildWorker } from '../esbuild.config.mjs';

const SHIM = `
const { parentPort } = require('node:worker_threads');
globalThis.self = globalThis;
globalThis.postMessage = (m) => parentPort.postMessage(m);
parentPort.on('message', (data) => globalThis.onmessage({ data }));
`;

const config = {
	weights: { title: 100, alias: 90, h1: 60, h2: 50, h3: 40, tag: 30, link: 20, path: 15, body: 10 },
	fuzzy: { enabled: true, loose: false },
	partial: 'whenFew',
	downrankedFolders: [],
	downrankFactor: 0.3,
	fewThreshold: 5,
};

test('worker bundle answers init, upsert, search, stale and errors', async () => {
	const w = new Worker(SHIM + (await buildWorker()), { eval: true });
	const replies = [];
	const waitFor = (pred, ms = 2000) =>
		new Promise((resolve, reject) => {
			const deadline = Date.now() + ms;
			const check = () => {
				const r = replies.find(pred);
				if (r) resolve(r);
				else if (Date.now() > deadline) reject(new Error(`no matching reply within ${ms} ms`));
				else setTimeout(check, 5);
			};
			check();
		});
	w.on('message', (m) => replies.push(m));
	try {
		w.postMessage({ t: 'init', id: 1, config });
		w.postMessage({
			t: 'upsert',
			docs: [
				{ path: 'a/Obsidian Troubleshooting.md', mtime: 1, text: '# x' },
				{ path: 'b/Søren Café Notes.md', mtime: 1, text: '💡 Grüße zum airflow scheduler' },
			],
		});
		w.postMessage({ t: 'search', id: 2, query: 'obsidian', mode: 'all', limit: 10, debug: false });
		w.postMessage({ t: 'search', id: 3, query: 'obsidian trouble', mode: 'all', limit: 10, debug: false });
		w.postMessage({ t: 'ghosts', ghosts: 'not an array' });
		w.postMessage({ t: 'vectors', dims: 3, paths: ['a'], data: new Float32Array([1, 2]) });
		w.postMessage({ t: 'stats', id: 4 });

		assert.deepEqual(await waitFor((m) => m.t === 'ready'), { t: 'ready', id: 1 });
		assert.deepEqual(await waitFor((m) => m.t === 'upserted'), { t: 'upserted', count: 2, total: 2 });
		assert.equal((await waitFor((m) => m.t === 'results' && m.id === 2)).stale, true);
		const res = (await waitFor((m) => m.t === 'results' && m.id === 3)).res;
		assert.equal(res.hits[0].title, 'Obsidian Troubleshooting');
		assert.ok(res.elapsedUs > 0, `elapsedUs measured: ${res.elapsedUs}`);
		assert.equal(typeof (await waitFor((m) => m.t === 'error')).message, 'string');
		assert.equal((await waitFor((m) => m.t === 'vectorsSet')).ok, false);
		const stats = await waitFor((m) => m.t === 'stats');
		assert.deepEqual([stats.id, stats.docs], [4, 2]);
		assert.ok(stats.wasmBytes >= 1 << 20, `wasm memory reported: ${stats.wasmBytes}`);

		// Ranges arrive as UTF-16 offsets: '💡' and 'ü'/'ß' shift the excerpt. The title's 'ø'
		// folds to 'o' (letter table, 2026-11-03), so titleNorm is plain ASCII here.
		w.postMessage({ t: 'search', id: 5, query: 'cafe', mode: 'all', limit: 10, debug: false });
		const title = (await waitFor((m) => m.t === 'results' && m.id === 5)).res.hits[0];
		assert.equal(title.titleNorm, 'soren cafe notes');
		assert.deepEqual(title.titleRanges.map(([a, b]) => title.titleNorm.slice(a, b)), ['cafe']);
		w.postMessage({ t: 'search', id: 6, query: 'scheduler', mode: 'all', limit: 10, debug: false });
		const body = (await waitFor((m) => m.t === 'results' && m.id === 6)).res.hits[0];
		assert.ok(body.excerpt, 'body hit has an excerpt');
		assert.deepEqual(body.excerpt.ranges.map(([a, b]) => body.excerpt.text.slice(a, b)), ['scheduler']);

		w.postMessage({ t: 'clear' });
		w.postMessage({ t: 'stats', id: 7 });
		assert.equal((await waitFor((m) => m.t === 'stats' && m.id === 7)).docs, 0);

		// After the idle warm-up has run, the engine still answers normally.
		w.postMessage({ t: 'upsert', docs: [{ path: 'c/Warm Note.md', mtime: 1, text: '# warm' }] });
		await new Promise((r) => setTimeout(r, 250));
		w.postMessage({ t: 'search', id: 8, query: 'warm', mode: 'all', limit: 10, debug: false });
		assert.equal((await waitFor((m) => m.t === 'results' && m.id === 8)).res.hits[0].title, 'Warm Note');

		// A scope limits scoped searches only ("search inside a base"); null clears it.
		w.postMessage({ t: 'upsert', docs: [{ path: 'c/Other Note.md', mtime: 1, text: 'warm words' }] });
		w.postMessage({ t: 'scope', paths: ['c/Other Note.md'] });
		const titles = async (id, query, scoped) => {
			w.postMessage({ t: 'search', id, query, mode: 'all', limit: 10, debug: false, ...(scoped ? { scoped } : {}) });
			return (await waitFor((m) => m.t === 'results' && m.id === id)).res.hits.map((h) => h.title).sort();
		};
		assert.deepEqual(await titles(20, 'warm', true), ['Other Note']);
		assert.deepEqual(await titles(21, '', true), ['Other Note'], 'empty query lists the scope');
		assert.deepEqual(await titles(22, 'warm', false), ['Other Note', 'Warm Note'], 'unscoped search ignores the scope');
		w.postMessage({ t: 'scope', paths: null });
		assert.deepEqual(await titles(23, 'warm', true), ['Other Note', 'Warm Note'], 'cleared scope: the whole index');
		assert.equal(replies.filter((m) => m.t === 'error').length, 1, 'only the bad ghosts message errored');
	} finally {
		await w.terminate();
	}
});

// Makes the wasm export behind WasmEngine.warm_up throw once (as a wasm trap would).
const FAILING_WARM_UP = `
const realInstantiate = WebAssembly.instantiate;
WebAssembly.instantiate = async (...args) => {
	const r = await realInstantiate(...args);
	const real = r.instance.exports.wasmengine_warm_up;
	let failed = false;
	const exports = {
		...r.instance.exports,
		wasmengine_warm_up: (...a) => {
			if (failed) return real(...a);
			failed = true;
			throw new Error('forced warm_up trap');
		},
	};
	return { instance: { exports }, module: r.module };
};
`;

test('a failing idle warm-up does not wedge the worker', async () => {
	const w = new Worker(SHIM + FAILING_WARM_UP + (await buildWorker()), { eval: true });
	const replies = [];
	w.on('message', (m) => replies.push(m));
	const waitFor = (pred, ms = 2000) =>
		new Promise((resolve, reject) => {
			const deadline = Date.now() + ms;
			const check = () => {
				const r = replies.find(pred);
				if (r) resolve(r);
				else if (Date.now() > deadline) reject(new Error(`no matching reply within ${ms} ms`));
				else setTimeout(check, 5);
			};
			check();
		});
	try {
		w.postMessage({ t: 'init', id: 1, config });
		w.postMessage({ t: 'upsert', docs: [{ path: 'Obsidian Troubleshooting.md', mtime: 1, text: '# x' }] });
		await waitFor((m) => m.t === 'upserted');
		// the warm-up runs (and throws) 100 ms after the upsert
		const err = await waitFor((m) => m.t === 'error');
		assert.match(err.message, /forced warm_up trap/);
		w.postMessage({ t: 'search', id: 2, query: 'obsidian', mode: 'all', limit: 10, debug: false });
		assert.equal((await waitFor((m) => m.t === 'results' && m.id === 2)).res.hits[0].title, 'Obsidian Troubleshooting');
	} finally {
		await w.terminate();
	}
});
