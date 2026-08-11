// Tracks whether a source has rewritten an item's description since Downlink wrote it into the
// note body, and applies the update when — and only when — the user asks for it.
//
// The note body is never rewritten by a refresh (see CLAUDE.md's Note Content Safety section), so a
// creator's edit can't simply be synced in. But silently keeping the original is its own failure:
// the user has no way to know there's anything to recover. So a refresh detects the drift and
// records it, and the dashboard turns that into a button. The rewrite only ever happens on an
// explicit click, which is the user's consent to replace text they could have edited themselves.

import { Notice, TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry, PodcastEpisode, YouTubeVideo } from '../types';
import { hashText } from '../utils/hash';
import { fetchFeedXml } from './fetch-feed';
import { parsePodcastFeed } from './podcast-rss-parser';
import { parseYouTubeFeed } from './youtube-feed-parser';

/** The H1 each medium's description lives under, in its own vocabulary. */
export const SHOW_NOTES_HEADING = 'Show Notes';
export const DESCRIPTION_HEADING = 'Description';

export function sectionHeading(isEpisode: boolean): string {
	return isEpisode ? SHOW_NOTES_HEADING : DESCRIPTION_HEADING;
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
export function descriptionBody(item: PodcastEpisode | YouTubeVideo, isEpisode: boolean): string | undefined {
	// A podcast <description> is HTML (the parser already unwrapped its CDATA) and Obsidian renders
	// embedded HTML natively, so it needs no escaping. A YouTube description does — see above.
	const description = isEpisode ? (item as PodcastEpisode).description : (item as YouTubeVideo).description;
	if (!description) return undefined;
	return isEpisode ? description : escapeYouTubeDescription(description);
}

/** The full `# Heading` + body block written into a new note. */
export function descriptionSection(item: PodcastEpisode | YouTubeVideo, isEpisode: boolean): string {
	const body = descriptionBody(item, isEpisode);
	return body ? `# ${sectionHeading(isEpisode)}\n\n${body}\n` : '';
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
 * Returns the full list of change dates, newest last.
 */
export function trackDescriptionDrift(
	entry: DownlinkManifestEntry,
	item: PodcastEpisode | YouTubeVideo,
	isEpisode: boolean,
): string[] {
	const body = descriptionBody(item, isEpisode);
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

/** Entries whose source description has moved on from what their note body holds. */
export function pendingDescriptionUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): DownlinkManifestEntry[] {
	const itemType = feed.type === 'podcast' ? 'podcast-episode' : 'youtube-video';
	return plugin.manifestStore
		.getByFeedUrl(feed.feedUrl)
		.filter(
			(entry) =>
				entry.contentType === itemType &&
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
 * feed's window can be updated — the same window drift is detected in, so nothing is lost.
 */
export async function applyDescriptionUpdates(plugin: DownlinkPlugin, feedId: string): Promise<number> {
	const feed = plugin.feedRegistry.get(feedId);
	if (!feed) return 0;

	const pending = pendingDescriptionUpdates(plugin, feed);
	if (pending.length === 0) return 0;

	const isEpisode = feed.type === 'podcast';
	const heading = sectionHeading(isEpisode);

	let items: (PodcastEpisode | YouTubeVideo)[];
	try {
		const xml = await fetchFeedXml(feed.feedUrl);
		items = isEpisode ? parsePodcastFeed(xml).episodes : parseYouTubeFeed(xml).videos;
	} catch (error) {
		new Notice(`Downlink: couldn't fetch "${feed.title}" — ${error instanceof Error ? error.message : String(error)}`);
		return 0;
	}

	const itemBySourceId = new Map(
		items.map((item) => [isEpisode ? (item as PodcastEpisode).guid : (item as YouTubeVideo).videoId, item]),
	);

	let updated = 0;
	for (const entry of pending) {
		const item = itemBySourceId.get(entry.sourceId);
		const body = item ? descriptionBody(item, isEpisode) : undefined;
		if (!item || body === undefined) continue;

		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;

		await replaceSection(plugin, file, heading, body);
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
 */
async function replaceSection(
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
