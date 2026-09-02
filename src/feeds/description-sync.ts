// Tracks whether a source has rewritten a description since Downlink wrote it into the note body,
// and applies the update when — and only when — the user asks for it.
//
// The note body is never rewritten by a refresh (see CLAUDE.md's Note Content Safety section), so a
// creator's edit can't simply be synced in. But silently keeping the original is its own failure:
// the user has no way to know there's anything to recover. So a refresh detects the drift and
// records it, and the dashboard turns that into a button. The rewrite only ever happens on an
// explicit click, which is the user's consent to replace text they could have edited themselves.
//
// An item's description and a *show's* own both live in the note body, under an H1. Frontmatter has
// nowhere to render the HTML a podcast publishes, so a property holding it prints the tags at the
// reader — see showDescriptionBody below, and src/utils/html-text.ts for the flattened copy the
// property keeps instead.

import { Notice, TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import {
	DownlinkContentType,
	DownlinkFeed,
	DownlinkManifestEntry,
	PodcastEpisode,
	PodcastFeedMetadata,
	YouTubeVideo,
} from '../types';
import { hashText } from '../utils/hash';
import { fetchFeedXml } from './fetch-feed';
import { parsePodcastFeed } from './podcast-rss-parser';
import { parseYouTubeFeed } from './youtube-feed-parser';

/** The H1 each medium's description lives under, in its own vocabulary. */
export const SHOW_NOTES_HEADING = 'Show Notes';
export const DESCRIPTION_HEADING = 'Description';

/**
 * The H1 a tracked note's description section is titled with.
 *
 * Only a podcast *episode* gets "Show Notes" — that's the medium's own word for the text a publisher
 * attaches to one episode. The show's own note carries a plain "Description", the way a video's and
 * a playlist's do: "show notes" on the note that stands for the whole show would name the wrong
 * thing, and the panel reads the heading back by name.
 */
function entryHeading(contentType: DownlinkContentType): string {
	return contentType === 'podcast-episode' ? SHOW_NOTES_HEADING : DESCRIPTION_HEADING;
}

/**
 * Neutralizes a leading `#` on any line of a YouTube description.
 *
 * YouTube descriptions are plain text, so Obsidian reads them as Markdown, and a `#` at the start of
 * a line means something there that it didn't mean at the source. Two concrete problems, not just
 * cosmetic ones:
 *
 * - `# ` opens an H1, which would split the description section in two. Both the player and the
 *   section replacement below slice from a heading to the next H1, so a heading inside the text
 *   would silently truncate the description it's part of.
 * - `#hashtag`, which creators put in descriptions constantly, becomes a real Obsidian tag. Those
 *   land in the vault's global tag namespace, so a few hundred ingested videos would bury the user's
 *   own tags under `#shorts`, `#ad` and whatever else the channel writes.
 *
 * Only the leading `#` is escaped. `*`, `_` and `[` can technically be read as Markdown too, but
 * those degrade to slightly-off emphasis rather than a broken section or a polluted tag pane, and
 * escaping them would litter the user's body text with backslashes for a much smaller gain.
 */
export function escapeYouTubeDescription(description: string): string {
	return description.replace(/^(\s*)#/gm, '$1\\#');
}

/** The description as it should appear in a note body — HTML passes through, plain text is escaped. */
export function descriptionBody(
	item: PodcastEpisode | YouTubeVideo | undefined,
	isEpisode: boolean,
): string | undefined {
	if (!item) return undefined;
	// A podcast <description> is HTML (the parser already unwrapped its CDATA) and Obsidian renders
	// embedded HTML natively, so it needs no escaping. A YouTube description does — see above.
	const description = isEpisode ? (item as PodcastEpisode).description : (item as YouTubeVideo).description;
	if (!description) return undefined;
	return isEpisode ? description : escapeYouTubeDescription(description);
}

/**
 * The same, for a podcast show's own note.
 *
 * A channel-level <description> is HTML for the identical reason an episode's is — it comes out of
 * the same rich-text editor — so it gets the identical treatment: verbatim into the body, where
 * Obsidian renders it and the publisher's links stay clickable. The show note's `description`
 * *property* keeps a flattened copy (see flattenHtmlToText) for Bases and the Preview mini card.
 */
export function showDescriptionBody(podcast: PodcastFeedMetadata): string | undefined {
	return podcast.description ? podcast.description : undefined;
}

/** A `# Heading` + body block, or nothing at all when there's no body to put under it. */
export function headedSection(heading: string, body: string | undefined): string {
	return body ? `# ${heading}\n\n${body}\n` : '';
}

/**
 * Stacks the sections a note is created with, dropping the empty ones.
 *
 * Every section already ends in a newline, so joining on one more leaves a blank line between them —
 * and dropping the empties is what keeps an episode with no description but with chapters from
 * opening on a stray gap where its show notes would have been.
 */
export function joinSections(...sections: string[]): string {
	return sections.filter((section) => section.length > 0).join('\n');
}

/** The full `# Heading` + body block written into a new item note. */
export function descriptionSection(item: PodcastEpisode | YouTubeVideo, isEpisode: boolean): string {
	const heading = entryHeading(isEpisode ? 'podcast-episode' : 'youtube-video');
	return headedSection(heading, descriptionBody(item, isEpisode));
}

/** Matches the leading `---` … `---` block, so what follows it can be tested for being empty. */
const FRONTMATTER_BLOCK = /^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/;

/**
 * Writes `section` into a note that has no body yet, and leaves a note that has one completely alone.
 *
 * A container note is created empty and filled in by the refresh that follows it (see add-feed.ts),
 * so unlike an item note there's no single creation moment to write body copy at. An empty body is
 * the safe equivalent: there is nothing in it to lose, which is the whole of what Note Content
 * Safety asks. Once this has run the body is non-empty, so in practice it writes exactly once.
 *
 * The consequence worth knowing: a show note the user has already written in never gets a
 * Description seeded into it. That's the right trade — their prose is not Downlink's to append to on
 * a refresh — and the source rewriting its description later still surfaces as a pending update,
 * which appends the section on their click.
 *
 * Returns whether it wrote, so the caller can seed the hash of what's now in the body.
 */
export async function seedEmptyBody(plugin: DownlinkPlugin, file: TFile, section: string): Promise<boolean> {
	if (!section) return false;

	let wrote = false;
	await plugin.app.vault.process(file, (content) => {
		if (content.replace(FRONTMATTER_BLOCK, '').trim().length > 0) return content;
		wrote = true;
		const frontmatter = content.trimEnd();
		// One newline, not two: the heading is the first line of the body, exactly as it is in an
		// item note (whose body is written before its frontmatter, so it never had the chance to
		// gain one). A blank line under the properties panel reads as an empty line the user is
		// meant to have typed.
		return frontmatter ? `${frontmatter}\n${section}` : section;
	});

	return wrote;
}

/**
 * The whole of a podcast show note's description handling, in the order the two hashes require.
 *
 * Kept here rather than in refresh-feed.ts because it's the two-hash mechanism that dictates the
 * order: what the body holds has to be recorded before the tracker decides whether the source has
 * moved on from it. The entry is mutated in place and the caller persists, matching how every other
 * drift write in a refresh works.
 *
 * Returns the change dates, for the show note's own `description-changes` frontmatter.
 */
export async function syncShowDescription(
	plugin: DownlinkPlugin,
	entry: DownlinkManifestEntry | undefined,
	file: TFile,
	podcast: PodcastFeedMetadata,
): Promise<string[]> {
	const body = showDescriptionBody(podcast);
	const wrote = await seedEmptyBody(plugin, file, headedSection(DESCRIPTION_HEADING, body));
	if (!entry) return [];

	// Only when the body was actually written: `descriptionHash` means "what this note's body holds",
	// so claiming the source's text for a note the seed declined to touch would be a lie the pending
	// count is computed from.
	if (wrote && body) entry.descriptionHash = hashText(body);

	return trackDescriptionDrift(entry, body);
}

/**
 * Compares the live description against what the note body holds and records any change on the
 * manifest entry, which is mutated in place — the caller is responsible for persisting.
 *
 * Two hashes are kept, and the distinction is the whole mechanism:
 *
 * - `descriptionHash` is what the note body contains. It only moves when the body actually changes,
 *   i.e. at creation or when the user applies an update.
 * - `sourceDescriptionHash` is what the source last published. It moves whenever the creator edits.
 *
 * They diverge exactly when there's a pending update, which is what the dashboard counts. Recording
 * the change date off `sourceDescriptionHash` (rather than off the divergence) is what stops the
 * count inflating by one on every refresh while an update sits unapplied.
 *
 * Takes the body text rather than the item it came from, so a show note — whose description arrives
 * with the channel metadata rather than out of the item loop — tracks through the same two hashes.
 *
 * Returns the full list of change dates, newest last.
 */
export function trackDescriptionDrift(entry: DownlinkManifestEntry, body: string | undefined): string[] {
	if (body === undefined) return entry.descriptionChanges ?? [];

	const incoming = hashText(body);

	if (entry.sourceDescriptionHash === undefined) {
		// First time this note has been seen by description tracking. Nothing can be inferred about
		// changes that happened before now, so both sides are seeded to the current text — a note
		// ingested before this existed is assumed to match rather than reported as drifted.
		entry.sourceDescriptionHash = incoming;
		entry.descriptionHash ??= incoming;
		return entry.descriptionChanges ?? [];
	}

	if (entry.sourceDescriptionHash !== incoming) {
		entry.sourceDescriptionHash = incoming;
		entry.descriptionChanges = [...(entry.descriptionChanges ?? []), new Date().toISOString().slice(0, 10)];
	}

	return entry.descriptionChanges ?? [];
}

/**
 * The content types a feed keeps a tracked description section for.
 *
 * A podcast show's own note is in here alongside its episodes: its <description> is body copy like
 * theirs, and a publisher rewriting the show blurb is exactly the drift this file exists to catch.
 * A YouTube channel note deliberately isn't — its description is plain text that reads fine as a
 * property, and it comes from the Data API rather than from the feed this re-fetches. See ROADMAP.md.
 */
function trackedTypes(feed: DownlinkFeed): DownlinkContentType[] {
	return feed.type === 'podcast' ? ['podcast-episode', 'podcast-show'] : ['youtube-video'];
}

/** Entries whose source description has moved on from what their note body holds. */
export function pendingDescriptionUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): DownlinkManifestEntry[] {
	const types = trackedTypes(feed);
	return plugin.manifestStore
		.getByFeedUrl(feed.feedUrl)
		.filter(
			(entry) =>
				types.includes(entry.contentType) &&
				entry.sourceDescriptionHash !== undefined &&
				entry.descriptionHash !== entry.sourceDescriptionHash,
		);
}

/**
 * Rewrites the description section of every drifted note in a feed, from an explicit user action.
 *
 * Only the section between its own H1 and the next H1 is replaced — chapters, transcripts, and
 * anything the user wrote elsewhere in the note are untouched. A note whose section has been renamed
 * or deleted gets it appended rather than being left out, since the user asked for the update.
 *
 * The feed is re-fetched rather than the text being cached in data.json: descriptions run to
 * kilobytes, and data.json is read on every startup. The consequence is that only items still in the
 * feed's window can be updated — the same window drift is detected in, so nothing is lost. The
 * show's own description has no window to age out of; it's at the top of the feed every time.
 */
export async function applyDescriptionUpdates(plugin: DownlinkPlugin, feedId: string): Promise<number> {
	const feed = plugin.feedRegistry.get(feedId);
	if (!feed) return 0;

	const pending = pendingDescriptionUpdates(plugin, feed);
	if (pending.length === 0) return 0;

	const isEpisode = feed.type === 'podcast';

	let items: (PodcastEpisode | YouTubeVideo)[];
	/** The channel-level description, for the feed's own `podcast-show` note. */
	let showBody: string | undefined;
	try {
		const xml = await fetchFeedXml(feed.feedUrl);
		if (isEpisode) {
			const parsed = parsePodcastFeed(xml);
			items = parsed.episodes;
			showBody = showDescriptionBody(parsed.podcast);
		} else {
			items = parseYouTubeFeed(xml).videos;
		}
	} catch (error) {
		new Notice(`Downlink: couldn't fetch "${feed.title}" — ${error instanceof Error ? error.message : String(error)}`);
		return 0;
	}

	const itemBySourceId = new Map(
		items.map((item) => [isEpisode ? (item as PodcastEpisode).guid : (item as YouTubeVideo).videoId, item]),
	);

	let updated = 0;
	for (const entry of pending) {
		const body =
			entry.contentType === 'podcast-show' ? showBody : descriptionBody(itemBySourceId.get(entry.sourceId), isEpisode);
		if (body === undefined) continue;

		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;

		await replaceSection(plugin, file, entryHeading(entry.contentType), body);
		entry.descriptionHash = hashText(body);
		updated++;
	}

	if (updated > 0) await plugin.manifestStore.save();
	return updated;
}

/**
 * Replaces the body of a note's `# Heading` section, leaving every other section intact.
 *
 * Heading offsets come from the metadata cache rather than a hand-rolled scan, because the cache's
 * parse already knows what isn't a heading: a `#` inside frontmatter, a fenced code block, or the
 * raw HTML a podcast description arrives as.
 *
 * Exported for chapter-sync.ts, which applies the same kind of update to a different section. The
 * append-when-missing behavior below is the part worth sharing: both callers are acting on a click
 * that asked for this content, so a heading the user renamed or removed has to end up with the
 * content anyway rather than silently dropping it.
 */
export async function replaceSection(
	plugin: DownlinkPlugin,
	file: TFile,
	heading: string,
	body: string,
): Promise<void> {
	const headings = plugin.app.metadataCache.getFileCache(file)?.headings ?? [];
	const section = headings.find(
		(candidate) => candidate.level === 1 && candidate.heading.trim().toLowerCase() === heading.toLowerCase(),
	);

	await plugin.app.vault.process(file, (content) => {
		if (!section) {
			// No such section — the user renamed or removed it. Append rather than skip: they asked
			// for this update, and appending can't destroy anything.
			const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
			return `${content}${separator}\n# ${heading}\n\n${body}\n`;
		}

		const start = section.position.end.offset;
		const end =
			headings.find((candidate) => candidate.level <= 1 && candidate.position.start.offset > start)?.position.start
				.offset ?? content.length;

		return `${content.slice(0, start)}\n\n${body}\n\n${content.slice(end)}`;
	});
}
