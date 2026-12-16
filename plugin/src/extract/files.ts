// Change detection for image and PDF files: which ones still need extraction, which entries are stale.
import type { ExtractedStore } from './store';

export const IMAGE_EXTS: readonly string[] = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'];

export interface FileStat {
	path: string;
	mtime: number;
	size: number;
}

export function extractKind(path: string): 'image' | 'pdf' | null {
	const dot = path.lastIndexOf('.');
	if (dot < 0 || path.lastIndexOf('/') > dot) return null;
	const ext = path.slice(dot + 1).toLowerCase();
	if (ext === 'pdf') return 'pdf';
	return IMAGE_EXTS.includes(ext) ? 'image' : null;
}

/**
 * `todo`: new or changed (mtime or size) files, PDFs first, then images newest first.
 * `gone`: store paths no longer in `files`. Unchanged failed/empty entries are not redone.
 * Images under 2 KB stay in `todo`; the queue stores them as `empty` without an extractor.
 */
export function diff(files: FileStat[], store: ExtractedStore): { todo: FileStat[]; gone: string[] } {
	const seen = new Set<string>();
	const todo: FileStat[] = [];
	for (const f of files) {
		if (!extractKind(f.path)) continue;
		seen.add(f.path);
		const e = store.get(f.path);
		if (!e || e.mtime !== f.mtime || e.size !== f.size) todo.push(f);
	}
	const gone: string[] = [];
	for (const [p] of store.entries()) if (!seen.has(p)) gone.push(p);
	todo.sort((a, b) => {
		const pa = extractKind(a.path) === 'pdf' ? 0 : 1;
		const pb = extractKind(b.path) === 'pdf' ? 0 : 1;
		return pa - pb || b.mtime - a.mtime;
	});
	return { todo, gone };
}
