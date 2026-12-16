#!/usr/bin/env bash
# Generates sample PDFs for the image/PDF text search into <vault>/Docs/pdf-samples/:
#   10 text PDFs   from markdown notes in <vault>/Docs (pandoc + weasyprint; a real text layer)
#    5 scanned PDFs from PNG files in the vault (magick; image only, no text layer)
# Existing files are kept. Never run it on a live vault.
#
#   bash scripts/make-test-pdfs.sh <vault>
set -euo pipefail

VAULT="${1:?usage: make-test-pdfs.sh <vault>}"
test -d "$VAULT/.obsidian" || { echo "$VAULT has no .obsidian folder"; exit 1; }
OUT="$VAULT/Docs/pdf-samples"
mkdir -p "$OUT"
for t in pandoc weasyprint magick; do command -v "$t" >/dev/null || { echo "missing: $t"; exit 1; }; done

n=0
while IFS= read -r md && [ "$n" -lt 10 ]; do
  name="text-$(printf '%02d' $((n + 1)))-$(basename "$md" .md | tr -c 'A-Za-z0-9\n' '-' | cut -c1-30).pdf"
  if [ ! -f "$OUT/$name" ]; then
    pandoc "$md" -f markdown-raw_html -t html5 --standalone --metadata title="$(basename "$md" .md)" \
      | weasyprint - "$OUT/$name" 2>/dev/null || { rm -f "$OUT/$name"; continue; }
  fi
  n=$((n + 1))
done < <(find "$VAULT/Docs/dbt" "$VAULT/Docs/duckdb" "$VAULT/Docs/neovim" -name '*.md' -size +3k -size -40k | sort | awk 'NR % 40 == 1')
echo "text PDFs: $n"

n=0
while IFS= read -r png && [ "$n" -lt 5 ]; do
  name="scan-$(printf '%02d' $((n + 1)))-$(basename "$png" .png | tr -c 'A-Za-z0-9\n' '-' | cut -c1-30).pdf"
  [ -f "$OUT/$name" ] || magick "$png" "$OUT/$name"
  n=$((n + 1))
done < <(find "$VAULT" -name '*.png' -not -path '*/.obsidian/*' -size +30k | sort)
echo "scanned PDFs: $n"
