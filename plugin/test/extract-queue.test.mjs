import { test } from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';

globalThis.window = globalThis;
const abs = new URL('..', import.meta.url).pathname;
async function load(entry) {
	const b = await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, absWorkingDir: abs });
	return import('data:text/javascript;base64,' + Buffer.from(b.outputFiles[0].text).toString('base64'));
}
const { diff, extractKind } = await load('src/extract/files.ts');
const { ExtractQueue } = await load('src/extract/queue.ts');

/** Minimal in-memory store with the ExtractedStore surface the queue uses. */
function fakeStore(init = {}) {
	const m = new Map(Object.entries(init));
	return {
		m,
		flushes: 0,
		get: (p) => m.get(p),
		set: (p, e) => m.set(p, e),
		remove: (p) => m.delete(p),
		rename(a, b) {
			if (m.has(a)) m.set(b, m.get(a));
			m.delete(a);
		},
		entries: () => m.entries(),
		async flush() {
			this.flushes++;
		},
	};
}
const ent = (o = {}) => ({ mtime: 1, size: 5000, engine: 'x', langs: '', status: 'ok', text: 't', extractedAt: 1, ...o });
const st = (path, mtime = 1, size = 5000) => ({ path, mtime, size });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
	const t = Date.now();
	while (!fn()) {
		if (Date.now() - t > ms) throw new Error('timeout waiting');
		await tick(2);
	}
}

function mk(over = {}) {
	const store = over.store ?? fakeStore();
	const calls = { result: [], remove: [] };
	const files = over.files ?? new Map();
	const q = new ExtractQueue({
		store,
		extractors: over.extractors ?? [],
		concurrency: over.concurrency ?? 2,
		timeoutMs: over.timeoutMs ?? 1000,
		stat: (p) => files.get(p) ?? null,
		onResult: (p, m, t) => calls.result.push([p, m, t]),
		onRemove: (p) => calls.remove.push(p),
	});
	return { q, store, calls, files };
}

test('extractKind', () => {
	assert.equal(extractKind('a/b.PNG'), 'image');
	assert.equal(extractKind('x.pdf'), 'pdf');
	assert.equal(extractKind('x.md'), null);
	assert.equal(extractKind('dir.png/x'), null);
});

test('diff: new, changed, gone; PDFs first; images newest first; failed/empty unchanged not redone', () => {
	const store = fakeStore({
		'same.png': ent(),
		'bad.png': ent({ status: 'failed', text: '' }),
		'nil.png': ent({ status: 'empty', text: '' }),
		'chg.png': ent({ mtime: 1 }),
		'sz.png': ent({ size: 1 }),
		'del.png': ent(),
	});
	const files = [
		st('same.png'), st('bad.png'), st('nil.png'),
		st('chg.png', 9), st('sz.png', 1, 6000),
		st('new-old.png', 2), st('new-new.png', 50), st('doc.pdf', 1), st('note.md', 9),
	];
	const { todo, gone } = diff(files, store);
	assert.deepEqual(todo.map((f) => f.path), ['doc.pdf', 'new-new.png', 'chg.png', 'new-old.png', 'sz.png']);
	assert.deepEqual(gone, ['del.png']);
});

test('small image is stored empty without running an extractor', async () => {
	let runs = 0;
	const { q, store, calls } = mk({ extractors: [{ kind: 'image', id: 'ocr', run: async () => (runs++, 'x') }] });
	q.enqueue([st('icon.png', 1, 100)]);
	assert.equal(runs, 0);
	const e = store.get('icon.png');
	assert.equal(e.status, 'empty');
	assert.equal(e.engine, 'skip:small');
	assert.equal(calls.result.length, 0);
	await q.stop();
});

test('concurrency 2 never exceeds 2 in flight', async () => {
	let cur = 0, max = 0;
	const ex = { kind: 'image', id: 'ocr', langs: 'eng', run: async () => { cur++; max = Math.max(max, cur); await tick(10); cur--; return 'hello'; } };
	const { q, store, files } = mk({ extractors: [ex] });
	const fs = Array.from({ length: 8 }, (_, i) => st(`i${i}.png`, i + 1));
	fs.forEach((f) => files.set(f.path, f));
	q.enqueue(fs);
	await until(() => store.m.size === 8);
	assert.equal(max, 2);
	assert.equal(store.get('i0.png').langs, 'eng');
	assert.equal(store.get('i0.png').engine, 'ocr');
	await q.stop();
});

test('timeout stores failed and the queue continues', async () => {
	const ex = { kind: 'image', id: 'ocr', run: (f, signal) => f.path === 'slow.png' ? new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))) : Promise.resolve('ok text') };
	const { q, store, files, calls } = mk({ extractors: [ex], timeoutMs: 20, concurrency: 1 });
	for (const f of [st('slow.png', 5), st('fast.png', 4)]) files.set(f.path, f);
	q.enqueue([...files.values()]);
	await until(() => store.m.size === 2);
	assert.equal(store.get('slow.png').status, 'failed');
	assert.equal(store.get('fast.png').status, 'ok');
	assert.deepEqual(calls.result.map((r) => r[0]), ['fast.png']);
	await q.stop();
});

test('null -> failed, empty string -> empty, neither reaches onResult', async () => {
	const ex = { kind: 'image', id: 'ocr', run: async (f) => (f.path === 'n.png' ? null : '') };
	const { q, store, files, calls } = mk({ extractors: [ex] });
	for (const f of [st('n.png'), st('e.png')]) files.set(f.path, f);
	q.enqueue([...files.values()]);
	await until(() => store.m.size === 2);
	assert.equal(store.get('n.png').status, 'failed');
	assert.equal(store.get('e.png').status, 'empty');
	assert.equal(calls.result.length, 0);
	await q.stop();
});

test('a stale ok entry that now yields empty triggers onRemove', async () => {
	const store = fakeStore({ 'a.png': ent({ mtime: 1 }) });
	const ex = { kind: 'image', id: 'ocr', run: async () => '' };
	const { q, files, calls } = mk({ store, extractors: [ex] });
	files.set('a.png', st('a.png', 2));
	q.enqueue([st('a.png', 2)]);
	await until(() => store.get('a.png').mtime === 2);
	assert.deepEqual(calls.remove, ['a.png']);
	await q.stop();
});

test('file modified during its job: result discarded, file re-run once', async () => {
	let runs = 0;
	const { q, store, files, calls } = mk({ extractors: [{ kind: 'image', id: 'ocr', run: async (f) => { runs++; await tick(10); if (runs === 1) files.set('a.png', st('a.png', 2)); return 'v' + f.mtime; } }] });
	files.set('a.png', st('a.png', 1));
	q.enqueue([st('a.png', 1)]);
	await until(() => calls.result.length === 1);
	assert.equal(runs, 2);
	assert.deepEqual(calls.result, [['a.png', 2, 'v2']]);
	assert.equal(store.get('a.png').mtime, 2);
	await q.stop();
});

test('file deleted during its job: nothing stored, onRemove called', async () => {
	const { q, store, files, calls } = mk({ extractors: [{ kind: 'image', id: 'ocr', run: async () => { await tick(10); files.delete('a.png'); return 'x'; } }] });
	files.set('a.png', st('a.png'));
	q.enqueue([st('a.png')]);
	await until(() => calls.remove.length === 1);
	assert.equal(store.m.size, 0);
	assert.equal(calls.result.length, 0);
	await q.stop();
});

test('forget during a job aborts it and stores nothing', async () => {
	let aborted = false;
	const { q, store, files, calls } = mk({ extractors: [{ kind: 'image', id: 'ocr', run: (f, s) => new Promise((r) => s.addEventListener('abort', () => { aborted = true; r('x'); })) }] });
	files.set('a.png', st('a.png'));
	q.enqueue([st('a.png')]);
	await tick();
	q.forget('a.png');
	await until(() => aborted);
	await tick();
	assert.equal(store.m.size, 0);
	assert.deepEqual(calls.remove, ['a.png']);
	await q.stop();
});

test('renamed during its job: entry stored under the new path', async () => {
	let q0;
	const ex = { kind: 'image', id: 'ocr', run: async () => { await tick(10); q0.rename('a.png', 'b.png'); files.delete('a.png'); files.set('b.png', st('b.png')); return 'txt'; } };
	const m = mk({ extractors: [ex] });
	q0 = m.q;
	var files = m.files;
	files.set('a.png', st('a.png'));
	m.q.enqueue([st('a.png')]);
	await until(() => m.calls.result.length === 1);
	assert.equal(m.calls.result[0][0], 'b.png');
	assert.ok(m.store.get('b.png'));
	assert.equal(m.store.get('a.png'), undefined);
	await m.q.stop();
});

test('stop aborts in-flight jobs, stores nothing for them and flushes', async () => {
	let signal;
	const { q, store, files } = mk({ extractors: [{ kind: 'image', id: 'ocr', run: (f, s) => { signal = s; return new Promise((r) => s.addEventListener('abort', () => r('late'))); } }] });
	files.set('a.png', st('a.png'));
	q.enqueue([st('a.png')]);
	await tick();
	await q.stop();
	assert.equal(signal.aborted, true);
	assert.equal(store.m.size, 0);
	assert.ok(store.flushes >= 1);
});

test('pause lets running jobs finish and starts no new ones', async () => {
	let started = 0;
	const { q, store, files } = mk({ concurrency: 1, extractors: [{ kind: 'image', id: 'ocr', run: async () => { started++; await tick(15); return 'x'; } }] });
	for (const f of [st('a.png', 3), st('b.png', 2), st('c.png', 1)]) files.set(f.path, f);
	q.enqueue([...files.values()]);
	await tick(2);
	q.pause();
	await tick(60);
	assert.equal(started, 1);
	assert.equal(store.m.size, 1);
	assert.equal(q.status().paused, true);
	q.resume();
	await until(() => store.m.size === 3);
	await q.stop();
});

test('flush after 50 results; ETA null until 3 jobs done', async () => {
	const { q, store, files } = mk({ concurrency: 4, extractors: [{ kind: 'image', id: 'ocr', run: async () => 'x' }] });
	const fs = Array.from({ length: 50 }, (_, i) => st(`i${i}.png`, i + 1));
	fs.forEach((f) => files.set(f.path, f));
	assert.equal(q.status().etaSec, null);
	q.enqueue(fs);
	await until(() => store.m.size === 50);
	assert.equal(store.flushes, 1);
	assert.equal(q.status().done, 50);
	assert.notEqual(q.status().etaSec, null);
	await q.stop();
});

test('extractor ignoring the signal: timeout frees the slot, next job runs, stop resolves', async () => {
	const ex = { kind: 'image', id: 'ocr', run: (f) => (f.path === 'hang.png' ? new Promise(() => {}) : Promise.resolve('fine')) };
	const { q, store, files } = mk({ extractors: [ex], timeoutMs: 20, concurrency: 1 });
	for (const f of [st('hang.png', 5), st('next.png', 4)]) files.set(f.path, f);
	q.enqueue([...files.values()]);
	await until(() => store.m.size === 2);
	assert.equal(store.get('hang.png').status, 'failed');
	assert.equal(store.get('next.png').status, 'ok');
	q.enqueue([st('hang2.png', 9)]);
	files.set('hang2.png', st('hang2.png', 9));
	ex.run = () => new Promise(() => {});
	await tick();
	await Promise.race([q.stop(), tick(500).then(() => { throw new Error('stop hung'); })]);
});

test('forget then re-create during a running job: re-extracted', async () => {
	let runs = 0;
	const ex = { kind: 'image', id: 'ocr', run: async () => { runs++; await tick(15); return 'v' + runs; } };
	const { q, store, files } = mk({ extractors: [ex], concurrency: 1 });
	files.set('a.png', st('a.png', 1));
	q.enqueue([st('a.png', 1)]);
	await tick(2);
	q.forget('a.png');
	files.set('a.png', st('a.png', 2));
	q.enqueue([st('a.png', 2)]);
	await until(() => store.get('a.png')?.mtime === 2);
	assert.equal(runs, 2);
	await q.stop();
});

test('rename does not mutate the caller FileStat', async () => {
	const { q } = mk({ extractors: [{ kind: 'image', id: 'ocr', run: async () => 'x' }], concurrency: 1 });
	q.pause();
	const f = st('a.png');
	q.enqueue([f]);
	q.rename('a.png', 'b.png');
	assert.equal(f.path, 'a.png');
	await q.stop();
});

test('setConcurrency 1 -> 3 while queued runs up to 3 in flight', async () => {
	let cur = 0, max = 0;
	const ex = { kind: 'image', id: 'ocr', run: async () => { cur++; max = Math.max(max, cur); await tick(20); cur--; return 'x'; } };
	const { q, store, files } = mk({ extractors: [ex], concurrency: 1 });
	const fs = Array.from({ length: 6 }, (_, i) => st(`i${i}.png`, i + 1));
	fs.forEach((f) => files.set(f.path, f));
	q.enqueue(fs);
	assert.equal(max, 1);
	q.setConcurrency(3);
	await until(() => store.m.size === 6);
	assert.equal(max, 3);
	await q.stop();
});

test('engine unavailable: nothing stored, file kept first, queue paused with error; resume re-runs it', async () => {
	const { ExtractorUnavailableError } = await load('src/extract/queue.ts');
	let broken = true;
	const seen = [];
	const ex = {
		kind: 'image',
		id: 'ocr',
		run: async (f) => {
			seen.push(f.path);
			if (broken) throw new ExtractorUnavailableError('worker failed to start');
			return 'text ' + f.path;
		},
	};
	const { q, store, files } = mk({ extractors: [ex], concurrency: 1 });
	for (const f of [st('a.png', 2), st('b.png', 1)]) files.set(f.path, f);
	q.enqueue([...files.values()]);
	await until(() => q.status().paused);
	assert.equal(store.m.size, 0);
	assert.deepEqual(seen, ['a.png']);
	const s = q.status();
	assert.equal(s.error, 'worker failed to start');
	assert.equal(s.done, 0);
	assert.equal(s.total, 2);
	broken = false;
	q.resume();
	assert.equal(q.status().error, null);
	await until(() => store.m.size === 2);
	assert.deepEqual(seen, ['a.png', 'a.png', 'b.png']);
	assert.equal(store.get('a.png').status, 'ok');
	await q.stop();
});

test('file gone during its job: an older entry stays in the store (removed only by a delete event)', async () => {
	const store = fakeStore({ 'a.png': ent({ text: 'old' }) });
	const { q, files, calls } = mk({ store, extractors: [{ kind: 'image', id: 'ocr', run: async () => { await tick(10); files.delete('a.png'); return 'x'; } }] });
	files.set('a.png', st('a.png', 2));
	q.enqueue([st('a.png', 2)]);
	await until(() => calls.remove.length === 1);
	assert.equal(store.get('a.png').text, 'old');
	await q.stop();
});

test('enqueue with front: a live event runs before the backlog', async () => {
	const order = [];
	const ex = { kind: 'image', id: 'ocr', run: async (f) => { order.push(f.path); await tick(2); return 'w'; } };
	const { q, files } = mk({ extractors: [ex], concurrency: 1 });
	const backlog = Array.from({ length: 5 }, (_, i) => st(`b${i}.png`, 10 - i));
	backlog.forEach((f) => files.set(f.path, f));
	files.set('new.png', st('new.png', 99));
	q.pause();
	q.enqueue(backlog);
	q.enqueue([st('b3.png', 7), st('new.png', 99)], true);
	q.resume();
	await until(() => order.length === 6);
	assert.deepEqual(order.slice(0, 2), ['new.png', 'b3.png']);
	assert.equal(new Set(order).size, 6);
	await q.stop();
});
