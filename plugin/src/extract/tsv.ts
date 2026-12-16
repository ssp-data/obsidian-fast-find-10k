// Noise filter for OCR output: Tesseract guesses words in photos and sketches too. Keep a word
// only when its confidence is high enough and it looks like a word (>= 3 letters) or a number
// (>= 2 digits, no letters).

export interface OcrWord {
	text: string;
	conf: number;
	line: number;
}

const LETTER = /\p{L}/gu;
const DIGIT = /\p{Nd}/gu;
const NUMBER = /^[\p{Nd}][\p{Nd}.,:/\-]*$/u;

function keep(text: string, conf: number, minConf: number): boolean {
	if (conf < minConf) return false;
	if ((text.match(LETTER)?.length ?? 0) >= 3) return true;
	return NUMBER.test(text) && (text.match(DIGIT)?.length ?? 0) >= 2;
}

/** Words of one engine (tesseract.js) grouped by `line`; kept words per line, lines joined by `\n`. */
export function filterWords(words: OcrWord[], minConf = 70): string {
	const lines = new Map<number, string[]>();
	for (const w of words) {
		if (!keep(w.text.trim(), w.conf, minConf)) continue;
		const l = lines.get(w.line);
		if (l) l.push(w.text.trim());
		else lines.set(w.line, [w.text.trim()]);
	}
	return [...lines.values()].map((l) => l.join(' ')).join('\n');
}

/** Tesseract `tsv` output: word rows are level 5; a line is (block, par, line). */
export function filterTsv(tsv: string, minConf = 70): string {
	const words: OcrWord[] = [];
	const lineIds = new Map<string, number>();
	for (const row of tsv.split('\n')) {
		const c = row.replace(/\r$/, '').split('\t');
		if (c.length < 12 || c[0] !== '5') continue;
		const conf = Number(c[10]);
		if (!Number.isFinite(conf) || conf < 0) continue;
		const key = `${c[2]}/${c[3]}/${c[4]}`;
		let id = lineIds.get(key);
		if (id === undefined) {
			id = lineIds.size;
			lineIds.set(key, id);
		}
		words.push({ text: c.slice(11).join('\t'), conf, line: id });
	}
	return filterWords(words, minConf);
}
