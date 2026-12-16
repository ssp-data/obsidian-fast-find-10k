# Image and PDF text search (OCR): design

Status: draft for owner review, 2026-12-14. Extends `2026-10-26-fast-find-10k-design.md`; its
owner rules (accuracy over speed, a query stays a few ms) apply unchanged.

## 1. Intent

The owner's vault has 9,621 notes (27 MB) but also 7,680 images (3.0 GB) and 50 PDFs (58 MB).
Screenshots, slides and diagrams hold text that search cannot see today. The goal is to find a
note's image or a PDF by the words in it, the same way body text is found, without giving up
what Fast Find stands for: instant search and a fast start.

Success: a word that appears legibly in a screenshot or a PDF finds that file. Search speed
and the time until the finder is searchable stay as they are. Images never crowd out notes.

## 2. Goals, non-goals, anti-goals

Goals
- Extract text from images (OCR) and from PDFs, once per file, and keep it across restarts and
  across "Rebuild index".
- Pick up new, changed, renamed and deleted images and PDFs while Obsidian runs and at startup.
- Image and PDF rows rank below body text but still show up when nothing better matches.
- Show the rows with a kind marker (`image`, `pdf`) like `canvas` / `base` / `drawing`, filter them
  with `type:image` / `type:pdf`, and hide them for one search session with a toggle.
- Strictly opt-in: off by default, enabled in the settings, with a clear warning on mobile.

Non-goals (this version)
- OCR of scanned PDFs (pages without a text layer). See §12.
- Handwriting, photos of scenes, sketchnotes. The noise filter drops them on purpose.
- Rendering PDFs in the preview.
- Computing embeddings for images or PDFs.

Anti-goals (failure even if it "works")
- Any change to an image or PDF file on disk. The plugin only reads them.
- A slower query, or a later "searchable" moment at startup, because OCR is on.
- Junk tokens from photos ("RRR N ive 3 X") matching short queries.
- A laptop that turns slow or loud without the user knowing why; a phone draining its battery
  because a setting synced from the desktop.
- Losing hours of OCR work through a cache wipe, a schema bump or "Rebuild index".
- Network access the user did not ask for.

## 3. What the spike measured (2026-12-14)

40 random images from the test vault (`trouble-tags-testvault`, 900 images): half are 1200×630
cover images with the note title printed on them, the rest screenshots, diagrams and phone photos.
Converted to PNG for a fair comparison; English + German models.

| Engine | Avg / image | Slowest | Dense screenshot |
|---|---|---|---|
| `ocrs` (native Rust) | 0.27 s | 1.5 s | many errors ("dinital 7ettelkasten adants") |
| Tesseract native, 1 thread | 0.75 s | 5.7 s | clean |
| Tesseract native, 4 processes | 0.24 s effective | | clean |
| tesseract.js (WASM, Node) | 2.25 s | 24 s (phone photo) | clean |

- Every engine produces noise on photos (tesseract.js: 1,766 junk words on one photo).
- Tesseract's per-word confidence fixes this. Keeping words with confidence ≥ 70 and at least
  three letters left both phone photos at 0 words and kept 187 clean words of the dense screenshot.
  Cost: a hand-drawn sketchnote lost its few real words. Accepted (accuracy of what is indexed
  beats coverage).
- Text volume: about 60 words per image. For 7,680 images, about 3 MB next to 27 MB of notes.
- Estimate for the owner's vault: about 30 min native with 4 processes, a few hours with tesseract.js.

## 4. Approaches considered

1. **Tesseract, native when installed, tesseract.js otherwise (chosen).** Same engine and the
   same confidence filter on both paths. Native is about 3× faster and needs no download.
   tesseract.js works on any machine after a one-time download.
2. **`ocrs` compiled into the Rust engine.** One toolchain and about 3× faster than Tesseract
   native, but worse on dense text and no per-word confidence to filter junk with. Rejected on
   accuracy.
3. **Read the Text Extractor plugin's cache** (like Smart Connections). Rejected: that plugin is
   unmaintained, and the owner wants no extra plugin.

## 5. Owner decisions

- Tesseract. Native when it is found on the desktop, tesseract.js (WASM) otherwise.
- Enabling OCR in the settings is the only thing that may use the network: a one-time download
  of tesseract.js and its language data. After that, no network. The README's "local only"
  section states this exception.
- When OCR is enabled and native Tesseract is not found, tell the user (settings text and a
  notice) that installing it makes OCR faster and needs no download; until then the WASM
  version is used.
- Off on mobile by default, with a warning when it is turned on there (battery, heat, hours).
- The image and PDF files are never modified. Shrinking an in-memory copy before OCR is allowed
  only if it is reliable and keeps accuracy (§8.4).
- OCR text survives "Rebuild index". Only new or changed files are processed.
- Parallel OCR workers are configurable, so a laptop is not overloaded.
- Image text weighs a little below body text.
- Images and PDFs go into the same index as notes (one search), not a second index.
- Optimise for the Fast Find workflow, not for the owner's screenshot script.

## 6. Scope of files

- Images: `png`, `jpg`, `jpeg`, `webp`, `gif` (first frame), `bmp`, `tif`, `tiff`. Not `svg`
  (it is text already; out of scope here).
- PDFs: `pdf`, text layer only (§9).
- The same exclusions as notes: dot-folders, Obsidian "Excluded files", the plugin's ignore globs.
- Image files under 2 KB are skipped (icons; known from the file size without decoding the
  image) and stored as `empty`. (My call.)

## 7. Text store: a file in the plugin folder, not IndexedDB (my call)

OCR results go into `<vault>/.obsidian/plugins/fast-find/extracted-text.json` (or a few sharded
files if one file grows past a few MB). One entry per file:

```
path → { mtime, size, engine: "tesseract 5.5.0 native" | "tesseract.js 6.x", langs: "eng+deu",
         status: "ok" | "empty" | "failed", text, extractedAt }
```

Why not IndexedDB like the note cache:
- `cache.ts` clears every store on a schema bump, and "Rebuild index" drops the cache. A
  separate file is out of reach of both by construction, which is what the owner asked for.
- It can sync. With a file sync that copies the plugin folder (Syncthing, iCloud, Git), a phone
  receives the desktop's OCR text and can search image text without running OCR itself.
  Obsidian Sync may copy only a plugin's own files (ruling J, owner to confirm). That gives mobile the feature without the
  battery cost.
- It survives a reinstall or a cleared browser storage.

Writes are batched (every 50 files or 30 s, and on unload), written to a temp file and renamed so
a crash never leaves half a file. Read once at startup and sent to the worker after the notes.

Status `empty` (nothing passed the filter) and `failed` are stored too, so those files are not
retried until their `mtime` or `size` changes. "Re-run OCR" in the settings clears the store.

## 8. OCR pipeline

### 8.1 Detection of new and changed files
- Startup: once the notes are indexed and the finder is searchable, diff the vault's image and
  PDF files against the store by path + mtime + size. New or changed → queue. Gone → remove
  from the engine only; the store keeps the entry (ruling H: entries go only on a delete event
  seen by this device, or by "Re-run OCR"). This runs after the note index; it never delays it.
- While running: the indexer's existing vault events (`create`, `modify`, `rename`, `delete`)
  also route images and PDFs. A rename moves the store entry without new OCR when size and
  mtime match.
- Queue order: newest first (recent screenshots are what a user looks for first), PDFs before
  images (they are cheap).

### 8.2 Engines
- **Native (desktop only).** Look for `tesseract` on `PATH` and in the common locations
  (`/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, `C:\Program Files\Tesseract-OCR`), or use
  a path from the settings. Check with `tesseract --version` and `--list-langs`. Run it as a
  separate process through Node's `child_process` (lazy `require` behind
  `Platform.isDesktopApp`), one process per job, `OMP_THREAD_LIMIT=1`, output `tsv`. The file is
  passed by path; no temp files written. The README says plainly that the plugin runs this program.
- **WASM (any platform).** tesseract.js in its own Web Worker(s), separate from the search worker,
  so a 24 s image never blocks a query. Core and language data download once, on enable, from
  a pinned version; SHA-256 checked; stored in the plugin folder. Shown in the settings with
  size and a progress bar.
- Both return words with confidences; the same filter (§8.3) runs on both outputs.

### 8.3 Noise filter
Keep a word when its confidence is ≥ 70 and it has at least three letters, or it is a number of
at least two digits (dates, versions). Rebuild lines from the kept words in reading order. The
threshold is a constant to start with; the builder measures recall on the test vault before
making it a setting.

### 8.4 Speed
- Parallel jobs: setting "OCR workers", default 2, range 1 to half the logical cores (WASM:
  1–4, it uses more memory per worker).
- Native processes start at low priority (`nice` on Unix, below-normal on Windows) so typing
  stays smooth.
- In-memory downscale: allowed only if measured. The builder runs the test vault's images
  at full size and with a copy capped at 2,500 px on the long side (WASM: decode with
  `createImageBitmap`, scale on an `OffscreenCanvas`; native: pipe the PNG to `tesseract stdin`)
  and compares the kept words. Adopt it only if the word set is essentially unchanged and
  time drops clearly; report the numbers to the owner either way.
- Per-file timeout (120 s default); a timeout is stored as `failed`.
- Pause and resume in the settings. The queue also pauses while the search modal is open, so
  the machine is quiet when the user is actually searching. (My call.)

### 8.5 Progress
The settings show `OCR: 1,240 / 7,680, about 25 min left, native Tesseract, 2 workers` with
Pause / Resume. The finder header shows a small `ocr 1,240 / 7,680` like `indexing N / total`
while the queue runs.

## 9. PDFs

Text layer through the pdf.js copy Obsidian ships (`loadPdfJs()` from the API), in the main
thread in small slices or in a worker, page by page. Works on mobile too and is fast (ms per
page), so PDF text is extracted whenever "Image and PDF text on this device" is on (and the "PDF
text" sub-option, default on), including on mobile. Nothing is extracted while the switch is
off (ruling I).
Text goes into the same store. A PDF with no text layer gets status `empty` and a later
version can OCR it (§12). Very long PDFs: index all pages, but the builder measures the store
size on the test vault and reports if a cap seems needed.

## 10. Search and ranking

- New engine field `Extracted` (weight setting "Image / PDF text", default 8; body is 10). It
  belongs to the content tier (3). A file whose only hit is extracted text ranks by score
  within that tier, so a note with the words in its body usually comes first, and an image
  still appears when nothing else matches. (Owner asked for "same or a little less than body".)
- Image and PDF rows: title from the file name (like canvas/base), but the file name is
  indexed as `Path`, not `Title`, so `IMG_20191011` style names never enter the title tier and
  images cannot crowd tier 1. (My call; it follows "images lower than everything else".)
- Fuzzy, prefix, optional words, abbreviations and languages apply to extracted text as to body.
- New `FileKind`s `Image` and `Pdf`; `type:image`, `type:pdf` (plus `images`, `pdfs`).
- Session toggle: pill `+images` in the header and `Ctrl+I` (free in the keymap; Obsidian's
  italic shortcut, swallowed while the modal is open like Ctrl+L). On by default once OCR is
  enabled; off hides image and PDF rows for that session. Added to `DEFAULT_KEYMAP`, help,
  footer hints and the Keys settings.
- Similar notes: image and PDF rows take part in title overlap only (no vectors). They are not
  counted in the `N similar` pill of notes. (My call; keeps the create guard about notes.)
- Ctrl+R shows `extracted` as the field for such hits.

## 11. UI

- Row: file name, then the marker `image` or `pdf` in the same style as `canvas`. The match
  context line shows the extracted text around the hit.
- Preview for an image: the image itself (already supported for embeds), then the extracted
  text with highlights and the `3 / 12 matches` header; Alt+N/P jump through it. Then "Embedded
  in:" with the notes that embed the image (from `metadataCache.resolvedLinks`), each
  clickable. For a PDF: the extracted text with highlights, and "Embedded in:".
- Enter opens the file in Obsidian's own viewer.
- Settings section "Image and PDF text" (off by default):
  - "Image and PDF text on this device" (covers image OCR and PDF text) with, on mobile, the
    warning: "OCR on a phone can take hours, drains the battery and heats the device. Text read
    on another device shows up here only if your sync copies the plugin folder's
    extracted-text.json (for example Syncthing, iCloud or Git). Obsidian Sync may copy only a
    plugin's own files, not this one." The enable switch is stored per device (Obsidian's local storage),
    not in `data.json`, so turning it on at the desktop never turns it on on a synced phone.
  - Engine line: "Native Tesseract 5.5.0 found (eng, deu)" or "Native Tesseract not found:
    using the built-in WASM version (one-time download, 2–15 MB per language). Install
    Tesseract for faster OCR without a download." Optional path field.
  - Languages (default `eng`; `deu` and others from `--list-langs` or downloadable).
  - OCR workers, weight, progress with Pause/Resume, "Re-run OCR" (clears the store, confirms).

## 12. Later (not this version)

- Scanned PDFs: render pages through pdf.js to a canvas and OCR them with the same pipeline.
- SVG text elements as extracted text.
- A setting for the confidence threshold, if recall measurements call for it.

## 13. Testing and verification

- Rust: `Extracted` field, `type:image|pdf`, the file-name-as-path rule, the weight. New fixture
  files with extracted text in `fixtures/vault` and goldens: an image whose text matches ranks
  below a body match of the same words and appears when it is the only match; `type:image`
  keeps only images; an image never reaches tier 1 through its file name.
- Plugin: noise filter on recorded Tesseract TSV (the spike's photo outputs → 0 words, the
  screenshot → its words); store write/read/atomic rename; diff logic for new, changed, renamed
  and deleted files; the per-device enable flag; mobile warning.
- Test vault: 900 images, 5 PDFs. Add PDFs (about 20, with and without text layer) to
  `scripts/make-test-vault.sh` sources. Measure: OCR time per engine and per worker count, store
  size, startup time with the store loaded (must not move the "searchable" moment), query time
  for `kafka`, `data engineering`, `obsidian troubelshoot` with and without image text (must stay
  within noise), worker memory.
- `ff10k` CLI: `ff10k query <vault> --extracted <store.json>` so goldens and benches can include
  extracted text without OCR.
- Results go into `docs/performance.md`; the README gets a short "Image and PDF text" section
  and the network exception in "LLMs or AI".

## 14. Left to the builder

- Exact tesseract.js version and the download URLs (pin, hash, host on the GitHub release if the
  CDN is unreliable).
- Store sharding threshold and batch sizes.
- How native processes are niced on each OS.
- Context-line length for extracted text in the results row.
