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
