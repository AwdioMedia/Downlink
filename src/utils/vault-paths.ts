// Helpers for turning feed/episode titles into safe, collision-free vault paths.

import { TFolder, Vault } from 'obsidian';

/**
 * Every character forbidden on the strictest of the three desktop platforms, plus the ones that
 * break wikilinks. Windows is the strict one by a wide margin: macOS and Linux forbid only `/` and
 * NUL, while Win32 also refuses `\ : * ? " < > |` and every control character.
 *
 * Obsidian's own validator (verified against obsidian.asar) is *platform-conditional* — it applies
 * the Windows set only on Windows, and just `\ / :` on macOS and Linux. That's why this list is
 * hardcoded to the Windows set on every platform rather than deferring to Obsidian: a vault is a
 * folder of files that syncs, and a note a Mac created as `What?.md` is a note Windows cannot open,
 * create, or check out. Sanitizing to the intersection is what makes an ingested vault portable.
 *
 * `# ^ [ ]` are only a warning in Obsidian ("Links will not work with file names containing any of
 * these characters"), but a warning is not good enough here: Downlink resolves everything through
 * wikilinks, so a name carrying one is a note nothing can link to.
 */
// eslint-disable-next-line no-control-regex -- control characters are forbidden in Win32 filenames, so matching them is the point.
const ILLEGAL_CHARS = /[\\/:*?"<>|#^[\]\x00-\x1F\x7F]+/g;

/**
 * MS-DOS device names, still reserved by Win32 four decades on. Reserved with *any* extension and
 * in any case, and tested against the segment before the first dot — so `NUL.md` and `CON.foo.md`
 * are both refused. A podcast episode called "Aux" or a video called "Con" is unremarkable, and the
 * failure is a total one: `vault.create` throws and the note never lands.
 */
const RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i;

/**
 * Cap for one path component, in UTF-8 bytes.
 *
 * The hard filesystem limit is 255 per component everywhere, but the unit differs: ext4 and APFS
 * count bytes, NTFS counts UTF-16 code units. A codepoint never encodes to fewer UTF-8 bytes than
 * UTF-16 units, so a byte budget satisfies all three and needs no per-platform branch.
 *
 * 180 rather than 255 is headroom, and it's spent on two things the component limit doesn't cover:
 * the `.md` suffix and a ` 2` dedupe suffix appended after sanitizing, and Windows' 260-character
 * MAX_PATH ceiling on the *whole absolute* path. Downlink can't see the vault's own prefix, but it
 * does stack up to four components of its own (`Network/Show/Season 2/Episode.md`), so leaving room
 * is the only lever it has. Nothing here can guarantee MAX_PATH; the 255 floor is the guarantee.
 *
 * Only three of those four are ever title-derived, though — an episode subfolder is `Season 12` or
 * `2024`, a dozen characters at most, which is why the budget didn't move when they were added.
 */
const MAX_NAME_BYTES = 180;

const encoder = new TextEncoder();

/** Trims whitespace, and the leading/trailing dots and dashes that Windows or our own substitution leave behind. */
function trimEdges(value: string): string {
	// A trailing dot or space is silently stripped by Win32, which would leave the name on disk
	// disagreeing with the path Obsidian recorded — the note simply goes missing. A leading dot
	// makes a dotfile: hidden on Unix, and skipped by Obsidian itself ("File name must not start
	// with a dot"), which would swallow a note for a show like ".NET Rocks!".
	return value.replace(/^[.\s-]+/, '').replace(/[.\s-]+$/, '');
}

/** Truncates to `maxBytes` of UTF-8, cutting on a codepoint — and where it can, a word — boundary. */
function truncateToBytes(value: string, maxBytes: number): string {
	if (encoder.encode(value).length <= maxBytes) return value;

	let bytes = 0;
	let end = 0;
	// for...of walks codepoints rather than UTF-16 units, so an astral character is never cut in
	// half into a lone surrogate.
	for (const char of value) {
		const size = encoder.encode(char).length;
		if (bytes + size > maxBytes) break;
		bytes += size;
		end += char.length;
	}

	const cut = value.slice(0, end);
	// Prefer the last word boundary, but only when it's close to the limit — otherwise a title whose
	// first space falls near the start would be truncated to a single word.
	const lastSpace = cut.lastIndexOf(' ');
	return lastSpace > end * 0.8 ? cut.slice(0, lastSpace) : cut;
}

/** Suffixes a reserved DOS device name so it stops being one, e.g. `CON` -> `CON_`, `CON.foo` -> `CON_.foo`. */
function escapeReservedName(value: string): string {
	const dot = value.indexOf('.');
	const stem = dot === -1 ? value : value.slice(0, dot);
	if (!RESERVED_NAMES.test(stem)) return value;
	return dot === -1 ? `${value}_` : `${stem}_${value.slice(dot)}`;
}

/**
 * A title made safe as one path component on all three platforms. `maxBytes` exists for
 * qualifiedFileName below, which has to leave room for a suffix; every other caller takes the cap.
 */
export function sanitizeFileName(name: string, maxBytes = MAX_NAME_BYTES): string {
	// Obsidian normalizes vault paths to NFC before they reach disk, so measure the same form it
	// will write — otherwise a decomposed "é" is counted as two codepoints and budgeted as three
	// bytes more than it costs.
	let cleaned = name.normalize('NFC');

	// A colon is forbidden on Windows and reads as a folder separator in the macOS Finder, but it's
	// also how a podcast title names its own segments ("Episode 5: The Thing"). Spelling it as a
	// dash keeps that reading, where falling through to the substitution below would give the
	// half-punctuated "Episode 5- The Thing".
	cleaned = cleaned.replace(/\s*:\s+/g, ' - ');

	// Per *run*, not per character, so "Munchies??" collapses to one dash instead of two — while a
	// double dash the publisher actually typed is left as they wrote it.
	cleaned = trimEdges(cleaned.replace(ILLEGAL_CHARS, '-'));

	cleaned = escapeReservedName(trimEdges(truncateToBytes(cleaned, maxBytes)));

	return cleaned.length > 0 ? cleaned : 'Untitled';
}

/**
 * `Title (qualifier)` — a feed folder's name when the bare title is already taken, e.g.
 * `Everybody Knows But Me (@everybodyknowspodcast)` beside the podcast of the same name. See
 * createUniqueFolder for where it's tried and src/feeds/add-feed.ts for how the qualifier is chosen.
 *
 * The suffix's bytes are reserved out of the *title's* budget rather than sanitizing the composed
 * string, because truncateToBytes cuts from the end and prefers a word boundary: a title long enough
 * to hit the cap (a CJK one gets there at ~60 characters) would lose the handle — the one part that
 * tells the two folders apart — and keep the part it shares with its neighbour. A handle is at most
 * 30 characters of `[A-Za-z0-9._-]` plus its `@`, so the reservation is 33 bytes at most, and the
 * whole name stays inside the same 180-byte cap the dedupe headroom is budgeted against.
 *
 * The qualifier is sanitized too. That's a no-op for every qualifier add-feed passes today, and it's
 * what keeps this safe to hand something else later.
 */
export function qualifiedFileName(title: string, qualifier: string): string {
	const suffix = ` (${sanitizeFileName(qualifier)})`;
	return `${sanitizeFileName(title, MAX_NAME_BYTES - encoder.encode(suffix).length)}${suffix}`;
}

/**
 * Whether anything already occupies `path`, folding case the way Windows and macOS do.
 *
 * `getAbstractFileByPath` is an exact `fileMap` key lookup — verified against obsidian.asar, which
 * carries a separate `getAbstractFileByPathInsensitive` for the other behavior. So probing with it
 * alone reports `BONUS.md` as free while `Bonus.md` sits there, and the `vault.create` that follows
 * succeeds on Linux and throws on the two platforms most vaults are on. A feed shipping both
 * spellings is not exotic, so fold here and let the dedupe suffix do its job on every platform.
 */
function pathIsTaken(vault: Vault, path: string): boolean {
	if (vault.getAbstractFileByPath(path)) return true;

	const slash = path.lastIndexOf('/');
	const parent = slash === -1 ? vault.getRoot() : vault.getAbstractFileByPath(path.slice(0, slash));
	if (!(parent instanceof TFolder)) return false;

	const name = (slash === -1 ? path : path.slice(slash + 1)).normalize('NFC').toLowerCase();
	return parent.children.some((child) => child.name.normalize('NFC').toLowerCase() === name);
}

export async function ensureFolder(vault: Vault, path: string): Promise<void> {
	if (!vault.getAbstractFileByPath(path)) {
		await vault.createFolder(path);
	}
}

/**
 * Creates `basePath` if it's free; otherwise `qualifiedPath`, when given; otherwise the first free
 * `<stem> 2`, `<stem> 3`, ... where the stem is `qualifiedPath` if given and `basePath` if not.
 * Returns the created path.
 *
 * The qualified name is tried before the number because a number says nothing about which of two
 * same-titled feeds this is, where `Title (@handle)` or `Title (RSS)` does — see qualifiedFileName.
 * The number stays as the last resort, since the user can already hold a folder by either name.
 */
export async function createUniqueFolder(vault: Vault, basePath: string, qualifiedPath?: string): Promise<string> {
	let candidate = basePath;
	if (pathIsTaken(vault, candidate)) {
		const stem = qualifiedPath ?? basePath;
		candidate = stem;
		let suffix = 2;
		while (pathIsTaken(vault, candidate)) {
			candidate = `${stem} ${suffix}`;
			suffix++;
		}
	}
	await vault.createFolder(candidate);
	return candidate;
}

/**
 * Returns `basePath.md`; or `qualifiedPath.md` when that's given and the base is taken; or the first
 * free `<stem> 2.md`, `<stem> 3.md`, ... where the stem is `qualifiedPath` if given and `basePath` if
 * not. Does not create the file.
 *
 * The qualified fallback is createUniqueFolder's, one level down and for the same reason: a number
 * says nothing about which of two same-named notes this is, where `Title (Podcast)` does. See
 * src/feeds/playlist-note-name.ts, its only caller today.
 */
export function uniqueNotePath(vault: Vault, basePath: string, qualifiedPath?: string): string {
	return uniqueFilePath(vault, basePath, 'md', qualifiedPath);
}

/**
 * The same, for any extension — a downloaded episode lands as `<stem>.mp3` beside no note at all, so
 * the suffix can't be assumed. `extension` is bare (`mp3`, not `.mp3`). Does not create the file.
 */
export function uniqueFilePath(
	vault: Vault,
	basePath: string,
	extension: string,
	qualifiedPath?: string,
	alsoTaken?: (path: string) => boolean,
): string {
	// `alsoTaken` is a second opinion beside the index — a downloaded file under an extension Obsidian
	// doesn't index has no TFile, and only the disk can say it is there.
	const taken = (path: string) => pathIsTaken(vault, path) || alsoTaken?.(path) === true;
	let candidate = `${basePath}.${extension}`;
	if (taken(candidate)) {
		const stem = qualifiedPath ?? basePath;
		candidate = `${stem}.${extension}`;
		let suffix = 2;
		while (taken(candidate)) {
			candidate = `${stem} ${suffix}.${extension}`;
			suffix++;
		}
	}
	return candidate;
}
