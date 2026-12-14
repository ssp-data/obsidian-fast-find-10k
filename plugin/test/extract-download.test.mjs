import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import esbuild from 'esbuild';

globalThis.window = globalThis;
const abs = new URL('..', import.meta.url).pathname;
async function load(entry) {
	const b = await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, absWorkingDir: abs });
	return import('data:text/javascript;base64,' + Buffer.from(b.outputFiles[0].text).toString('base64'));
}
const { ensureAssets } = await load('src/extract/download.ts');
const { TESSERACT_JS_VERSION, CORE_ASSETS, langAsset, wasmAssets } = await load('src/extract/assets.ts');

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const ab = (s) => {
	const u = new TextEncoder().encode(s);
	return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
};
function asset(name, body) {
	return { name, url: `https://cdn.example/${name}`, sha256: sha(Buffer.from(body)), bytes: Buffer.byteLength(body) };
}

/** In-memory DataAdapter: files as ArrayBuffers, folders as a set. */
function fakeAdapter(files = {}) {
	const m = new Map(Object.entries(files).map(([k, v]) => [k, ab(v)]));
	const dirs = new Set();
	return {
		m,
		dirs,
		writes: [],
		removed: [],
		async exists(p) {
			return m.has(p) || dirs.has(p);
		},
		async mkdir(p) {
			dirs.add(p);
		},
		async readBinary(p) {
			if (!m.has(p)) throw new Error('ENOENT ' + p);
			return m.get(p);
		},
		async writeBinary(p, data) {
			this.writes.push(p);
			m.set(p, data);
		},
		async remove(p) {
			this.removed.push(p);
			m.delete(p);
		},
		async rename(a, b) {
			if (m.has(b)) throw new Error('EEXIST ' + b);
			m.set(b, m.get(a));
			m.delete(a);
		},
	};
}

function fakeFetch(bodies) {
	const calls = [];
	const fn = (req) => {
		const url = typeof req === 'string' ? req : req.url;
		calls.push(url);
		const body = bodies[url];
		if (body === undefined) return Promise.resolve({ status: 404, arrayBuffer: new ArrayBuffer(0) });
		return Promise.resolve({ status: 200, arrayBuffer: ab(body) });
	};
	return { fn, calls };
}

test('downloads missing assets, creates the folder, reports byte progress', async () => {
	const a = asset('a.js', 'alpha');
	const b = asset('b.gz', 'bravo!!');
	const ad = fakeAdapter();
	const f = fakeFetch({ [a.url]: 'alpha', [b.url]: 'bravo!!' });
	const progress = [];
	await ensureAssets(ad, 'p/ocr', [a, b], f.fn, (d, t) => progress.push([d, t]));
	assert.ok(ad.dirs.has('p/ocr'));
	assert.deepEqual(f.calls, [a.url, b.url]);
	assert.equal(new TextDecoder().decode(ad.m.get('p/ocr/a.js')), 'alpha');
	assert.equal(new TextDecoder().decode(ad.m.get('p/ocr/b.gz')), 'bravo!!');
	assert.deepEqual(ad.writes, ['p/ocr/a.js.tmp', 'p/ocr/b.gz.tmp'], 'written under a temp name');
	assert.deepEqual([...ad.m.keys()].filter((k) => k.endsWith('.tmp')), []);
	assert.deepEqual(progress.at(0), [0, 12]);
	assert.deepEqual(progress.at(-1), [12, 12]);
	for (let i = 1; i < progress.length; i++) assert.ok(progress[i][0] >= progress[i - 1][0]);
});

test('skips files whose hash matches; replaces a stale one', async () => {
	const a = asset('a.js', 'alpha');
	const b = asset('b.gz', 'bravo');
	const ad = fakeAdapter({ 'p/ocr/a.js': 'alpha', 'p/ocr/b.gz': 'old bravo' });
	ad.dirs.add('p/ocr');
	const f = fakeFetch({ [a.url]: 'alpha', [b.url]: 'bravo' });
	const progress = [];
	await ensureAssets(ad, 'p/ocr', [a, b], f.fn, (d, t) => progress.push([d, t]));
	assert.deepEqual(f.calls, [b.url]);
	assert.equal(new TextDecoder().decode(ad.m.get('p/ocr/b.gz')), 'bravo');
	assert.deepEqual(progress.at(-1), [10, 10]);

	const again = fakeFetch({});
	await ensureAssets(ad, 'p/ocr', [a, b], again.fn, () => {});
	assert.deepEqual(again.calls, [], 'all present: no network');
});

test('bad hash: deletes the file and throws, earlier files kept', async () => {
	const a = asset('a.js', 'alpha');
	const b = asset('b.gz', 'bravo');
	const ad = fakeAdapter({ 'p/ocr/b.gz': 'stale' });
	const f = fakeFetch({ [a.url]: 'alpha', [b.url]: 'tampered' });
	await assert.rejects(ensureAssets(ad, 'p/ocr', [a, b], f.fn, () => {}), /sha-?256|hash/i);
	assert.ok(ad.m.has('p/ocr/a.js'));
	assert.ok(!ad.m.has('p/ocr/b.gz'), 'file failing the check is gone');
	assert.ok(ad.removed.includes('p/ocr/b.gz'));
});

test('a write that does not read back verified is deleted and throws', async () => {
	const a = asset('a.js', 'alpha');
	const ad = fakeAdapter();
	ad.writeBinary = async function (p) {
		this.m.set(p, ab('alp')); // truncated on disk
	};
	await assert.rejects(ensureAssets(ad, 'p/ocr', [a], fakeFetch({ [a.url]: 'alpha' }).fn, () => {}));
	assert.ok(!ad.m.has('p/ocr/a.js'));
	assert.ok(!ad.m.has('p/ocr/a.js.tmp'));
});

test('a crash mid-write leaves the final name untouched', async () => {
	const a = asset('a.js', 'alpha');
	const ad = fakeAdapter({ 'p/ocr/a.js': 'old' });
	ad.writeBinary = async function (p) {
		this.m.set(p, ab('al'));
		throw new Error('crash');
	};
	await assert.rejects(ensureAssets(ad, 'p/ocr', [a], fakeFetch({ [a.url]: 'alpha' }).fn, () => {}), /crash/);
	assert.equal(new TextDecoder().decode(ad.m.get('p/ocr/a.js')), 'old', 'final name untouched');
	assert.equal(ad.m.has('p/ocr/a.js.tmp'), true, 'only the temp file is partial');
});

test('HTTP error and fetch failure throw without writing', async () => {
	const a = asset('a.js', 'alpha');
	const ad = fakeAdapter();
	await assert.rejects(ensureAssets(ad, 'p/ocr', [a], fakeFetch({}).fn, () => {}), /404/);
	await assert.rejects(
		ensureAssets(ad, 'p/ocr', [a], () => Promise.reject(new Error('offline')), () => {}),
		/offline/,
	);
	assert.equal(ad.writes.length, 0);
});

test('requests ask requestUrl not to throw so the status is checked here', async () => {
	const a = asset('a.js', 'alpha');
	let seen;
	await ensureAssets(fakeAdapter(), 'p/ocr', [a], (req) => {
		seen = req;
		return Promise.resolve({ status: 200, arrayBuffer: ab('alpha') });
	}, () => {});
	assert.equal(seen.url, a.url);
	assert.equal(seen.method, 'GET');
	assert.equal(seen.throw, false);
});

test('assets: pinned version matches the bundled npm package, jsDelivr URLs, eng and deu', () => {
	const pkg = JSON.parse(readFileSync(new URL('../node_modules/tesseract.js/package.json', import.meta.url)));
	assert.equal(TESSERACT_JS_VERSION, pkg.version);
	assert.equal(pkg.dependencies['tesseract.js-core'].replace(/^[\^~]/, ''), CORE_ASSETS.find((x) => x.name.includes('core')).url.match(/tesseract\.js-core@([\d.]+)/)[1]);
	const all = [...CORE_ASSETS, langAsset('eng'), langAsset('deu')];
	for (const x of all) {
		assert.match(x.url, /^https:\/\/cdn\.jsdelivr\.net\/npm\/(@[^/]+\/)?[^/@]+@\d+\.\d+\.\d+\//);
		assert.match(x.sha256, /^[0-9a-f]{64}$/);
		assert.ok(x.bytes > 1000);
		assert.ok(!x.name.includes('/'));
	}
	assert.equal(new Set(all.map((x) => x.name)).size, all.length);
	assert.equal(langAsset('xx'), null);
	assert.deepEqual(wasmAssets('eng+fra+deu').map((x) => x.name), [...CORE_ASSETS.map((x) => x.name), 'eng.traineddata.gz', 'deu.traineddata.gz']);
	assert.deepEqual(wasmAssets('fra').map((x) => x.name).at(-1), 'eng.traineddata.gz');
});
