// Copy and pure helpers for the "Image and PDF text" settings section (kept free of the Obsidian
// API so tests can import it).

import { wasmAssets } from './extract/assets';
import type { EngineProbe, ExtractStatus } from './extract';

export const MOBILE_WARNING =
	"OCR on a phone can take hours, drains the battery and heats the device. Text read on another device shows up here only if your sync copies the plugin folder's extracted-text.json (for example Syncthing, iCloud or Git). Obsidian Sync may copy only a plugin's own files, not this one.";

export const INSTALL_HINT = 'Install Tesseract (for example `pacman -S tesseract tesseract-data-eng` or `brew install tesseract`) for faster OCR without a download.';

export const RERUN_WARNING = 'This deletes all extracted image and PDF text and reads every file again. It can take a long time.';

export function nativeMaxWorkers(cores: number): number {
	return Math.max(1, Math.floor(cores / 2));
}

/** Upper end of the workers slider: half the cores with native Tesseract, 4 for WASM. */
export function workersMax(probe: EngineProbe | null, cores: number): number {
	return probe?.native ? nativeMaxWorkers(cores) : 4;
}

/** The engine line of spec §11. */
export function engineLine(probe: EngineProbe | null, mobile: boolean): string {
	if (!probe) return 'Looking for Tesseract...';
	if (probe.native) {
		const langs = probe.native.langs.length ? ` (${probe.native.langs.join(', ')})` : '';
		return `Native Tesseract ${probe.native.version} found${langs}`;
	}
	if (probe.wasmReady) return 'Built-in OCR (WASM) is downloaded' + (mobile ? '.' : '. Install Tesseract for faster OCR.');
	const base = 'Native Tesseract not found: using the built-in WASM version (one-time download, 2–15 MB per language).';
	return mobile ? base : `${base} ${INSTALL_HINT}`;
}

export function languageList(langs: string): string[] {
	return langs.split('+').filter((l) => l);
}

/** "Download built-in OCR (eng + deu ≈ 8 MB)": the one network access of the plugin. */
export function downloadLabel(langs: string): string {
	const assets = wasmAssets(langs);
	const mb = Math.max(1, Math.round(assets.reduce((n, a) => n + a.bytes, 0) / 1_000_000));
	return `Download built-in OCR (${languageList(langs).join(' + ')} ≈ ${mb} MB)`;
}

export function progressLine(st: ExtractStatus): string {
	if (st.total === 0) return st.engineLabel ? `OCR: nothing to do, ${st.engineLabel}` : 'OCR: nothing to do';
	let out = `OCR: ${st.done} / ${st.total}`;
	if (st.paused) out += ' (paused)';
	else if (st.etaSec !== null && st.etaSec > 0 && st.done < st.total) out += `, about ${Math.max(1, Math.round(st.etaSec / 60))} min left`;
	if (st.engineLabel) out += `, ${st.engineLabel}`;
	if (st.workers > 0 && st.engine !== 'none') out += `, ${st.workers} ${st.workers === 1 ? 'worker' : 'workers'}`;
	return out;
}
