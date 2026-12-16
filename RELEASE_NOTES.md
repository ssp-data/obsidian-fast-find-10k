## What has changed?

This is a maintenance release that follows up on the Obsidian plugin review of 0.3.0. Search, ranking and settings work exactly as before; the changes are in the image and PDF text code and do not alter what you see when you search.

**Highlights**

- **Plugin review follow-up.** The image and PDF text extraction code was cleaned up to meet the Obsidian release review. Nothing changes in how OCR runs or in `Image and PDF text on this device`, and no settings were added.

**Fixes**

- **Custom config folder.** If Obsidian did not report the plugin folder, the extracted-text store (`extracted-text.json`) fell back to a path under `.obsidian`, which is wrong for vaults that use a different config folder name. It now uses the vault's configured config folder.
