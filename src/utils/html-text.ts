// Flattens a publisher's HTML down to plain prose, for the places Downlink needs a description
// without markup: the `description` frontmatter key (one line), and the picker's show page, which
// shows an episode's notes as text with their paragraphs kept and their links still pointing
// somewhere.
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
	return textOf(html).replace(/\s+/g, ' ').trim();
}

/**
 * A run of prose, and the one thing in it that isn't text: where an `<a>` pointed. A segment with
 * an `href` is the anchor's own words, which is what makes "Support the show" a link rather than a
 * sentence — the one piece of a publisher's markup worth keeping, because the words say nothing
 * about where they go. Never rendered as markup; see renderProse in src/ui/link-clicks.ts.
 */
export interface ProseSegment {
	text: string;
	/** As published, unvetted — the renderer gates it to http(s) and draws the words plain otherwise. */
	href?: string;
}

/**
 * The same text with its paragraphs kept and its links known: one blank line between blocks, a
 * line break for `<br>`, runs of spaces collapsed, and each `<a href>`'s words as a segment of their
 * own carrying its destination.
 *
 * For a place that renders prose rather than a property — the picker's show page, which draws an
 * episode's show notes `pre-wrap` beside its list. Flattened to one line, a publisher's three
 * paragraphs and a bulleted list of links read as one breathless sentence; and flattened to text
 * alone, "Send us a message" is a sentence where the author published a link. This keeps the shape
 * the author gave the text and the destinations behind their words, and still renders none of their
 * markup, which is the rule for a string a stranger published.
 */
export function htmlToProse(html: string): ProseSegment[] {
	return normalizeProse(segmentsOf(html));
}

/**
 * The document's text in order, with a newline either side of every block and each anchor's text
 * kept apart from its neighbours'. textContent concatenates with nothing between, so "…the
 * nation.</p><p>New episodes…" would otherwise come out as one run-on word.
 *
 * Raw: whitespace is whatever the source had. normalizeProse decides what it means.
 */
function segmentsOf(html: string): ProseSegment[] {
	const doc = new DOMParser().parseFromString(html, 'text/html');

	// textContent reads the *source* of a <script> or <style>, so a feed carrying either would spill
	// CSS or JS into the blurb. Nothing is executed here — parseFromString builds an inert document —
	// but there's no reading of it that belongs in a description.
	for (const element of Array.from(doc.body.querySelectorAll('script, style, noscript'))) {
		element.remove();
	}

	// Two newlines around a block so a paragraph boundary survives as a blank line for the caller
	// that keeps breaks; a <br> is a line break inside a paragraph, so it gets one. The one-line
	// caller collapses all of it to a space regardless.
	for (const element of Array.from(doc.body.querySelectorAll(BLOCK_ELEMENTS))) {
		const gap = element.tagName === 'BR' ? '\n' : '\n\n';
		element.parentNode?.insertBefore(doc.createTextNode(gap), element);
		element.parentNode?.insertBefore(doc.createTextNode(gap), element.nextSibling);
	}

	// One segment per anchor, however many text nodes it holds ("Dave <b>Jones</b>" is one link), and
	// one for every run of text between anchors.
	const segments: ProseSegment[] = [];
	let anchor: Element | null = null;
	const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const text = node.nodeValue ?? '';
		if (text === '') continue;
		const owner = node.parentElement?.closest('a[href]') ?? null;
		const last = segments[segments.length - 1];
		if (last && owner === anchor) {
			last.text += text;
			continue;
		}
		anchor = owner;
		const href = owner?.getAttribute('href') ?? undefined;
		segments.push(href === undefined ? { text } : { text, href });
	}
	return segments;
}

/** Whether `c` is whitespace that is not a line break: a space, a tab, a non-breaking space. */
function isSpace(c: string): boolean {
	return c !== '\n' && /\s/.test(c);
}

/**
 * Collapses whitespace the way prose reads it — a run of spaces is one space, a line's leading and
 * trailing spaces are nothing, three or more line breaks are a paragraph break, the whole is
 * trimmed — without losing track of which words belong to a link.
 *
 * A state machine over the characters rather than regexes over the joined text, because the regexes
 * can't see the segment boundaries and the boundaries are the point. Whitespace is held back until
 * the next visible character decides what it was, and then lands in the link only when the words on
 * both sides of it are the same link's — a space *between* a sentence and its link is the
 * sentence's, and a space inside "Dave Jones" is the link's.
 */
function normalizeProse(raw: ProseSegment[]): ProseSegment[] {
	const out: ProseSegment[] = [];
	let newlines = 0;
	let pendingSpace = false;
	let lastHref: string | undefined;

	const emit = (text: string, href: string | undefined): void => {
		const last = out[out.length - 1];
		if (last && last.href === href) {
			last.text += text;
			return;
		}
		out.push(href === undefined ? { text } : { text, href });
	};

	for (const segment of raw) {
		for (const c of segment.text) {
			if (c === '\n') {
				newlines++;
				pendingSpace = false;
			} else if (isSpace(c)) {
				pendingSpace = true;
			} else {
				const gapHref = lastHref === segment.href ? segment.href : undefined;
				if (newlines > 0 && out.length > 0) emit(newlines > 1 ? '\n\n' : '\n', gapHref);
				else if (pendingSpace && out.length > 0) emit(' ', gapHref);
				newlines = 0;
				pendingSpace = false;
				emit(c, segment.href);
				lastHref = segment.href;
			}
		}
	}
	return out;
}

/** The document's text with a newline either side of every block, for the one-line flattening. */
function textOf(html: string): string {
	return segmentsOf(html)
		.map((segment) => segment.text)
		.join('');
}
