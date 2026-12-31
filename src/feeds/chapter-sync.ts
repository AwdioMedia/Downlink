// Keeps track of a publisher editing an episode's chapters after it was published, and applies the
// change when — and only when — the user asks for it.
//
// **This is the reason the format exists.** ID3 chapters are baked into the audio file, so changing
// them means re-encoding and re-uploading the episode; a Podcasting 2.0 chapters file sits beside
// the audio, so a publisher can add chapters the day after release, correct a title, or fix a start
// time that was thirty seconds out, and every client picks it up. A Downlink that fetched the file
// once at ingest and never looked again would be throwing away the whole advantage.
//
// So the file is re-checked on every refresh. What happens next is the same arrangement descriptions
// have, for the same reason: the note body is the user's (see CLAUDE.md's Note Content Safety), and
// the table in it is one they're free to correct or annotate. A refresh therefore *detects* the
// change and records it; the dashboard turns that into an "Update chapters" button; and the rewrite
// happens on that click, which is the user's consent. See description-sync.ts — the two hashes here
// mean exactly what the two there do.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry, PodcastChapter, PodcastChapterSource, PodcastEpisode } from '../types';
import {
	CHAPTERS_CSS_CLASS,
	CHAPTERS_HEADING,
	ChaptersFetch,
	chaptersSection,
	chaptersTable,
	ensureChaptersCssClass,
	fetchChapters,
	hashChapters,
} from './chapters';
import { hasListEntry } from '../utils/frontmatter';
import { readSection, replaceSection, sectionSettled } from './note-sections';
import { fetchFeedXml } from './fetch-feed';
import { finishCollection, noUpdates, updateTitle, type UpdateCollection } from './pending-updates';
import { parsePodcastFeed } from './podcast-rss-parser';
import { reviewsUpdates } from './update-mode';

/**
 * One episode's chapters, re-checked against what its note holds. Called for every episode a refresh
 * walks, which is every episode still inside the feed's window.
 *
 * Three things happen here, in the order the hashes require:
 *
 * 1. **What the source is publishing right now is read** — a poll for a chapters file, nothing at
 *    all for Podlove's inline chapters, which arrived with the feed. See currentChapters.
 * 2. **A note that has never had a chapters section gets one appended.** That covers an episode
 *    ingested before this existed and one whose chapters file was down at ingest, and it's safe for
 *    the reason replaceSection gives when it appends: nothing existing is touched.
 * 3. **A note that already has one is only measured**, never rewritten, while this feed reviews its
 *    chapter updates. Divergence between the two hashes is what the dashboard counts, and what its
 *    button acts on.
 * 4. **Or rewritten in place, where the user has set this feed's chapter updates to Accept.** The file
 *    was polled at step 1 either way, so that costs no extra request — it's the one write the review
 *    path declines to make. See src/feeds/update-mode.ts for why it's a choice rather than a default.
 *
 * `canWriteBody` is the caller's answer to "has anything already written to this note in this pass?" —
 * see the stale-cache note on the replace below.
 *
 * Returns whether it wrote to the body, so the caller can gate whatever it runs next. The entry is
 * mutated in place and the caller persists — matching how every other drift write in a refresh works.
 */
export async function syncChapters(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	file: TFile,
	entry: DownlinkManifestEntry,
	episode: PodcastEpisode,
	canWriteBody = true,
): Promise<boolean> {
	if (!episode.chapters) return false;

	const chapters = await currentChapters(entry, episode.chapters);
	if (!chapters) return false;

	const incoming = hashChapters(chapters);
	// Always, and before the branches below: this is what the source published, whether or not anything
	// is done about it.
	entry.sourceChaptersHash = incoming;

	if (entry.chaptersHash === undefined) {
		// Never tracked. Nothing to write, or a section the note already carries — the second case is the
		// same judgement trackDescriptionDrift makes on first sighting: nothing can be inferred about
		// edits that happened before now, so the note is assumed to match and only later changes are
		// reported. Claiming the hash either way is what stops this being reconsidered forever.
		if (chapters.length === 0 || sectionSettled(plugin, file, entry, CHAPTERS_HEADING)) {
			entry.chaptersHash = incoming;
			return false;
		}

		await appendChapters(plugin, file, chapters);
		entry.chaptersHash = incoming;
		return true;
	}

	// Tracked, and the note's table already says what the file says.
	if (entry.chaptersHash === incoming) return false;

	// Tracked and drifted. Reviewing means stopping here: from now on the divergence *is* the record,
	// and pendingChapterUpdates counts it.
	if (reviewsUpdates(feed, 'chapters', plugin.settings)) return false;

	const table = chaptersTable(chapters);
	if (!table) {
		// The publisher has removed their chapters. Settled, not applied, exactly as
		// collectChapterUpdates settles it: replacing a chapter list with nothing destroys the only copy
		// of it that still exists, and that's true whether a user is accepting or a refresh is.
		claim(entry, chapters);
		return false;
	}

	// Deferred rather than dropped when something has already written to this note in this pass:
	// replaceSection slices at offsets read from the metadata cache before that write, and the cache
	// updates asynchronously. Both hashes stay divergent, so the next refresh applies it.
	if (!canWriteBody) return false;

	await replaceSection(plugin, file, CHAPTERS_HEADING, table);
	await claimChaptersCssClass(plugin, file);
	claim(entry, chapters);
	return true;
}

/**
 * What the source is publishing right now, or undefined when there's nothing new to measure.
 *
 * Podlove's inline chapters are always both: they came down with the `<item>` this refresh just
 * parsed, so they're current by construction and can't be unavailable — which makes syncChapters the
 * same shape as syncXml for them, and for the same reason (see xml-section.ts, whose own comment
 * describes itself as this with the fetch taken out).
 *
 * A file is polled, conditionally once this note has a section to compare against. Before that a 304
 * would be an answer with nothing behind it — the server saying "same as last time" about a file
 * whose contents never reached the note.
 */
async function currentChapters(
	entry: DownlinkManifestEntry,
	source: PodcastChapterSource,
): Promise<PodcastChapter[] | undefined> {
	if (source.kind === 'inline') return source.chapters;

	const result = await fetchChapters(source.url, entry.chaptersHash === undefined ? undefined : validators(entry));
	// `unchanged` and `unavailable` alike: nothing new to measure, and nothing to change.
	if (result.status !== 'fetched') return undefined;

	rememberValidators(entry, result);
	return result.chapters;
}

/** Seeds both hashes for a note created with its chapters already in the body, so it starts out
 *  matching its source and only reports drift once the publisher actually edits the file. */
export function seedChapterHashes(entry: DownlinkManifestEntry, chapters: PodcastChapter[]): void {
	entry.chaptersHash = hashChapters(chapters);
	entry.sourceChaptersHash = entry.chaptersHash;
}

/**
 * Entries whose chapters file has moved on from what their note's table holds.
 *
 * Nothing at all when this feed accepts chapter updates rather than reviewing them: there is no
 * question left to put to the user, because the refresh that found the drift has already applied it.
 * Anything still divergent under Accept is something a refresh couldn't reach — an episode that has
 * left the feed's window, or a file that didn't answer — and both are offered again by the refresh
 * itself rather than by a button.
 */
export function pendingChapterUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): DownlinkManifestEntry[] {
	if (feed.type !== 'podcast' || !reviewsUpdates(feed, 'chapters', plugin.settings)) return [];

	return plugin.manifestStore
		.getByFeedUrl(feed.feedUrl)
		.filter(
			(entry) =>
				entry.contentType === 'podcast-episode' &&
				entry.sourceChaptersHash !== undefined &&
				entry.chaptersHash !== entry.sourceChaptersHash,
		);
}

/**
 * Works out what the `# Chapters` table of every drifted note in a feed *would* become, without
 * writing any of it. The review modal turns this into a diff; applyUpdates writes whichever rows the
 * user accepted.
 *
 * The files are re-fetched rather than cached in `data.json` for the reason descriptions are: that
 * file is read on every startup, and a table per episode across a whole vault has no business in it.
 * Unconditionally, too — a validator here would earn a 304 saying "unchanged since you last looked",
 * which is not the question this is asking.
 *
 * **A source that has removed its chapters doesn't get to blank the table.** The note is the record,
 * and replacing a chapter list with nothing destroys the only copy of it that still exists. Those
 * entries are marked settled instead, so they stop being counted without anything being lost — and
 * that now covers an episode that has dropped out of the feed's window entirely, which previously
 * stayed pending forever against an update nothing could ever deliver.
 *
 * A chapters file that simply didn't answer is the one case that is *not* settled: a server having a
 * bad day says nothing about what it publishes, so those are counted as unavailable and offered again.
 */
export async function collectChapterUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): Promise<UpdateCollection> {
	const pending = pendingChapterUpdates(plugin, feed);
	if (pending.length === 0) return noUpdates('chapters', feed);

	let episodes: PodcastEpisode[];
	try {
		episodes = parsePodcastFeed(await fetchFeedXml(feed.feedUrl)).episodes;
	} catch (error) {
		return noUpdates('chapters', feed, error instanceof Error ? error.message : String(error));
	}

	const episodeByGuid = new Map(episodes.map((episode) => [episode.guid, episode]));
	const collection = noUpdates('chapters', feed);

	for (const entry of pending) {
		const file = plugin.manifestStore.fileOf(entry);
		if (!file) continue;

		const source = episodeByGuid.get(entry.sourceId)?.chapters;
		if (!source) {
			// The episode has left the feed's window, or the publisher has stopped declaring chapters
			// for it. Either way there is nothing left to offer. Settled, not applied.
			entry.chaptersHash = entry.sourceChaptersHash;
			collection.settled.gone++;
			continue;
		}

		// Podlove's inline chapters came back with the feed re-parsed above, so the "re-fetch" for
		// those has already happened — one request for the whole feed rather than one per episode.
		let chapters: PodcastChapter[];
		if (source.kind === 'inline') {
			chapters = source.chapters;
		} else {
			const result = await fetchChapters(source.url);
			if (result.status !== 'fetched') {
				collection.unavailable++;
				continue;
			}

			rememberValidators(entry, result);
			chapters = result.chapters;
		}

		const table = chaptersTable(chapters);
		if (!table) {
			// Nothing left at the source. Settled, not applied — see the note above.
			entry.chaptersHash = entry.sourceChaptersHash;
			collection.settled.gone++;
			continue;
		}

		const current = await readSection(plugin, file, CHAPTERS_HEADING);
		if (current?.trim() === table.trim()) {
			// The table already says what the file says — a user who fixed it by hand, or a section
			// appended since the hash was taken. No diff to show, so nothing to ask about.
			claim(entry, chapters);
			collection.settled.matched++;
			continue;
		}

		collection.updates.push({
			entry,
			file,
			title: updateTitle(plugin, file),
			heading: CHAPTERS_HEADING,
			current,
			incoming: table,
			commit: async () => {
				await claimChaptersCssClass(plugin, file);
				claim(entry, chapters);
			},
		});
	}

	return finishCollection(plugin, collection);
}

/** Both hashes onto the chapters just fetched — what the note holds, and what the source published. */
function claim(entry: DownlinkManifestEntry, chapters: PodcastChapter[]): void {
	entry.chaptersHash = hashChapters(chapters);
	entry.sourceChaptersHash = entry.chaptersHash;
}

/** Appends a chapters section to a note that has none. Never used on a note that already carries one
 *  — that's what the heading check above is for. */
async function appendChapters(plugin: DownlinkPlugin, file: TFile, chapters: PodcastChapter[]): Promise<void> {
	const section = chaptersSection(chapters);
	if (!section) return;

	await plugin.app.vault.process(file, (content) => {
		const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
		return `${content}${separator}\n${section}`;
	});
	await claimChaptersCssClass(plugin, file);
}

/**
 * Marks a note as carrying a chapters table, for the stylesheet's benefit — see CHAPTERS_CSS_CLASS.
 *
 * Called wherever a table is written, and skipped where the class is already there: processFrontMatter
 * rewrites the file whether or not the callback changed anything, and a no-op write is a bumped
 * modified time and a sync upload for nothing.
 */
export async function claimChaptersCssClass(plugin: DownlinkPlugin, file: TFile): Promise<void> {
	const frontmatter = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
	if (hasListEntry(frontmatter, 'cssclasses', CHAPTERS_CSS_CLASS)) return;

	await plugin.app.fileManager.processFrontMatter(file, ensureChaptersCssClass);
}

/**
 * One-time pass that has the next refresh read every chapters file in full, whether or not it has changed.
 *
 * Downlink 1.0.1 and earlier wrote a hashtag in a chapter title as a live tag. The table is written
 * differently now, but a refresh only finds that out by reading the file, and a server that says "unchanged"
 * is never asked for it. Forgetting what each one said last time is what gets it read. A note whose table
 * comes out different is then offered as an update like any other; the rest match and nothing is said.
 */
export async function recheckChapterFiles(plugin: DownlinkPlugin): Promise<void> {
	if (plugin.settings.chapterHashtagsRechecked) return;

	for (const entry of Object.values(plugin.manifestStore.toJSON())) {
		delete entry.chaptersEtag;
		delete entry.chaptersModifiedAt;
	}

	plugin.settings.chapterHashtagsRechecked = true;
	await plugin.savePluginData();
}

function validators(entry: DownlinkManifestEntry): { etag?: string; modifiedAt?: string } {
	return { etag: entry.chaptersEtag, modifiedAt: entry.chaptersModifiedAt };
}

/** Set-or-delete, so a server that stops sending a validator doesn't leave the entry replaying one it
 *  no longer honors. */
function rememberValidators(entry: DownlinkManifestEntry, result: ChaptersFetch & { status: 'fetched' }): void {
	if (result.etag) entry.chaptersEtag = result.etag;
	else delete entry.chaptersEtag;

	if (result.modifiedAt) entry.chaptersModifiedAt = result.modifiedAt;
	else delete entry.chaptersModifiedAt;
}
