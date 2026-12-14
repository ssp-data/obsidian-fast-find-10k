import { test } from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';

const abs = new URL('..', import.meta.url).pathname;
async function load(entry) {
	const b = await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, absWorkingDir: abs });
	return import('data:text/javascript;base64,' + Buffer.from(b.outputFiles[0].text).toString('base64'));
}
const { joinPdfText, joinPageItems } = await load('src/extract/pdf-text.ts');

test('items joined by spaces, pages by newline', () => {
	assert.equal(joinPdfText([[{ str: 'Hello' }, { str: 'world' }], [{ str: 'Page' }, { str: 'two' }]]), 'Hello world\nPage two');
});
test('whitespace collapsed, empty items and pages dropped', () => {
	const pages = [[{ str: '  Hello ' }, { str: '' }, { str: ' \n ' }, { str: 'a\tb' }], [], [{ str: '   ' }], [{ str: 'end' }]];
	assert.equal(joinPdfText(pages), 'Hello a b\nend');
});
test('no text layer gives empty string', () => {
	assert.equal(joinPdfText([]), '');
	assert.equal(joinPdfText([[], [{ str: ' ' }]]), '');
});
test('joinPageItems tolerates items without str (marked content)', () => {
	assert.equal(joinPageItems([{ str: 'a' }, { type: 'beginMarkedContent' }, { str: 'b' }]), 'a b');
});
