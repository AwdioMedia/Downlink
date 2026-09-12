// Reading and writing one `# Heading` section of a note's body, without disturbing the rest of it.
//
// Every piece of a note Downlink tracks in the body — a description, a chapters table, the archived
// XML — lives under its own H1, and every operation on one is "replace the text between this heading
// and the next". So the bounds rule is shared, and the reader and the writer are kept in one file for
// the reason chaptersSection and parseChaptersTable are: they have to agree about where a section
// starts and ends, and a change to one that missed the other would silently read or overwrite the
// wrong slice of somebody's note.
//
// It's a module of its own rather than living in description-sync.ts, where the writer started, so
// that pending-updates.ts can apply a section without description-sync.ts and pending-updates.ts
// importing each other.

import { HeadingCache, TFile } from 'obsidian';
import DownlinkPlugin from '../main';

/**
 * Replaces the body of a note's `# Heading` section, leaving every other section intact.
 *
 * Show notes, chapters, the XML block and anything the user wrote elsewhere are all untouched — only
 * the one section's text changes.
 *
 * A note with no such heading gets one appended rather than being skipped. Every caller is acting on a
 * click that asked for this content, so a heading the user renamed or deleted has to end up with the
 * content anyway; appending destroys nothing.
 */
export async function replaceSection(
	plugin: DownlinkPlugin,
	file: TFile,
	heading: string,
	body: string,
): Promise<void> {
	const headings = plugin.app.metadataCache.getFileCache(file)?.headings ?? [];

	await plugin.app.vault.process(file, (content) => {
		const range = sectionRange(headings, heading, content.length);
		if (!range) {
			// No such section — the user renamed or removed it. Append rather than skip: they asked
			// for this update, and appending can't destroy anything.
			const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
			return `${content}${separator}\n# ${heading}\n\n${body}\n`;
		}

		return `${content.slice(0, range[0])}\n\n${body}\n\n${content.slice(range[1])}`;
	});
}

/**
 * Writes a new `# Heading` section into a note ahead of another one, or at the end when that other
 * heading isn't there.
 *
 * Every other body write in a refresh either replaces a section or appends one, and appending is what
 * a backfill has always done — which is fine while the section being backfilled belongs at the end.
 * The transcript doesn't: it goes between the chapters and the archived XML, and a note that already
 * carries `# XML` would otherwise end up with its transcript underneath the markup nobody reads.
 *
 * Unlike an append this splices at an offset from the metadata cache, so it takes the same
 * `canWriteBody` gate replaceSection's callers do — the cache updates asynchronously, so an offset
 * read before another write in the same pass is stale. **The `startsWith('#')` check is what makes a
 * stale offset harmless rather than corrupting**: an offset that no longer lands on a heading falls
 * through to the append, which puts the section in the wrong place and destroys nothing.
 */
export async function insertSectionBefore(
	plugin: DownlinkPlugin,
	file: TFile,
	heading: string,
	body: string,
	beforeHeading: string,
): Promise<void> {
	const headings = plugin.app.metadataCache.getFileCache(file)?.headings ?? [];

	await plugin.app.vault.process(file, (content) => {
		const section = `# ${heading}\n\n${body}\n`;
		const at = headingStart(headings, beforeHeading, content);

		if (at === undefined) {
			const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
			return `${content}${separator}\n${section}`;
		}

		return `${content.slice(0, at)}${section}\n${content.slice(at)}`;
	});
}

/**
 * Writes a new `# Heading` section at the end of a note.
 *
 * The append every backfill makes, lifted out so a writer that sometimes inserts and sometimes appends
 * (see folder-note-base.ts) has one function for each. It reads no cache offsets, which is what lets
 * an append run in the same pass as another body write where an insert has to wait.
 */
export async function appendSection(plugin: DownlinkPlugin, file: TFile, heading: string, body: string): Promise<void> {
	await plugin.app.vault.process(file, (content) => {
		const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
		return `${content}${separator}\n# ${heading}\n\n${body}\n`;
	});
}

/**
 * Removes a note's `# Heading` section — heading and body — leaving everything else exactly as it was.
 *
 * The one operation here that takes body text away, and it exists for a development reset alone (see
 * resetIngestedCaptions in caption-sync.ts): nothing a refresh or a review does removes a section.
 * Same offset discipline as insertSectionBefore — the heading's start is verified against the content,
 * and a stale offset means nothing is touched rather than the wrong slice. Returns whether it removed
 * anything.
 */
export async function removeSection(plugin: DownlinkPlugin, file: TFile, heading: string): Promise<boolean> {
	const headings = plugin.app.metadataCache.getFileCache(file)?.headings ?? [];
	let removed = false;

	await plugin.app.vault.process(file, (content) => {
		const start = headingStart(headings, heading, content);
		const range = sectionRange(headings, heading, content.length);
		if (start === undefined || !range) return content;

		removed = true;
		const before = content.slice(0, start).replace(/\s+$/, '');
		const after = content.slice(range[1]).replace(/^\s+/, '');
		return after ? `${before}\n\n${after}` : `${before}\n`;
	});

	return removed;
}

/**
 * Reads a note's `# Heading` section back out of its body — exactly what replaceSection would replace.
 *
 * This is what makes the review modal honest. The "before" it shows is what the note *actually holds*,
 * not what Downlink once wrote there — so a user who has corrected or annotated a section sees their
 * own words about to be replaced, which is the whole question they're being asked.
 *
 * Returns undefined for a section that isn't there or is empty. Both mean the same thing to every
 * caller: there's nothing to show, and applying would append rather than replace.
 */
export async function readSection(plugin: DownlinkPlugin, file: TFile, heading: string): Promise<string | undefined> {
	const headings = plugin.app.metadataCache.getFileCache(file)?.headings ?? [];
	const content = await plugin.app.vault.cachedRead(file);

	const range = sectionRange(headings, heading, content.length);
	if (!range) return undefined;

	// The offsets come from a cache that could in principle predate an edit to the file. slice() clamps
	// out-of-range indices itself, and the trim turns a bad slice into an empty section — which reads
	// as "no section" — rather than a mangled one.
	const body = content.slice(range[0], range[1]).trim();
	return body.length > 0 ? body : undefined;
}

/**
 * Whether a note already carries this section's H1 — with or without a body under it.
 *
 * The question every backfill asks before appending: a section the user emptied or renamed away is
 * still theirs, and a second copy of it underneath is worse than none. Distinct from `readSection`,
 * which answers "is there text here" and returns undefined for an empty section.
 *
 * Read off the metadata cache rather than scanned for, because the cache's parse already knows what
 * isn't a heading: a `#` inside frontmatter, inside a fenced code block (which the XML section *is*),
 * or inside the raw HTML a podcast description arrives as.
 */
export function hasHeading(plugin: DownlinkPlugin, file: TFile, heading: string): boolean {
	const headings = plugin.app.metadataCache.getFileCache(file)?.headings ?? [];
	return headings.some(
		(candidate) => candidate.level === 1 && candidate.heading.trim().toLowerCase() === heading.toLowerCase(),
	);
}

/**
 * The `[start, end)` of a section's body: from the end of its own H1 to the start of the next H1, or
 * the end of the file. Undefined when the note carries no such heading.
 *
 * Heading offsets come from the metadata cache rather than a hand-rolled scan, because the cache's
 * parse already knows what isn't a heading: a `#` inside frontmatter, inside a fenced code block
 * (which the XML section *is*), or inside the raw HTML a podcast description arrives as.
 *
 * `level <= 1` for the boundary, so a heading the user added closes the section just as one of
 * Downlink's own does — everything under their heading is theirs, not part of what gets replaced.
 *
 * Both sides of the comparison are lowercased. A heading is prose the user can retype, and matching
 * `# xml` against `XML` is the difference between finding their section and appending a second one.
 */
/**
 * Where a section's own H1 begins, verified against the content rather than trusted.
 *
 * The offsets come from a cache that can predate an edit, and this one is spliced *at* rather than
 * sliced *between* — so an offset landing anywhere but the start of a heading means the cache is
 * stale, and the caller's append is the safe answer. Undefined for a heading the note doesn't carry.
 */
function headingStart(headings: HeadingCache[], heading: string, content: string): number | undefined {
	const section = headings.find(
		(candidate) => candidate.level === 1 && candidate.heading.trim().toLowerCase() === heading.toLowerCase(),
	);
	if (!section) return undefined;

	const at = section.position.start.offset;
	return at >= 0 && at < content.length && content.startsWith('#', at) ? at : undefined;
}

function sectionRange(
	headings: HeadingCache[],
	heading: string,
	contentLength: number,
): [number, number] | undefined {
	const section = headings.find(
		(candidate) => candidate.level === 1 && candidate.heading.trim().toLowerCase() === heading.toLowerCase(),
	);
	if (!section) return undefined;

	const start = section.position.end.offset;
	const end =
		headings.find((candidate) => candidate.level <= 1 && candidate.position.start.offset > start)?.position.start
			.offset ?? contentLength;

	return [start, end];
}
