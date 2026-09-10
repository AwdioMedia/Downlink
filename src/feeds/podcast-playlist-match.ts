// Guessing which podcast in the vault a YouTube playlist is the video version of.
//
// A playlist marked as a podcast in YouTube Studio usually mirrors a show that already has an RSS feed,
// and a producer tracking both wants the two ends joined. The join itself is the user's to confirm —
// this only proposes one, off evidence already sitting in the vault.
//
// The evidence is that a simulcasting publisher puts the YouTube URL in the episode's own feed. Content
// Piggies, for instance, puts it in `<link>`, which Downlink writes to `link` frontmatter. So the match
// is: which show's episodes name the videos this playlist contains?
//
// Nothing here fetches anything. Tier one reads the metadata cache, which is already in memory; tier
// two reads a bounded sample of note bodies off disk, and only when tier one found nothing at all.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed } from '../types';

/**
 * Episodes read per show in the body scan.
 *
 * A show that simulcasts to YouTube puts the link in essentially every episode, so a handful is as
 * informative as the whole back catalogue — and the whole back catalogue is thousands of files. A
 * sample can miss a show that mentioned a video once, years ago, which is why this only ever
 * *suggests*: the picker always lets the user choose for themselves.
 */
const BODY_SCAN_SAMPLE = 10;

/** Video ids, from any of the shapes a YouTube URL is written in. */
const VIDEO_ID_PATTERNS = [
	/youtube\.com\/watch\?(?:[^\s"'<>]*&)?v=([A-Za-z0-9_-]{11})/g,
	/youtube\.com\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/g,
	/youtu\.be\/([A-Za-z0-9_-]{11})/g,
];

export interface PodcastPlaylistSuggestion {
	/** The show's feed URL, which is what identifies a feed everywhere else in Downlink. */
	feedUrl: string;
	/** How many of this playlist's videos that show's episodes name — the evidence, shown to the user. */
	matches: number;
}

/**
 * The podcast in this vault whose episodes most often name one of `videoIds`, or undefined.
 *
 * Ranked by match count, and a single match still counts: a producer who has linked one episode has
 * told us as much as one who linked forty. It's a suggestion either way, never a decision.
 */
export async function suggestPodcastForVideos(
	plugin: DownlinkPlugin,
	videoIds: Set<string>,
): Promise<PodcastPlaylistSuggestion | undefined> {
	if (videoIds.size === 0) return undefined;

	const shows = plugin.feedRegistry.unique().filter((feed) => feed.type === 'podcast');
	if (shows.length === 0) return undefined;

	const fromFrontmatter = rank(countByFrontmatter(plugin, shows, videoIds));
	if (fromFrontmatter) return fromFrontmatter;

	// Only now, and only because the free pass found nothing: a URL that lives in the show notes or in
	// the archived `# XML` block is in the note body, which has to be read off disk.
	return rank(await countByBody(plugin, shows, videoIds));
}

/**
 * How many of `show`'s episodes name one of `videoIds` — the same question asked from the other end.
 *
 * `suggestPodcastForVideos` ranks every show against one playlist; this scores one show against one
 * playlist, for the picker that opens from the show's own settings and has to choose *among playlists*.
 * Same two tiers, same bound: the body scan runs only when the frontmatter pass found nothing for this
 * show. Called once per unlinked podcast playlist in the vault, and tier two reads the same ten episode
 * files for every one of them, so `cachedRead` pays for the disk once.
 */
export async function countMatchesForShow(
	plugin: DownlinkPlugin,
	show: DownlinkFeed,
	videoIds: Set<string>,
): Promise<number> {
	if (videoIds.size === 0) return 0;

	const fromFrontmatter = countByFrontmatter(plugin, [show], videoIds).get(show.feedUrl) ?? 0;
	if (fromFrontmatter > 0) return fromFrontmatter;

	return (await countByBody(plugin, [show], videoIds)).get(show.feedUrl) ?? 0;
}

/**
 * Tier one, free: every tracked episode's `link` frontmatter, out of the metadata cache.
 *
 * This is the case the feature was asked for — a publisher whose `<link>` is the YouTube URL — and it
 * costs no disk reads at all, because Obsidian already holds every note's frontmatter in memory.
 */
function countByFrontmatter(
	plugin: DownlinkPlugin,
	shows: DownlinkFeed[],
	videoIds: Set<string>,
): Map<string, number> {
	const counts = new Map<string, number>();

	for (const show of shows) {
		let matches = 0;
		for (const file of episodeFiles(plugin, show)) {
			const link: unknown = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.link;
			if (typeof link !== 'string') continue;
			for (const id of videoIdsIn(link)) {
				if (videoIds.has(id)) matches++;
			}
		}
		if (matches > 0) counts.set(show.feedUrl, matches);
	}

	return counts;
}

/**
 * Tier two, bounded: a sample of each show's episode bodies, for a URL that never reached frontmatter.
 *
 * Bounded twice — `BODY_SCAN_SAMPLE` episodes per show, and only reached when tier one matched nothing
 * at all — because the alternative is reading every episode note in the vault to answer a question a
 * dropdown is about to ask anyway. `cachedRead` rather than `read`, so anything Obsidian already holds
 * costs nothing. A note that won't open is skipped rather than raised: this is a suggestion, and losing
 * it is not a reason to fail the picker.
 *
 * Awaited, which is why the whole matcher is async. It's called before the modal opens rather than while
 * it's being built, so the dialog paints once, with its suggestion already in it.
 */
async function countByBody(
	plugin: DownlinkPlugin,
	shows: DownlinkFeed[],
	videoIds: Set<string>,
): Promise<Map<string, number>> {
	const counts = new Map<string, number>();

	for (const show of shows) {
		const sample = episodeFiles(plugin, show)
			// Newest first, so the sample lands on episodes a currently-simulcasting show would have linked.
			// ctime is the episode's own publication date here — see the note-dates pass.
			.sort((a, b) => b.stat.ctime - a.stat.ctime)
			.slice(0, BODY_SCAN_SAMPLE);

		let matches = 0;
		for (const file of sample) {
			let body: string;
			try {
				body = await plugin.app.vault.cachedRead(file);
			} catch {
				continue;
			}
			for (const id of videoIdsIn(body)) {
				if (videoIds.has(id)) matches++;
			}
		}
		if (matches > 0) counts.set(show.feedUrl, matches);
	}

	return counts;
}

/** The tracked episode notes of one show that still exist in the vault. */
function episodeFiles(plugin: DownlinkPlugin, show: DownlinkFeed): TFile[] {
	const files: TFile[] = [];
	for (const entry of plugin.manifestStore.getByFeedUrl(show.feedUrl)) {
		if (entry.contentType !== 'podcast-episode') continue;
		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (file instanceof TFile) files.push(file);
	}
	return files;
}

/** Every YouTube video id in a string, in any of the URL shapes a publisher writes. */
function videoIdsIn(text: string): string[] {
	const ids: string[] = [];
	for (const pattern of VIDEO_ID_PATTERNS) {
		// Each pattern is a module-level global regex, so its lastIndex has to be reset per use.
		pattern.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(text)) !== null) {
			if (match[1]) ids.push(match[1]);
		}
	}
	return ids;
}

/** The strongest count, or undefined when nothing matched. */
function rank(counts: Map<string, number>): PodcastPlaylistSuggestion | undefined {
	let best: PodcastPlaylistSuggestion | undefined;
	for (const [feedUrl, matches] of counts) {
		if (!best || matches > best.matches) best = { feedUrl, matches };
	}
	return best;
}
