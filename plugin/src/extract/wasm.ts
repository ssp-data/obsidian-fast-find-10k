// tesseract.js fallback (desktop without native Tesseract, and mobile): OCR in Web Workers from
// the files `ensureAssets` put into `<plugin dir>/ocr/`. Every file is handed to tesseract.js as a
// Blob URL, and the worker's `fetch` is replaced so it can only reach those blobs: at run time
// there is no network access and no IndexedDB cache (`cacheMethod: 'none'`).
import { createWorker as tjsCreateWorker, type Worker as TWorker } from 'tesseract.js';
import type { DataAdapter } from 'obsidian';
import { debugLog } from '../debug';
import { CORE_FILE, TESSERACT_JS_VERSION, WASM_LANGS, WORKER_FILE, langFile } from './assets';
import type { FileStat } from './files';
import { effectiveLangs } from './native';
import type { Extractor } from './queue';
import { filterWords, type OcrWord } from './tsv';

export type WasmAdapter = Pick<DataAdapter, 'exists' | 'readBinary'>;
type CreateWorker = typeof tjsCreateWorker;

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
	createWorker: CreateWorker = tjsCreateWorker,
): Promise<Extractor & { terminate(): Promise<void> }> {
	if (typeof WebAssembly !== 'object' || !WebAssembly.validate(SIMD_PROBE)) {
		throw new Error('tesseract.js needs WebAssembly SIMD, which this device lacks');
	}
	const present: string[] = [];
	for (const l of WASM_LANGS) if (await adapter.exists(`${dir}/${langFile(l)}`)) present.push(l);
	if (!present.length) throw new Error('tesseract.js language data missing');
	const effective = effectiveLangs(langs, present);

	const urls: string[] = [];
	const blobUrl = (parts: BlobPart[], type: string) => {
		const u = URL.createObjectURL(new Blob(parts, { type }));
		urls.push(u);
		return u;
	};
	const read = (name: string) => adapter.readBinary(`${dir}/${name}`);
	let workerPath: string;
	let corePath: string;
	try {
		const langUrls: Record<string, string> = {};
		for (const l of effective.split('+')) langUrls[langFile(l)] = blobUrl([await read(langFile(l))], 'application/gzip');
		workerPath = blobUrl([workerPrelude(langUrls), await read(WORKER_FILE)], 'application/javascript');
		// The fragment ends the path in `.js`: tesseract.js then loads it as is (no feature probing,
		// no file name appended); blob URLs ignore fragments.
		corePath = `${blobUrl([await read(CORE_FILE)], 'application/javascript')}#${CORE_FILE}`;
	} catch (e) {
		for (const u of urls) URL.revokeObjectURL(u);
		throw e;
	}

	const max = clampWasmWorkers(workers);
	const all = new Set<TWorker>();
	const idle: TWorker[] = [];
	const waiters: ((w: TWorker | null) => void)[] = [];
	let live = 0;
	let closed = false;
	let broken: unknown = null;
	let onClose: () => void = () => {};
	const closing = new Promise<null>((resolve) => (onClose = () => resolve(null)));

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
				broken = e; // missing or corrupt files: do not spawn again for every image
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
			let image: Blob;
			try {
				image = new Blob([await adapter.readBinary(f.path)]); // tesseract.js decodes it
			} catch (e) {
				debugLog('wasm ocr: read failed', f.path, e);
				return null;
			}
			const w = await acquire();
			if (!w) return null;
			if (signal.aborted) {
				release(w);
				return null;
			}
			let onAbort: (() => void) | null = null;
			const aborted = new Promise<null>((resolve) => {
				onAbort = () => resolve(null);
				signal.addEventListener('abort', onAbort, { once: true });
			});
			try {
				const job = w.recognize(image, {}, { text: false, blocks: true }).then(
					(r) => filterWords(resultWords(r.data)),
					(e: unknown) => {
						debugLog('wasm ocr failed', f.path, e);
						return null;
					},
				);
				const out = await Promise.race([job, aborted, closing]);
				if (closed) return null; // terminate() already ended this worker
				if (signal.aborted) discard(w); // tesseract.js cannot cancel a recognize
				else release(w);
				return signal.aborted ? null : out;
			} finally {
				if (onAbort) signal.removeEventListener('abort', onAbort);
			}
		},
		async terminate(): Promise<void> {
			closed = true;
			onClose();
			wakeAll();
			const ws = [...all];
			all.clear();
			idle.length = 0;
			live = 0;
			await Promise.all(ws.map((w) => w.terminate().catch(() => {})));
			for (const u of urls) URL.revokeObjectURL(u);
		},
	};
}
