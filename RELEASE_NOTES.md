## What has changed?

You can now search text inside images and PDFs. Turn on `Image and PDF text on this device` in the settings to run OCR on screenshots and scanned notes and to index the text layer of PDFs, while keeping notes ranked ahead of them.

**Highlights**

- **Opt-in image OCR and PDF text search.** Turning on `Image and PDF text on this device` under Settings → Image and PDF text extracts text from images (`png`, `jpg`, `jpeg`, `webp`, `gif`, `bmp`, `tif`, `tiff`) with Tesseract and reads the text layer of PDFs (`PDF text` sub-option, on by default once enabled). The switch is stored per device so turning it on on desktop never starts OCR on a phone, and words below 70% confidence or shorter than three letters (other than multi-digit numbers) are dropped so photos do not add noise.
- **Native Tesseract or built-in fallback.** On desktop, the plugin runs an installed `tesseract` binary directly (configurable with `Tesseract path`, `OCR languages` and `OCR workers`). Without it, the settings offer a one-time SHA-256-verified download of tesseract.js and language data into the plugin folder, which works on every platform including mobile.
- **Background indexing and persistent cache.** Extraction starts only after notes are searchable, works newest files first, pauses while the search modal is open, and shows `ocr N / total` in the header alongside pause, resume and `Re-run OCR` in the settings. Extracted text is stored in `extracted-text.json` inside the plugin folder rather than IndexedDB, so "Rebuild index" never discards completed OCR work.
- **Notes stay first, with filters and a session toggle.** Image and PDF rows carry an `image` or `pdf` marker, sort after every matching note within a tier, and stay out of similar notes and the "Already have?" create guard. Filter to them with `type:image` or `type:pdf`, or hide them for the current session with `Ctrl+I` (the `+images` pill).
- **Image and PDF preview with backlinks.** Selecting an image row shows the picture above its extracted text with match highlights and jump keys; selecting a PDF shows its extracted text. Both end with an "Embedded in" list of clickable notes that reference the file.

**Fixes**

- **Deferred image loading in the preview.** Moving quickly through results with embedded images or Excalidraw exports used to start loading every intermediate picture immediately. Preview images now wait 250 ms for the selection to settle and decode asynchronously before loading.

Setup details, speed numbers and sync notes are in the README under "Image and PDF text".
