#!/usr/bin/env node
// Native OCR timing outside Obsidian, same call and noise filter as plugin/src/extract.
// usage: node scripts/measure-ocr.mjs <list.txt> <workers> <out.json> [maxLongSide]
// With maxLongSide, an in-memory copy (magick -> PNG on stdout) is piped to `tesseract stdin`.
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const [list, workers, out, cap] = process.argv.slice(2);
const files = readFileSync(list, 'utf8').split('\n').filter(Boolean);
const LETTER = /\p{L}/gu, DIGIT = /\p{Nd}/gu, NUMBER = /^[\p{Nd}][\p{Nd}.,:/\-]*$/u;
const keep = (t, c) => c >= 70 && ((t.match(LETTER)?.length ?? 0) >= 3 || (NUMBER.test(t) && (t.match(DIGIT)?.length ?? 0) >= 2));
const filter = (tsv) => {
	const words = [];
	for (const row of tsv.split('\n')) {
		const c = row.replace(/\r$/, '').split('\t');
		if (c.length < 12 || c[0] !== '5') continue;
		const conf = Number(c[10]);
		if (Number.isFinite(conf) && conf >= 0 && keep(c.slice(11).join('\t').trim(), conf)) words.push(c.slice(11).join('\t').trim());
	}
	return words;
};
const env = { ...process.env, OMP_THREAD_LIMIT: '1' };
const run = (cmd, args, input) => new Promise((res, rej) => {
	const p = execFile(cmd, args, { env, encoding: cap && cmd === 'magick' ? 'buffer' : 'utf8', maxBuffer: 1 << 28 }, (e, so) => (e ? rej(e) : res(so)));
	if (input) p.stdin.end(input);
});
const results = {};
let next = 0;
const t0 = Date.now();
async function worker() {
	while (next < files.length) {
		const f = files[next++];
		const s = Date.now();
		let words = [];
		try {
			let tsv;
			if (cap) {
				const png = await run('magick', [f, '-delete', '1--1', '-resize', `${cap}x${cap}>`, 'png:-']);
				tsv = await run('tesseract', ['stdin', 'stdout', '-l', 'eng', 'tsv'], png);
			} else tsv = await run('tesseract', [f, 'stdout', '-l', 'eng', 'tsv']);
			words = filter(tsv);
		} catch (e) { words = null; }
		results[f] = { ms: Date.now() - s, words };
	}
}
await Promise.all(Array.from({ length: +workers }, worker));
const total = Date.now() - t0;
const ms = Object.values(results).map((r) => r.ms).sort((a, b) => a - b);
const sum = { files: files.length, workers: +workers, totalMs: total, avgMs: ms.reduce((a, b) => a + b, 0) / ms.length, p50: ms[ms.length >> 1], maxMs: ms[ms.length - 1], failed: Object.values(results).filter((r) => !r.words).length };
writeFileSync(out, JSON.stringify({ sum, results }));
console.log(JSON.stringify(sum));
