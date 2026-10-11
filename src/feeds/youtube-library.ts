// Reads a YouTube channel's whole video library, and reads it again when the polling signal says it
// has fallen behind.
//
// The Atom feed carries a fixed window of ~15 entries, so a channel's back catalogue is unreachable
// through it at any price — which made "create local archives and libraries of already published
// content" false for every YouTube feed in the vault. The way past it is the channel's **uploads
// playlist**, whose id rides free on the channels.list call refreshFeed already makes.
//
// **The uploads playlist, never the channel's own playlists.** A channel's playlists can hold other
// creators' videos; the uploads playlist holds nothing but its own uploads. Enumerating the playlists
// instead would fill a vault with notes about channels the user never subscribed to. That stays true
// of *the library*, and this module holds to it. The one video class it puts out of reach — an upload
// by a channel this one collaborated with, which lives on the uploader's channel and so is in neither
// the uploads playlist nor the Atom feed — is reached by a narrower pass under two exact gates, in
// src/feeds/youtube-collaborator-videos.ts. It is not a catalogue built from playlists.
//
// Once per feed for the back catalogue — `libraryWalkVersion` is what stops it — and afterwards the
// Atom feed goes back to being the cheap signal for "are there new videos?". But that signal has a
// **floor**, and Obsidian doesn't run while it's closed: a vault left shut for two months, following a
// channel that publishes daily, has fifteen of those videos left in its feed and no pass that would
// ever find the rest. So the feed answers a second question now, for nothing — see `windowSlipped`,
// which is what turns a walk from a once-per-feed event into a once-per-*gap* one. See
// DownlinkFeed.libraryWalkVersion.

import { DownlinkFeed, DownlinkManifestEntry, YouTubeChannelMetadata, YouTubeVideo } from '../types';
import { fetchShortVideoIds, fetchUploadsPlaylistVideos } from './youtube-api';
import { youtubeVideoUrl } from './resolve-youtube-feed-url';
import { ProgressNotice } from '../ui/progress-notice';

/**
 * Generation of the uploads-playlist walk. Recorded per feed on `DownlinkFeed.libraryWalkVersion`;
 * any channel behind it is walked again once, on its next refresh — as is any channel whose feed
 * window has slid past what the vault has, which is `windowSlipped`'s job rather than this one's.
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
	/**
	 * Whether this was the **first** reading of this library rather than a re-walk the polling signal
	 * asked for.
	 *
	 * Read for two decisions the two kinds answer differently. The description sweep's clock: a first
	 * walk seeds every note it creates, so the sweep has nothing to learn and may start its week here,
	 * where a re-walk touches no existing note and so leaves the catalogue exactly as unswept as it
	 * was. And what the user is told: "the back catalogue" is a one-off, "caught up past the feed's
	 * window" is a gap being closed. See refreshFeed.
	 *
	 * Derived from the version gate, not from `options.force` — a feed whose library was never read
	 * *and* whose window has slid is a first walk that happens to have two reasons.
	 */
	firstWalk: boolean;
}

const NOT_WALKED: LibraryWalkResult = { videos: [], walked: false, complete: false, firstWalk: false };

/** Whether this feed's back catalogue has never been read. YouTube feeds only — a podcast feed's
 *  window is the publisher's to set and there's no equivalent to walk. */
export function needsLibraryWalk(feed: DownlinkFeed): boolean {
	return feed.type === 'youtube' && feed.libraryWalkVersion !== LIBRARY_WALK_VERSION;
}

/**
 * Whether the polling signal may have moved past videos the vault will otherwise never see.
 *
 * The Atom feed is a fixed ~15-entry window onto a channel's newest uploads, newest-first. That gives
 * it a **floor**, and the floor is the whole test: if the oldest entry in the window is already
 * tracked, then every video newer than it is inside this window too, so nothing can have published and
 * slid out of sight since the vault last looked. If the oldest entry is untracked, the window may have
 * moved past videos no pass will ever find — the item loop reaches only the window, and the library
 * walk is recorded as done.
 *
 * Free and stateless. `feedVideos` and `entryBySourceId` are both in hand before `walkChannelLibrary`
 * is called, so this is fifteen Map lookups, and nothing is persisted: the next refresh asks the same
 * question of the window it has then.
 *
 * **Considered and refused, so it isn't re-derived.** A `statistics.videoCount` delta is free too and
 * already on the channels.list response, but the statistic is approximate and inconsistent about
 * Shorts — so for some channels it would disagree with the manifest *permanently* and force a walk on
 * every refresh forever, which is the one outcome this must not have. Time since `lastRefreshedAt`
 * knows nothing about how fast the channel publishes: a month is nothing for one channel and two
 * hundred videos for another.
 *
 * **Two false positives, both cheap and both self-clearing.** It fires when exactly a window's worth
 * published and nothing was actually missed, and when the user deleted the one note at the floor by
 * hand. Both cost the walk's pages and no notes — `untracked` drops every tracked video before the
 * item loop sees it, and before the shorts lookup is even paid for — and both are gone by the next
 * refresh, because the pass that fired them tracks the entry that did it.
 */
export function windowSlipped(
	newest: YouTubeVideo[] | undefined,
	entryBySourceId: Map<string, DownlinkManifestEntry>,
): boolean {
	const oldest = oldestOf(newest ?? []);
	if (!oldest) return false;
	return !entryBySourceId.has(oldest.videoId);
}

/**
 * The oldest entry of a newest-first run, by `publishedAt`.
 *
 * Position alone would do for YouTube's own feed, but `parseYouTubeFeed` preserves document order and
 * asserts nothing about it — so one reordered response would turn a floor test into a test of an
 * arbitrary entry, and it would only fail in the safe direction by luck. Reading the dates costs
 * nothing and says what it means. They are `YYYY-MM-DDTHH:mm` and so compare as strings.
 *
 * Seeded from the **end**, because a newest-first run puts its oldest entry there: that's the answer
 * to fall back on where no entry carries a usable date at all, and it's the conservative one, since
 * `parsePubDate` passes an unparseable publisher string through untouched.
 */
function oldestOf(videos: YouTubeVideo[]): YouTubeVideo | undefined {
	let oldest = videos[videos.length - 1];
	for (const video of videos) {
		if (!video.publishedAt) continue;
		if (!oldest?.publishedAt || video.publishedAt < oldest.publishedAt) oldest = video;
	}
	return oldest;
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
	options: { force?: boolean } = {},
): Promise<LibraryWalkResult> {
	// Two clauses, because they answer two different questions. `needsLibraryWalk` answers "has this
	// library ever been read", off persisted state alone. `force` is the refresh's own reading of the
	// polling signal — "has the feed moved on past what the vault has since" — which needs the window
	// and the manifest, and so could never live in the version gate: `announceLibraryWalks` filters the
	// whole registry on that gate before any feed is refreshed, with no window in hand and no way to
	// get one without paying for a feed fetch per feed. See windowSlipped.
	const firstWalk = needsLibraryWalk(feed);
	if (!firstWalk && !options.force) return NOT_WALKED;

	const { uploadsPlaylistId } = channel;
	if (!uploadsPlaylistId) {
		// Every channel has one, so an absent value is a problem with the response rather than a fact
		// about the channel — recording it as done would strand this feed on its 15 videos forever.
		console.warn(
			`[Downlink] YouTube returned no uploads playlist for "${feed.title}", so its library can't be read.`,
		);
		return { videos: [], walked: true, complete: false, firstWalk };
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
		// published — verified against a channel with no uploads, whose "UU…" answers "The playlist does not exist."
		// That's a **complete** answer rather than a failure: the library is empty, and there is nothing
		// a later walk could find that this one missed. Recording it is what stops a channel with no
		// videos re-asking on every refresh for the rest of its life, three requests at a time. Its
		// first upload arrives through the Atom feed like anyone else's — the polling signal doing
		// exactly the job it's there for.
		return { videos: [], walked: true, complete: true, firstWalk };
	}

	// **Filtered before marked, and that ordering is load-bearing for cost.** `withShorts` marks rows
	// and `untracked` would discard the tracked ones a line later, so a re-walk of a channel that is
	// 40% shorts used to pay a full ceil(shorts/50) walk to mark videos it then threw away — 16 units
	// on a 2,000-video channel, to learn nothing. Filtering first is what makes a re-walk that finds
	// nothing new cost the uploads pages and *nothing else*, which is in turn what makes
	// `windowSlipped`'s false positives genuinely cheap rather than nearly cheap. Filter and map
	// commute here: `withShorts` preserves `videoId`, which is all `untracked`'s predicate reads.
	const fresh = untracked(videos, entryBySourceId);
	// Marked even when the uploads walk itself failed part-way, which is not a contradiction of
	// fetchShortVideoIds' own all-or-nothing rule: that rule is about a partial *shorts* walk, and this
	// is a partial *uploads* walk. The videos in hand are about to become notes and this is the only
	// pass that will ever see them — a resume drops them as already-tracked, so a video left unmarked
	// here stays unmarked for good.
	//
	// Nothing new means nothing to mark, and the shorts lookup is one request plus, where it has to
	// disambiguate itself, a second — both spent to answer a question about videos that won't become
	// notes.
	const marked = fresh.length === 0 ? fresh : withShorts(fresh, await fetchShortVideoIds(apiKey, channel.channelId));
	// A failed page means the library hasn't been read, so the version is cleared and this comes round
	// again. The notes it did produce are still worth creating: the next walk skips them and picks up
	// only the remainder.
	return { videos: marked, walked: true, complete: end !== 'error', firstWalk };
}

/** What the uploads playlist's first page stood in for, and whether it could see its own floor. */
export interface RecentUploads {
	/** Videos the vault hasn't got yet, ready for the item loop. */
	videos: YouTubeVideo[];
	/**
	 * Whether this page reaches back to something the vault already tracks.
	 *
	 * The same floor test the Atom window takes — see `windowSlipped` — one page deeper, and it matters
	 * because this page **creates the state that would hide its own overrun**: it ingests up to 50
	 * videos, so the next refresh's fifteen-entry window is entirely covered by what it just tracked
	 * and the window can never detect a hole below it. A `false` here is the only chance anything gets
	 * to notice, which is why refreshFeed clears `libraryWalkVersion` on it rather than letting the
	 * next refresh decide.
	 */
	continuous: boolean;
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
 * reach `updateItemNoteFrontmatter` for a tracked short: its `video-url` is the `/shorts/` form, and
 * a row whose shorts lookup came back empty-handed would overwrite it with the watch form.
 *
 * Cost: 1 unit for the page and 1 for the shorts page (plus 1 for the `UULF…` probe on a channel with
 * no shorts) — about 3 extra units on a refresh that would otherwise cost 2, and only during an outage.
 */
export async function fetchRecentUploads(
	feed: DownlinkFeed,
	apiKey: string,
	channel: YouTubeChannelMetadata,
	entryBySourceId: Map<string, DownlinkManifestEntry>,
): Promise<RecentUploads> {
	const { uploadsPlaylistId } = channel;
	if (!uploadsPlaylistId) {
		console.warn(
			`[Downlink] YouTube returned no uploads playlist for "${feed.title}", so its newest videos can't be read.`,
		);
		return { videos: [], continuous: true };
	}

	const { videos, end } = await fetchUploadsPlaylistVideos(apiKey, uploadsPlaylistId, { maxPages: 1 });
	// A channel that has never published has no uploads playlist — an answer, and an empty one.
	if (end === 'missing') return { videos: [], continuous: true };
	// listPage has already reported the failure to the health tile; this is the refresh having no signal.
	if (end === 'error') {
		throw new Error(
			`YouTube's feed server is down, and the uploads playlist for "${feed.title}" couldn't be read either. ` +
				`Try again in a moment.`,
		);
	}

	// Judged on the page as it arrived, before `untracked` removes the very rows the verdict is about.
	// `end === 'end'` is the page having *been* the whole playlist, so there is nothing below it to have
	// missed — without that clause a channel of under 50 uploads whose notes the user deleted would buy
	// itself a pointless full walk.
	const continuous = end === 'end' || !windowSlipped(videos, entryBySourceId);
	const fresh = untracked(videos, entryBySourceId);
	const marked =
		fresh.length === 0 ? fresh : withShorts(fresh, await fetchShortVideoIds(apiKey, channel.channelId, { maxPages: 1 }));
	return { videos: marked, continuous };
}

/**
 * The feed's own entries, plus the walked videos the vault hasn't got — keyed by videoId.
 *
 * **The Atom entry wins on overlap, whole row rather than field by field.** The two rows now agree on
 * everything that reaches a note — `withShorts` gives a walked row the same `is-short` and the same
 * `/shorts/` `video-url` an Atom entry would have carried — and `applyItemFrontmatter` writes none of
 * `updatedAt`, `viewCount` or the star ratings, which are the only fields left that just one side
 * holds. So a field-by-field merge has nothing to gain and a stale value to introduce, and the recent
 * window comes out byte-identical to what it was before any of this existed.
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
 * Load-bearing three times over. On a **resumed** walk it stops the notes the interrupted run already
 * created from going back through `updateItemNoteFrontmatter`, which rewrites a note whether or not
 * anything changed — so a resume costs no writes for work already done, and a synced vault no
 * re-upload. It makes a **re-walk** — a bumped LIBRARY_WALK_VERSION, or one `windowSlipped` asked for
 * — nearly free: pages, and no notes. And because it runs *before* the shorts lookup, a re-walk that
 * finds nothing new costs no shorts pages either.
 *
 * That last property is also why the full re-walk beats a bounded catch-up pager: redoing an
 * interrupted run is free, so the playlist itself is the cursor and there is nothing to persist. See
 * ROADMAP.md.
 */
function untracked(videos: YouTubeVideo[], entryBySourceId: Map<string, DownlinkManifestEntry>): YouTubeVideo[] {
	return videos.filter((video) => !entryBySourceId.has(video.videoId));
}

/**
 * Fills in a walked row's `is-short` and the `video-url` that depends on it.
 *
 * A playlist row carries neither: the Data API publishes no shorts field on any resource or part, and
 * no video URL at all. Both are decided here, and in that order, because a Short's canonical page is
 * `/shorts/<id>` — which is exactly what an Atom entry would have written — so a walked Short whose
 * URL said `/watch?v=` would make one property mean two things across one channel.
 *
 * An **empty** set still marks: it's `fetchShortVideoIds` asserting this channel has no shorts, which
 * makes `false` the true answer for every video. Only `undefined` — nothing was learned — leaves the
 * marking off, so those rows carry no `is-short` key rather than a made-up one, and take the watch
 * form, which resolves for either kind. See YouTubeVideo.isShort and youtubeVideoUrl.
 */
function withShorts(videos: YouTubeVideo[], shorts: Set<string> | undefined): YouTubeVideo[] {
	return videos.map((video) => {
		const isShort = shorts ? shorts.has(video.videoId) : video.isShort;
		const marked: YouTubeVideo = { ...video, videoUrl: youtubeVideoUrl(video.videoId, isShort) };
		// Assigned rather than spread, so "YouTube didn't say" leaves the key absent instead of present
		// and undefined.
		if (isShort !== undefined) marked.isShort = isShort;
		return marked;
	});
}
