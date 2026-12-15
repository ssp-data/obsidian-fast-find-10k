// Runs text extraction for images and PDFs inside the plugin: loads the extracted-text store,
// hands its text to the engine once the notes are indexed (and again after every rebuild, which
// clears the engine), diffs the vault's images and PDFs against the store, runs the queue with
// the available extractors, follows vault events and pauses while the search modal is open.
// The OCR enable flag is per device (Obsidian local storage), never in data.json.
import { type App, requestUrl } from 'obsidian';
import { debugLog } from '../debug';
import type { EngineClient } from '../engine-client';
import type { IndexStatus } from '../indexer';
import type { ExtractedDoc } from '../protocol';
import type { FastFindSettings } from '../settings';
import { wasmAssets } from './assets';
import { ensureAssets } from './download';
import { diff, extractKind, type FileStat } from './files';
import { detectTesseract, nativeExtractor, nodeExec, type NativeInfo } from './native';
import { pdfExtractor } from './pdf';
import { ExtractQueue, type Extractor, type QueueStatus } from './queue';
import { ExtractedStore } from './store';
import { clampWasmWorkers, wasmExtractor } from './wasm';

const ENABLE_KEY = 'fast-find-ocr';
const PUSH_BATCH = 500;
const TIMEOUT_MS = 120_000;
const FLUSH_DELAY_MS = 2_000;
const REFRESH_MS = 30_000;
export const NO_ENGINE_ERROR = 'Install Tesseract or download the built-in OCR in the settings';
export const NO_ENGINE_ERROR_MOBILE = 'Download the built-in OCR in the settings';

interface LocalStorageApp {
	appId?: string;
	loadLocalStorage?(key: string): unknown;
	saveLocalStorage?(key: string, value: unknown): void;
}

/** OCR of images on this device (default off everywhere). */
export function isOcrEnabled(app: App): boolean {
	const a = app as unknown as LocalStorageApp;
	if (typeof a.loadLocalStorage === 'function') {
		const v = a.loadLocalStorage(ENABLE_KEY);
		return v === true || v === 'true';
	}
	try {
		return window.localStorage?.getItem(`${ENABLE_KEY}:${a.appId ?? ''}`) === 'true';
	} catch {
		return false;
	}
}

export function setOcrEnabled(app: App, on: boolean): void {
	const a = app as unknown as LocalStorageApp;
	if (typeof a.saveLocalStorage === 'function') {
		a.saveLocalStorage(ENABLE_KEY, on ? true : null);
		return;
	}
	try {
		const key = `${ENABLE_KEY}:${a.appId ?? ''}`;
		if (on) window.localStorage?.setItem(key, 'true');
		else window.localStorage?.removeItem(key);
	} catch (e) {
		debugLog('ocr enable flag: local storage unavailable', e);
	}
}

export type EngineKind = 'native' | 'wasm' | 'none';

export interface ExtractStatus extends Omit<QueueStatus, 'engine'> {
	engine: EngineKind;
	/** "Native Tesseract 5.5.0", "tesseract.js 7.0.0 (WASM)", '' when none. */
	engineLabel: string;
	/** Concurrent jobs of the current queue. */
	workers: number;
	error: string | null;
}

/** What the settings tab shows about the engines available on this device. */
export interface EngineProbe {
	native: NativeInfo | null;
	/** The tesseract.js files for the configured languages are on disk. */
	wasmReady: boolean;
}

/** What the service needs from the plugin (structural, so tests pass a fake). */
export interface ExtractHost {
	settings: FastFindSettings;
	manifest: { dir?: string };
	indexer: {
		status: IndexStatus;
		onStatus(cb: (s: IndexStatus) => void): () => void;
		isExcludedFile(path: string): boolean;
		setExtractSink(sink: ((kind: 'upsert' | 'delete', path: string, oldPath?: string) => void) | null): void;
	} | null;
	saveSettings(): Promise<void>;
}

type ExtractEngine = Pick<EngineClient, 'upsertExtracted' | 'remove'>;
type WasmEx = Extractor & { terminate(): Promise<void> };

/** The extractor factories; real ones by default, fakes in tests. */
export interface ExtractDeps {
	isDesktop: boolean;
	cores: number;
	detectTesseract(configured: string): Promise<NativeInfo | null>;
	nativeExtractor(info: NativeInfo, langs: string, absPath: (p: string) => string): Extractor;
	wasmAssetsPresent(dir: string, langs: string): Promise<boolean>;
	wasmExtractor(dir: string, langs: string, workers: number): Promise<WasmEx>;
	pdfExtractor(): Extractor;
	ensureAssets(dir: string, langs: string, onProgress: (done: number, total: number) => void): Promise<void>;
}

interface Adapter {
	exists(p: string): Promise<boolean>;
	read(p: string): Promise<string>;
	readBinary(p: string): Promise<ArrayBuffer>;
	write(p: string, d: string): Promise<void>;
	writeBinary(p: string, d: ArrayBuffer): Promise<void>;
	mkdir(p: string): Promise<void>;
	remove(p: string): Promise<void>;
	rename(a: string, b: string): Promise<void>;
	getFullPath?(p: string): string;
}

export function defaultDeps(app: App, isDesktop: boolean): ExtractDeps {
	const adapter = app.vault.adapter as unknown as Adapter;
	return {
		isDesktop,
		cores: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2,
		async detectTesseract(configured) {
			const exec = nodeExec(isDesktop);
			return exec ? detectTesseract(configured, exec) : null;
		},
		nativeExtractor: (info, langs, absPath) => nativeExtractor(info, langs, absPath),
		async wasmAssetsPresent(dir, langs) {
			for (const a of wasmAssets(langs)) if (!(await adapter.exists(`${dir}/ocr/${a.name}`))) return false;
			return true;
		},
		wasmExtractor: (dir, langs, workers) => wasmExtractor(`${dir}/ocr`, adapter, langs, workers),
		pdfExtractor: () => pdfExtractor(app),
		ensureAssets: (dir, langs, onProgress) => ensureAssets(adapter, `${dir}/ocr`, wasmAssets(langs), requestUrl, onProgress),
	};
}

const IDLE: QueueStatus = { done: 0, total: 0, running: false, paused: false, etaSec: null, engine: '', error: null };

export class ExtractService {
	/** Debug / live checks only (session): skip native detection, or force it. */
	forceEngine: 'native' | 'wasm' | null = null;
	private readonly store: ExtractedStore;
	private readonly dir: string;
	private readonly listeners = new Set<(s: ExtractStatus) => void>();
	private queue: ExtractQueue | null = null;
	private offQueue: (() => void) | null = null;
	private wasm: WasmEx | null = null;
	private engineKind: EngineKind = 'none';
	private engineLabel = '';
	private engineError: string | null = null;
	/** Concurrency of the current queue (clamped by engine kind). */
	private workers = 1;
	private imageOn = false;
	private pdfOn = false;
	private searching = false;
	private loaded = false;
	private setUp = false;
	private stopped = false;
	private lastDone = false;
	private offIndexer: (() => void) | null = null;
	private chain: Promise<void> = Promise.resolve();
	private flushTimer: number | null = null;
	/** Paths whose extracted text is in the engine right now. */
	private readonly pushed = new Set<string>();
	private lastRefresh = 0;
	private storeSeen: { mtime: number; size: number } | null = null;
	private downloading: Promise<void> | null = null;

	constructor(
		private readonly app: App,
		private readonly plugin: ExtractHost,
		private readonly engine: ExtractEngine,
		private readonly deps: ExtractDeps = defaultDeps(app, false),
	) {
		this.dir = plugin.manifest.dir ?? '.obsidian/plugins/fast-find';
		this.store = new ExtractedStore(app.vault.adapter, `${this.dir}/extracted-text.json`);
	}

	get status(): ExtractStatus {
		const q = this.queue?.status() ?? IDLE;
		return { ...q, engine: this.engineKind, engineLabel: this.engineLabel, workers: this.workers, error: q.error ?? this.engineError };
	}

	/** Which engines this device has right now (settings UI; runs `tesseract --version`). */
	async probe(): Promise<EngineProbe> {
		const s = this.plugin.settings;
		const native = this.deps.isDesktop ? await this.deps.detectTesseract(s.tesseractPath).catch(() => null) : null;
		const wasmReady = await this.deps.wasmAssetsPresent(this.dir, s.ocrLanguages).catch(() => false);
		return { native, wasmReady };
	}

	/** The engine holds image or PDF text right now (the search shows its `+images` pill). */
	hasExtracted(): boolean {
		return this.pushed.size > 0;
	}

	onStatus(cb: (s: ExtractStatus) => void): () => void {
		this.listeners.add(cb);
		return () => this.listeners.delete(cb);
	}

	/** Loads the store; the engine gets its text, and extraction starts, once the indexer is done. */
	async start(): Promise<void> {
		const indexer = this.plugin.indexer;
		if (!indexer || this.stopped) return;
		indexer.setExtractSink((kind, path, oldPath) => this.onVaultEvent(kind, path, oldPath));
		this.lastDone = indexer.status.done;
		this.offIndexer = indexer.onStatus((s) => {
			const was = this.lastDone;
			this.lastDone = s.done;
			if (s.done && !was) void this.onIndexDone();
		});
		await this.store.load();
		this.loaded = true;
		if (indexer.status.done) await this.onIndexDone();
	}

	/** Disable / unload: stops the queue (kills native jobs, terminates WASM workers) and flushes. */
	async stop(): Promise<void> {
		this.stopped = true;
		this.offIndexer?.();
		this.offIndexer = null;
		this.plugin.indexer?.setExtractSink(null);
		if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
		this.flushTimer = null;
		await this.serial(() => this.teardown());
		await this.store.flush().catch((e: unknown) => debugLog('extract: flush failed', e));
		this.listeners.clear();
	}

	/** After the enable flag, engine settings or languages changed: rebuilds extractors and re-diffs. */
	restart(): Promise<void> {
		return this.serial(async () => {
			if (!this.setUp || this.stopped) return;
			await this.teardown();
			await this.setup();
		});
	}

	/** "Re-run OCR": clears the store (on disk too) and extracts everything again. */
	rerun(): Promise<void> {
		return this.serial(async () => {
			if (this.stopped) return;
			await this.teardown();
			const paths = [...this.store.entries()].map(([p]) => p);
			if (paths.length) this.engine.remove(paths);
			await this.store.clear();
			if (this.setUp) await this.setup();
		});
	}

	/** The search modal is open: running jobs finish, no new ones start. On open, text another
	 * device flushed into the synced store is picked up (at most once per 30 s). */
	pauseForSearch(on: boolean): void {
		this.searching = on;
		this.applyPause();
		if (on) void this.refreshStore();
	}

	/** Folds entries that arrived through sync into the store and the engine. */
	refreshStore(force = false): Promise<void> {
		const now = Date.now();
		if (!this.setUp || this.stopped || (!force && now - this.lastRefresh < REFRESH_MS)) return Promise.resolve();
		this.lastRefresh = now;
		return this.serial(async () => {
			if (this.stopped) return;
			const seen = await this.storeStat();
			if (!force && seen && this.storeSeen && seen.mtime === this.storeSeen.mtime && seen.size === this.storeSeen.size) return;
			this.storeSeen = seen;
			const changed = await this.store.refresh();
			for (const p of changed) {
				const e = this.store.get(p);
				if (e?.status === 'ok' && this.app.vault.getFileByPath(p) && !this.excluded(p)) this.push(p, e.mtime, e.text);
				else this.unpush(p);
			}
			if (changed.length) debugLog(`extract: ${changed.length} entries arrived through sync`);
		});
	}

	/** The user's Pause / Resume (saved in the settings). Resuming after an engine error rebuilds it. */
	async setUserPaused(on: boolean): Promise<void> {
		this.plugin.settings.ocrPaused = on;
		await this.plugin.saveSettings();
		if (!on && this.queue?.status().error && !this.searching) {
			await this.restart();
			return;
		}
		this.applyPause();
	}

	/** One-time download of the tesseract.js files (settings UI), then a restart to use them. */
	ensureWasmAssets(onProgress: (done: number, total: number) => void): Promise<void> {
		// one download at a time: a second click joins the running one (it cannot be cancelled)
		this.downloading ??= (async () => {
			try {
				if (this.stopped) return;
				await this.deps.ensureAssets(this.dir, this.plugin.settings.ocrLanguages, onProgress);
				await this.restart();
			} finally {
				this.downloading = null;
			}
		})();
		return this.downloading;
	}

	/** Coalesced vault event for an image or PDF (a rename: `upsert` with `oldPath`). */
	onVaultEvent(kind: 'upsert' | 'delete', path: string, oldPath?: string): void {
		if (!this.setUp || this.stopped) return; // the startup diff covers anything earlier
		// Exclusions only decide what is in the engine and what is extracted: the store keeps the
		// text of an excluded file, so lifting the exclusion needs no new OCR.
		const isKind = (p: string) => extractKind(p) !== null;
		if (oldPath !== undefined) {
			if (isKind(oldPath) && isKind(path)) this.moved(oldPath, path);
			else if (isKind(oldPath)) this.forget(oldPath);
			else if (isKind(path)) this.upsert(path);
			return;
		}
		if (!isKind(path)) return;
		if (kind === 'delete') this.forget(path);
		else this.upsert(path);
	}

	// --- internals ---

	private serial(fn: () => Promise<void>): Promise<void> {
		const run = this.chain.then(fn, fn);
		this.chain = run.catch((e: unknown) => console.error('[ff10k] extraction failed', e));
		return run;
	}

	private onIndexDone(): Promise<void> {
		return this.serial(async () => {
			if (!this.loaded || this.stopped) return;
			this.pushed.clear(); // a rebuild cleared the engine: setup pushes the stored text again
			if (this.setUp) await this.teardown(); // exclusions may have changed: diff again
			await this.setup();
		});
	}

	private excluded(path: string): boolean {
		return this.plugin.indexer?.isExcludedFile(path) ?? false;
	}

	/** Stored text of files present in the vault and not excluded, minus what the engine has. */
	private pushExisting(present: Set<string>): void {
		let batch: ExtractedDoc[] = [];
		for (const [path, e] of this.store.entries()) {
			if (e.status !== 'ok' || !present.has(path) || this.pushed.has(path)) continue;
			batch.push({ path, mtime: e.mtime / 1000, text: e.text });
			this.pushed.add(path);
			if (batch.length >= PUSH_BATCH) {
				this.engine.upsertExtracted(batch);
				batch = [];
			}
		}
		if (batch.length) this.engine.upsertExtracted(batch);
	}

	private push(path: string, mtimeMs: number, text: string): void {
		this.engine.upsertExtracted([{ path, mtime: mtimeMs / 1000, text }]);
		this.pushed.add(path);
	}

	private unpush(path: string): void {
		if (this.pushed.delete(path)) this.engine.remove([path]);
	}

	private async storeStat(): Promise<{ mtime: number; size: number } | null> {
		const a = this.app.vault.adapter as unknown as { stat?(p: string): Promise<{ mtime: number; size: number } | null> };
		if (typeof a.stat !== 'function') return null;
		try {
			const st = await a.stat(`${this.dir}/extracted-text.json`);
			return st ? { mtime: st.mtime, size: st.size } : null;
		} catch {
			return null;
		}
	}

	/** This device produces entries of the path's kind (it may prune them from the synced store). */
	private extractsKind(path: string): boolean {
		const k = extractKind(path);
		return (k === 'image' && isOcrEnabled(this.app)) || (k === 'pdf' && this.plugin.settings.pdfText);
	}

	private stat(path: string): FileStat | null {
		const f = this.app.vault.getFileByPath(path);
		return f ? { path: f.path, mtime: f.stat.mtime, size: f.stat.size } : null;
	}

	private absPath = (p: string): string => {
		const a = this.app.vault.adapter as unknown as Adapter;
		return typeof a.getFullPath === 'function' ? a.getFullPath(p) : p;
	};

	/** Picks the image engine: native when found (desktop), else WASM when its files are present. */
	private async imageExtractor(): Promise<Extractor | null> {
		const s = this.plugin.settings;
		const nativeMax = Math.max(1, Math.floor(this.deps.cores / 2));
		if (this.forceEngine !== 'wasm' && this.deps.isDesktop) {
			const info = await this.deps.detectTesseract(s.tesseractPath).catch(() => null);
			if (info) {
				this.engineKind = 'native';
				this.engineLabel = `Native Tesseract ${info.version}`;
				this.workers = Math.min(nativeMax, Math.max(1, Math.floor(s.ocrWorkers)));
				return this.deps.nativeExtractor(info, s.ocrLanguages, this.absPath);
			}
		}
		if (this.forceEngine !== 'native' && (await this.deps.wasmAssetsPresent(this.dir, s.ocrLanguages).catch(() => false))) {
			try {
				const n = clampWasmWorkers(s.ocrWorkers);
				this.wasm = await this.deps.wasmExtractor(this.dir, s.ocrLanguages, n);
				this.engineKind = 'wasm';
				this.engineLabel = `${this.wasm.id} (WASM)`;
				this.workers = n;
				return this.wasm;
			} catch (e) {
				this.engineError = e instanceof Error ? e.message : String(e);
				debugLog('extract: tesseract.js unavailable', e);
				return null;
			}
		}
		this.engineError = this.deps.isDesktop ? NO_ENGINE_ERROR : NO_ENGINE_ERROR_MOBILE;
		return null;
	}


	private async setup(): Promise<void> {
		this.setUp = true;
		const s = this.plugin.settings;
		this.engineKind = 'none';
		this.engineLabel = '';
		this.engineError = null;

		// 1. Diff against every image/PDF in the vault, excluded or not: an excluded file keeps its
		// stored text (out of the engine), only files gone from the vault are pruned.
		const all: FileStat[] = [];
		const present = new Set<string>();
		for (const f of this.app.vault.getFiles()) {
			if (!extractKind(f.path)) continue;
			all.push({ path: f.path, mtime: f.stat.mtime, size: f.stat.size });
			if (!this.excluded(f.path)) present.add(f.path);
		}
		const { todo, gone } = diff(all, this.store);
		for (const p of [...this.pushed]) if (!present.has(p)) this.unpush(p);
		if (gone.length) {
			// Only a device that extracts that kind drops the entry from the (synced) store: a phone
			// with OCR off may simply not have received the image yet.
			let pruned = 0;
			for (const p of gone) {
				if (!this.extractsKind(p)) continue;
				this.store.remove(p);
				pruned++;
			}
			if (pruned) this.scheduleFlush();
		}
		this.pushExisting(present);

		// 2. Extractors.
		const extractors: Extractor[] = [];
		const image = isOcrEnabled(this.app) ? await this.imageExtractor() : null;
		if (this.stopped) {
			await this.wasm?.terminate().catch(() => {});
			this.wasm = null;
			return;
		}
		if (image) extractors.push(image);
		if (s.pdfText) extractors.push(this.deps.pdfExtractor());
		this.imageOn = !!image;
		this.pdfOn = s.pdfText;
		if (!image) this.workers = Math.min(Math.max(1, Math.floor(this.deps.cores / 2)), Math.max(1, Math.floor(s.ocrWorkers)));

		const queue = new ExtractQueue({
			store: this.store,
			extractors,
			concurrency: this.workers,
			timeoutMs: TIMEOUT_MS,
			stat: (p) => this.stat(p),
			onResult: (path, mtime, text) => {
				if (!this.excluded(path)) this.push(path, mtime, text);
			},
			onRemove: (path) => this.unpush(path),
		});
		this.queue = queue;
		this.offQueue = queue.onStatus(() => this.emit());
		if (this.paused()) queue.pause();
		queue.enqueue(todo.filter((f) => present.has(f.path) && this.handles(f.path)));
		this.emit();
		this.storeSeen = await this.storeStat();
		debugLog(`extract: ${todo.length} to do, ${gone.length} gone, engine ${this.engineKind}, pdf ${this.pdfOn}`);
	}

	private async teardown(): Promise<void> {
		const q = this.queue;
		this.queue = null;
		this.offQueue?.();
		this.offQueue = null;
		if (q) await q.stop();
		const w = this.wasm;
		this.wasm = null;
		if (w) await w.terminate().catch((e: unknown) => debugLog('extract: terminate failed', e));
		this.imageOn = this.pdfOn = false;
		this.engineKind = 'none';
		this.engineLabel = '';
		this.emit();
	}

	private handles(path: string): boolean {
		const k = extractKind(path);
		return (k === 'image' && this.imageOn) || (k === 'pdf' && this.pdfOn);
	}

	private paused(): boolean {
		return this.searching || this.plugin.settings.ocrPaused;
	}

	private applyPause(): void {
		const q = this.queue;
		if (!q) return;
		if (this.paused()) q.pause();
		else if (!q.status().error) q.resume(); // an engine error waits for an explicit resume
	}

	/** Create/modify (or the new end of a rename): stored text that matches goes to the engine
	 * without OCR; on a device that does not extract the kind, stored text goes in regardless. */
	private upsert(path: string): void {
		const st = this.stat(path);
		if (!st) return;
		if (this.excluded(path)) {
			this.unpush(path);
			return;
		}
		const e = this.store.get(path);
		const fresh = !!e && e.mtime === st.mtime && e.size === st.size;
		const handled = this.handles(path);
		if (e?.status === 'ok' && !this.pushed.has(path) && (fresh || !handled)) this.push(path, e.mtime, e.text);
		if (!fresh && handled) this.queue?.enqueue([st]);
	}

	private forget(path: string): void {
		if (this.queue) this.queue.forget(path);
		else this.store.remove(path);
		this.unpush(path);
		this.scheduleFlush();
	}

	/** A rename keeps the stored text (no new OCR) unless the file also changed. */
	private moved(oldPath: string, newPath: string): void {
		if (this.queue) this.queue.rename(oldPath, newPath);
		else this.store.rename(oldPath, newPath);
		this.unpush(oldPath);
		this.scheduleFlush();
		this.upsert(newPath);
	}

	private scheduleFlush(): void {
		if (this.flushTimer !== null) return;
		this.flushTimer = window.setTimeout(() => {
			this.flushTimer = null;
			this.store.flush().catch((e: unknown) => debugLog('extract: flush failed', e));
		}, FLUSH_DELAY_MS);
	}

	private emit(): void {
		if (!this.listeners.size) return;
		const s = this.status;
		for (const cb of this.listeners) {
			try {
				cb(s);
			} catch (e) {
				debugLog('extract: status listener threw', e);
			}
		}
	}
}
