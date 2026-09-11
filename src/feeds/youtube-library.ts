// Reads a YouTube channel's whole video library, once per feed.
//
// The Atom feed carries a fixed window of ~15 entries, so a channel's back catalogue is unreachable
// through it at any price — which made "create local archives and libraries of already published
// content" false for every YouTube feed in the vault. The way past it is the channel's **uploads
// playlist**, whose id rides free on the channels.list call refreshFeed already makes.
//
// **The uploads playlist, never the channel's own playlists.** A channel's playlists can hold other
// creators' videos; the uploads playlist holds nothing but its own uploads. Enumerating the playlists
// instead would fill a vault with notes about channels the user never subscribed to.
//
// Once per feed, and the walk is not a refresh's business afterwards: `libraryWalkVersion` on the feed
// is what stops it, and the Atom feed goes back to being the cheap signal for "are there new videos?"
// exactly as before. See DownlinkFeed.libraryWalkVersion.

import { DownlinkFeed, DownlinkManifestEntry, YouTubeChannelMetadata, YouTubeVideo } from '../types';
import { fetchShortVideoIds, fetchUploadsPlaylistVideos } from './youtube-api';
import { ProgressNotice } from '../ui/progress-notice';

/**
 * Generation of the uploads-playlist walk. Recorded per feed on `DownlinkFeed.libraryWalkVersion`;
 * any channel behind it is walked again once, on its next refresh.
 *
 * **What bumping it does, exactly:** every YouTube feed in every vault reads its uploads playlist again
 * on its next refresh, at ceil(N/50) units each, and ingests any video the vault hasn't got — one that
 * was private last time and is public now, or the tail of a channel that has since come under the page
 * ceiling. What it does **not** do is re-enrich notes that already exist: `mergeUploads` drops every
 * tracked video before the item loop sees it, which is exactly what keeps a re-walk from rewriting
 * thousands of notes. Re-enriching tracked notes is `VIDEO_DETAILS_VERSION`'s job and not this one's,
 * so a correction to `is-short` on already-ingested notes is **not** something a bump here can deliver
 * — see ROADMAP.md.
 *
 * 1 — every accessible upload, with `is-short` marked from the channel's shorts playlist.
 */
export const LIBRARY_WALK_VERSION = 1;

/** How far into a walk before it's worth telling the user anything. One Atom window's worth of videos
 *  arrives in a single page, and a channel that small has nothing to report. */
const PROGRESS_THRESHOLD = 50;

export interface LibraryWalkResult {
	/** Videos the vault hasn't got yet, ready for the item loop. Empty when nothing was walked. */
	videos: YouTubeVideo[];
	/** Whether this refresh walked at all — false when the gate said the library was already read. */
	walked: boolean;
	/**
	 * Whether the walk reached the end of the playlist. Only a `true` here may record the version:
	 * a run cut short by an exhausted quota has to be resumable, and the version is what would stop it.
	 */
	complete: boolean;
}

const NOT_WALKED: LibraryWalkResult = { videos: [], walked: false, complete: false };

/** Whether this feed's back catalogue still needs reading. YouTube feeds only — a podcast feed's
 *  window is the publisher's to set and there's no equivalent to walk. */
export function needsLibraryWalk(feed: DownlinkFeed): boolean {
	return feed.type === 'youtube' && feed.libraryWalkVersion !== LIBRARY_WALK_VERSION;
}

/**
 * Walks the channel's uploads playlist and returns the videos the vault doesn't already track.
 *
 * Cost, stated out loud because nothing about quota here is allowed to be vague: ceil(N/50) units for
 * the uploads walk plus ceil(shorts/50) for the marking pass. A 2,000-video channel is ~40 units,
 * once, against a default daily grant of 10,000. The refresh carrying it also pays videos.list for
 * every new video (another ceil(N/50)), which it would have paid for these videos whenever they
 * arrived.
 *
 * Never throws for a walk that failed part-way: it reports `complete: false` and the notes it did
 * produce are still created, so the next refresh resumes rather than starting over.
 */
export async function walkChannelLibrary(
	feed: DownlinkFeed,
	apiKey: string,
	channel: YouTubeChannelMetadata,
	entryBySourceId: Map<string, DownlinkManifestEntry>,
	progress: ProgressNotice,
): Promise<LibraryWalkResult> {
	if (!needsLibraryWalk(feed)) return NOT_WALKED;

	const { uploadsPlaylistId } = channel;
	if (!uploadsPlaylistId) {
		// Every channel has one, so an absent value is a problem with the response rather than a fact
		// about the channel — recording it as done would strand this feed on its 15 videos forever.
		console.warn(
			`[Downlink] YouTube returned no uploads playlist for "${feed.title}", so its library can't be read.`,
		);
		return { videos: [], walked: true, complete: false };
	}

	const { videos, end } = await fetchUploadsPlaylistVideos(apiKey, uploadsPlaylistId, {
		onProgress: (found) => {
			if (found < PROGRESS_THRESHOLD) return;
			progress.update(`Downlink: reading ${feed.title} — ${found} videos found…`);
		},
	});

	if (end === 'limit') {
		// PAGE_LIMIT reached. Counted as complete deliberately: the walk is newest-first, so what's
		// missing is the oldest tail, and asking again would stop in exactly the same place. Leaving it
		// incomplete would re-walk 200 pages on every refresh, forever, and never finish.
		console.warn(
			`[Downlink] "${feed.title}" has more uploads than one walk can read; the oldest ones past ` +
				`${videos.length} videos are not tracked.`,
		);
	}

	if (end === 'missing') {
		// There is no uploads playlist, because YouTube doesn't create one for a channel that has never
		// published — verified against @down-link, whose "UU…" answers "The playlist does not exist."
		// That's a **complete** answer rather than a failure: the library is empty, and there is nothing
		// a later walk could find that this one missed. Recording it is what stops a channel with no
		// videos re-asking on every refresh for the rest of its life, three requests at a time. Its
		// first upload arrives through the Atom feed like anyone else's — the polling signal doing
		// exactly the job it's there for.
		return { videos: [], walked: true, complete: true };
	}

	// Marked even when the uploads walk itself failed part-way, which is not a contradiction of
	// fetchShortVideoIds' own all-or-nothing rule: that rule is about a partial *shorts* walk, and this
	// is a partial *uploads* walk. The videos in hand are about to become notes and this is the only
	// pass that will ever see them — a resume drops them as already-tracked, so a video left unmarked
	// here stays unmarked for good.
	//
	// Nothing walked means nothing to mark, and the shorts lookup is one request plus, where it has to
	// disambiguate itself, a second — both spent to answer a question about videos that don't exist.
	const marked = videos.length === 0 ? videos : withShorts(videos, await fetchShortVideoIds(apiKey, channel.channelId));
	// A failed page means the library hasn't been read, so the version stays unset and this comes round
	// again. The notes it did produce are still worth creating: the next walk skips them and picks up
	// only the remainder.
	return { videos: untracked(marked, entryBySourceId), walked: true, complete: end !== 'error' };
}

/**
 * The channel's newest uploads, for a refresh whose Atom feed couldn't be fetched.
 *
 * The feed is only the polling signal — see refreshFeed — and when YouTube's feed server is down the
 * uploads playlist's first page is a better one: the 50 newest uploads where the feed carries 15, for
 * one unit, through the call the walk already makes. One page of the shorts playlist marks them, and one
 * is enough: a short among the 50 newest uploads has at most 49 uploads newer than it, so at most 49
 * shorts, so it is on that page. Same degrade rules as the walk — `undefined` from the shorts lookup
 * writes no `is-short` at all.
 *
 * Only videos the vault hasn't got come back, exactly as walked videos do. A playlist row must never
 * reach `updateItemNoteFrontmatter` for a tracked short: its `video-url` is the `/shorts/` form only
 * an Atom entry knows, and the row's watch URL would overwrite it.
 *
 * Cost: 1 unit for the page and 1 for the shorts page (plus 1 for the `UULF…` probe on a channel with
 * no shorts) — about 3 extra units on a refresh that would otherwise cost 2, and only during an outage.
 */
export async function fetchRecentUploads(
	feed: DownlinkFeed,
	apiKey: string,
	channel: YouTubeChannelMetadata,
	entryBySourceId: Map<string, DownlinkManifestEntry>,
): Promise<YouTubeVideo[]> {
	const { uploadsPlaylistId } = channel;
	if (!uploadsPlaylistId) {
		console.warn(
			`[Downlink] YouTube returned no uploads playlist for "${feed.title}", so its newest videos can't be read.`,
		);
		return [];
	}

	const { videos, end } = await fetchUploadsPlaylistVideos(apiKey, uploadsPlaylistId, { maxPages: 1 });
	// A channel that has never published has no uploads playlist — an answer, and an empty one.
	if (end === 'missing') return [];
	// listPage has already reported the failure to the health tile; this is the refresh having no signal.
	if (end === 'error') {
		throw new Error(
			`YouTube's feed server is down, and the uploads playlist for "${feed.title}" couldn't be read either. ` +
				`Try again in a moment.`,
		);
	}

	const marked =
		videos.length === 0 ? videos : withShorts(videos, await fetchShortVideoIds(apiKey, channel.channelId, { maxPages: 1 }));
	return untracked(marked, entryBySourceId);
}

/**
 * The feed's own entries, plus the walked videos the vault hasn't got — keyed by videoId.
 *
 * **The Atom entry wins on overlap, whole row rather than field by field.** The only two things that
 * reach a note and that a playlist row can't supply are `video-url` (in its `/shorts/` form) and
 * `is-short`; `applyItemFrontmatter` writes none of `updatedAt`, `viewCount` or the star ratings, so
 * there is nothing a merge could gain and a stale value it could introduce. The recent window
 * therefore comes out byte-identical to what it was before any of this existed.
 *
 * Returns `feedVideos` **by identity** when there's nothing to add, which is what makes the steady
 * state after a completed walk provably unchanged: the item loop sees the same ~15 videos it always
 * did, rather than re-touching a few thousand notes on every refresh.
 */
export function mergeUploads(
	feedVideos: YouTubeVideo[],
	walked: YouTubeVideo[],
	entryBySourceId: Map<string, DownlinkManifestEntry>,
): YouTubeVideo[] {
	if (walked.length === 0) return feedVideos;

	// Seeded with the feed's own ids and added to as it goes, so it drops both a video the feed already
	// carries and a second sighting of one within the walk itself. That second case should not happen —
	// an uploads playlist lists a video once — but a duplicate here would create two notes for one video
	// and register two manifest entries against one sourceId, which nothing downstream could untangle.
	const seen = new Set(feedVideos.map((video) => video.videoId));
	const extra: YouTubeVideo[] = [];
	for (const video of walked) {
		if (seen.has(video.videoId) || entryBySourceId.has(video.videoId)) continue;
		seen.add(video.videoId);
		extra.push(video);
	}
	if (extra.length === 0) return feedVideos;

	return [...feedVideos, ...extra];
}

/**
 * Drops the videos the vault already tracks.
 *
 * Load-bearing twice. On a **resumed** walk it stops the notes the interrupted run already created from
 * going back through `updateItemNoteFrontmatter`, which rewrites a note whether or not anything
 * changed — so a resume costs no writes for work already done, and a synced vault no re-upload. And it
 * makes a **redundant** walk (a bumped LIBRARY_WALK_VERSION) nearly free: pages, and no notes.
 */
function untracked(videos: YouTubeVideo[], entryBySourceId: Map<string, DownlinkManifestEntry>): YouTubeVideo[] {
	return videos.filter((video) => !entryBySourceId.has(video.videoId));
}

/**
 * Marks which of the walked videos are Shorts.
 *
 * An **empty** set still marks: it's `fetchShortVideoIds` asserting this channel has no shorts, which
 * makes `false` the true answer for every video. Only `undefined` — nothing was learned — leaves the
 * videos alone, so they carry no `is-short` key rather than a made-up one. See YouTubeVideo.isShort.
 */
function withShorts(videos: YouTubeVideo[], shorts: Set<string> | undefined): YouTubeVideo[] {
	if (!shorts) return videos;
	return videos.map((video) => ({ ...video, isShort: shorts.has(video.videoId) }));
}
