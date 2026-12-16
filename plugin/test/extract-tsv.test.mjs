import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import esbuild from 'esbuild';

const built = await esbuild.build({ entryPoints: ['src/extract/tsv.ts'], bundle: true, format: 'esm', write: false, absWorkingDir: new URL('..', import.meta.url).pathname });
const { filterTsv, filterWords } = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
const fx = (n) => readFileSync(new URL(`./fixtures/ocr/${n}.tsv`, import.meta.url), 'utf8');

test('photos yield no text', () => {
	assert.equal(filterTsv(fx('photo-33')), '');
	assert.equal(filterTsv(fx('photo-24')), '');
});

test('screenshot keeps real words, drops short tokens', () => {
	const out = filterTsv(fx('screenshot-13'));
	assert.match(out, /Zettelkasten/);
	assert.match(out, /Luhmann/);
	assert.ok(out.includes('\n'));
	for (const tok of out.split(/\s+/).filter(Boolean)) {
		const letters = (tok.match(/\p{L}/gu) ?? []).length;
		const digits = (tok.match(/\p{Nd}/gu) ?? []).length;
		assert.ok(letters >= 3 || (letters === 0 && digits >= 2), `token ${tok}`);
	}
});

test('sketchnote is filtered without throwing', () => {
	assert.equal(typeof filterTsv(fx('sketchnote-36')), 'string');
});

test('filterWords: numbers, short words, confidence, lines', () => {
	assert.equal(filterWords([{ text: '2025', conf: 90, line: 0 }, { text: 'ab', conf: 99, line: 0 }]), '2025');
	assert.equal(filterWords([{ text: '7', conf: 99, line: 0 }]), '');
	assert.equal(filterWords([{ text: 'hello', conf: 69, line: 0 }]), '');
	assert.equal(filterWords([{ text: 'hello', conf: 70, line: 0 }, { text: 'world', conf: 80, line: 1 }]), 'hello\nworld');
	assert.equal(filterWords([{ text: 'Müller', conf: 90, line: 0 }]), 'Müller');
});

test('filterTsv: groups by block/par/line, skips non-words', () => {
	const row = (lvl, b, p, l, conf, t) => [lvl, 1, b, p, l, 1, 0, 0, 1, 1, conf, t].join('\t');
	const tsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext', row(4, 1, 1, 1, -1, ''), row(5, 1, 1, 1, 90, 'alpha'), row(5, 1, 1, 1, 95, 'beta'), row(5, 1, 1, 2, 90, 'gamma'), row(5, 2, 1, 1, 10, 'noise')].join('\n');
	assert.equal(filterTsv(tsv), 'alpha beta\ngamma');
});
