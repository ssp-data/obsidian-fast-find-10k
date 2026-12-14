// tesseract.js fallback (desktop without native Tesseract, and mobile): OCR in Web Workers from
// the files `ensureAssets` put into `<plugin dir>/ocr/`. Every file is handed to tesseract.js as a
// Blob URL, and the worker's `fetch` is replaced so it can only reach those blobs: at run time
// there is no network access and no IndexedDB cache (`cacheMethod: 'none'`). Each file is checked
// against its pinned size and SHA-256 when the extractor starts, and the blob is built from the
// very bytes that were checked.
import { createWorker as tjsCreateWorker, type Worker as TWorker } from 'tesseract.js';
import type { DataAdapter } from 'obsidian';
import { debugLog } from '../debug';
import { CORE_ASSETS, CORE_FILE, TESSERACT_JS_VERSION, WASM_LANGS, WORKER_FILE, langAsset, langFile, type Asset } from './assets';
import { sha256Hex } from './download';
import type { FileStat } from './files';
import { effectiveLangs } from './native';
import { ExtractorUnavailableError, type Extractor } from './queue';
import { filterWords, type OcrWord } from './tsv';

export type WasmAdapter = Pick<DataAdapter, 'exists' | 'readBinary'>;
type CreateWorker = typeof tjsCreateWorker;
export interface WasmDeps {
	createWorker?: CreateWorker;
	/** Pinned assets to verify against (tests); defaults to the real table. */
	expected?: Asset[];
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** OEM 1: LSTM only, matching the LSTM-only core and language data. */
const OEM_LSTM_ONLY = 1;
/** Any non-URL string: the worker asks for `<langPath>/<lang>.traineddata.gz`, mapped to a blob. */
const LANG_PATH = 'ff10k-ocr';
// wasm-feature-detect's SIMD probe: the core is the SIMD build.
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);

export function clampWasmWorkers(n: number): number {
	return Math.min(4, Math.max(1, Math.floor(Number.isFinite(n) ? n : 1)));
}

/** Prepended to tesseract.js's worker script: `fetch` serves the mapped blobs and refuses anything else. */
function workerPrelude(files: Record<string, string>): string {
	return `(()=>{const M=${JSON.stringify(files)};const f=self.fetch.bind(self);` +
		`self.fetch=(u,o)=>{const s=String(u);const k=s.slice(s.lastIndexOf('/')+1);` +
		`return Object.prototype.hasOwnProperty.call(M,k)?f(M[k],o):Promise.reject(new Error('ff10k: no network: '+s));};` +
		`const X=self.XMLHttpRequest;if(X){const op=X.prototype.open;X.prototype.open=function(m,u,...a){` +
		`if(!String(u).startsWith('blob:'))throw new Error('ff10k: no network: '+u);return op.call(this,m,u,...a);};}})();\n`;
}

/** Words of a tesseract.js result, one `line` id per text line. */
export function resultWords(data: unknown): OcrWord[] {
	const words: OcrWord[] = [];
	let line = 0;
	const blocks = (data as { blocks?: unknown[] | null }).blocks ?? [];
	for (const b of blocks as { paragraphs?: { lines?: { words?: { text: string; confidence: number }[] }[] }[] }[]) {
		for (const p of b.paragraphs ?? []) {
			for (const l of p.lines ?? []) {
				for (const w of l.words ?? []) words.push({ text: w.text, conf: w.confidence, line });
				line++;
			}
		}
	}
	return words;
}

export async function wasmExtractor(
	dir: string,
	adapter: WasmAdapter,
	langs: string,
	workers: number,
	deps: WasmDeps = {},
): Promise<Extractor & { terminate(): Promise<void> }> {
	const createWorker = deps.createWorker ?? tjsCreateWorker;
	const expected = deps.expected ?? [...CORE_ASSETS, ...WASM_LANGS.map((l) => langAsset(l) as Asset)];
	if (typeof WebAssembly !== 'object' || !WebAssembly.validate(SIMD_PROBE)) {
		throw new ExtractorUnavailableError('tesseract.js needs WebAssembly SIMD, which this device lacks');
	}
	const present: string[] = [];
	for (const l of WASM_LANGS) if (await adapter.exists(`${dir}/${langFile(l)}`)) present.push(l);
	if (!present.length) throw new ExtractorUnavailableError('tesseract.js language data missing');
	const effective = effectiveLangs(langs, present);

	/** The file's bytes, only when they match the pinned size and hash. */
	async function verified(name: string): Promise<ArrayBuffer> {
		const a = expected.find((x) => x.name === name);
		if (!a) throw new ExtractorUnavailableError(`tesseract.js: no pinned hash for ${name}`);
		let data: ArrayBuffer;
		try {
			data = await adapter.readBinary(`${dir}/${name}`);
		} catch (e) {
			throw new ExtractorUnavailableError(`tesseract.js: ${name} missing (${message(e)})`);
		}
		if (data.byteLength !== a.bytes || (await sha256Hex(data)) !== a.sha256) {
			throw new ExtractorUnavailableError(`tesseract.js: ${name} fails its SHA-256 check; download it again`);
		}
		return data;
	}

	const urls: string[] = [];
	const blobUrl = (parts: BlobPart[], type: string) => {
		const u = URL.createObjectURL(new Blob(parts, { type }));
		urls.push(u);
		return u;
	};
	const revoke = () => {
		for (const u of urls.splice(0)) URL.revokeObjectURL(u);
	};
	let workerPath: string;
	let corePath: string;
	try {
		const langUrls: Record<string, string> = {};
		for (const l of effective.split('+')) langUrls[langFile(l)] = blobUrl([await verified(langFile(l))], 'application/gzip');
		workerPath = blobUrl([workerPrelude(langUrls), await verified(WORKER_FILE)], 'application/javascript');
		// The fragment ends the path in `.js`: tesseract.js then loads it as is (no feature probing,
		// no file name appended); blob URLs ignore fragments.
		corePath = `${blobUrl([await verified(CORE_FILE)], 'application/javascript')}#${CORE_FILE}`;
	} catch (e) {
		revoke();
		throw e;
	}

	const spawn = () =>
		createWorker(effective, OEM_LSTM_ONLY, {
			workerPath,
			corePath,
			langPath: LANG_PATH,
			cacheMethod: 'none',
			gzip: true,
			workerBlobURL: false,
			legacyCore: false,
			legacyLang: false,
			errorHandler: (e: unknown) => debugLog('tesseract.js worker error', e),
		});

	const max = clampWasmWorkers(workers);
	const all = new Set<TWorker>();
	const idle: TWorker[] = [];
	const waiters: ((w: TWorker | null) => void)[] = [];
	/** Wakes each running recognize when terminate() is called. */
	const closers = new Set<() => void>();
	let live = 0;
	let closed = false;
	let broken: unknown = null;

	// One eager start, so a core that cannot load rejects here and not image by image.
	try {
		const first = await spawn();
		all.add(first);
		idle.push(first);
		live = 1;
	} catch (e) {
		revoke();
		throw new ExtractorUnavailableError(`tesseract.js worker failed to start: ${message(e)}`);
	}

	const unavailable = () =>
		new ExtractorUnavailableError(closed ? 'tesseract.js extractor terminated' : `tesseract.js worker failed to start: ${message(broken)}`);

	/** An idle worker, a new one when below the cap, else waits; null when closed or broken. */
	async function acquire(): Promise<TWorker | null> {
		if (closed || broken) return null;
		const w = idle.pop();
		if (w) return w;
		if (live < max) {
			live++;
			try {
				const w = await spawn();
				if (closed) {
					void w.terminate().catch(() => {}); // terminate() ran while it started
					return null;
				}
				all.add(w);
				return w;
			} catch (e) {
				live--;
				broken = e; // do not spawn again for every image
				debugLog('tesseract.js worker failed to start', e);
				wakeAll();
				return null;
			}
		}
		return new Promise((resolve) => waiters.push(resolve));
	}

	function release(w: TWorker): void {
		if (closed) {
			all.delete(w);
			void w.terminate().catch(() => {});
			return;
		}
		const next = waiters.shift();
		if (next) next(w);
		else idle.push(w);
	}

	/** Drops a worker (aborted mid-recognize) and lets a waiter start a fresh one. */
	function discard(w: TWorker): void {
		live--;
		all.delete(w);
		void w.terminate().catch(() => {});
		const next = waiters.shift();
		if (next) void acquire().then(next);
	}

	function wakeAll(): void {
		for (const next of waiters.splice(0)) next(null);
	}

	return {
		kind: 'image',
		id: `tesseract.js ${TESSERACT_JS_VERSION}`,
		langs: effective,
		async run(f: FileStat, signal: AbortSignal): Promise<string | null> {
			if (signal.aborted) return null;
			const w = await acquire();
			if (!w) throw unavailable();
			if (signal.aborted) {
				release(w);
				return null;
			}
			let image: Blob;
			try {
				image = new Blob([await adapter.readBinary(f.path)]); // read only once a worker is free
			} catch (e) {
				debugLog('wasm ocr: read failed', f.path, e);
				release(w);
				return null;
			}
			let wake: () => void = () => {};
			const interrupted = new Promise<null>((resolve) => (wake = () => resolve(null)));
			signal.addEventListener('abort', wake, { once: true });
			closers.add(wake);
			try {
				const job = w.recognize(image, {}, { text: false, blocks: true }).then(
					(r) => filterWords(resultWords(r.data)),
					(e: unknown) => {
						debugLog('wasm ocr failed', f.path, e);
						return null;
					},
				);
				const out = await Promise.race([job, interrupted]);
				if (closed) throw unavailable(); // terminate() already ended this worker
				if (signal.aborted) {
					discard(w); // tesseract.js cannot cancel a recognize
					return null;
				}
				release(w);
				return out;
			} finally {
				signal.removeEventListener('abort', wake);
				closers.delete(wake);
			}
		},
		async terminate(): Promise<void> {
			closed = true;
			for (const wake of closers) wake();
			wakeAll();
			const ws = [...all];
			all.clear();
			idle.length = 0;
			live = 0;
			await Promise.all(ws.map((w) => w.terminate().catch(() => {})));
			revoke();
		},
	};
}
