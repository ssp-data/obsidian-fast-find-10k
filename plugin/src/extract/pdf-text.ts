// Pure text joining for pdf.js `getTextContent()` items (kept free of the obsidian import so node tests can bundle it).

/** One page: items joined with spaces, whitespace collapsed. Marked-content items have no `str`. */
export function joinPageItems(items: { str?: string }[]): string {
	return items
		.map((i) => i.str ?? '')
		.join(' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/** All pages: page texts joined with `\n`, pages without text dropped. '' when no page has text. */
export function joinPdfText(pages: { str?: string }[][]): string {
	return pages.map(joinPageItems).filter(Boolean).join('\n');
}
