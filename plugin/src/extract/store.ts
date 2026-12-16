// JSON store of text extracted from images and PDFs, kept in the plugin folder
// (`<plugin dir>/extracted-text.json`). Several devices may sync the folder, so a flush merges
// with what is on disk instead of overwriting it. Format is shared with the Rust loader.
import type { DataAdapter } from 'obsidian';
import { debugLog } from '../debug';

export type Status = 'ok' | 'empty' | 'failed';

export interface Entry {
	mtime: number;
	size: number;
	engine: string;
	langs: string;
	status: Status;
	text: string;
	extractedAt: number;
}

export interface StoreFile {
	version: 1;
	entries: Record<string, Entry>;
}

export type StoreAdapter = Pick<DataAdapter, 'read' | 'write' | 'exists' | 'remove' | 'rename'>;

function validEntry(e: unknown): e is Entry {
	const x = e as Partial<Entry> | null;
	return (
		!!x &&
		typeof x.mtime === 'number' &&
		typeof x.size === 'number' &&
		typeof x.text === 'string' &&
		typeof x.extractedAt === 'number' &&
		(x.status === 'ok' || x.status === 'empty' || x.status === 'failed')
	);
}

/** Parses a store file; null when it is not valid JSON or has an unknown version. */
function parse(raw: string): Map<string, Entry> | null {
	try {
		const f = JSON.parse(raw) as Partial<StoreFile> | null;
		if (!f || f.version !== 1 || typeof f.entries !== 'object' || f.entries === null) return null;
		const m = new Map<string, Entry>();
		for (const [k, e] of Object.entries(f.entries)) if (validEntry(e)) m.set(k, e);
		return m;
	} catch {
		return null;
	}
}

export class ExtractedStore {
	private map = new Map<string, Entry>();
	/** Paths removed since load/flush: they stay removed when merging with disk. */
	private removed = new Set<string>();
	private dirty = false;
	/** True when something was set (or cleared): the only reason to touch an unreadable file. */
	private written = false;
	/** The file on disk failed to parse at load. */
	private unreadable = false;
	private readonly tmp: string;
	/** Bumped on every change; a flush only clears `dirty` when it did not move meanwhile. */
	private gen = 0;
	/** flush/clear run one at a time (they share the tmp file). */
	private chain: Promise<void> = Promise.resolve();

	constructor(
		private adapter: StoreAdapter,
		private path: string,
	) {
		this.tmp = path + '.tmp';
	}

	/** Never throws: a missing or unreadable file gives an empty store and is left on disk. */
	async load(): Promise<void> {
		this.map = new Map();
		this.removed.clear();
		this.dirty = this.written = this.unreadable = false;
		this.gen++;
		try {
			let source = this.path;
			if (!(await this.adapter.exists(this.path))) {
				// A crash between "remove target" and "rename tmp" leaves only the tmp file.
				if (!(await this.adapter.exists(this.tmp))) return;
				source = this.tmp;
				debugLog('extracted store: recovering from', this.tmp);
			}
			const parsed = parse(await this.adapter.read(source));
			if (parsed) {
				this.map = parsed;
				if (source === this.tmp) this.dirty = true; // restore the real file on next flush
			} else {
				this.unreadable = true;
				debugLog('extracted store: unreadable, left untouched', source);
			}
		} catch (e) {
			this.unreadable = true;
			debugLog('extracted store: load failed', e);
		}
	}

	get(path: string): Entry | undefined {
		return this.map.get(path);
	}

	set(path: string, e: Entry): void {
		this.map.set(path, e);
		this.removed.delete(path);
		this.dirty = this.written = true;
		this.gen++;
	}

	remove(path: string): void {
		this.map.delete(path);
		this.removed.add(path); // also when it exists only on disk
		this.dirty = true;
		this.gen++;
	}

	rename(oldPath: string, newPath: string): void {
		const e = this.map.get(oldPath);
		this.map.delete(oldPath);
		this.removed.add(oldPath);
		this.dirty = true;
		this.gen++;
		if (!e) return;
		this.map.set(newPath, e);
		this.removed.delete(newPath);
		this.written = true;
	}

	/** Changes (or re-asserted entries) wait for a flush. */
	isDirty(): boolean {
		return this.dirty;
	}

	entries(): IterableIterator<[string, Entry]> {
		return this.map.entries();
	}

	flush(): Promise<void> {
		return this.enqueue(() => this.doFlush());
	}

	/**
	 * Folds entries another device flushed (arrived through sync) into the live map: new paths
	 * and newer `extractedAt` win, local removals stay. When the disk copy lacks entries held here
	 * (a sync conflict overwrote the file), they stay and the store turns dirty, so the next
	 * flush writes them back. Returns the changed paths. Never throws, never writes or moves the file.
	 */
	async refresh(): Promise<string[]> {
		const changed: string[] = [];
		await this.enqueue(async () => {
			try {
				if (!(await this.adapter.exists(this.path))) return;
				const disk = parse(await this.adapter.read(this.path));
				if (!disk) return;
				for (const [p, e] of disk) {
					if (this.removed.has(p)) continue;
					const cur = this.map.get(p);
					if (!cur || e.extractedAt > cur.extractedAt) {
						this.map.set(p, e);
						changed.push(p);
					}
				}
				for (const p of this.map.keys()) {
					if (disk.has(p)) continue;
					this.dirty = this.written = true; // re-assert what the disk copy lost
					this.gen++;
					break;
				}
				this.unreadable = false; // readable now: a flush may replace it again
			} catch (e) {
				debugLog('extracted store: refresh failed', e);
			}
		});
		return changed;
	}

	/** "Re-run OCR": drops every entry, on disk too (no merge). */
	clear(): Promise<void> {
		return this.enqueue(() => this.doClear());
	}

	private enqueue(fn: () => Promise<void>): Promise<void> {
		const run = this.chain.then(fn, fn);
		this.chain = run.catch(() => undefined);
		return run;
	}

	private async doFlush(): Promise<void> {
		if (!this.dirty) return;
		// An unreadable file is only replaced when we have something of our own to write.
		if (this.unreadable && !this.written) return;
		try {
			await this.mergeDisk();
			const gen = this.gen;
			await this.replace(this.map);
			if (gen === this.gen) {
				this.removed.clear();
				this.dirty = this.written = this.unreadable = false;
			}
		} catch (e) {
			debugLog('extracted store: flush failed', e); // stays dirty, retried next flush
		}
	}

	private async doClear(): Promise<void> {
		this.map = new Map();
		this.removed.clear();
		this.gen++;
		try {
			if (this.unreadable) await this.keepBroken();
			const gen = this.gen;
			await this.replace(this.map);
			if (gen === this.gen) this.dirty = this.written = this.unreadable = false;
		} catch (e) {
			this.dirty = this.written = true;
			debugLog('extracted store: clear failed', e);
		}
	}

	/** Folds the disk file into the live map (no await after the read, so nothing is lost). */
	private async mergeDisk(): Promise<void> {
		if (!(await this.adapter.exists(this.path))) return;
		const disk = parse(await this.adapter.read(this.path));
		if (!disk) {
			await this.keepBroken();
			return;
		}
		for (const [p, e] of disk) {
			if (this.removed.has(p)) continue;
			const cur = this.map.get(p);
			if (!cur || e.extractedAt > cur.extractedAt) this.map.set(p, e);
		}
	}

	/** Moves an unreadable file aside so it is never lost. */
	private async keepBroken(): Promise<void> {
		if (!(await this.adapter.exists(this.path))) return;
		const to = `${this.path}.broken-${Date.now()}`;
		debugLog('extracted store: keeping unreadable file as', to);
		await this.adapter.rename(this.path, to);
	}

	/** Write tmp, then replace the target (Obsidian's rename fails when the target exists). */
	private async replace(entries: Map<string, Entry>): Promise<void> {
		const file: StoreFile = { version: 1, entries: Object.fromEntries(entries) };
		await this.adapter.write(this.tmp, JSON.stringify(file));
		if (await this.adapter.exists(this.path)) await this.adapter.remove(this.path);
		await this.adapter.rename(this.tmp, this.path);
	}
}
