// One-time download of the tesseract.js files (the only network access of the OCR feature).
// Each file is checked against its pinned SHA-256 before it is kept; a present file whose hash
// matches is never fetched again. A download is written to `<name>.tmp`, verified, then renamed,
// so a crash never leaves a truncated file under the final name.
import type { DataAdapter, requestUrl } from 'obsidian';
import type { Asset } from './assets';

export type AssetAdapter = Pick<DataAdapter, 'exists' | 'mkdir' | 'readBinary' | 'writeBinary' | 'remove' | 'rename'>;
type FetchFn = (req: { url: string; method: string; throw: boolean }) => Promise<{ status: number; arrayBuffer: ArrayBuffer }>;

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
	const d = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
	return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function matches(adapter: AssetAdapter, path: string, a: Asset): Promise<boolean> {
	try {
		if (!(await adapter.exists(path))) return false;
		const data = await adapter.readBinary(path);
		return data.byteLength === a.bytes && (await sha256Hex(data)) === a.sha256;
	} catch {
		return false;
	}
}

async function removeQuietly(adapter: AssetAdapter, path: string): Promise<void> {
	try {
		if (await adapter.exists(path)) await adapter.remove(path);
	} catch {
		// best effort: the next run checks the hash again
	}
}

/**
 * Makes sure every asset is in `dir` with the pinned hash. Progress is in bytes (done, total).
 * Throws on a network error, an HTTP error or a hash mismatch; a file failing the check is deleted.
 */
export async function ensureAssets(
	adapter: AssetAdapter,
	dir: string,
	assets: Asset[],
	fetchFn: typeof requestUrl | FetchFn,
	onProgress: (done: number, total: number) => void,
): Promise<void> {
	const fetcher = fetchFn as unknown as FetchFn;
	const total = assets.reduce((s, a) => s + a.bytes, 0);
	let done = 0;
	onProgress(done, total);
	if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
	for (const a of assets) {
		const path = `${dir}/${a.name}`;
		if (!(await matches(adapter, path, a))) {
			const res = await fetcher({ url: a.url, method: 'GET', throw: false });
			if (res.status !== 200) throw new Error(`OCR download failed: ${a.name}: HTTP ${res.status}`);
			const data = res.arrayBuffer;
			if (data.byteLength !== a.bytes || (await sha256Hex(data)) !== a.sha256) {
				await removeQuietly(adapter, path);
				throw new Error(`OCR download failed: ${a.name}: SHA-256 mismatch`);
			}
			const tmp = `${path}.tmp`;
			await removeQuietly(adapter, tmp);
			await adapter.writeBinary(tmp, data);
			if (!(await matches(adapter, tmp, a))) {
				await removeQuietly(adapter, tmp);
				throw new Error(`OCR download failed: ${a.name}: SHA-256 mismatch after write`);
			}
			await removeQuietly(adapter, path);
			await adapter.rename(tmp, path);
		}
		done += a.bytes;
		onProgress(done, total);
	}
}
