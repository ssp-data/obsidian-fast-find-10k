## What has changed?

A small fix release for image and PDF results. When the recognised text of an image or PDF is long, the list of notes that embed the file now stays visible under the preview instead of disappearing below the text. Search and ranking are unchanged.

**Highlights**

- **"Embedded in" stays in view.** For `image` and `pdf` rows, the preview now shows the picture and the extracted text in a scrolling area, with "Embedded in" pinned below it (and above the similar notes panel when that is on). Each note in the list still opens with a click, and a long list scrolls on its own. No settings were added.

**Fixes**

- **Embedding notes hidden by long OCR text.** With a screenshot or PDF that produced a lot of text, "Embedded in" sat at the very end of the preview and you had to scroll through all of the text to find it. It is now pinned outside the scrolling text, so it is visible as soon as the row is selected.

See [Image and PDF text](README.md#image-and-pdf-text) in the README for how to turn on text search in images and PDFs.
