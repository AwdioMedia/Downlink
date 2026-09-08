// Rendering a stored value for a human to read: a date as a day, a country code as a country.
//
// Both started as private helpers in active-note-sync.ts, for the Preview panel's detail rows. The
// feed-search artwork viewer needs exactly the same two conversions on values coming straight off
// Apple's and YouTube's APIs rather than out of frontmatter — a second copy of either would be a
// second answer to "how does Downlink write a date", so they live here and both sides import them.

/** A non-empty string, or undefined. Anything else a caller might be holding reads as absent. */
export function text(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Expands an ISO 3166-1 alpha-2 code ("US") to a country name ("United States"). The code is what's
 * kept in frontmatter — it's stable and filterable in Bases — while a panel is where a human is
 * reading, so it gets the readable form. Falls back to the raw code if the runtime can't resolve it
 * (Intl.DisplayNames returns the input verbatim for codes it doesn't recognize, and throws outright
 * for one that isn't even code-shaped).
 */
export function formatCountry(value: unknown): string | undefined {
	const code = text(value);
	if (!code) return undefined;
	try {
		return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) ?? code;
	} catch {
		return code;
	}
}

/**
 * Renders the date out of an ISO-ish timestamp in the reader's locale ("Oct 30, 2022"). The time
 * component is deliberately dropped: frontmatter keeps the full value (it's Obsidian's sortable
 * "Date & time" property shape — see parsePubDate in xpath-utils.ts), but the minute an episode
 * dropped is noise next to the day it did, in a panel that exists to be skimmed.
 *
 * The components are pulled out of the string and fed to the Date constructor individually rather
 * than letting it parse the string: a bare `YYYY-MM-DD` is parsed as UTC midnight while a
 * `YYYY-MM-DDTHH:mm` is parsed as local, so the same feed date could otherwise render as two
 * different days depending on which shape the value happens to hold. Falls back to the raw value for
 * anything that doesn't match, since it may be frontmatter the user has hand-edited to any shape.
 *
 * The leading `YYYY-MM-DD` is all it reads, so the fully-qualified shapes the APIs publish —
 * Apple's `2026-09-07T11:00:00Z`, YouTube's `publishedAt` — need no separate handling.
 */
export function formatDate(value: unknown): string | undefined {
	// Normally a plain string: YAML's timestamp type requires seconds, so the `YYYY-MM-DDTHH:mm`
	// shape Downlink writes never parses into a Date. A note hand-edited down to a bare `YYYY-MM-DD`
	// does though — YAML reads that as a date at UTC midnight, which toISOString renders back to the
	// same calendar day.
	const raw = value instanceof Date ? value.toISOString() : text(value);
	if (!raw) return undefined;

	const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
	if (!parts) return raw;

	const [, year, month, day] = parts;
	const date = new Date(Number(year), Number(month) - 1, Number(day));
	if (Number.isNaN(date.getTime())) return raw;

	return date.toLocaleDateString(undefined, { dateStyle: 'medium' });
}

/** The units a file size is read in, smallest first. TB is there so the loop can't run off the end. */
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/**
 * Renders a byte count the way a file manager does ("48.2 MB").
 *
 * 1024-based, which is what every OS file browser a vault is looked at through reports — a figure
 * that disagreed with the one in Explorer or Finder would read as Downlink measuring something else.
 * One decimal from MB up and none below it: a tenth of a megabyte is a difference worth seeing, and a
 * tenth of a kilobyte is noise.
 */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';

	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
		value /= 1024;
		unit += 1;
	}

	const decimals = unit >= 2 ? 1 : 0;
	const rendered = value.toLocaleString(undefined, {
		minimumFractionDigits: decimals,
		maximumFractionDigits: decimals,
	});
	return `${rendered} ${BYTE_UNITS[unit]}`;
}
