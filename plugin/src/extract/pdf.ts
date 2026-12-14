// PDF text layer through the pdf.js copy Obsidian ships. No OCR: a PDF without a text layer gives ''.
import { loadPdfJs, type App } from 'obsidian';
import { debugLog } from '../debug';
import type { FileStat } from './files';
import { ExtractorUnavailableError, type Extractor } from './queue';
import { joinPageItems } from './pdf-text';

interface PdfPage {
	getTextContent(): Promise<{ items: { str?: string }[] }>;
	cleanup?(): void;
}
interface PdfDoc {
	numPages: number;
	getPage(n: number): Promise<PdfPage>;
	destroy(): Promise<void>;
}
interface PdfJs {
	getDocument(src: { data: Uint8Array }): { promise: Promise<PdfDoc>; destroy?(): Promise<void> };
}

const yieldToLoop = () => new Promise<void>((r) => window.setTimeout(r, 0));

export function pdfExtractor(app: App): Extractor {
	return {
		kind: 'pdf',
		id: 'pdf.js',
		async run(f: FileStat, signal: AbortSignal): Promise<string | null> {
			let pdfjs: PdfJs;
			try {
				pdfjs = (await loadPdfJs()) as PdfJs;
				if (!pdfjs || typeof pdfjs.getDocument !== 'function') throw new Error('getDocument missing');
			} catch (e) {
				throw new ExtractorUnavailableError(`pdf.js could not load: ${e instanceof Error ? e.message : String(e)}`);
			}
			let task: ReturnType<PdfJs['getDocument']> | null = null;
			let doc: PdfDoc | null = null;
			try {
				if (signal.aborted) return null;
				const buf = await app.vault.adapter.readBinary(f.path);
				if (signal.aborted) return null;
				task = pdfjs.getDocument({ data: new Uint8Array(buf) });
				doc = await task.promise;
				const pages: string[] = [];
				for (let n = 1; n <= doc.numPages; n++) {
					if (signal.aborted) return null;
					const page = await doc.getPage(n);
					const content = await page.getTextContent();
					page.cleanup?.();
					const text = joinPageItems(content.items);
					if (text) pages.push(text);
					await yieldToLoop();
				}
				return pages.join('\n');
			} catch (e) {
				// Encrypted (PasswordException), corrupt or truncated: not retried until the file changes.
				debugLog('pdf extract failed', f.path, e);
				return null;
			} finally {
				try {
					if (doc) await doc.destroy();
					else if (task?.destroy) await task.destroy();
				} catch {
					/* already gone */
				}
			}
		},
	};
}
