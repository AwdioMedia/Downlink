// The one gate every publisher-supplied URL passes through before Downlink puts it in an href, an
// <img src>, or a context menu.

/**
 * Passes through http(s) URLs only.
 *
 * Everything this guards is a string a stranger published in an XML or JSON file, heading for a
 * renderer with Node integration — a `javascript:` or `file:` scheme there is a real hazard, not a
 * theoretical one. Anything that doesn't parse, or parses to another scheme, comes back undefined so
 * the caller renders nothing rather than something that does the unexpected.
 */
export function httpUrl(value: unknown): string | undefined {
	const raw = typeof value === 'string' ? value.trim() : '';
	if (!raw) return undefined;

	try {
		const { protocol } = new URL(raw);
		return protocol === 'http:' || protocol === 'https:' ? raw : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The host a log line or a Notice can name, and nothing more of the URL.
 *
 * Media and chapter URLs routinely carry an analytics prefix and per-listener query tokens, and a
 * Data API URL carries the key — none of which belongs in the console or on screen. Falls back to the
 * string it was given only when it isn't a URL at all, which is then a string with nothing to hide.
 */
export function hostOf(url: string): string {
	try {
		return new URL(url).hostname || url;
	} catch {
		return url;
	}
}
