// "Search inside a base": reading a base's notes through Obsidian's `base:query` handler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';

const obsidianStub = {
	name: 'obsidian-stub',
	setup(build) {
		build.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'stub' }));
		build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
			contents: 'export class TFile { constructor(path) { this.path = path; } } export const parseYaml = (s) => JSON.parse(s);',
			loader: 'js',
		}));
	},
};

const built = await esbuild.build({
	stdin: { contents: "export * from './src/base-scope.ts'; export { TFile } from 'obsidian';", resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts' },
	bundle: true,
	format: 'esm',
	write: false,
	plugins: [obsidianStub],
});
const { baseMembers, baseQueryHandler, firstViewName, parsePaths, scopeLabel, TFile } = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));

/** An app with `files` (path -> text) and, unless null, a `base:query` handler. */
function fakeApp(files, handler) {
	const tfiles = new Map(Object.keys(files).map((p) => [p, new TFile(p)]));
	return {
		vault: {
			getAbstractFileByPath: (p) => tfiles.get(p) ?? null,
			cachedRead: async (f) => files[f.path],
		},
		...(handler === null ? {} : { cli: { handlers: new Map([['base:query', { handler, description: '', flags: {} }]]) } }),
	};
}

test('paths output: one path per line, unknown lines and duplicates dropped', () => {
	const exists = (p) => p.endsWith('.md');
	assert.deepEqual(parsePaths('a.md\nsub/b c.md\n', exists), ['a.md', 'sub/b c.md']);
	assert.deepEqual(parsePaths('a.md\na.md', exists), ['a.md']);
	assert.deepEqual(parsePaths('', exists), [], 'an empty base is not an error');
	assert.equal(parsePaths('No views defined in base file', exists), null, 'prose is not a path list');
	assert.equal(parsePaths(undefined, exists), null);
	assert.equal(parsePaths(['a.md'], exists), null);
});

test('first view name from the base config', () => {
	assert.equal(firstViewName({ views: [{ type: 'table', name: 'Reading' }, { name: 'Done' }] }), 'Reading');
	assert.equal(firstViewName({ views: [{ type: 'table' }] }), '');
	assert.equal(firstViewName({ filters: 'x' }), '');
	assert.equal(firstViewName(null), '');
});

test('no handler on this Obsidian: unavailable, never a throw', async () => {
	assert.equal(baseQueryHandler({}), null);
	assert.equal(baseQueryHandler({ cli: { handlers: { 'base:query': { handler() {} } } } }), null, 'a plain object is not the handler map');
	assert.equal(baseQueryHandler({ cli: { handlers: new Map([['base:query', {}]]) } }), null);
	const r = await baseMembers(fakeApp({ 'B.base': '{}' }, null), 'B.base');
	assert.deepEqual([r.ok, r.reason], [false, 'unavailable']);
});

test('members and the view name come back; the handler is asked for paths of that base', async () => {
	const calls = [];
	const app = fakeApp({ 'B.base': '{"views":[{"name":"Open"}]}', 'n/one.md': '', 'two.md': '' }, async (args) => {
		calls.push(args);
		return 'n/one.md\ntwo.md';
	});
	assert.deepEqual(await baseMembers(app, 'B.base'), { ok: true, paths: ['n/one.md', 'two.md'], view: 'Open' });
	assert.deepEqual(calls, [{ path: 'B.base', format: 'paths' }]);
});

test('an empty base is ok; a throwing or prose-answering handler is a failure with its message', async () => {
	const files = { 'B.base': 'not json', 'a.md': '' };
	assert.deepEqual(await baseMembers(fakeApp(files, () => ''), 'B.base'), { ok: true, paths: [], view: '' });
	const thrown = await baseMembers(fakeApp(files, () => { throw 'Failed to parse base file: bad'; }), 'B.base');
	assert.deepEqual(thrown, { ok: false, reason: 'failed', message: 'Failed to parse base file: bad' });
	const prose = await baseMembers(fakeApp(files, () => 'No views defined in base file'), 'B.base');
	assert.deepEqual(prose, { ok: false, reason: 'failed', message: 'No views defined in base file' });
	const missing = await baseMembers(fakeApp(files, () => 'a.md'), 'Gone.base');
	assert.deepEqual([missing.ok, missing.reason], [false, 'failed']);
});

test('chip label names the view unless it is the default', () => {
	assert.equal(scopeLabel('Books', ''), 'in Books');
	assert.equal(scopeLabel('Books', 'Table'), 'in Books');
	assert.equal(scopeLabel('Books', 'Reading'), 'in Books · Reading');
});
