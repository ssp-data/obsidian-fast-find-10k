import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import esbuild from 'esbuild';

globalThis.window = globalThis;
globalThis.require = createRequire(import.meta.url);
const abs = new URL('..', import.meta.url).pathname;
async function load(entry) {
	const b = await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, absWorkingDir: abs });
	return import('data:text/javascript;base64,' + Buffer.from(b.outputFiles[0].text).toString('base64'));
}
const { detectTesseract, nativeExtractor, nodeExec, effectiveLangs } = await load('src/extract/native.ts');

const LIST = 'List of available languages in "/usr/share/tessdata/" (3):\ndeu\neng\nosd\n';
function fake(present) {
	const calls = [];
	const exec = async (file, args) => {
		calls.push([file, ...args]);
		if (!present.includes(file)) throw new Error('ENOENT');
		if (args[0] === '--version') return { stdout: 'tesseract 5.5.0\n leptonica-1.84\n', stderr: '' };
		return { stdout: LIST, stderr: '' };
	};
	return { exec, calls };
}

test('detect: configured path first, then PATH', async () => {
	const f = fake(['/opt/x/tesseract', 'tesseract']);
	const info = await detectTesseract('/opt/x/tesseract', f.exec);
	assert.equal(info.bin, '/opt/x/tesseract');
	assert.equal(info.version, '5.5.0');
	assert.deepEqual(info.langs, ['deu', 'eng']);
	const g = fake(['/usr/bin/tesseract']);
	const i2 = await detectTesseract('', g.exec);
	assert.equal(i2.bin, '/usr/bin/tesseract');
	assert.deepEqual(g.calls.slice(0, 2).map((c) => c[0]), ['tesseract', '/usr/bin/tesseract']);
});

test('detect: missing binary gives null', async () => {
	assert.equal(await detectTesseract('', fake([]).exec), null);
});

test('language intersection with fallback', () => {
	assert.equal(effectiveLangs('eng+fra+deu', ['deu', 'eng']), 'eng+deu');
	assert.equal(effectiveLangs('fra', ['deu', 'eng']), 'eng');
	assert.equal(effectiveLangs('fra', ['deu']), 'deu');
});

test('extractor: args, id, tsv filter, failure and abort', async () => {
	const tsv = '5\t1\t1\t1\t1\t1\t0\t0\t10\t10\t95\tstreaming\n5\t1\t1\t1\t1\t2\t0\t0\t10\t10\t20\tjunkword\n';
	let seen;
	const info = { bin: 'tesseract', version: '5.5.0', langs: ['deu', 'eng'] };
	const ex = nativeExtractor(info, 'eng+fra', (p) => '/v/' + p, async (file, args, opts) => {
		seen = { file, args, opts };
		return { stdout: tsv, stderr: '' };
	});
	assert.equal(ex.id, 'tesseract 5.5.0 native');
	assert.equal(ex.langs, 'eng');
	const out = await ex.run({ path: 'a.png', mtime: 1, size: 5000 }, new AbortController().signal);
	assert.equal(out, 'streaming');
	assert.deepEqual(seen.args, ['/v/a.png', 'stdout', '-l', 'eng', 'tsv']);
	assert.equal(seen.opts.env.OMP_THREAD_LIMIT, '1');
	assert.equal(seen.opts.maxBuffer, 64 * 1024 * 1024);

	const warn = nativeExtractor(info, 'eng', (p) => p, async () => ({ stdout: tsv, stderr: 'Error in pixReadStream: bad' }));
	assert.equal(await warn.run({ path: 'a.png', mtime: 1, size: 5000 }, new AbortController().signal), 'streaming');
	const bad = nativeExtractor(info, 'eng', (p) => p, async () => { throw new Error('exit 1'); });
	assert.equal(await bad.run({ path: 'a.png', mtime: 1, size: 5000 }, new AbortController().signal), null);

	const hang = nativeExtractor(info, 'eng', (p) => p, (_f, _a, o) =>
		new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted')))));
	const c = new AbortController();
	const p = hang.run({ path: 'a.png', mtime: 1, size: 5000 }, c.signal);
	c.abort();
	assert.equal(await p, null);
});

test('nodeExec is null off desktop', () => {
	assert.equal(nodeExec(false), null);
});

let hasTess = true;
try {
	execFileSync('tesseract', ['--version'], { stdio: 'ignore' });
} catch {
	hasTess = false;
}
const fx = (n) => abs + 'test/fixtures/ocr/' + n;

test('real tesseract: reads fixture, broken file gives null', { skip: !hasTess }, async () => {
	const info = await detectTesseract('', nodeExec(true));
	assert.ok(info);
	const ex = nativeExtractor(info, 'eng', (p) => p, nodeExec(true));
	const ok = await ex.run({ path: fx('text.png'), mtime: 1, size: 5000 }, new AbortController().signal);
	assert.match(ok, /streaming/);
	assert.equal(await ex.run({ path: fx('broken.png'), mtime: 1, size: 100 }, new AbortController().signal), null);
});

let hasMagick = true;
try {
	execFileSync('magick', ['-version'], { stdio: 'ignore' });
} catch {
	hasMagick = false;
}
test('real tesseract: abort kills the child', { skip: !hasTess || !hasMagick }, async () => {
	const big = '/tmp/ff10k-big-ocr.png';
	execFileSync('magick', ['-size', '6000x6000', 'plasma:fractal', big]);
	const real = nodeExec(true);
	let pid;
	const wrapped = async (f, a, o) => {
		const p = real(f, a, o);
		return p;
	};
	// capture the pid through a spy on child_process.execFile
	const cp = globalThis.require('child_process');
	const orig = cp.execFile;
	cp.execFile = (...args) => {
		const ch = orig(...args);
		pid = ch.pid;
		return ch;
	};
	try {
		const info = await detectTesseract('', real);
		pid = undefined;
		const ex = nativeExtractor(info, 'eng', (p) => p, wrapped);
		const c = new AbortController();
		const p = ex.run({ path: big, mtime: 1, size: 9e6 }, c.signal);
		await new Promise((r) => setTimeout(r, 50));
		c.abort();
		assert.equal(await p, null);
		assert.ok(pid);
		await new Promise((r) => setTimeout(r, 200));
		assert.throws(() => process.kill(pid, 0));
	} finally {
		cp.execFile = orig;
		rmSync(big, { force: true });
	}
});

test('binary gone (ENOENT/EACCES) throws ExtractorUnavailableError', async () => {
	const info = { bin: '/gone/tesseract', version: '5.5.0', langs: ['eng'] };
	for (const code of ['ENOENT', 'EACCES']) {
		const ex = nativeExtractor(info, 'eng', (p) => p, async () => {
			throw Object.assign(new Error('spawn ' + code), { code });
		});
		await assert.rejects(ex.run({ path: 'a.png', mtime: 1, size: 5000 }, new AbortController().signal), (e) => e.name === 'ExtractorUnavailableError' && e.message.includes(code));
	}
});
