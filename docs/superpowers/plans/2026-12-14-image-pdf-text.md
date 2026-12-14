# Image and PDF text search (OCR) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the text inside images (OCR) and PDFs (text layer) searchable in Fast Find 10K, opt-in, without slowing queries or the time until the finder is searchable.

**Architecture:** The Rust engine gets a new field `Extracted` and file kinds `Image` / `Pdf`; an extracted doc is upserted with its text in `Extracted` and its file name in `Path`. On the plugin side a new `plugin/src/extract/` module diffs vault images/PDFs against a JSON store in the plugin folder, runs a queue of OCR jobs (native `tesseract` via `child_process` when found, tesseract.js in a separate Web Worker otherwise; PDFs via Obsidian's pdf.js), filters OCR noise by word confidence, writes results to the store and sends them to the search worker.

**Tech Stack:** Rust (ff10k-core, ff10k-wasm, ff10k-cli), TypeScript (Obsidian API, esbuild, `node --test`), Tesseract 5 (native CLI, `tsv` output), tesseract.js (pinned), pdf.js via `loadPdfJs()`.

**Spec:** `docs/superpowers/specs/2026-12-14-image-pdf-text-design.md` (read §3, §7, §8, §10 before starting). Ranking rules: `docs/superpowers/specs/2026-10-26-fast-find-10k-design.md` §6.

## Global Constraints

- Never write, move or modify an image or PDF file. Read only. In-memory downscale only after Task 15's measurement says so.
- Off by default. The enable flag is per device (Obsidian local storage), never in `data.json`.
- No network except the one-time tesseract.js download when the user enables OCR without native Tesseract; pinned version, SHA-256 verified.
- The finder's "searchable" moment and query times must not move: extraction starts only after `Indexer` reports `done`.
- The store lives at `<plugin dir>/extracted-text.json`; "Rebuild index" and `CACHE_SCHEMA` bumps never touch it.
- Noise filter: keep a word with confidence ≥ 70 and ≥ 3 letters, or a number of ≥ 2 digits.
- Weight `extracted` default 8 (body is 10); `Extracted` is a content-tier (class 3) field.
- An extracted doc's file name is indexed as `Path`, never `Title`/`Alias`: it can never reach tier 1 or 2.
- Image/PDF rows never count in a note's `N similar` pill.
- `ocrWorkers` default 2, range 1..max(1, floor(cores/2)) native, 1..4 WASM. Per-file timeout 120 s.
- Image extensions: `png jpg jpeg webp gif bmp tif tiff`; skip image files under 2 KB (icons; known from the file size without decoding), stored as `empty`. PDFs: `pdf`.
- Mobile: OCR off by default, warning copy from spec §11 verbatim; PDF text extraction allowed on mobile.
- Obsidian review lint (CLAUDE.md): no `el.style.*`, no `innerHTML`, no `:has()`, diagnostics via `debug.ts`, timers via `window.*` / `self.*`.
- New settings: default in `DEFAULT_SETTINGS`, clamp in `mergeSettings`, row in `getSettingDefinitions()` and the legacy tab; Rust `Config` fields get serde defaults.
- New `Field`: add to `FIELDS` in `index.rs` and `matcher.rs`, the `dicts` array size, `Weights`, plugin `Weights`/`Field` types and `WEIGHT_NAMES`.
- Keep every golden green; `make test` passes at the end of every task.

## Review Focus

1. A file changed, renamed or deleted while its OCR job runs: the result must be dropped (or moved for a rename), never written under a stale path or mtime. Test in Task 8.
2. Corrupt, truncated, zero-byte or unsupported images (e.g. a webp when Tesseract's leptonica lacks webp): stored as `failed`, never retried until mtime/size change, and the queue continues. Test in Task 8 and Task 9.
3. A broken or sync-conflicted `extracted-text.json` (truncated JSON, unknown version, two devices flushing): load never throws, never deletes the file, and a flush merges with what is on disk by newer `extractedAt`. Test in Task 7.
4. An image whose text is a few words must not be pushed out by the short-note multiplier: extracted docs are exempt. Test in Task 2.
5. Switching OCR off mid-run, or unloading the plugin: the queue stops, native child processes are killed, WASM workers terminated, the pending batch flushed. Test in Task 8 (fake extractor) and checked live in Task 12.

---

### Task 1: Engine model: `Field::Extracted`, `FileKind::Image|Pdf`, weight

**Files:**
- Modify: `crates/ff10k-core/src/doc.rs` (Field, Weights, `default_extracted_weight`)
- Modify: `crates/ff10k-core/src/query.rs:30-66` (FileKind, `parse`, `of_path`)
- Modify: `crates/ff10k-core/src/index.rs:133` and `crates/ff10k-core/src/matcher.rs:69` (`FIELDS` → 11 entries, `dicts` size)
- Test: unit tests in `doc.rs` and `query.rs`

**Interfaces:**
- Produces: `Field::Extracted`; `Weights.extracted: f32` (serde default 8.0, JSON key `extracted`); `FileKind::Image`, `FileKind::Pdf`; `FileKind::is_extracted(self) -> bool`; `pub const IMAGE_EXTS: [&str; 8]`.

- [ ] **Step 1: Write failing tests**

```rust
#[test] fn extracted_weight_default() { assert_eq!(Weights::default().extracted, 8.0); }
#[test] fn old_weights_json_parses() {
    let w: Weights = serde_json::from_str(r#"{"title":100,"alias":90,"h1":105,"h2":65,"h3":55,"tag":30,"link":20,"path":15,"body":10}"#).unwrap();
    assert_eq!(w.extracted, 8.0);
}
#[test] fn image_and_pdf_kinds() {
    assert_eq!(FileKind::of_path("a/Shot.PNG"), FileKind::Image);
    assert_eq!(FileKind::of_path("a/x.webp"), FileKind::Image);
    assert_eq!(FileKind::of_path("a/doc.pdf"), FileKind::Pdf);
    assert_eq!(FileKind::of_path("a/x.svg"), FileKind::Note); // svg out of scope
    assert_eq!(FileKind::parse("images"), Some(FileKind::Image));
    assert_eq!(FileKind::parse("pdf"), Some(FileKind::Pdf));
}
```

- [ ] **Step 2: Run** `cargo test -p ff10k-core` → FAIL (no `extracted`, no `Image`).
- [ ] **Step 3: Implement.** `parse` accepts `image|images|pdf|pdfs`. `Weights::get(Field::Extracted)`. `class()` in `rank.rs` needs no change (`_ => 3`).
- [ ] **Step 4: Run** `cargo test --workspace` → PASS, goldens unchanged.
- [ ] **Step 5: Commit** `feat(core): Extracted field, Image/Pdf file kinds`

### Task 2: `Engine::upsert_extracted` and ranking

**Files:**
- Modify: `crates/ff10k-core/src/index.rs` (new `upsert_extracted`, token routing at `:341` and `:374`)
- Modify: `crates/ff10k-core/src/engine.rs:96` (public method), `crates/ff10k-core/src/rank.rs` (short-note multiplier exemption)
- Create: `fixtures/extracted.json` (store format from Task 7), so goldens get extracted text without running OCR
- Modify: `crates/ff10k-core/src/golden.rs` (optional `extracted = "fixtures/extracted.json"` in the toml header), `tests/golden/core.toml`

**Interfaces:**
- Consumes: Task 1.
- Produces: `Index::upsert_extracted(&mut self, path: &str, mtime: f64, text: &str) -> DocId`; `Engine::upsert_extracted(&mut self, path: &str, mtime: f64, text: &str)`. `Engine::doc_text(path)` returns the extracted text for such docs. `Hit.title` is the file name with extension (`Kafka diagram.png`), `Hit.badge` is `Field::Extracted` when that field carried the match.

- [ ] **Step 1: Write failing goldens** in `tests/golden/core.toml` using entries in `fixtures/extracted.json`: `Assets/streaming-diagram.png` with text `Kafka Connect source sink topology`, `Assets/IMG_20191011_183137.jpg` with text `Quarterly invoice Zürich`, `Docs/whitepaper.pdf` with 400 words mentioning `lakehouse` once.
  - `streaming topology` → `expect_top = "Assets/streaming-diagram.png"`, `expect_tier = 3` (only match).
  - `kafka` → a fixture note with `kafka` in its body ranks above `streaming-diagram.png` (`must_not_top3` is wrong here; use `expect_in_top` for the note and assert the image's rank is after it with a new `expect_before = ["note", "image"]` if the runner lacks an ordering check; add it).
  - `IMG_20191011` → the image's tier is 3, never 1 (`expect_tier`).
  - `type:image kafka` → only image paths.
  - `invoice` → `IMG_...jpg` present (3-word text must survive the short-note multiplier).
- [ ] **Step 2: Run** `cargo test -p ff10k-core --features golden --test golden` → FAIL.
- [ ] **Step 3: Implement.** `upsert_extracted` builds a `Doc` with `title` = file name (display only), `path_segments` = folders + file name, empty headings/tags/links/aliases, body = text. In the token loop, when `FileKind::of_path(&doc.path).is_extracted()`: skip `Field::Title` tokens, add the file-name stem tokens to `Field::Path`, send body tokens to `Field::Extracted` instead of `Field::Body`. Excerpts and line hits work as for body. Exempt `is_extracted()` docs from the short-note multiplier. Extracted docs never become ghosts' resolution targets and are skipped as backlink sources.
- [ ] **Step 4: Run** `make test` → PASS, all old goldens green.
- [ ] **Step 5: Commit** `feat(core): index extracted text from images and PDFs`

### Task 3: Search option for the session toggle, similar-notes exclusion

**Files:**
- Modify: `crates/ff10k-core/src/engine.rs` (`SearchOptions`), `crates/ff10k-core/src/rank.rs:602` area, `crates/ff10k-core/src/similar.rs:218-260`

**Interfaces:**
- Produces: `SearchOptions.extracted: bool` (serde default `true`, JSON `extracted`). When false, `Image`/`Pdf` docs are dropped from candidates before tiering. `similar_for`, `similar_ids_for`, `similar_count_for` never return an extracted doc for a note source.

- [ ] **Step 1: Failing tests:** `search_hides_extracted_when_off` (same query, `extracted:false` → no `.png` path); `similar_count_ignores_images` (a note and an image named alike: the note's `similar_count` is 0).
- [ ] **Step 2: Run** `cargo test -p ff10k-core` → FAIL.
- [ ] **Step 3: Implement** both filters.
- [ ] **Step 4: Run** `make test` → PASS.
- [ ] **Step 5: Commit** `feat(core): extracted toggle in search options, keep images out of similar`

### Task 4: WASM and CLI surface

**Files:**
- Modify: `crates/ff10k-wasm/src/lib.rs` (`upsert_extracted_batch`)
- Modify: `crates/ff10k-cli/src/main.rs` (`--extracted <store.json>` on `query`, `bench`, `golden`)

**Interfaces:**
- Consumes: Task 2; the store JSON shape from Task 7 (`{ version: 1, entries: { [path]: { mtime, size, status, text, ... } } }`); only `status == "ok"` entries are upserted.
- Produces: `WasmEngine::upsert_extracted_batch(&mut self, json: &str) -> Result<u32, JsValue>` taking `[{ path, mtime, text }]`, returns count.

- [ ] **Step 1: Failing test:** CLI integration test (existing pattern in `crates/ff10k-cli/tests` if present, else a `#[test]` calling the arg parser + run) `ff10k query fixtures/vault "streaming topology" --extracted fixtures/extracted.json` prints `Assets/streaming-diagram.png` first.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement**; `bash scripts/build-wasm.sh` must succeed.
- [ ] **Step 4: Run** `make test && make build` → PASS.
- [ ] **Step 5: Commit** `feat(wasm,cli): upsert extracted text`

### Task 5: Plugin protocol, worker, client, settings model

**Files:**
- Modify: `plugin/src/protocol.ts`, `plugin/src/worker.ts`, `plugin/src/engine-client.ts`
- Modify: `plugin/src/settings.ts` (`Field`, `Weights`, `WEIGHT_NAMES`, `DEFAULT_SETTINGS`, `mergeSettings`, `DEFAULT_KEYMAP.toggleImages = 'Ctrl+I'`)
- Test: `plugin/test/engine-client.test.mjs`, `plugin/test/settings.test.mjs`, `plugin/test/worker-smoke.test.mjs`

**Interfaces:**
- Produces:
  - Message `{ t: 'upsertExtracted', docs: { path: string; mtime: number; text: string }[] }`.
  - `EngineClient.upsertExtracted(docs: ExtractedDoc[]): void`; `type ExtractedDoc = { path: string; mtime: number; text: string }`.
  - Search options gain `extracted: boolean`; `EngineClient.search(q, mode, limit, debug, extracted = true)`.
  - Settings: `weights.extracted: 8`, `ocrWorkers: 2` (clamp 1..16; the engine clamps again by kind), `ocrLanguages: 'eng'` (`+`-joined Tesseract codes, validated `/^[a-z_]{3,}(\+[a-z_]{3,})*$/`, fallback `'eng'`), `tesseractPath: ''`, `ocrPaused: false`, `pdfText: true`.

- [ ] **Step 1: Failing tests:** `mergeSettings({})` has the defaults above; `mergeSettings({ocrWorkers: 99})` clamps to 16; a bad `ocrLanguages` falls back to `eng`; `toggleImages` appears in the keymap; worker smoke test upserts one extracted doc and finds it.
- [ ] **Step 2: Run** `cd plugin && npm test` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `make test` → PASS.
- [ ] **Step 5: Commit** `feat(plugin): extracted docs in protocol, client and settings`

### Task 6: TSV noise filter

**Files:**
- Create: `plugin/src/extract/tsv.ts`
- Create: `plugin/test/fixtures/ocr/{photo-33,photo-24,sketchnote-36,screenshot-13}.tsv` (record with `tesseract <img> - -l eng+deu tsv` from the spike images in `/tmp/ocr-spike/png/`, or regenerate from the test vault files listed in `/tmp/ocr-spike/index.txt`)
- Test: `plugin/test/extract-tsv.test.mjs`

**Interfaces:**
- Produces: `export function filterTsv(tsv: string, minConf = 70): string`. Returns kept words joined by spaces, lines (Tesseract `block/par/line` numbers) joined by `\n`. Also `export function filterWords(words: { text: string; conf: number; line: number }[], minConf = 70): string` for tesseract.js output (Task 10).

- [ ] **Step 1: Failing tests:** `photo-33.tsv` and `photo-24.tsv` → `''`; `screenshot-13.tsv` contains `Zettelkasten` and `Luhmann` and no token shorter than 3 letters except ≥ 2-digit numbers; `filterWords([{text:'2025',conf:90,line:0},{text:'ab',conf:99,line:0}])` → `'2025'`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** Letters = Unicode `\p{L}`. **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(extract): Tesseract confidence filter`

### Task 7: Extracted-text store

**Files:**
- Create: `plugin/src/extract/store.ts`
- Test: `plugin/test/extract-store.test.mjs` (fake adapter: in-memory `read/write/exists/rename/remove`)

**Interfaces:**
- Produces:
  ```ts
  type Status = 'ok' | 'empty' | 'failed';
  interface Entry { mtime: number; size: number; engine: string; langs: string; status: Status; text: string; extractedAt: number }
  interface StoreFile { version: 1; entries: Record<string, Entry> }
  class ExtractedStore {
    constructor(adapter: StoreAdapter, path: string)        // path = `${manifest.dir}/extracted-text.json`
    load(): Promise<void>                                   // never throws
    get(path: string): Entry | undefined
    set(path: string, e: Entry): void                       // marks dirty
    remove(path: string): void
    rename(oldPath: string, newPath: string): void
    entries(): IterableIterator<[string, Entry]>
    flush(): Promise<void>                                  // merge with disk, write tmp, replace
    clear(): Promise<void>                                  // "Re-run OCR"
  }
  type StoreAdapter = Pick<DataAdapter, 'read' | 'write' | 'exists' | 'remove' | 'rename'>
  ```

- [ ] **Step 1: Failing tests:**
  - load of a missing file → empty, no write.
  - load of truncated JSON or `version: 2` → empty in memory, file left untouched on disk (no flush until a `set`), and a debug log.
  - flush writes `extracted-text.json.tmp` then replaces; a reader never sees half a file.
  - flush merges: disk has `a.png` (extractedAt 200) written by another device after our load; memory has `b.png` → both present; same path on both sides → newer `extractedAt` wins; a path removed in memory since load stays removed.
  - rename moves the entry.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** Batching (every 50 `set`s or 30 s via `window.setTimeout`) lives in the caller (Task 8), not here. **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(extract): JSON store in the plugin folder`

### Task 8: Diff and job queue

**Files:**
- Create: `plugin/src/extract/queue.ts`, `plugin/src/extract/files.ts`
- Test: `plugin/test/extract-queue.test.mjs` (fake extractor, fake clock)

**Interfaces:**
- Consumes: `ExtractedStore` (Task 7), `filterTsv` result strings.
- Produces:
  ```ts
  // files.ts
  export const IMAGE_EXTS: readonly string[];               // png jpg jpeg webp gif bmp tif tiff
  export function extractKind(path: string): 'image' | 'pdf' | null;
  export interface FileStat { path: string; mtime: number; size: number }
  export function diff(files: FileStat[], store: ExtractedStore): { todo: FileStat[]; gone: string[] }
  // todo order: PDFs first, then images by mtime descending

  // queue.ts
  export interface Extractor { kind: 'image' | 'pdf'; id: string /* engine label */; run(f: FileStat, signal: AbortSignal): Promise<string | null> } // null = failed
  export interface QueueStatus { done: number; total: number; running: boolean; paused: boolean; etaSec: number | null; engine: string }
  export class ExtractQueue {
    constructor(opts: { store: ExtractedStore; extractors: Extractor[]; concurrency: number; timeoutMs: number;
                        stat(path: string): FileStat | null; onResult(path: string, mtime: number, text: string): void; onRemove(path: string): void })
    enqueue(files: FileStat[]): void
    forget(path: string): void            // delete event
    rename(oldPath: string, newPath: string): void
    pause(): void; resume(): void
    stop(): Promise<void>                 // aborts running jobs, flushes the store
    onStatus(cb: (s: QueueStatus) => void): () => void
  }
  ```
  After each job: re-`stat` the file; if gone or mtime/size differ from the job's, discard the result (re-enqueue if changed). Store flush after 50 results or 30 s.

- [ ] **Step 1: Failing tests:**
  - `diff` returns new, changed (mtime or size) and gone; PDFs first; images newest first; unchanged `failed`/`empty` entries are not redone; an image under 2 KB is stored `empty` without running an extractor.
  - concurrency 2 → never more than 2 `run` calls in flight.
  - timeout → entry `failed`, queue continues.
  - extractor returns `null` → `failed`; returns `''` → `empty`; neither reaches `onResult`.
  - file modified during its job → result discarded and the file re-run once.
  - file deleted during its job → nothing stored, `onRemove` called.
  - renamed during its job → entry stored under the new path.
  - `stop()` aborts in-flight jobs (signal aborted) and flushes.
  - `pause()` lets running jobs finish, starts no new ones.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(extract): change detection and job queue`

### Task 9: Native Tesseract extractor (desktop)

**Files:**
- Create: `plugin/src/extract/native.ts`
- Test: `plugin/test/extract-native.test.mjs`

**Interfaces:**
- Produces:
  ```ts
  export interface NativeInfo { bin: string; version: string; langs: string[] }
  export async function detectTesseract(configured: string, exec: ExecFn): Promise<NativeInfo | null>
  // tries configured path, then PATH ('tesseract'), /usr/bin, /usr/local/bin, /opt/homebrew/bin,
  // C:\Program Files\Tesseract-OCR\tesseract.exe; runs `--version` and `--list-langs`
  export function nativeExtractor(info: NativeInfo, langs: string, absPath: (p: string) => string): Extractor
  // execFile(bin, [abs, 'stdout', '-l', langs, 'tsv'], { env: {...process.env, OMP_THREAD_LIMIT: '1'}, timeout, maxBuffer: 64 MB, signal })
  // lowers the child's priority with os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL), ignoring errors
  // non-zero exit or stderr "Error" → null; stdout → filterTsv
  ```
  `child_process` and `os` are loaded with `window.require` only when `Platform.isDesktopApp`; the module must import nothing Node-only at top level (mobile bundle).
  `langs` is intersected with `info.langs`; if empty, `eng` if installed, else the first installed.

- [ ] **Step 1: Failing tests** with a fake `ExecFn`: detection order; `--list-langs` parsing (first line is a header); missing binary → `null`; language intersection. Plus one real test, skipped when `tesseract` is not on PATH: run on a 1-image fixture PNG (commit a small screenshot with known text, e.g. 600×120 rendered "Fast Find streaming topology") → text contains `streaming`. And a corrupt file (`plugin/test/fixtures/ocr/broken.png`, 100 random bytes) → `null`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(extract): native Tesseract extractor`

### Task 10: tesseract.js extractor and one-time download

Risk first: tesseract.js normally loads its worker, core and language data from URLs. Step 1 is a proof that it runs inside Obsidian from files in the plugin folder, without network, before anything else is built on it.

**Files:**
- Create: `plugin/src/extract/wasm.ts`, `plugin/src/extract/download.ts`, `plugin/src/extract/assets.ts` (pinned versions, URLs, SHA-256)
- Test: `plugin/test/extract-download.test.mjs`

**Interfaces:**
- Produces:
  ```ts
  export interface Asset { name: string; url: string; sha256: string; bytes: number }
  export const TESSERACT_JS_VERSION: string; export const CORE_ASSETS: Asset[]; export function langAsset(code: string): Asset | null // eng, deu at least
  export async function ensureAssets(adapter: DataAdapter, dir: string, assets: Asset[], fetchFn: typeof requestUrl, onProgress: (done: number, total: number) => void): Promise<void>
  // skips files whose sha256 matches; verifies after download; deletes a file that fails the check and throws
  export async function wasmExtractor(dir: string, adapter: DataAdapter, langs: string, workers: number): Promise<Extractor & { terminate(): Promise<void> }>
  // workers created from Blob URLs of the downloaded files; uses filterWords on result words
  ```
  Asset dir: `<plugin dir>/ocr/`. Downloads use Obsidian `requestUrl`.

- [ ] **Step 1: Spike in the test vault (throwaway).** Download the pinned assets by hand into `trouble-tags-testvault/.obsidian/plugins/fast-find/ocr/`, then via `obsidian eval` create a tesseract.js worker from Blob URLs with network blocked in DevTools, OCR one vault image, write the text to `window.__x`. Record what worked (worker/core/lang loading options) in the task's commit message. If it cannot run offline from Blob URLs, stop and report to the owner.
- [ ] **Step 2: Failing tests:** `ensureAssets` with a fake fetch: downloads missing, skips matching, rejects and deletes a bad hash, reports progress.
- [ ] **Step 3: Implement** download and `wasmExtractor`. WASM concurrency clamps to 1..4.
- [ ] **Step 4: Run** `make test` → PASS, and repeat the Step 1 check through `wasmExtractor` with native Tesseract hidden (`tesseractPath` set to a missing path).
- [ ] **Step 5: Commit** `feat(extract): tesseract.js fallback with verified one-time download`

### Task 11: PDF text extractor

**Files:**
- Create: `plugin/src/extract/pdf.ts`
- Add: 3 PDFs to `fixtures/` for tests is not needed (pdf.js is not available in node tests); add ~20 PDFs (with and without text layer) to the test vault sources in `scripts/make-test-vault.sh`

**Interfaces:**
- Produces: `export function pdfExtractor(app: App): Extractor` (kind `'pdf'`, id `'pdf.js'`): `loadPdfJs()`, `getDocument({ data })` from `app.vault.adapter.readBinary`, every page's `getTextContent()`, items joined with spaces, pages with `\n`; whitespace collapsed; no confidence filter. Yields to the event loop between pages (`await new Promise(r => window.setTimeout(r, 0))`). Encrypted or broken PDF → `null`. No text layer → `''`.

- [ ] **Step 1:** Unit-test the text join on recorded `getTextContent()` items (`plugin/test/extract-pdf.test.mjs`, pure function `joinPdfText(pages: {str: string}[][]): string`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; live check in the test vault via `obsidian eval` on one text PDF and one scanned PDF (`''`).
- [ ] **Step 5: Commit** `feat(extract): PDF text layer via pdf.js`

### Task 12: Wiring: startup, vault events, per-device enable, pause while searching

**Files:**
- Create: `plugin/src/extract/index.ts` (`ExtractService`)
- Modify: `plugin/src/main.ts`, `plugin/src/indexer.ts:125-140` (route image/PDF events), `plugin/src/ui/modal.ts` (pause/resume on open/close)
- Test: `plugin/test/extract-service.test.mjs`

**Interfaces:**
- Consumes: Tasks 5–11.
- Produces:
  ```ts
  export function isOcrEnabled(app: App): boolean; export function setOcrEnabled(app: App, on: boolean): void
  // app.loadLocalStorage / saveLocalStorage('fast-find-ocr') when present, else window.localStorage key `fast-find-ocr:${app.appId}`
  export class ExtractService {
    constructor(app: App, plugin: FastFindPlugin, engine: EngineClient)
    start(): Promise<void>      // after Indexer status.done: load store, upsertExtracted(all ok entries in batches of 500), diff, enqueue
    stop(): Promise<void>       // on disable / unload
    onVaultEvent(kind: 'upsert' | 'delete', path: string, oldPath?: string): void
    pauseForSearch(on: boolean): void
    status: QueueStatus; onStatus(cb): () => void
  }
  ```
  Images are processed only when `isOcrEnabled(app)`; PDFs whenever `settings.pdfText`. Store entries are always loaded into the engine (a phone with OCR off still searches synced image text). Vault events for image/PDF extensions are coalesced like notes (500 ms).

- [ ] **Step 1: Failing tests** (fake app/engine): store entries reach `upsertExtracted` only after the indexer's `done`; OCR off → images not enqueued but stored text still loaded; delete event → `engine.remove` + store remove; enable flag never appears in `saveData` output.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `make test` → PASS.
- [ ] **Step 5: Live check** in the test vault: `make build && make install VAULT=~/git/obsidian/trouble-tags-testvault`, `plugin:reload`, enable OCR via eval, wait, then `engine.search('<word from a test-vault screenshot>','all',30,false)` via `window.__x`; copy a new PNG into the vault and see it appear within a few seconds; disable mid-run and confirm with `pgrep -f "[t]esseract"` that no process is left.
- [ ] **Step 6: Commit** `feat(extract): run extraction after indexing, follow vault changes`

### Task 13: Settings section

**Files:**
- Modify: `plugin/src/settings-tab.ts` (declarative + legacy), `crates/ff10k-core/src/engine.rs` `Config` (nothing new beyond weights; confirm serde default)
- Test: `plugin/test/settings.test.mjs`

**Interfaces:**
- Consumes: `ExtractService`, `detectTesseract`, `ensureAssets`, `isOcrEnabled/setOcrEnabled`.
- Produces: section "Image and PDF text" with rows, in order: Enable OCR on this device (mobile: shows the spec §11 warning and requires a confirm); Engine status line (copy from spec §11: native found with version and languages, or not found with the install hint; plus a `Notice` with the same hint the first time OCR is enabled without native); Tesseract path; Languages; OCR workers (slider, max per engine); PDF text (toggle); Image / PDF text weight (slider 0–30, default 8); Progress line `OCR: done / total, about N min left, <engine>, N workers` with Pause/Resume; Re-run OCR (confirm, `store.clear()`, re-enqueue).

- [ ] **Step 1: Failing test:** every new setting has a definition in both tabs (existing test pattern) and the weight slider is listed in `WEIGHT_NAMES`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; check the tab in the test vault, desktop and `dev:mobile on`.
- [ ] **Step 5: Commit** `feat(settings): image and PDF text section`

### Task 14: Results, toggle and preview

**Files:**
- Modify: `plugin/src/ui/results.ts:76` (`fileKind` → `image`, `pdf`), `plugin/src/ui/modal.ts` (`+images` pill, `toggleImages` action, header `ocr N / total`), `plugin/src/ui/help.ts`, `plugin/src/ui/preview.ts`, `plugin/styles.css`
- Test: `plugin/test/ui.test.mjs`, `plugin/test/preview.test.mjs`

**Interfaces:**
- Consumes: `EngineClient.search(..., extracted)`, `ExtractService.status`.
- Produces: `fileKind(path)` returns `'image' | 'pdf'` for those extensions. Session state `extractedOn` (true at open when any extracted doc exists; Ctrl+I flips it; pill `+images` shown only when the store has entries). Preview for an image: the image (existing `<img>` path via `app.vault.getResourcePath`), then the extracted text from `doc_text` with the existing highlight / `N / M matches` / Alt+N/P / Ctrl+M logic, then "Embedded in:" listing notes whose `metadataCache.resolvedLinks[note][imagePath]` exists, each a clickable link. PDF: text then "Embedded in:". Ctrl+R shows field `extracted`.

- [ ] **Step 1: Failing tests:** `fileKind('a/b.PNG') === 'image'`, `fileKind('x.pdf') === 'pdf'`; help groups contain `toggleImages` exactly once (existing enforcement test); `embeddedIn(resolvedLinks, 'Assets/a.png')` (new pure helper in `preview.ts`) returns the notes linking it, sorted.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement**; colours only via `--ff10k-*` variables. **Step 4: Run** → PASS.
- [ ] **Step 5: Live check** in the test vault (desktop and `dev:mobile on`): an image row shows the `image` marker, Ctrl+I hides it, preview shows image + highlighted text + "Embedded in". Screenshot to `docs/images/` for showcase.
- [ ] **Step 6: Commit** `feat(ui): image and PDF rows, +images toggle, preview`

### Task 15: Measurements, downscale decision, docs

**Files:**
- Modify: `docs/performance.md`, `README.md` (Features bullet, "Image and PDF text" section, network exception in "LLMs or AI", `type:image|pdf` in query syntax, Ctrl+I in Keys), `docs/architecture.md` (store, queue, engines), `docs/showcase.md`, `CLAUDE.md` (behaviour summary + new settings)

- [ ] **Step 1: Measure on the test vault** (900 images, PDFs from Task 11), native with 1, 2, 4 workers and WASM with 2: total time, avg/max per image, store size, worker memory before/after, time to "searchable" and to fully indexed with OCR on and off, query times for `kafka`, `data engineering`, `obsidian troubelshoot` with `extracted` true/false (`ff10k bench --extracted`).
- [ ] **Step 2: Downscale experiment:** all test-vault images at full size vs an in-memory copy capped at 2,500 px long side (native: PNG piped to `tesseract stdin`). Report kept-word overlap (Jaccard) and time. Adopt only if overlap ≥ 0.98 and time drops ≥ 30 %; otherwise leave full size. Either way, write the numbers into `docs/performance.md` and tell the owner.
- [ ] **Step 3: Write the docs** listed above.
- [ ] **Step 4: Run** `make test && make build` → PASS.
- [ ] **Step 5: Commit** `docs: image and PDF text search`

---

## Later (not part of this plan): scanned PDFs

Owner note 2026-12-14: test or implement OCR for PDFs without a text layer after the image OCR
ships. Sketch: in `pdf.ts`, pages whose `getTextContent()` is empty are rendered by pdf.js to an
in-memory canvas (file untouched), the PNG goes through the same OCR extractor and noise filter
(native: `tesseract stdin`), with a page-limit setting. Risk to test first: rendering pages
inside Obsidian without blocking the window. About one task of work once Tasks 8–11 exist.
