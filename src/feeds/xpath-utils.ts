// Namespace-aware XPath helpers for querying parsed RSS/Podcasting 2.0 XML documents.

const NAMESPACES: Record<string, string> = {
	itunes: 'http://www.itunes.com/dtds/podcast-1.0.dtd',
	podcast: 'https://podcastindex.org/namespace/1.0',
	content: 'http://purl.org/rss/1.0/modules/content/',
	atom: 'http://www.w3.org/2005/Atom',
	yt: 'http://www.youtube.com/xml/schemas/2015',
	media: 'http://search.yahoo.com/mrss/',
};

function resolveNamespace(prefix: string | null): string | null {
	return (prefix && NAMESPACES[prefix]) ?? null;
}

export function queryNodes(doc: XMLDocument, context: Node, expr: string): Node[] {
	const result = doc.evaluate(
		expr,
		context,
		resolveNamespace,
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
	const result = doc.evaluate(expr, context, resolveNamespace, XPathResult.STRING_TYPE, null);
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

export function parsePubDate(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const parsed = new Date(value);
	return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}
