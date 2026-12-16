// Native Tesseract (desktop only): finds the binary, lists its languages, OCRs one image per
// process with TSV output through the noise filter. Node modules load lazily via window.require,
// so the mobile bundle imports nothing Node-only.
import { debugLog } from '../debug';
import type { FileStat } from './files';
import { ExtractorUnavailableError, type Extractor } from './queue';
import { filterTsv } from './tsv';

export interface ExecOpts {
	env?: Record<string, string | undefined>;
	timeout?: number;
	maxBuffer?: number;
	signal?: AbortSignal;
}
export type ExecFn = (
	file: string,
	args: string[],
	opts: ExecOpts,
) => Promise<{ stdout: string; stderr: string; pid?: number }>;

export interface NativeInfo {
	bin: string;
	version: string;
	langs: string[];
}

const FALLBACK_BINS = [
	'tesseract',
	'/usr/bin/tesseract',
	'/usr/local/bin/tesseract',
	'/opt/homebrew/bin/tesseract',
	'C:\\Program Files\\Tesseract-OCR\\tesseract.exe',
];
const MAX_BUFFER = 64 * 1024 * 1024;
const DETECT_TIMEOUT_MS = 10_000;
const RUN_TIMEOUT_MS = 120_000;

/** The slice of Node's `child_process` and `os` this file uses (no @types/node in the bundle). */
interface ChildProcessModule {
	execFile(
		file: string,
		args: string[],
		opts: { env?: Record<string, string | undefined>; timeout?: number; maxBuffer?: number; signal?: AbortSignal; windowsHide?: boolean },
		cb: (err: Error | null, stdout: string, stderr: string) => void,
	): { pid?: number };
}
interface OsModule {
	setPriority(pid: number, priority: number): void;
	constants: { priority: { PRIORITY_BELOW_NORMAL: number } };
}
type NodeRequire = (id: string) => unknown;
function nodeRequire(): NodeRequire | null {
	if (typeof window === 'undefined') return null;
	const r = (window as unknown as { require?: NodeRequire }).require;
	return typeof r === 'function' ? r : null;
}

/** Real exec on child_process.execFile; null when not on desktop. The child runs below normal priority. */
export function nodeExec(isDesktop: boolean): ExecFn | null {
	if (!isDesktop) return null;
	const req = nodeRequire();
	if (!req) return null;
	return (file, args, opts) =>
		new Promise((resolve, reject) => {
			const cp = req('child_process') as ChildProcessModule;
			const child = cp.execFile(
				file,
				args,
				{ env: opts.env, timeout: opts.timeout, maxBuffer: opts.maxBuffer, signal: opts.signal, windowsHide: true },
				(err: Error | null, stdout: string, stderr: string) => {
					if (err) reject(err);
					else resolve({ stdout, stderr, pid: child.pid });
				},
			);
			try {
				const os = req('os') as OsModule;
				if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
			} catch {
				// priority is best effort
			}
		});
}

/** Tries the configured path, then PATH and the usual install locations. */
export async function detectTesseract(configured: string, exec: ExecFn): Promise<NativeInfo | null> {
	const candidates = [configured.trim(), ...FALLBACK_BINS].filter((b, i, a) => b && a.indexOf(b) === i);
	for (const bin of candidates) {
		try {
			const v = await exec(bin, ['--version'], { timeout: DETECT_TIMEOUT_MS });
			const m = /tesseract\s+v?(\d+(?:\.\d+)*\S*)/i.exec(`${v.stdout}\n${v.stderr}`);
			if (!m) continue;
			const l = await exec(bin, ['--list-langs'], { timeout: DETECT_TIMEOUT_MS });
			return { bin, version: m[1], langs: parseLangs(`${l.stdout}\n${l.stderr}`) };
		} catch {
			// not here: next candidate
		}
	}
	return null;
}

/** First line is a header ("List of available languages ..."); `osd` is not a language. */
function parseLangs(out: string): string[] {
	return out
		.split(/\r?\n/)
		.slice(1)
		.map((s) => s.trim())
		.filter((s) => s && s !== 'osd' && !/\s/.test(s));
}

/** Wanted languages (`a+b`) that are installed; else `eng`, else the first installed. */
export function effectiveLangs(wanted: string, installed: string[]): string {
	const ok = wanted.split('+').filter((l, i, a) => l && installed.includes(l) && a.indexOf(l) === i);
	if (ok.length) return ok.join('+');
	return installed.includes('eng') ? 'eng' : (installed[0] ?? 'eng');
}

export function nativeExtractor(info: NativeInfo, langs: string, absPath: (p: string) => string, exec?: ExecFn): Extractor {
	const run = exec ?? nodeExec(true);
	const effective = effectiveLangs(langs, info.langs);
	return {
		kind: 'image',
		id: `tesseract ${info.version} native`,
		langs: effective,
		async run(f: FileStat, signal: AbortSignal): Promise<string | null> {
			if (!run || signal.aborted) return null;
			try {
				const w = typeof window === 'undefined' ? undefined : (window as unknown as { process?: { env: Record<string, string | undefined> } });
				const base = w?.process?.env ?? (typeof process !== 'undefined' ? process.env : {});
				const env = { ...base, OMP_THREAD_LIMIT: '1' };
				const r = await run(info.bin, [absPath(f.path), 'stdout', '-l', effective, 'tsv'], {
					env,
					timeout: RUN_TIMEOUT_MS,
					maxBuffer: MAX_BUFFER,
					signal,
				});
				return filterTsv(r.stdout);
			} catch (e) {
				const code = (e as { code?: unknown } | null)?.code;
				if (code === 'ENOENT' || code === 'EACCES') {
					// the binary is gone or not executable: the engine, not this file
					throw new ExtractorUnavailableError(`tesseract not runnable (${code}): ${info.bin}`);
				}
				debugLog('native ocr failed', f.path, e);
				return null;
			}
		},
	};
}
