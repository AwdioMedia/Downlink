// Namespace-aware XPath helpers for querying parsed RSS/Podcasting 2.0 XML documents.

/**
 * The URI each prefix is *supposed* to carry. Consulted only where the document declares nothing
 * for that prefix — see `resolverFor` for why that's a fallback rather than the answer.
 */
const FALLBACK_NAMESPACES: Record<string, string> = {
	itunes: 'http://www.itunes.com/dtds/podcast-1.0.dtd',
	podcast: 'https://podcastindex.org/namespace/1.0',
	content: 'http://purl.org/rss/1.0/modules/content/',
	atom: 'http://www.w3.org/2005/Atom',
	yt: 'http://www.youtube.com/xml/schemas/2015',
	media: 'http://search.yahoo.com/mrss/',
	// Podlove Simple Chapters. `http`, and no trailing slash — the docs *page* is
	// `https://podlove.org/simple-chapters/`, which is not the namespace it documents. This one earns
	// its fallback more often than most: the spec's own example declares `xmlns:psc` on the
	// `<psc:chapters>` element itself rather than on `<rss>`, and resolverFor reads only the root's
	// declarations — so those feeds arrive here with nothing declared, and this is exactly the URI
	// their elements are in.
	psc: 'http://podlove.org/simple-chapters',
};

const resolvers = new WeakMap<XMLDocument, XPathNSResolver>();

/**
 * **A feed's own `xmlns:` declarations beat the canonical URIs above**, because XPath matches on
 * namespace URI and a publisher's declaration is what actually puts their elements in one.
 *
 * Podcasting 2.0 is the case that forced this. The namespace is
 * `https://podcastindex.org/namespace/1.0`, but Sovereign Feeds — the generator behind No Agenda,
 * Podcasting 2.0 and every other show hosted on it — declares
 * `https://github.com/Podcastindex-org/podcast-namespace/blob/main/docs/1.0.md`: the docs page
 * rather than the namespace it documents. Resolving `podcast` to the canonical URI regardless
 * matched nothing in those feeds, so chapters, funding, transcripts, persons, `<podcast:locked>`
 * and the alternate enclosures all read as absent from feeds carrying hundreds of them. **And it
 * failed silently** — a namespace that doesn't match isn't a parse error, it's an empty node set,
 * indistinguishable from a publisher who simply didn't use the tag.
 *
 * Hard-coding that one variant would fix the two feeds that reported it; reading the declaration
 * fixes whatever the next generator invents, and costs nothing when a feed is spelled correctly.
 *
 * The fallback still earns its place in the mirror-image case: a feed that declares the namespace
 * under a different prefix (`xmlns:pc="https://podcastindex.org/namespace/1.0"`) leaves *our*
 * `podcast` prefix undeclared, and the canonical URI is then exactly what its elements match.
 *
 * Only the root element's declarations are read — that's where `<rss>` carries them, and it's what
 * `parseNamespaces` already reports as the feed's capabilities. Cached per document because a
 * resolver runs once per prefix per XPath evaluation, and a feed is evaluated a few dozen times
 * per item.
 */
function resolverFor(doc: XMLDocument): XPathNSResolver {
	const cached = resolvers.get(doc);
	if (cached) return cached;

	const declared = new Map<string, string>();
	const root = doc.documentElement;
	if (root) {
		for (const attr of Array.from(root.attributes)) {
			if (attr.name.startsWith('xmlns:') && attr.value) {
				declared.set(attr.name.slice('xmlns:'.length), attr.value);
			}
		}
	}

	const resolver = (prefix: string | null): string | null =>
		(prefix && (declared.get(prefix) ?? FALLBACK_NAMESPACES[prefix])) ?? null;
	resolvers.set(doc, resolver);
	return resolver;
}

export function queryNodes(doc: XMLDocument, context: Node, expr: string): Node[] {
	const result = doc.evaluate(
		expr,
		context,
		resolverFor(doc),
		XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
		null,
	);
	const nodes: Node[] = [];
	for (let i = 0; i < result.snapshotLength; i++) {
		const node = result.snapshotItem(i);
		if (node) nodes.push(node);
	}
	return nodes;
}

export function queryText(doc: XMLDocument, context: Node, expr: string): string | undefined {
	const result = doc.evaluate(expr, context, resolverFor(doc), XPathResult.STRING_TYPE, null);
	const value = result.stringValue.trim();
	return value.length > 0 ? value : undefined;
}

export function queryNumber(doc: XMLDocument, context: Node, expr: string): number | undefined {
	const text = queryText(doc, context, expr);
	if (text === undefined) return undefined;
	const value = Number(text);
	return Number.isFinite(value) ? value : undefined;
}

export function parseExplicit(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	return ['true', 'yes', '1'].includes(value.toLowerCase());
}

/** Accepts iTunes duration as seconds ("3723") or HH:MM:SS / MM:SS. */
export function parseDurationSeconds(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (/^\d+$/.test(value)) return Number(value);

	const parts = value.split(':').map((part) => Number(part));
	if (parts.some((part) => !Number.isFinite(part))) return undefined;

	return parts.reduce((total, part) => total * 60 + part, 0);
}

/**
 * Normalizes a feed timestamp (RFC 822 `<pubDate>`, Atom `<published>`, ...) to the one shape
 * Obsidian auto-detects as the "Date & time" property type: `YYYY-MM-DDTHH:mm`, exactly.
 *
 * That precision isn't a stylistic choice — Obsidian infers a property's type from its value with
 * `/^\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d$/`, so trailing seconds, milliseconds, or a `Z` (i.e.
 * anything `Date.toISOString()` produces) fall through to plain Text, and a Text property can't be
 * sorted, filtered, or grouped as a date in Bases. Verified against the installed Obsidian build's
 * `obsidian.asar`; re-verify if date properties stop being detected after an Obsidian update.
 * Sub-minute precision is the cost, and it's one feed timestamps rarely carry meaning in.
 *
 * The wall clock kept is UTC. Obsidian datetimes have no time zone, so a value has to commit to
 * one: normalizing to the machine's local zone instead would make the same episode's frontmatter
 * differ between a user's synced devices, and rewrite every note whenever they travel.
 *
 * Unparseable values are passed through untouched rather than dropped — a malformed date is still
 * data the user may want to see, it just stays a Text property.
 */
export function parsePubDate(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const parsed = new Date(value);
	if (Number.isNaN(parsed.getTime())) return value;
	return parsed.toISOString().slice(0, 16);
}
