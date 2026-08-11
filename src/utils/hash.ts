/**
 * FNV-1a, 32-bit. Used only to tell whether a block of text has changed since it was last seen, so
 * it needs to be fast and stable across sessions — not cryptographic. A collision costs one missed
 * change notification, which is why a short non-cryptographic hash is the right trade here rather
 * than storing whole descriptions in data.json.
 */
export function hashText(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		// imul keeps the multiply in 32-bit integer space; a plain * would lose precision past 2^53.
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(36);
}
