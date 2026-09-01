// Setting a note's filesystem creation time to the date its item was published, so the file
// explorer's "Created time" sort orders a feed's folder by release date rather than by the order
// the ingest loop happened to write the notes in.
//
// Shared by the write that creates an item note (refresh-feed) and the repair command that
// backfills notes ingested before this existed (created-dates), so the two can't disagree about
// what a publication date converts to.

import { App, DataWriteOptions, Platform, TFile } from 'obsidian';

/**
 * Obsidian applies `DataWriteOptions.ctime` through a native `btime` addon it bundles
 * (`app.asar.unpacked/node_modules/btime`), which sets the file's real birth time — the same value
 * `TFile.stat.ctime` reads back as `Math.round(stats.birthtimeMs)`, and the same one the file
 * explorer's `byCreatedTime` comparators sort on. Verified against `obsidian-1.13.7.asar`.
 *
 * **It only works on Windows and macOS.** The addon's own last line is "Linux does not support
 * btime", and it returns without doing anything there; on mobile the module never loads at all and
 * Obsidian falls back to a no-op. Neither path reports an error, so a Linux or mobile vault keeps
 * ingest-order creation times and nothing says why — which is what this constant exists to let the
 * repair command say out loud. Passing `ctime` on those platforms is harmless, so the ingest path
 * doesn't bother checking.
 *
 * `Platform.isMacOS` is also true on iOS and iPadOS ("a device that pretends to be one"), hence the
 * `isDesktopApp` conjunct — without it every iPhone would claim support it doesn't have.
 */
export const CAN_SET_CREATED_TIME = Platform.isDesktopApp && (Platform.isMacOS || Platform.isWin);

/**
 * Where the modified-date fallback is worth offering instead: Linux, the one platform whose
 * inability to set a birth time is a settled fact rather than an open question. `utimes` is POSIX
 * and works there, so a modified date can carry the ordering a creation date can't.
 *
 * Deliberately not mobile, even though CAN_SET_CREATED_TIME is false there too. Obsidian's mobile
 * adapter routes both stamps through Capacitor's `setTimes({ ctime, mtime })`, so whether a phone
 * can set a creation time is genuinely unknown rather than known-impossible — and offering a
 * fallback for a problem that may not exist would be worse than leaving it until someone checks.
 * See ROADMAP.md.
 *
 * This gates the *setting's visibility* only. What the setting does once it's on is the same on
 * every platform — a vault synced between a Linux box and a Mac has to agree with itself about
 * what a note's modified time should be, or the two machines rewrite each other's every refresh.
 */
export const NEEDS_MODIFIED_DATE_FALLBACK = Platform.isLinux;

/**
 * The addon's own bound on a birth time: a non-negative integer of at most 2^48-1 milliseconds.
 *
 * It *throws* on anything outside that rather than ignoring it, and the throw propagates out of the
 * `vault.create()` that carried the value in — so a feed publishing a nonsense `<pubDate>` (a
 * pre-1970 date, most plausibly) would fail to ingest the note at all. Every timestamp here is
 * validated against this before it can reach the API.
 */
const MAX_BTIME_MS = 2 ** 48 - 1;

/** `YYYY-MM-DDTHH:mm`, the exact shape parsePubDate() normalizes every feed timestamp to. */
const OBSIDIAN_DATETIME = /^\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d$/;

/**
 * Converts a `published`/`created` value — a feed timestamp on its way into a note, or the same
 * value read back out of frontmatter — to the unix milliseconds a birth time is set from.
 *
 * Returns undefined for anything unusable rather than guessing: an unparseable date, or one outside
 * the range above. Callers treat that as "leave this note's creation time alone", which is the right
 * outcome for a note whose date is a raw feed string parsePubDate() couldn't make sense of either.
 */
export function publicationTimestamp(value: unknown): number | undefined {
	const parsed = parseTimestamp(value);
	if (parsed === undefined || !Number.isFinite(parsed)) return undefined;

	const ms = Math.round(parsed);
	return ms >= 0 && ms <= MAX_BTIME_MS ? ms : undefined;
}

function parseTimestamp(value: unknown): number | undefined {
	// Obsidian's frontmatter cache hands back a Date for some values and a string for others, so
	// both shapes arrive here — see dateOnly() in refresh-feed.ts, which handles the same pair.
	if (value instanceof Date) return value.getTime();
	if (typeof value !== 'string' || value.length === 0) return undefined;

	// parsePubDate() stores a UTC wall clock with no zone on it, because Obsidian's date-time
	// property type is only detected without one. Date.parse() reads exactly that shape as *local*
	// time, so without the Z the same episode would resolve to a different instant on every machine,
	// off by the reader's own UTC offset. Anything else is a value parsePubDate() passed through
	// untouched, and is left to Date.parse to make what it can of.
	const parsed = Date.parse(OBSIDIAN_DATETIME.test(value) ? `${value}Z` : value);
	return Number.isNaN(parsed) ? undefined : parsed;
}

/**
 * The write options that stamp a new note with its item's publication date.
 *
 * `ctime` only, deliberately. Setting `mtime` here would be overwritten seconds later regardless —
 * every note's frontmatter is written by a `processFrontMatter` pass right after creation, which
 * bumps it back to now — but it would also be a claim Downlink can't keep: a modified time means
 * "when this file last changed", and a refresh genuinely does change these notes. Only the creation
 * time is a fact about the item rather than about the file.
 */
export function publicationWriteOptions(published: unknown): DataWriteOptions | undefined {
	const ctime = publicationTimestamp(published);
	return ctime === undefined ? undefined : { ctime };
}

/**
 * Whether a file's timestamp already matches a publication date, to within a second.
 *
 * A tolerance rather than equality so a repair pass is idempotent under any rounding the filesystem
 * applies on the way back out — an exact comparison that lost a millisecond somewhere would rewrite
 * every note in the vault on every run.
 */
export function fileTimeMatches(actual: number, target: number): boolean {
	return Math.abs(actual - target) < 1000;
}

/**
 * Moves an existing note's timestamps, without touching a byte of what's in it.
 *
 * `append` with an empty string is the whole trick: on desktop it's
 * `fsPromises.appendFile(path, '', 'utf8')` followed by the same `applyWriteOptions` that
 * `vault.create` runs, so the timestamps move and no content is written — no round trip through the
 * note's body, and so no way for this to fall foul of CLAUDE.md's Note Content Safety rules.
 *
 * Both stamps go in one call because the mtime is not optional in practice: omitting it would let a
 * ctime-only repair bump the modified time to now as a side effect, restacking the whole vault in a
 * modified-time sort and handing a synced vault a full re-upload for a change that altered no notes.
 * So an absent `mtime` means *pin it to what the file already had*, not *leave it to chance*.
 *
 * The in-memory TFile.stat is corrected to match. Obsidian refreshes it from a fresh stat() when its
 * watcher notices the file, but an append that writes zero bytes is a thin thing to rely on being
 * noticed — and the whole point of the repair is a sort that reads these values, so a change that
 * only landed on the next restart would look like the command had done nothing. Nothing is being
 * guessed at: the write above resolved, which means the times on disk *are* these.
 */
export async function setNoteTimes(app: App, file: TFile, times: { ctime?: number; mtime?: number }): Promise<void> {
	const mtime = times.mtime ?? file.stat.mtime;
	const options: DataWriteOptions = times.ctime === undefined ? { mtime } : { ctime: times.ctime, mtime };

	await app.vault.adapter.append(file.path, '', options);

	if (times.ctime !== undefined) file.stat.ctime = times.ctime;
	file.stat.mtime = mtime;
}
