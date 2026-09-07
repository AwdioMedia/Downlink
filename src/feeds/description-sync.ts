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

import { TFile } from 'obsidian';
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
import { hasHeading, readSection, replaceSection } from './note-sections';
import { finishCollection, noUpdates, updateTitle, type UpdateCollection } from './pending-updates';
import { parsePodcastFeed } from './podcast-rss-parser';
import { reviewsUpdates } from './update-mode';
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
export function entryHeading(contentType: DownlinkContentType): string {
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
 * Returns the change dates, for the show note's own `description-changes` frontmatter, and whether it
 * wrote to the body — which the caller carries into syncXml on the same note, for the reason
 * syncDescription's own `canWriteBody` exists.
 */
export async function syncShowDescription(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	entry: DownlinkManifestEntry | undefined,
	file: TFile,
	podcast: PodcastFeedMetadata,
): Promise<{ changes: string[]; wrote: boolean }> {
	const body = showDescriptionBody(podcast);
	const seeded = await seedEmptyBody(plugin, file, headedSection(DESCRIPTION_HEADING, body));
	if (!entry) return { changes: [], wrote: seeded };

	// Only when the body was actually written: `descriptionHash` means "what this note's body holds",
	// so claiming the source's text for a note the seed declined to touch would be a lie the pending
	// count is computed from.
	if (seeded && body) entry.descriptionHash = hashText(body);

	// `backfill: false`, because seedEmptyBody above *is* this note's version of that step and it is
	// deliberately the narrower one: a show note the user has already written in never gets a
	// Description appended underneath their prose by a refresh. An item note has no such history to
	// respect — it was created by Downlink, body and all.
	const { changes, wrote } = await syncDescription(plugin, feed, file, entry, body, DESCRIPTION_HEADING, {
		backfill: false,
		canWriteBody: !seeded,
	});
	return { changes, wrote: wrote || seeded };
}

/**
 * One note's description, re-measured against what its body holds — trackDescriptionDrift below with
 * the two writes the other two kinds already had, in the order syncXml and syncChapters run theirs:
 *
 * 1. **What the source published is recorded**, along with the change date, whether or not anything is
 *    done about it. That's trackDescriptionDrift, unchanged, and still the whole of the bookkeeping.
 * 2. **A note that has never had a description section gets one appended.** The reason this was
 *    missing is historical rather than principled: an item note got its show notes at creation and
 *    there was no second chance at it. This reaches a note ingested before description tracking
 *    existed, and an episode that published no description then and has one now. Appending destroys
 *    nothing, and claiming `descriptionHash` is what stops it recurring — so a section the user
 *    *deleted* stays deleted, exactly as it does for chapters and XML.
 * 3. **A note that already has one is only measured** while this feed reviews its description updates.
 * 4. **Or rewritten in place, where the user has set this feed's description updates to Accept.** The
 *    text came out of the item loop, so that costs no fetch — it's the one write the review path
 *    declines to make. See src/feeds/update-mode.ts for why it's a choice rather than a default.
 *
 * A backfilled section lands at the *end* of the note rather than where a new note puts it, which is
 * the trade a backfilled `# Chapters` already makes: by then the body may hold the user's own writing,
 * and guessing where in it a heading belongs is a rewrite.
 *
 * Returns the change dates the caller writes to frontmatter, and whether it wrote to the body.
 */
export async function syncDescription(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	file: TFile,
	entry: DownlinkManifestEntry,
	body: string | undefined,
	heading: string,
	options: { backfill?: boolean; canWriteBody?: boolean } = {},
): Promise<{ changes: string[]; wrote: boolean }> {
	const { backfill = true, canWriteBody = true } = options;

	// Nothing published. trackDescriptionDrift leaves both hashes alone for this, which is what keeps a
	// source that has dropped its description from blanking the note's copy of it — the same refusal
	// collectDescriptionUpdates makes when it settles one instead of applying it.
	if (body === undefined) return { changes: trackDescriptionDrift(entry, body), wrote: false };

	const incoming = hashText(body);
	let wrote = false;

	// Before trackDescriptionDrift, not after: its first-sighting rule claims `descriptionHash` for the
	// note as it stands, which is the right answer for a note that already carries the section and the
	// wrong one for a note that never got it.
	if (backfill && canWriteBody && entry.descriptionHash === undefined && !hasHeading(plugin, file, heading)) {
		await appendDescription(plugin, file, heading, body);
		entry.descriptionHash = incoming;
		wrote = true;
	}

	const changes = trackDescriptionDrift(entry, body);

	// Already what the note holds — either it always was, or the append above has just made it so.
	if (entry.descriptionHash === incoming) return { changes, wrote };

	// Drifted. Reviewing means stopping here: from now on the divergence *is* the record, and
	// pendingDescriptionUpdates counts it.
	if (reviewsUpdates(feed, 'description', plugin.settings)) return { changes, wrote };

	// Deferred rather than dropped when something has already written to this note in this pass:
	// replaceSection slices at offsets read from the metadata cache before that write, and the cache
	// updates asynchronously. Both hashes stay divergent, so the next refresh applies it.
	if (!canWriteBody || wrote) return { changes, wrote };

	await replaceSection(plugin, file, heading, body);
	entry.descriptionHash = incoming;
	return { changes, wrote: true };
}

/** Appends a description section to a note that has none. Never used on a note that already carries
 *  one — that's what the heading check above is for. */
async function appendDescription(plugin: DownlinkPlugin, file: TFile, heading: string, body: string): Promise<void> {
	await plugin.app.vault.process(file, (content) => {
		const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
		return `${content}${separator}\n${headedSection(heading, body)}`;
	});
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

/**
 * Entries whose source description has moved on from what their note body holds.
 *
 * Nothing at all when this feed accepts description updates rather than reviewing them: there is no
 * question left to put to the user, because the refresh that found the drift has already applied it.
 * Anything still divergent under Accept is something a refresh couldn't reach — an item that has left
 * the feed's window — and a button offering to go and fetch it would find exactly as little.
 */
export function pendingDescriptionUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): DownlinkManifestEntry[] {
	if (!reviewsUpdates(feed, 'description', plugin.settings)) return [];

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
 * Works out what the description section of every drifted note in a feed *would* become, without
 * writing any of it. The review modal turns this into a diff; applyUpdates writes whichever rows the
 * user accepted.
 *
 * The feed is re-fetched rather than the text being cached in data.json: descriptions run to
 * kilobytes, and data.json is read on every startup. The consequence is that only items still in the
 * feed's window can be updated — the same window drift is detected in, so nothing is lost. The
 * show's own description has no window to age out of; it's at the top of the feed every time.
 *
 * **An item the feed no longer carries is settled here**, the way XML and chapters settle theirs. It
 * used to be skipped silently, which left the entry divergent forever: the dashboard kept counting an
 * update, and every click spent a fetch to discover it still couldn't be delivered. The note keeps its
 * text either way — all that goes is an offer nothing could honour.
 */
export async function collectDescriptionUpdates(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
): Promise<UpdateCollection> {
	const pending = pendingDescriptionUpdates(plugin, feed);
	if (pending.length === 0) return noUpdates('description', feed);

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
		return noUpdates('description', feed, error instanceof Error ? error.message : String(error));
	}

	const itemBySourceId = new Map(
		items.map((item) => [isEpisode ? (item as PodcastEpisode).guid : (item as YouTubeVideo).videoId, item]),
	);

	const collection = noUpdates('description', feed);

	for (const entry of pending) {
		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;

		const body =
			entry.contentType === 'podcast-show' ? showBody : descriptionBody(itemBySourceId.get(entry.sourceId), isEpisode);
		if (body === undefined) {
			// Gone from the feed, or publishing no description any more. Settled rather than skipped —
			// see the note above. `descriptionHash` is what the body holds and nothing has been written
			// to it, so the source side is the one that moves back into agreement.
			entry.descriptionHash = entry.sourceDescriptionHash;
			collection.settled.gone++;
			continue;
		}

		const heading = entryHeading(entry.contentType);
		const current = await readSection(plugin, file, heading);
		if (current?.trim() === body.trim()) {
			// The note already says what the source says. No diff to show, so nothing to ask about, and
			// claiming the hash is provably true: descriptionHash means "what this body holds".
			entry.descriptionHash = hashText(body);
			collection.settled.matched++;
			continue;
		}

		collection.updates.push({
			entry,
			file,
			title: updateTitle(plugin, file),
			heading,
			current,
			incoming: body,
			commit: () => {
				entry.descriptionHash = hashText(body);
			},
		});
	}

	return finishCollection(plugin, collection);
}
