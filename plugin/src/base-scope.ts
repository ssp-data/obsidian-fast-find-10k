// Which notes a base lists, for "search inside this base" (Tab on a `.base` row).
//
// Obsidian has no public call that runs a base outside a Bases view. Its CLI command
// `base:query` does exactly that (global filters AND the view's filters, evaluated by Obsidian's
// own formula engine), and its handler is reachable in-process as `app.cli.handlers`. That is an
// internal, undocumented surface (Obsidian 1.12+), so everything here is feature-detected and
// every failure is a value, never a throw: the modal then stays unscoped and says why.

import { type App, parseYaml, TFile } from 'obsidian';

export type BaseMembers =
	/** `view`: name of the base's first view (the one whose filters applied), '' when unnamed. */
	| { ok: true; paths: string[]; view: string }
	/** `unavailable`: this Obsidian has no `base:query` handler. `failed`: it threw or made no sense. */
	| { ok: false; reason: 'unavailable' | 'failed'; message: string };

type QueryHandler = (args: Record<string, string>) => unknown;

/** The in-process handler of the CLI's `base:query`, or null when this Obsidian has none. */
export function baseQueryHandler(app: unknown): QueryHandler | null {
	const handlers = (app as { cli?: { handlers?: unknown } } | null)?.cli?.handlers;
	if (!(handlers instanceof Map)) return null;
	const handler = (handlers.get('base:query') as { handler?: unknown } | undefined)?.handler;
	return typeof handler === 'function' ? (handler as QueryHandler) : null;
}

/** The handler's `format=paths` output as vault paths: one per line, kept only when `exists`
 * (the handler answers some cases in prose, e.g. a base without views). Null when the output is
 * not text, or is text with no existing path in it. An empty output is an empty base. */
export function parsePaths(out: unknown, exists: (path: string) => boolean): string[] | null {
	if (typeof out !== 'string') return null;
	const lines = out.split('\n').filter((l) => l !== '');
	if (lines.length === 0) return [];
	const paths = [...new Set(lines.filter(exists))];
	return paths.length > 0 ? paths : null;
}

/** Name of the first view in a `.base` file's YAML ('' when there is none or it is unnamed). */
export function firstViewName(config: unknown): string {
	const views = (config as { views?: unknown } | null)?.views;
	const name = Array.isArray(views) ? (views[0] as { name?: unknown } | undefined)?.name : undefined;
	return typeof name === 'string' ? name : '';
}

/** The notes the base at `path` lists in its first view, as Obsidian evaluates it. */
export async function baseMembers(app: App, path: string): Promise<BaseMembers> {
	const run = baseQueryHandler(app);
	if (!run) return { ok: false, reason: 'unavailable', message: 'this Obsidian version cannot query a base for plugins' };
	const file = app.vault.getAbstractFileByPath(path);
	if (!(file instanceof TFile)) return { ok: false, reason: 'failed', message: `${path} not found` };
	try {
		const out = await run({ path, format: 'paths' });
		const paths = parsePaths(out, (p) => app.vault.getAbstractFileByPath(p) instanceof TFile);
		if (paths === null) return { ok: false, reason: 'failed', message: typeof out === 'string' ? out.split('\n')[0].slice(0, 120) : 'unexpected reply' };
		let view = '';
		try {
			view = firstViewName(parseYaml(await app.vault.cachedRead(file)));
		} catch {
			// the name is a label only
		}
		return { ok: true, paths, view };
	} catch (e) {
		return { ok: false, reason: 'failed', message: e instanceof Error ? e.message : String(e) };
	}
}

/** The chip's text while searching inside a base: `in Books`, or `in Books · Reading` when the
 * first view (the one whose filters apply) has a name other than the default. */
export function scopeLabel(name: string, view: string): string {
	return view && view.toLowerCase() !== 'table' ? `in ${name} · ${view}` : `in ${name}`;
}
