// Small helpers for the frontmatter keys Obsidian owns and the user shares with Downlink.

/**
 * Appends `value` to a list-valued frontmatter key, if it isn't already in it.
 *
 * Every key this serves is Obsidian's own and the user's to add to, so this appends rather than
 * assigns, and leaves the list completely untouched once the value is present — otherwise every
 * refresh would reorder or flatten entries the user put there themselves, rewriting the note each
 * time it ran.
 */
export function ensureListEntry(fm: Record<string, unknown>, key: string, value: string): void {
	const existing: unknown = fm[key];

	if (Array.isArray(existing)) {
		const entries = existing as unknown[];
		if (!entries.includes(value)) fm[key] = [...entries, value];
		return;
	}

	// Obsidian accepts a bare string as a one-entry list; normalize it rather than dropping it.
	if (typeof existing === 'string' && existing.length > 0) {
		if (existing !== value) fm[key] = [existing, value];
		return;
	}

	fm[key] = [value];
}

/** Whether a list-valued frontmatter key already carries `value` — the read half of ensureListEntry,
 *  for a caller deciding whether a write is needed at all. */
export function hasListEntry(fm: Record<string, unknown> | undefined, key: string, value: string): boolean {
	const existing: unknown = fm?.[key];

	if (Array.isArray(existing)) return (existing as unknown[]).includes(value);
	return existing === value;
}
