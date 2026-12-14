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

/** Parses a store file; null when it is not valid JSON or has an unknown version. */
function parse(raw: string): Map<string, Entry> | null {
	try {
		const f = JSON.parse(raw) as Partial<StoreFile> | null;
		if (!f || f.version !== 1 || typeof f.entries !== 'object' || f.entries === null) return null;
		return new Map(Object.entries(f.entries));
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
	}

	remove(path: string): void {
		if (this.map.delete(path)) {
			this.removed.add(path);
			this.dirty = true;
		}
	}

	rename(oldPath: string, newPath: string): void {
		const e = this.map.get(oldPath);
		if (!e) return;
		this.map.delete(oldPath);
		this.removed.add(oldPath);
		this.map.set(newPath, e);
		this.removed.delete(newPath);
		this.dirty = this.written = true;
	}

	entries(): IterableIterator<[string, Entry]> {
		return this.map.entries();
	}

	async flush(): Promise<void> {
		if (!this.dirty) return;
		// An unreadable file is only replaced when we have something of our own to write.
		if (this.unreadable && !this.written) return;
		try {
			const merged = await this.mergeWithDisk();
			await this.replace(merged);
			this.map = merged;
			this.removed.clear();
			this.dirty = this.written = this.unreadable = false;
		} catch (e) {
			debugLog('extracted store: flush failed', e); // stays dirty, retried next flush
		}
	}

	/** "Re-run OCR": drops every entry, on disk too (no merge). */
	async clear(): Promise<void> {
		this.map = new Map();
		this.removed.clear();
		try {
			if (this.unreadable) await this.keepBroken();
			await this.replace(this.map);
			this.dirty = this.written = this.unreadable = false;
		} catch (e) {
			this.dirty = this.written = true;
			debugLog('extracted store: clear failed', e);
		}
	}

	private async mergeWithDisk(): Promise<Map<string, Entry>> {
		const merged = new Map<string, Entry>();
		if (await this.adapter.exists(this.path)) {
			const disk = parse(await this.adapter.read(this.path));
			if (disk) {
				for (const [p, e] of disk) if (!this.removed.has(p)) merged.set(p, e);
			} else {
				await this.keepBroken();
			}
		}
		for (const [p, e] of this.map) {
			const d = merged.get(p);
			if (!d || e.extractedAt >= d.extractedAt) merged.set(p, e);
		}
		return merged;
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
