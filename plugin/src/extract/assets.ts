// tesseract.js runtime files, pinned and SHA-256 verified. Downloaded once into `<plugin dir>/ocr/`
// by `ensureAssets` when OCR is on without native Tesseract; nothing else ever fetches them.
// The main-thread API is the bundled npm package of the same version (a test keeps them equal).
//
// Language data: tesseract.js's LSTM-only `4.0.0_best_int` models (integerized tessdata_best),
// the LSTM part of the `tessdata` models native Tesseract uses; the core is the SIMD LSTM-only
// build with the wasm embedded (one file, no second fetch).

export interface Asset {
	name: string;
	url: string;
	sha256: string;
	bytes: number;
}

export const TESSERACT_JS_VERSION = '7.0.0';
const CORE_VERSION = '7.0.0';
const LANG_DATA_VERSION = '1.0.0';
const CDN = 'https://cdn.jsdelivr.net/npm';

export const WORKER_FILE = 'worker.min.js';
export const CORE_FILE = 'tesseract-core-simd-lstm.wasm.js';

export const CORE_ASSETS: Asset[] = [
	{
		name: WORKER_FILE,
		url: `${CDN}/tesseract.js@${TESSERACT_JS_VERSION}/dist/worker.min.js`,
		sha256: '576b7df7e3393e137e51849357c9adb53fe7ac1bb69bfa06cf3d61520f182c6d',
		bytes: 111_307,
	},
	{
		name: CORE_FILE,
		url: `${CDN}/tesseract.js-core@${CORE_VERSION}/tesseract-core-simd-lstm.wasm.js`,
		sha256: 'c58b46a4c796c0b8afccf77591d5b875b6896b45d402bbce8caa6f5362447b38',
		bytes: 3_899_472,
	},
];

const LANGS: Record<string, { sha256: string; bytes: number }> = {
	eng: { sha256: '45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91', bytes: 2_952_873 },
	deu: { sha256: '306c4280d0cbed46fbff727486bd43b92730181bae80f56941a091f363bdf28b', bytes: 1_333_102 },
};

/** Languages tesseract.js can use here (those with a pinned hash). */
export const WASM_LANGS = Object.keys(LANGS);

export function langFile(code: string): string {
	return `${code}.traineddata.gz`;
}

export function langAsset(code: string): Asset | null {
	const l = Object.prototype.hasOwnProperty.call(LANGS, code) ? LANGS[code] : undefined;
	if (!l) return null;
	return {
		name: langFile(code),
		url: `${CDN}/@tesseract.js-data/${code}@${LANG_DATA_VERSION}/4.0.0_best_int/${langFile(code)}`,
		sha256: l.sha256,
		bytes: l.bytes,
	};
}

/** Wanted languages (`a+b`) that have data here; `eng` when none does. */
export function wasmLangs(wanted: string): string[] {
	const ok = wanted.split('+').filter((l, i, a) => l && WASM_LANGS.includes(l) && a.indexOf(l) === i);
	return ok.length ? ok : ['eng'];
}

/** Everything tesseract.js needs for these languages. */
export function wasmAssets(langs: string): Asset[] {
	return [...CORE_ASSETS, ...wasmLangs(langs).map((l) => langAsset(l) as Asset)];
}
