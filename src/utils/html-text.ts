// Flattens a publisher's HTML down to plain prose, for the one place Downlink needs a description
// without markup: the `description` frontmatter key.
//
// A podcast <description> is HTML by convention — hosts ship `<p>` and `<a>` straight out of their
// rich-text editors — and frontmatter has nowhere to render it. Obsidian's properties panel prints
// a string literally, so the tags land in the user's face; so does any Bases column reading the key,
// and so does the Preview panel's mini card. The markup isn't lost by flattening it: the full HTML
// goes into the note *body* under `# Description`, where Obsidian renders it natively and the links
// stay clickable (see src/feeds/description-sync.ts).

/** Elements that end a line of prose, so the text either side of one doesn't run together. */
const BLOCK_ELEMENTS =
	'address, article, aside, blockquote, br, dd, div, dl, dt, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, ol, p, pre, section, table, td, tr, ul';

/**
 * Turns HTML into a single line of readable text: tags dropped, entities decoded, whitespace
 * collapsed.
 *
 * Parsed rather than regex-stripped, because a description is a string a stranger published in an
 * XML file — `<` inside an attribute value, an unclosed tag, or a stray `&` all defeat a pattern
 * while the parser handles them the same way a browser would. Plain-text descriptions (plenty of
 * feeds publish those) pass through as themselves, which is why this is safe to run unconditionally.
 *
 * Collapsed to one line on purpose: this is a property value, and the paragraph structure it would
 * preserve is exactly what the body copy is for.
 */
export function flattenHtmlToText(html: string): string {
	const doc = new DOMParser().parseFromString(html, 'text/html');

	// textContent reads the *source* of a <script> or <style>, so a feed carrying either would spill
	// CSS or JS into the blurb. Nothing is executed here — parseFromString builds an inert document —
	// but there's no reading of it that belongs in a description.
	for (const element of Array.from(doc.body.querySelectorAll('script, style, noscript'))) {
		element.remove();
	}

	// textContent concatenates with nothing between, so "…the nation.</p><p>New episodes…" would come
	// out as one run-on word. A newline either side of every block turns those boundaries back into
	// whitespace before the collapse below reduces them all to single spaces.
	for (const element of Array.from(doc.body.querySelectorAll(BLOCK_ELEMENTS))) {
		element.parentNode?.insertBefore(doc.createTextNode('\n'), element);
		element.parentNode?.insertBefore(doc.createTextNode('\n'), element.nextSibling);
	}

	return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim();
}
