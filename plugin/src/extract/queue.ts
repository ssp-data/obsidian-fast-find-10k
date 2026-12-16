// Job queue for text extraction: bounded concurrency, per-job timeout and abort, change checks
// after each job, batched store flushes. Extractors (native Tesseract, tesseract.js, pdf.js) plug in.
import { debugLog } from '../debug';
import { extractKind, type FileStat } from './files';
import type { ExtractedStore, Status } from './store';

export interface Extractor {
	kind: 'image' | 'pdf';
	/** Engine label stored with each entry. */
	id: string;
	/** Languages used (stored with each entry); '' when not applicable. */
	langs?: string;
	/** Resolves the text, '' when there is none, null when extraction failed. */
	run(f: FileStat, signal: AbortSignal): Promise<string | null>;
}

/**
 * Thrown by an extractor when its engine cannot run at all (binary gone, assets invalid, worker
 * failed to start, extractor terminated): not a property of the file. The queue stores nothing,
 * keeps the file pending and pauses with `status().error` set until `resume()`.
 */
export class ExtractorUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ExtractorUnavailableError';
	}
}

/** By name too: tests bundle modules separately, so `instanceof` alone can miss. */
export function isExtractorUnavailable(e: unknown): e is ExtractorUnavailableError {
	return e instanceof ExtractorUnavailableError || (e instanceof Error && e.name === 'ExtractorUnavailableError');
}

const UNAVAILABLE = Symbol('unavailable');

export interface QueueStatus {
	done: number;
	total: number;
	running: boolean;
	paused: boolean;
	etaSec: number | null;
	engine: string;
	/** Why the queue paused itself (engine unavailable); null otherwise. */
	error: string | null;
}

export interface QueueOptions {
	store: ExtractedStore;
	extractors: Extractor[];
	concurrency: number;
	timeoutMs: number;
	stat(path: string): FileStat | null;
	onResult(path: string, mtime: number, text: string): void;
	onRemove(path: string): void;
	/** Clock, injectable for tests. */
	now?: () => number;
}

const MIN_IMAGE_BYTES = 2048;
const FLUSH_EVERY = 50;
const FLUSH_MS = 30_000;
const ETA_WINDOW = 20;
const ETA_MIN_JOBS = 3;

interface Job {
	stat: FileStat;
	controller: AbortController;
	timedOut: boolean;
	/** Forgotten (deleted) while running: drop the result. */
	cancelled: boolean;
}

export class ExtractQueue {
	private pending: FileStat[] = [];
	private jobs = new Map<string, Job>();
	private inflight = new Set<Promise<void>>();
	private listeners = new Set<(s: QueueStatus) => void>();
	private durations: number[] = [];
	private done = 0;
	private total = 0;
	private paused = false;
	private error: string | null = null;
	private stopped = false;
	private concurrency: number;
	private unflushed = 0;
	private flushTimer: number | null = null;
	private engine: string;
	private now: () => number;

	constructor(private opts: QueueOptions) {
		this.concurrency = Math.max(1, Math.floor(opts.concurrency));
		this.engine = opts.extractors[0]?.id ?? '';
		this.now = opts.now ?? (() => Date.now());
	}

	/** `front`: a live vault event (a new screenshot) goes ahead of the startup backlog. */
	enqueue(files: FileStat[], front = false): void {
		if (this.stopped) return;
		if (this.pending.length === 0 && this.jobs.size === 0) this.done = this.total = 0;
		for (const f of files) {
			if (this.jobs.has(f.path)) continue; // re-checked when the running job ends
			const i = this.pending.findIndex((p) => p.path === f.path);
			if (i >= 0) {
				if (front) {
					this.pending.splice(i, 1);
					this.pending.unshift(f);
				} else this.pending[i] = f;
				continue;
			}
			if (front) this.pending.unshift(f);
			else this.pending.push(f);
			this.total++;
		}
		this.pump();
		this.emit();
	}

	/** A delete event. */
	forget(path: string): void {
		const i = this.pending.findIndex((p) => p.path === path);
		if (i >= 0) {
			this.pending.splice(i, 1);
			this.total--;
		}
		const job = this.jobs.get(path);
		if (job) {
			job.cancelled = true;
			job.controller.abort();
			this.jobs.delete(path); // detached: the same path may be enqueued again at once
		}
		this.opts.store.remove(path);
		this.opts.onRemove(path);
		this.emit();
	}

	rename(oldPath: string, newPath: string): void {
		this.pending = this.pending.map((p) => (p.path === oldPath ? { ...p, path: newPath } : p));
		const job = this.jobs.get(oldPath);
		if (job) {
			this.jobs.delete(oldPath);
			job.stat = { ...job.stat, path: newPath };
			this.jobs.set(newPath, job);
		}
		this.opts.store.rename(oldPath, newPath);
	}

	pause(): void {
		this.paused = true;
		this.emit();
	}

	resume(): void {
		this.paused = false;
		this.error = null;
		this.pump();
		this.emit();
	}

	setConcurrency(n: number): void {
		this.concurrency = Math.max(1, Math.floor(n));
		this.pump();
		this.emit();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.pending = [];
		for (const j of this.jobs.values()) j.controller.abort();
		await Promise.all([...this.inflight]);
		this.clearTimer();
		try {
			await this.opts.store.flush();
		} catch (e) {
			debugLog('extract queue: flush failed', e);
		}
		this.emit();
	}

	onStatus(cb: (s: QueueStatus) => void): () => void {
		this.listeners.add(cb);
		return () => this.listeners.delete(cb);
	}

	status(): QueueStatus {
		const remaining = this.pending.length + this.jobs.size;
		let etaSec: number | null = null;
		if (this.durations.length >= ETA_MIN_JOBS) {
			const avg = this.durations.reduce((a, b) => a + b, 0) / this.durations.length;
			etaSec = Math.round((avg * remaining) / this.concurrency / 1000);
		}
		return {
			done: this.done,
			total: this.total,
			running: !this.stopped && remaining > 0,
			paused: this.paused,
			etaSec,
			engine: this.engine,
			error: this.error,
		};
	}

	private emit(): void {
		if (this.listeners.size === 0) return;
		const s = this.status();
		for (const cb of this.listeners) {
			try {
				cb(s);
			} catch (e) {
				debugLog('extract queue: status listener threw', e);
			}
		}
	}

	private pump(): void {
		while (!this.stopped && !this.paused && this.jobs.size < this.concurrency && this.pending.length > 0) {
			const f = this.pending.shift() as FileStat;
			const kind = extractKind(f.path);
			if (kind === 'image' && f.size < MIN_IMAGE_BYTES) {
				this.finish(f, 'empty', '', 'skip:small', '');
				this.done++;
				continue;
			}
			const ex = this.opts.extractors.find((e) => e.kind === kind);
			if (!ex) {
				this.total--; // nothing can handle it (extractor off)
				continue;
			}
			const job: Job = { stat: f, controller: new AbortController(), timedOut: false, cancelled: false };
			this.jobs.set(f.path, job);
			this.engine = ex.id;
			const p = this.runJob(job, ex).finally(() => {
				this.inflight.delete(p);
				this.pump();
				this.emit();
			});
			this.inflight.add(p);
		}
	}

	private async runJob(job: Job, ex: Extractor): Promise<void> {
		const started = this.now();
		const start = job.stat;
		const timer = window.setTimeout(() => {
			job.timedOut = true;
			job.controller.abort();
		}, this.opts.timeoutMs);
		let text: string | null | typeof UNAVAILABLE = null;
		try {
			text = await this.runAbortable(ex, start, job.controller.signal);
		} catch (e) {
			debugLog('extract queue: extractor threw', start.path, e);
		}
		window.clearTimeout(timer);
		const aborted = job.controller.signal.aborted;
		const path = job.stat.path; // may have been renamed meanwhile
		if (this.jobs.get(path) === job) this.jobs.delete(path);
		if (text === UNAVAILABLE) {
			// The engine, not the file: keep the file first in line and wait for resume().
			if (job.cancelled || this.stopped) return;
			if (!this.pending.some((p) => p.path === path)) this.pending.unshift(job.stat);
			this.paused = true;
			return;
		}
		this.durations.push(this.now() - started);
		if (this.durations.length > ETA_WINDOW) this.durations.shift();
		this.done++;
		if (job.cancelled || (aborted && !job.timedOut)) return; // forgotten or stopped: store nothing
		const cur = this.opts.stat(path);
		if (!cur) {
			// Gone meanwhile: out of the engine; the store entry goes with the delete event.
			this.opts.onRemove(path);
			return;
		}
		if (cur.mtime !== start.mtime || cur.size !== start.size) {
			this.pending.push(cur); // changed while running: the result is stale, run again
			this.total++;
			return;
		}
		if (job.timedOut || text === null) this.finish(cur, 'failed', '', ex.id, ex.langs ?? '');
		else if (text === '') this.finish(cur, 'empty', '', ex.id, ex.langs ?? '');
		else this.finish(cur, 'ok', text, ex.id, ex.langs ?? '');
	}

	/** Settles on abort even when the extractor ignores the signal; a late result is dropped. */
	private runAbortable(ex: Extractor, f: FileStat, signal: AbortSignal): Promise<string | null | typeof UNAVAILABLE> {
		return new Promise<string | null | typeof UNAVAILABLE>((resolve) => {
			const unavailable = (e: unknown) => {
				if (signal.aborted) return resolve(null); // already settled by the abort
				debugLog('extract queue: extractor unavailable', f.path, e);
				this.error = e instanceof Error ? e.message : String(e);
				resolve(UNAVAILABLE);
			};
			const onAbort = () => resolve(null);
			if (signal.aborted) return onAbort();
			signal.addEventListener('abort', onAbort, { once: true });
			let p: Promise<string | null>;
			try {
				p = ex.run(f, signal);
			} catch (e) {
				signal.removeEventListener('abort', onAbort);
				if (isExtractorUnavailable(e)) return unavailable(e);
				debugLog('extract queue: extractor threw', f.path, e);
				return resolve(null);
			}
			p.then(
				(t) => resolve(t),
				(e) => {
					if (isExtractorUnavailable(e)) return unavailable(e);
					debugLog('extract queue: extractor failed', f.path, e);
					resolve(null);
				},
			).finally(() => signal.removeEventListener('abort', onAbort));
		});
	}

	private finish(f: FileStat, status: Status, text: string, engine: string, langs: string): void {
		const store = this.opts.store;
		const prev = store.get(f.path);
		store.set(f.path, { mtime: f.mtime, size: f.size, engine, langs, status, text, extractedAt: Date.now() });
		if (status === 'ok') this.opts.onResult(f.path, f.mtime, text);
		else if (prev?.status === 'ok') this.opts.onRemove(f.path);
		this.unflushed++;
		if (this.unflushed >= FLUSH_EVERY) this.flushNow();
		else if (this.flushTimer === null) this.flushTimer = window.setTimeout(() => this.flushNow(), FLUSH_MS);
	}

	private flushNow(): void {
		this.clearTimer();
		this.unflushed = 0;
		this.opts.store.flush().catch((e) => debugLog('extract queue: flush failed', e));
	}

	private clearTimer(): void {
		if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
		this.flushTimer = null;
	}
}
