// A video a *collaborating* channel uploaded, reached through the one place it is visible.
//
// YouTube's collaborators feature gives a video exactly one canonical uploader and up to five
// collaborator channels. It is published into every collaborator's subscriber feed, but it lives only
// on the uploader's channel — so it appears in no collaborator's Videos tab, in no collaborator's
// uploads playlist, and in no collaborator's Atom feed. Both of Downlink's catalogue sources are
// therefore blind to it, and completely: "In the Booth with Babish" publishes a nine-episode podcast
// of which it uploaded three, and the other six plus the channel trailer were uploaded by Eater.
// Nothing was missed by the walk. They were never there.
//
// **The videos resource names no collaborators, on any part.** Checked against the API reference: the
// word does not appear in it. So there is no asking "is this channel a collaborator on this video",
// and no route to these videos that starts from the channel. The only place the relationship surfaces
// is a playlist row's `snippet.videoOwnerChannelId` — the channel that *uploaded* the video, distinct
// from `snippet.channelId`, which is whoever added the row.
//
// **This does not weaken "the uploads playlist, never the channel's own playlists."** That rule is
// about building the *library* out of `fetchChannelPlaylists`, which would fill a vault with notes
// about channels the user never subscribed to, and it stays exactly as true — see youtube-library.ts.
// What this pass takes is the one class of video the uploads playlist *structurally cannot contain*,
// from the one kind of playlist whose publisher has said what it is. Two gates, both exact, neither a
// judgement about content:
//
//  1. **The playlist is marked as a podcast.** `status.podcastStatus` rides free on a `playlists.list`
//     call already being made, and ticking that box in Studio is the publisher asserting *these are my
//     show's episodes*. A "Videos I love" playlist is never marked one, which is the vault-filling
//     case the rule exists to refuse.
//  2. **The uploader is not this channel** — present *and* different, never merely different. The
//     field is absent on deleted and private placeholder rows, so `!== channelId` alone would read
//     "didn't say" as "somebody else" and ingest rows it cannot attribute. Restricting to foreign
//     uploaders is also what stops this pass ever duplicating, contradicting or racing the walk: a
//     video the channel uploaded itself is the walk's business, and always was.
//
// **A video two channels published gets a note under each, and that is the decision.** Nothing here
// looks across feeds. A file has one parent folder, so a single shared note would leave one of the two
// channels permanently missing a video it published; and a first-come-wins rule would make the vault
// depend on which feed happened to be added first. Downlink already gives a podcast and its YouTube
// simulcast two notes in two folders, and DownlinkManifestStore.dropDuplicateItems already defines a
// duplicate as one feed holding a source twice. Two feeds holding it once each is not that.
//
// **Cost.** `playlists.list` is the same call syncPlaylists was going to make, handed on rather than
// repeated. Enumeration is gated on the same `item-count` change detector syncPlaylists uses, and its
// result is handed on too — so a playlist is read once per refresh instead of twice, and a refresh
// where nothing moved reads none at all. The marginal steady-state cost of this feature is zero units.

import { TFile } from 'obsidian';

import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry, YouTubeChannelMetadata, YouTubeVideo } from '../types';
import { youtubeVideoUrl } from './resolve-youtube-feed-url';
import { fetchChannelPlaylists, fetchPlaylistVideos, YouTubePlaylist } from './youtube-api';

/**
 * Which generation of this pass has read a channel's podcast playlists — `DownlinkFeed.collaboratorWalkVersion`.
 *
 * **A counter of its own rather than a bump of LIBRARY_WALK_VERSION.** A collaborator's upload is in
 * none of this channel's own uploads, so bumping the library walk would re-read every channel's uploads
 * playlist in every vault to find nothing at all — and because `LibraryWalkResult.firstWalk` is derived
 * from that version gate, it would also stamp `descriptionSweepAt` on every YouTube feed, postponing the
 * weekly description sweep by a week for precisely the reason that field's own doc refuses. This costs
 * the podcast playlists' own pages and nothing else.
 *
 * Bumping it re-reads every YouTube channel's podcast playlists once. Like a re-walk it only ever
 * **adds** — every already-tracked video is dropped before the item loop sees it — so it cannot correct
 * a value on a note that already exists.
 */
export const COLLABORATOR_WALK_VERSION = 1;

/** Whether this feed has never had its podcast playlists read for videos it didn't upload. */
export function needsCollaboratorWalk(feed: DownlinkFeed): boolean {
	return feed.type === 'youtube' && feed.collaboratorWalkVersion !== COLLABORATOR_WALK_VERSION;
}

/** What one pass over a channel's podcast playlists found, and what it read on the way. */
export interface CollaboratorWalkResult {
	/**
	 * Untracked rows uploaded by some other channel, for the item loop to create notes from. Each
	 * carries `ownerChannelTitle`, which becomes the note's `uploaded-by`, and a watch-form `videoUrl`.
	 */
	videos: YouTubeVideo[];
	/** The `playlists.list` answer, handed to syncPlaylists so the call is made once per refresh. */
	playlists: YouTubePlaylist[];
	/**
	 * playlistId → every video id in it, in playlist order — **every** id, not the foreign subset, or
	 * syncPlaylists would drop each self-uploaded video's membership.
	 *
	 * A playlist appears here **only if it was read to the end**. A partial list that looked whole would
	 * put the playlist in syncVideoPlaylists' `known` without its videos in `wanted`, and every video
	 * below the lost page would have its `playlists` link deleted.
	 */
	members: Map<string, string[]>;
	/** False when `playlists.list` itself failed; nothing downstream should use the empty result. */
	walked: boolean;
	/** Whether every podcast playlist this pass meant to read was read — the version stamp's gate. */
	complete: boolean;
}

const NOT_WALKED: CollaboratorWalkResult = {
	videos: [],
	playlists: [],
	members: new Map(),
	walked: false,
	complete: false,
};

/**
 * Reads this channel's podcast playlists for videos a collaborating channel uploaded.
 *
 * `force` comes from the caller and means the same thing it means to syncPlaylists — a completed
 * library walk, or a repair — with this pass's own version gate OR'd in, so a channel that has never
 * been read here reads every podcast playlist in full whatever the counts say.
 *
 * **Nothing here throws.** A channel that hides its playlists, or an API hiccup part-way through, must
 * not fail a refresh that ingested every video correctly — the rule syncPlaylists already keeps. A pass
 * that lost a playlist reports `complete: false`, which clears the version so the next refresh retries
 * at the cost of those pages alone.
 */
export async function walkCollaboratorVideos(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	apiKey: string,
	channel: YouTubeChannelMetadata,
	entryBySourceId: Map<string, DownlinkManifestEntry>,
	options: { force?: boolean } = {},
): Promise<CollaboratorWalkResult> {
	const force = options.force === true || needsCollaboratorWalk(feed);

	let playlists: YouTubePlaylist[];
	try {
		playlists = await fetchChannelPlaylists(apiKey, channel.channelId);
	} catch (error) {
		console.error(`Downlink: couldn't read playlists for "${feed.title}"`, error);
		return NOT_WALKED;
	}

	const result: CollaboratorWalkResult = { videos: [], playlists, members: new Map(), walked: true, complete: true };
	const podcasts = playlists.filter((playlist) => playlist.isPodcast === true);
	if (podcasts.length === 0) return result;

	const counts = trackedItemCounts(plugin, feed);
	const seen = new Set<string>();

	for (const playlist of podcasts) {
		// The playlist's own count, exactly as syncPlaylists reads it — an equal count isn't proof
		// nothing moved (one added and one removed cancels out), but it is the only signal the API offers
		// short of paying ceil(N/50) per playlist per refresh, forever. A playlist with no note yet has no
		// count, so a podcast playlist the channel created since last time always reads.
		if (!force && counts.get(playlist.playlistId) === playlist.itemCount) continue;

		let read;
		try {
			read = await fetchPlaylistVideos(apiKey, playlist.playlistId);
		} catch (error) {
			// Already reported to the health tile by listPage. Recorded here only so the version isn't
			// stamped over a playlist that went unread.
			console.error(`Downlink: couldn't read podcast playlist "${playlist.title}"`, error);
			result.complete = false;
			continue;
		}

		if (read.end === 'end') result.members.set(playlist.playlistId, read.videos.map((video) => video.videoId));
		else console.warn(`Downlink: podcast playlist "${playlist.title}" stopped at the page ceiling`);

		for (const video of read.videos) {
			if (!video.ownerChannelId || video.ownerChannelId === channel.channelId) continue;
			if (entryBySourceId.has(video.videoId) || seen.has(video.videoId)) continue;
			seen.add(video.videoId);

			// The watch form, and no `isShort` at all. This channel's `UUSH…` cannot contain another
			// channel's uploads, so an empty shorts set — which legitimately means "this channel has no
			// shorts" — would manufacture `is-short: false` out of a lookup that was never about this
			// video. Marking these properly would mean a shorts walk per uploader; refused. Undefined is
			// the documented "didn't find out", and files the note at the channel root.
			result.videos.push({ ...video, videoUrl: youtubeVideoUrl(video.videoId) });
		}
	}

	return result;
}

/**
 * Each tracked playlist's `item-count` as its note currently records it, keyed by playlist id.
 *
 * Off the metadata cache, which Obsidian already holds in memory — no disk reads — because this runs
 * before the item loop and must cost nothing on a refresh where no playlist has moved.
 */
function trackedItemCounts(plugin: DownlinkPlugin, feed: DownlinkFeed): Map<string, unknown> {
	const counts = new Map<string, unknown>();
	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'youtube-playlist') continue;
		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;
		counts.set(entry.sourceId, plugin.app.metadataCache.getFileCache(file)?.frontmatter?.['item-count']);
	}
	return counts;
}
