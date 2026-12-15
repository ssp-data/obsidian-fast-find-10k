import { test } from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';

const built = await esbuild.build({ entryPoints: ['src/extract/store.ts'], bundle: true, format: 'esm', write: false, absWorkingDir: new URL('..', import.meta.url).pathname });
const { ExtractedStore } = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));

const P = 'plug/extracted-text.json';
const ent = (text, extractedAt) => ({ mtime: 1, size: 5000, engine: 'tesseract', langs: 'eng', status: 'ok', text, extractedAt });
const file = (entries) => JSON.stringify({ version: 1, entries });

/** In-memory adapter; rename fails when the target exists, like Obsidian's. */
function fakeAdapter(files = {}) {
	const log = [];
	return {
		files,
		log,
		async read(p) {
			if (!(p in files)) throw new Error('ENOENT ' + p);
			return files[p];
		},
		async write(p, d) {
			log.push('write ' + p);
			files[p] = d;
		},
		async exists(p) {
			return p in files;
		},
		async remove(p) {
			log.push('remove ' + p);
			delete files[p];
		},
		async rename(a, b) {
			log.push(`rename ${a} ${b}`);
			if (b in files) throw new Error('EEXIST ' + b);
			files[b] = files[a];
			delete files[a];
		},
	};
}

test('missing file: empty, no write', async () => {
	const a = fakeAdapter();
	const s = new ExtractedStore(a, P);
	await s.load();
	await s.flush();
	assert.deepEqual([...s.entries()], []);
	assert.deepEqual(a.log, []);
});

for (const [name, raw] of [['truncated', '{"version":1,"entries":{"a.png":{'], ['version 2', file({}).replace('1', '2')]]) {
	test(`${name}: empty in memory, file untouched until a set, then kept as .broken`, async () => {
		const a = fakeAdapter({ [P]: raw });
		const s = new ExtractedStore(a, P);
		await s.load();
		assert.equal([...s.entries()].length, 0);
		await s.flush();
		s.remove('x');
		await s.flush();
		assert.equal(a.files[P], raw);
		assert.deepEqual(a.log, []);
		s.set('b.png', ent('hi', 1));
		await s.flush();
		const broken = Object.keys(a.files).filter((k) => k.includes('.broken-'));
		assert.equal(broken.length, 1);
		assert.equal(a.files[broken[0]], raw);
		assert.ok(JSON.parse(a.files[P]).entries['b.png']);
	});
}

test('flush writes tmp then replaces; no tmp left', async () => {
	const a = fakeAdapter();
	const s = new ExtractedStore(a, P);
	await s.load();
	s.set('a.png', ent('one', 1));
	await s.flush();
	assert.equal(a.log[0], 'write ' + P + '.tmp');
	assert.equal(a.log.at(-1), `rename ${P}.tmp ${P}`);
	assert.ok(!(P + '.tmp' in a.files));
	assert.deepEqual(JSON.parse(a.files[P]), { version: 1, entries: { 'a.png': ent('one', 1) } });
});

test('load recovers from tmp when target is missing', async () => {
	const a = fakeAdapter({ [P + '.tmp']: file({ 'a.png': ent('rec', 5) }) });
	const s = new ExtractedStore(a, P);
	await s.load();
	assert.equal(s.get('a.png').text, 'rec');
	await s.flush();
	assert.ok(P in a.files && !(P + '.tmp' in a.files));
});

test('flush merges with disk: newer wins, disk-only kept, removed stays removed', async () => {
	const a = fakeAdapter({ [P]: file({ 'old.png': ent('old', 10), 'gone.png': ent('g', 10), 'same.png': ent('mem', 100) }) });
	const s = new ExtractedStore(a, P);
	await s.load();
	s.remove('gone.png');
	s.set('b.png', ent('b', 50));
	s.set('same.png', ent('mem', 100));
	// another device writes after our load
	a.files[P] = file({ 'old.png': ent('old', 10), 'gone.png': ent('g', 10), 'a.png': ent('a', 200), 'same.png': ent('disk-newer', 300) });
	await s.flush();
	const disk = JSON.parse(a.files[P]).entries;
	assert.deepEqual(Object.keys(disk).sort(), ['a.png', 'b.png', 'old.png', 'same.png']);
	assert.equal(disk['same.png'].text, 'disk-newer');
	assert.equal(s.get('a.png').text, 'a');
	assert.equal(s.get('gone.png'), undefined);
});

test('rename moves the entry; clear empties disk', async () => {
	const a = fakeAdapter({ [P]: file({ 'a.png': ent('x', 1) }) });
	const s = new ExtractedStore(a, P);
	await s.load();
	s.rename('a.png', 'b.png');
	assert.equal(s.get('a.png'), undefined);
	assert.equal(s.get('b.png').text, 'x');
	await s.flush();
	assert.deepEqual(Object.keys(JSON.parse(a.files[P]).entries), ['b.png']);
	await s.clear();
	assert.deepEqual(JSON.parse(a.files[P]).entries, {});
});

test('flush failure keeps dirty and retries', async () => {
	const a = fakeAdapter();
	const s = new ExtractedStore(a, P);
	await s.load();
	s.set('a.png', ent('x', 1));
	const w = a.write;
	a.write = async () => {
		throw new Error('disk full');
	};
	await s.flush();
	a.write = w;
	await s.flush();
	assert.ok(JSON.parse(a.files[P]).entries['a.png']);
});

test('set during an in-flight flush is persisted by the next flush', async () => {
	const a = fakeAdapter();
	const s = new ExtractedStore(a, P);
	await s.load();
	s.set('a.png', ent('a', 1));
	const w = a.write;
	let release;
	a.write = async (p, d) => {
		await new Promise((r) => (release = r));
		return w(p, d);
	};
	const f = s.flush();
	while (!release) await new Promise((r) => setTimeout(r, 0));
	s.set('b.png', ent('b', 2));
	release();
	await f;
	a.write = w;
	assert.equal(s.get('b.png').text, 'b');
	await s.flush();
	assert.deepEqual(Object.keys(JSON.parse(a.files[P]).entries).sort(), ['a.png', 'b.png']);
});

test('two unawaited flushes give a valid file with everything', async () => {
	const a = fakeAdapter();
	const s = new ExtractedStore(a, P);
	await s.load();
	s.set('a.png', ent('a', 1));
	const f1 = s.flush();
	s.set('b.png', ent('b', 2));
	const f2 = s.flush();
	await Promise.all([f1, f2]);
	assert.deepEqual(Object.keys(JSON.parse(a.files[P]).entries).sort(), ['a.png', 'b.png']);
	assert.ok(!(P + '.tmp' in a.files));
});

test('clear during a flush leaves an empty store', async () => {
	const a = fakeAdapter({ [P]: file({ 'old.png': ent('o', 1) }) });
	const s = new ExtractedStore(a, P);
	await s.load();
	s.set('a.png', ent('a', 2));
	const f = s.flush();
	const c = s.clear();
	await Promise.all([f, c]);
	assert.deepEqual(JSON.parse(a.files[P]).entries, {});
	assert.equal([...s.entries()].length, 0);
});

test('invalid entries are dropped on load; disk-only path can be removed', async () => {
	const a = fakeAdapter({ [P]: file({ 'bad.png': null, 'ok.png': ent('ok', 1), 'x.png': ent('x', 1) }) });
	const s = new ExtractedStore(a, P);
	await s.load();
	assert.deepEqual([...s.entries()].map(([k]) => k).sort(), ['ok.png', 'x.png']);
	a.files[P] = file({ 'ok.png': ent('ok', 1), 'other.png': ent('o', 1) });
	s.remove('other.png');
	await s.flush();
	assert.ok(!('other.png' in JSON.parse(a.files[P]).entries));
});

test('refresh: disk copy lacking local entries keeps them and the next flush writes them back', async () => {
	const a = fakeAdapter({ [P]: file({ 'mine.png': ent('mine', 10) }) });
	const s = new ExtractedStore(a, P);
	await s.load();
	assert.equal(s.isDirty(), false);
	a.files[P] = file({ 'theirs.png': ent('theirs', 20) }); // last-writer-wins sync dropped mine.png
	const changed = await s.refresh();
	assert.deepEqual(changed, ['theirs.png']);
	assert.equal(s.get('mine.png').text, 'mine');
	assert.equal(s.isDirty(), true);
	await s.flush();
	const disk = JSON.parse(a.files[P]).entries;
	assert.equal(disk['mine.png'].text, 'mine');
	assert.equal(disk['theirs.png'].text, 'theirs');
});

test('refresh: a disk copy with everything held here leaves the store clean', async () => {
	const a = fakeAdapter({ [P]: file({ 'mine.png': ent('mine', 10) }) });
	const s = new ExtractedStore(a, P);
	await s.load();
	a.files[P] = file({ 'mine.png': ent('mine', 10), 'theirs.png': ent('theirs', 20) });
	await s.refresh();
	assert.equal(s.isDirty(), false);
});
