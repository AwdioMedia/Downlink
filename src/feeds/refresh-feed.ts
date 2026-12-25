// Fetches a feed, diffs it against the manifest to find new items, and creates a note per
// new item. Frontmatter is written directly (no Templates core-plugin dependency — see
// CLAUDE.md's Dependencies section for why).

import { Notice, TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { assignDownlinkId } from '../manifest';
import {
	DownlinkFeed,
	DownlinkManifestEntry,
	PodcastChapter,
	PodcastEpisode,
	PodcastFeedMetadata,
	PodcastTranscript,
	YouTubeChannelMetadata,
	YouTubeVideo,
} from '../types';
import { FeedFetchError, fetchFeedXml } from './fetch-feed';
import { identifyAnalyticsPrefixes, identifyPodcastHost, newestEnclosureUrl } from './podcast-host';
import { parsePodcastFeed } from './podcast-rss-parser';
import { parseYouTubeFeed } from './youtube-feed-parser';
import { channelIdFromFeedUrl, youtubeChannelRecord } from './resolve-youtube-feed-url';
import {
	fetchChannelPlaylists,
	fetchPlaylistVideoIds,
	fetchVideoCategories,
	fetchYouTubeChannelMetadata,
	fetchYouTubeVideoDetails,
	requireYouTubeApiKey,
} from './youtube-api';
import { writeDuration } from '../utils/duration';
import { publicationWriteOptions } from '../utils/file-times';
import { stampModifiedTime } from './note-dates';
import {
	DESCRIPTION_HEADING,
	descriptionBody,
	descriptionSection,
	entryHeading,
	headedSection,
	joinSections,
	legacyDescriptionBody,
	legacyYouTubeDescriptionBody,
	syncDescription,
	syncShowDescription,
	trackDescriptionDrift,
	youtubeDescriptionBody,
} from './description-sync';
import { chaptersSection, ensureChaptersCssClass, fetchChapters } from './chapters';
import { seedChapterHashes, syncChapters } from './chapter-sync';
import { embedsTranscripts, seedTranscriptHashes, syncTranscript } from './transcript-sync';
import { TranscriptFetched, fetchTranscript, selectTranscript, transcriptSection } from './transcripts';
import { embedsSourceXml, seedXmlHashes, syncXml, XML_HEADING, xmlSection } from './xml-section';
import { episodeSubfolder, subfolderStructureFor, vaultSubfolderDefault, videoSubfolder } from './subfolders';
import { flattenHtmlToText } from '../utils/html-text';
import {
	channelNoteLink,
	ensureAlias,
	ensureFolderNoteCssClass,
	FOLDER_NOTE_BASENAME,
	getFolderNote,
	removeFolderNoteCssClass,
} from './folder-note';
import { feedNetworkPath, networkName, syncPodcastNetworkNote } from './podcast-network';
import { aliasedWikilink, wikilinkTo } from '../utils/wikilinks';
import { PlaylistNoteName, namesPlaylist, playlistNoteNames, takesQualifier } from './playlist-note-name';
import { ensureFolder, sanitizeFileName, uniqueNotePath } from '../utils/vault-paths';
import {
	LIBRARY_WALK_VERSION,
	LibraryWalkResult,
	fetchRecentUploads,
	mergeUploads,
	walkChannelLibrary,
	windowSlipped,
} from './youtube-library';
import {
	COLLABORATOR_WALK_VERSION,
	CollaboratorWalkResult,
	walkCollaboratorVideos,
} from './youtube-collaborator-videos';
import { syncShorts } from './youtube-shorts';
import { descriptionSweepDue, sweepYouTubeDescriptions } from './youtube-description-sweep';
import { CaptionSyncSummary, captionsSentence, syncYouTubeCaptions } from './caption-sync';
import {
	DOWNLOAD_PASS_BUDGET_MS,
	DOWNLOADS_PER_REFRESH,
	MediaDownloadSummary,
	downloadedPhrase,
	downloadsArtwork,
	downloadsEpisodes,
	downloadsSentence,
	requestDownloads,
	syncMediaDownloads,
} from './media-downloads';
import { syncHlsDurations } from './hls-duration';
import { restoreLinkFolders } from './link-folders';
import { recoverFeedNote, recoverHubNote, recoverItemNotes } from './recover-notes';
import {
	BASE_SECTION_VERSION,
	baseSection,
	ensureBaseCssClass,
	seedBaseSection,
	syncBaseSection,
} from './folder-note-base';
import { syncEpisodeLinks } from './episode-video-link';
import { ProgressNotice } from '../ui/progress-notice';
import { PlaylistMembership, syncVideoPlaylists, videosListEntries } from './playlist-videos';
import {
	PlaylistLinkState,
	PodcastLinkChoices,
	applyLinkedPlaylists,
	applyPodcastLink,
	linkedPlaylistPaths,
	playlistCacheReady,
	playlistLinkStates,
	syncLinkedPlaylistsOnShows,
} from './podcast-playlist-link';

/**
 * How many newly created notes between manifest checkpoints while saves are suspended.
 *
 * Bounds what a crash mid-pass costs: a note created but never recorded is picked back up by the next
 * refresh, but without what its record held. See src/feeds/recover-notes.ts.
 */
const MANIFEST_CHECKPOINT = 250;

/** Items in one pass before progress is worth reporting — more than a feed's own window could hold. */
const PROGRESS_MIN_ITEMS = 50;

/** How often to redraw progress. Often enough to look live, rarely enough not to thrash the DOM. */
const PROGRESS_EVERY = 25;

export interface RefreshFeedOptions {
	/**
	 * Podcast links for this channel's podcast playlists, chosen before the feed's notes existed.
	 *
	 * Only the add-feed flow passes this: it asks while the playlists are known but the notes aren't
	 * written yet, so the choice has to travel to the pass that writes them. Every other caller passes
	 * nothing, which is what keeps the key something a refresh never touches on its own.
	 */
	podcastLinks?: PodcastLinkChoices;
	/**
	 * Read this channel's uploads playlist again, whatever `libraryWalkVersion` says.
	 *
	 * The feed settings modal's "Re-read" button, for the holes `windowSlipped` structurally cannot see:
	 * an outage page that itself overran, notes lost to a sync conflict, a video that was private for
	 * the whole of a walk. An option rather than a field on DownlinkFeed because it is a choice made in
	 * a dialog that has to reach the pass acting on it — nothing is persisted, so nothing can be left
	 * switched on. (rebuildPlaylistMembership is the wrong precedent: that flag has to survive into a
	 * *later* refresh, where this is the click that starts one.)
	 */
	rereadLibrary?: boolean;
}

/**
 * Feeds with a refresh running right now, by feedId.
 *
 * refreshFeed is reachable from five places — addFeed, the scheduler, a feed row's refresh button, the feed
 * settings modal and the folder menu — and the scheduler's own guard only stops two whole-registry *passes*.
 * Two refreshes of one *feed* used to be merely tolerated (see DownlinkManifestStore's depth counter), which
 * was fine while a refresh took seconds. A library walk takes minutes, and a scheduler tick landing inside an
 * add-time walk started a second refresh whose snapshot of tracked ids was taken part-way through the first's
 * item loop — so it created a twin of every note the first pass made after that point, 549 of them on the
 * first channel it happened to. One refresh per feed at a time, enforced here rather than at any call site,
 * so no new door can bypass it.
 */
const inFlight = new Set<string>();

export function isFeedRefreshing(feedId: string): boolean {
	return inFlight.has(feedId);
}

/** Thrown to abandon a refresh whose plugin has been turned off, or reloaded, under it. */
class PluginUnloadedError extends Error {}

/**
 * Asked before each note is made. Unloading doesn't stop a loop that is already running, and `inFlight`
 * is one instance's own, so a plugin turned off and on again part-way through a channel's library had
 * two of them making the rest of it: a twin of every video left. The one that takes over finds the notes
 * this one made (see src/feeds/recover-notes.ts) and carries on from there.
 */
function assertLoaded(plugin: DownlinkPlugin): void {
	if (plugin.unloaded) throw new PluginUnloadedError('Downlink was turned off during this refresh.');
}

export async function refreshFeed(
	plugin: DownlinkPlugin,
	feedId: string,
	options: RefreshFeedOptions = {},
): Promise<void> {
	const feed = plugin.feedRegistry.get(feedId);
	if (!feed || plugin.unloaded) return;
	// Only ever reached by a direct gesture — the scheduler skips in-flight feeds before calling — so a
	// Notice is the right answer: the user pressed something and should hear why nothing happened.
	if (inFlight.has(feedId)) {
		new Notice(`Downlink: "${feed.title}" is already refreshing.`);
		return;
	}
	inFlight.add(feedId);

	// A feed that has never completed a refresh is about to ingest its catalogue, not new episodes:
	// what the download pass is told to want below turns on this. `lastRefreshedAt` is written only
	// once a refresh completes, so a first refresh that failed part-way still counts as first.
	const firstIngestion = !feed.lastRefreshedAt;

	// Draws nothing unless something asks it to, so an ordinary refresh is as silent as it ever was.
	const progress = new ProgressNotice();
	try {
		// A feed whose channel note is gone is one the delete guard has asked about and not been
		// answered on, or one that predates the guard. Refreshing it anyway would rebuild its folder
		// without the note — and a folder later restored from trash would collide with that. So it
		// refuses, as the feed's own error, which is what the stop-monitoring prompt already says will
		// happen; "Repair note tracking" finds exactly these feeds. Unless the note is there after all,
		// under an id another computer gave it: see recoverFeedNote.
		if (!getFolderNote(plugin, feed) && !(await recoverFeedNote(plugin, feed))) {
			throw new Error('Channel note is missing — restore it, or stop monitoring this feed.');
		}

		// A podcast's feed is its only source. A channel's is only the polling signal, and when YouTube's
		// feed server answers an error — verified doing so for every channel at once, for minutes — the
		// Data API has a better one on hand: see fetchRecentUploads. Only a server *answer* falls through
		// (no response at all is the user's own network, and the API is on the same one), and only for a
		// URL carrying a channel id, which is everything resolveYouTubeFeedUrl produces.
		let source: { xml: string } | { outage: FeedFetchError; channelId: string };
		try {
			source = { xml: await fetchFeedXml(feed.feedUrl) };
		} catch (error) {
			const channelId =
				feed.type === 'youtube' && error instanceof FeedFetchError && error.status !== undefined
					? channelIdFromFeedUrl(feed.feedUrl)
					: undefined;
			if (!channelId || !(error instanceof FeedFetchError)) throw error;
			console.warn(`[Downlink] ${error.message} Reading "${feed.title}" through the Data API instead.`);
			source = { outage: error, channelId };
		}

		const trackedEntries = plugin.manifestStore
			.getByFeedUrl(feed.feedUrl)
			.filter((entry) => entry.contentType === 'podcast-episode' || entry.contentType === 'youtube-video');

		// A tracked item whose note is no longer at its path is first looked for by its `downlink-id`
		// — a sync client moving a note while Obsidian is open fires delete + create, never rename, so
		// without this the note came back as a twin on the very next refresh. One found elsewhere is
		// re-pointed; one whose path now holds a note that isn't it is dropped and the note left alone
		// (see DownlinkManifestStore.fileOf). What's left is a note that was deleted (by the user, or
		// lost some other way): its stale entry is dropped so the diff below re-creates it as if it
		// were new, as long as it's still present in the live feed. This makes "refresh" restore
		// manually deleted episode/video notes; there's currently no way to permanently drop a single
		// item short of the feed itself removing it upstream.
		const { missing } = await plugin.manifestStore.reconcile(trackedEntries);
		for (const downlinkId of missing) {
			await plugin.manifestStore.unregister(downlinkId);
		}

		// The same question from the other side: notes Downlink made that are in the vault and not on
		// record, after a reinstall, a lost data file, or another computer's arriving by sync. Before the
		// map below, because everything past it takes "not in the map" to mean "not in the vault". See
		// src/feeds/recover-notes.ts.
		let recoveredCount = (await recoverItemNotes(plugin, feed)).length;

		// Read back from the store: reconcile dropped records of its own, and the pass above added some.
		const entryBySourceId = new Map(
			plugin.manifestStore
				.getByFeedUrl(feed.feedUrl)
				.filter((entry) => entry.contentType === 'podcast-episode' || entry.contentType === 'youtube-video')
				.map((entry) => [entry.sourceId, entry]),
		);

		const isEpisode = feed.type === 'podcast';
		const sourceIdOf = (item: PodcastEpisode | YouTubeVideo) =>
			isEpisode ? (item as PodcastEpisode).guid : (item as YouTubeVideo).videoId;
		let items: (PodcastEpisode | YouTubeVideo)[];
		/** Set by the YouTube branch, run after the item loop — see the assignment for why. */
		let playlistSync: (() => Promise<void>) | undefined;
		/**
		 * Set by the YouTube branch, run after the item loop and before the shorts sweep — see
		 * src/feeds/youtube-description-sweep.ts for why that slot and no other.
		 */
		let descriptionSweep: (() => Promise<void>) | undefined;
		let captionSync: (() => Promise<CaptionSyncSummary | undefined>) | undefined;
		/** What the YouTube branch's uploads-playlist walk did, if anything. Podcast feeds never walk. */
		let library: LibraryWalkResult = { videos: [], walked: false, complete: false, firstWalk: false };
		/**
		 * What this channel's podcast playlists hold that it did not upload, and the playlist reads that
		 * found it — see src/feeds/youtube-collaborator-videos.ts.
		 */
		let collaborators: CollaboratorWalkResult = {
			videos: [],
			playlists: [],
			members: new Map(),
			walked: false,
			complete: false,
		};
		/**
		 * Set when the uploads page that stood in for the feed during an outage may itself have slid past
		 * videos. Read at the stamps below, because there is no window for the *next* refresh to notice it
		 * on — that page has just tracked everything a window would have shown. See RecentUploads.
		 */
		let recentUploadsSlipped = false;
		/**
		 * The show's own <language>, hoisted out of the branch below because the item loop needs it.
		 *
		 * It is what selectTranscript ranks a repeatable <podcast:transcript> against — the spec says an
		 * absent `language` attribute means the channel's, so this is the only thing that can tell a
		 * bilingual show's two transcripts apart. Undefined degrades the rule cleanly to format-then-order.
		 */
		let channelLanguage: string | undefined;
		if (feed.type === 'podcast') {
			// Never taken — the catch above rethrows for a podcast — so this is the narrowing, not a branch.
			if ('outage' in source) throw source.outage;
			const parsed = parsePodcastFeed(source.xml);
			items = parsed.episodes;
			channelLanguage = parsed.podcast.language;
			// Keeps the dashboard on the show's current name — see the YouTube branch below. Set before
			// the two writes underneath, both of which label links with it.
			feed.title = parsed.podcast.title;
			// Before the show note, which links to whatever this returns.
			const networkNote = await syncPodcastNetworkNote(plugin, feedNetworkPath(feed), feed);
			await updateChannelNote(
				plugin,
				feed,
				parsed.podcast,
				networkNote,
				countEpisodes(parsed.episodes),
				newestEnclosureUrl(parsed.episodes),
			);
		} else {
			// Four sources, and each answers something the others can't. The Atom feed is the cheap
			// **polling signal** — it's what answers "are there new videos?" for nothing, and it carries
			// the entries for the ~15 it holds. The Data API is the **metadata source**: everything
			// written to the channel note comes from channels.list, which is why a key is mandatory. The
			// channel's uploads playlist is the **library** — walked once per feed, because a fixed
			// 15-entry window puts a channel's back catalogue out of reach at any price. And a playlist
			// the channel has **marked as a podcast** is the only place a video it published but did not
			// upload is visible at all: a collaborator's upload lives on the uploader's channel, so it is
			// in none of the three above. See src/feeds/youtube-library.ts,
			// src/feeds/youtube-collaborator-videos.ts and src/feeds/youtube-api.ts.
			const apiKey = requireYouTubeApiKey(plugin.app, plugin.settings.youtubeApiKeySecretId);
			// With the feed in hand, the channel record and the window come out of it. Without it, the record
			// is built from the id the feed URL carries and the window is read from the uploads playlist
			// further down — after channels.list, which is what supplies that playlist's id.
			let base: YouTubeChannelMetadata;
			let feedVideos: YouTubeVideo[] | undefined;
			if ('xml' in source) {
				({ channel: base, videos: feedVideos } = parseYouTubeFeed(source.xml));
			} else {
				base = youtubeChannelRecord(source.channelId, feed.feedUrl, feed.title);
			}
			// The channel first, ahead of the videos: the uploads playlist id rides on this call, a
			// channel note carrying current counts is worth having on screen before a pass that can run
			// for minutes, and a channel that can't be found now fails before any video detail is paid for.
			const channel = await fetchYouTubeChannelMetadata(apiKey, base);
			await updateYouTubeChannelNote(plugin, feed, channel);
			// Downlink's own bookkeeping, not the user's content, so it tracks the rename: the
			// dashboard, notices and activity log should say what the channel is called now. The
			// channel note's filename and its folder are deliberately left alone — those are the
			// user's to organize, and renaming files under them isn't Downlink's call.
			feed.title = channel.title;
			// The Atom window is the polling signal, and it has a floor. A tracked entry at the bottom of it
			// proves nothing published and slid out of sight since the vault last looked; an untracked one is
			// the only free warning that two hundred videos may have published between two vault opens, with
			// fifteen of them left in the feed to show for it. See windowSlipped.
			library = await walkChannelLibrary(feed, apiKey, channel, entryBySourceId, progress, {
				force: options.rereadLibrary === true || windowSlipped(feedVideos, entryBySourceId),
			});
			// The stand-in polling signal, now that the channel call has supplied the uploads playlist id. A
			// walk that just finished read this page along with every other, so nothing is spent there.
			if (feedVideos === undefined) {
				if (library.walked && library.complete) {
					feedVideos = [];
				} else {
					const recent = await fetchRecentUploads(feed, apiKey, channel, entryBySourceId);
					feedVideos = recent.videos;
					recentUploadsSlipped = !recent.continuous;
				}
			}
			// The fourth source. **After** the outage branch above, not before it: fetchRecentUploads
			// throws and fails the whole refresh, so running first would spend quota on a pass that is
			// about to abort — and by here feedVideos is settled, so the merge is one shape. It reads the
			// podcast playlists syncPlaylists was going to read anyway and hands them on below, so a
			// playlist is read once per refresh rather than twice.
			collaborators = await walkCollaboratorVideos(plugin, feed, apiKey, channel, entryBySourceId, {
				force: options.rereadLibrary === true,
			});
			// withVideoDetails after the merge, so the back catalogue gets its durations, categories and
			// descriptions in the same batched videos.list pass the window's new videos get. mergeUploads
			// twice rather than one concatenation: it owns both the dedupe and the already-tracked drop,
			// and returns its input by identity when there is nothing to add — which is what keeps a
			// steady-state refresh provably unchanged by any of this.
			items = await withVideoDetails(
				plugin,
				apiKey,
				mergeUploads(
					mergeUploads(feedVideos, library.videos, entryBySourceId),
					collaborators.videos,
					entryBySourceId,
				),
				entryBySourceId,
			);
			// Deferred until after the item loop below, so newly created video notes exist to be
			// linked — see the playlistSync call after it. The walk is what forces membership: see
			// syncPlaylists.
			playlistSync = () =>
				syncPlaylists(plugin, feed, channel.channelId, apiKey, {
					// A completed walk, or a repair that trashed a twin the playlist notes were linking to — see
					// DownlinkFeed.rebuildPlaylistMembership.
					forceMembership: (library.walked && library.complete) || feed.rebuildPlaylistMembership === true,
					podcastLinks: options.podcastLinks,
					prefetched: collaborators,
				});
			// The rest of the library, once a week — the loop below reaches only the window. Not in the
			// refresh that just completed the walk: every note is then either in that window or freshly
			// created with its hashes seeded, so a sweep would spend ceil(N/50) units to learn nothing. The
			// stamp for that case is set beside libraryWalkVersion below.
			if (descriptionSweepDue(feed) && !(library.walked && library.complete)) {
				const seen = new Set(items.map((item) => (item as YouTubeVideo).videoId));
				descriptionSweep = () => sweepYouTubeDescriptions(plugin, feed, apiKey, entryBySourceId, seen, progress);
			}
			// Captions, for a channel that has asked for them — see caption-sync.ts. Deferred past the item
			// loop like the sweep, so the newest videos it is about to create are candidates.
			if (feed.ingestCaptions === true) {
				const videos = items as YouTubeVideo[];
				captionSync = () => syncYouTubeCaptions(plugin, feed, { items: videos, progress });
			}
		}

		// Every item gets its frontmatter re-synced on every refresh (a corrected <link>, an
		// updated itunes:explicit flag, etc. stay current) — but only newly-seen items get a note
		// body written. An existing note's body is never touched again after creation; see
		// CLAUDE.md's Note Content Safety section for why.
		let newItemCount = 0;
		// A source this pass has already handled. `entryBySourceId` is built once, above, and
		// createItemNote never adds to it — so a feed listing one `<guid>` twice (sloppy hosts re-list
		// an episode) found the second copy untracked and made it a `Title 2.md` twin, which "Repair
		// note tracking" trashed and the next refresh made again. First copy wins, as in every other
		// dedupe pass; here rather than in the parser so it also covers a video reaching this loop
		// twice from any source mergeUploads didn't see.
		const processed = new Set<string>();
		let repeated = 0;
		// One that arrived while the feed was being read is left for the next refresh to sync, since a row
		// meant for a new note isn't always fit to write onto an existing one — see fetchRecentUploads.
		const arrived = new Set((await recoverArrivals(plugin, feed, items.map(sourceIdOf))).map((entry) => entry.sourceId));
		recoveredCount += arrived.size;
		/** The notes this refresh created, by id — what the download pass is told to want. */
		const createdIds: string[] = [];
		// Every note created here costs two full data.json writes on its own — one registering it, one
		// seeding its hashes — and each serializes the whole manifest alongside everything else in that
		// file. That's quadratic in the notes being created, which a 15-item window hides and a back
		// catalogue does not. Suspending collapses the pass into one write, with checkpoints so a crash
		// can't cost more than a bounded number of notes' tracking. See DownlinkManifestStore.
		plugin.manifestStore.suspendSaves();
		try {
			for (const item of items) {
				assertLoaded(plugin);
				const sourceId = sourceIdOf(item);
				if (arrived.has(sourceId)) continue;
				if (processed.has(sourceId)) {
					if (repeated++ === 0) {
						console.warn(`[Downlink] "${feed.title}" lists ${sourceId} more than once; keeping the first.`);
					}
					continue;
				}
				processed.add(sourceId);
				const existingEntry = entryBySourceId.get(sourceId);
				if (existingEntry) {
					await updateItemNoteFrontmatter(plugin, feed, existingEntry, item, isEpisode, channelLanguage);
				} else {
					createdIds.push(await createItemNote(plugin, feed, item, channelLanguage));
					newItemCount++;
					if (newItemCount % MANIFEST_CHECKPOINT === 0) await plugin.manifestStore.checkpoint();
				}
				// Only where there's more to report than an ordinary refresh would have: a feed inside its
				// own window finishes in seconds and needs no progress at all.
				if (items.length > PROGRESS_MIN_ITEMS && newItemCount > 0 && newItemCount % PROGRESS_EVERY === 0) {
					progress.update(`Downlink: adding ${feed.title} — ${newItemCount} of ${items.length} items…`);
				}
			}
		} finally {
			// One write for everything the loop recorded — the notes it registered, and every
			// description-drift change it made to an existing entry's manifest record. In a `finally` so a
			// throw mid-loop still persists what was created, rather than leaving those notes untracked.
			await plugin.manifestStore.resumeSaves();
		}

		// The notes just created are the only ones a download switch reaches — stamped as wanted here,
		// fetched by the pass at the end of this refresh. Never on a show's first ingestion: those notes
		// are its catalogue, which is the back-catalogue button's to fetch, with a count and an estimate
		// in front of it. See src/feeds/media-downloads.ts.
		if (isEpisode && !firstIngestion && createdIds.length > 0) await requestDownloads(plugin, feed, createdIds);

		// The HLS video's own length, off its playlist: a few episodes per refresh, newest first, each
		// asked once — so this refresh's new episodes are measured now, and a back catalogue fills in over
		// the refreshes that follow. Frontmatter only. Its own catch, so a host that won't answer can't
		// report a refresh that ingested every episode as failed. See src/feeds/hls-duration.ts.
		if (isEpisode) {
			try {
				await syncHlsDurations(plugin, feed);
			} catch (error) {
				console.error('[Downlink] Failed to measure HLS video lengths:', error);
			}
		}

		// Before syncShorts and the playlist sync: syncEpisodeLinks writes frontmatter onto video notes,
		// and an Accept-mode replace after that would slice at stale offsets. Its own catch, so a refused
		// quota can't report a refresh that ingested every video as failed; the stamp is set only on
		// success, so the next tick tries again.
		if (descriptionSweep) {
			try {
				await descriptionSweep();
			} catch (error) {
				console.error('[Downlink] Failed to check the back catalogue for description changes:', error);
			}
		}

		// Captions append a section and never replace one, so nothing here slices at a cache offset; it
		// still runs before syncShorts, which renames the very notes it would be writing into. Its own
		// catch, so a refused quota or an expired connection can't report a refresh that ingested every
		// video as failed — the summary carries the reason into the Notice instead.
		let captions: CaptionSyncSummary | undefined;
		if (captionSync) {
			try {
				captions = await captionSync();
			} catch (error) {
				console.error('[Downlink] Failed to ingest captions:', error);
			}
		}

		// After the loop, so this cycle's episodes exist and are tracked: a playlist linked to this show
		// may hold the video version of one of them — see src/feeds/episode-video-link.ts. Its own
		// catch, so a failure to link can't report a refresh that ingested every episode as failed.
		if (isEpisode) {
			try {
				await syncEpisodeLinks(plugin, feed, { states: playlistLinkStates(plugin) });
			} catch (error) {
				console.error('[Downlink] Failed to link videos to episodes:', error);
			}
		}

		// After the loop, and before the playlist sync: a playlist note writes a `videos` list of
		// wikilinks to video notes, so a short filed after that would make `renameFile` rewrite the note
		// it had just finished writing. New shorts were already created in the right folder by
		// createItemNote — this is what reaches the ones a vault already had.
		if (!isEpisode) await syncShorts(plugin, feed);

		// After the loop: playlist notes link to video notes, and the ones created this cycle only
		// exist as of now.
		if (playlistSync) await playlistSync();

		// After everything that replaces a section or moves a note: this lengthens frontmatter, which would
		// put the offsets those slice at out, and a move is what shortens the links it looks for. Its own
		// catch, so a note that won't open can't report a refresh that ingested everything as failed.
		try {
			await restoreLinkFolders(plugin, plugin.manifestStore.getByFeedUrl(feed.feedUrl));
		} catch (error) {
			console.error('[Downlink] Failed to put the folders back into links:', error);
		}

		// Last, because it is the slow one: a bounded batch of episode files and artwork for a show that
		// has asked for them, writing frontmatter only. Its own catch, so a host that won't answer can't
		// report a refresh that ingested every episode as failed — the summary carries the reason into
		// the Notice instead. Nothing here for YouTube; see src/feeds/media-downloads.ts.
		let downloads: MediaDownloadSummary | undefined;
		if (isEpisode) {
			try {
				downloads = await syncMediaDownloads(plugin, feed, {
					progress,
					cap: DOWNLOADS_PER_REFRESH,
					budgetMs: DOWNLOAD_PASS_BUDGET_MS,
				});
			} catch (error) {
				console.error('[Downlink] Failed to download media:', error);
			}
		}

		feed.lastRefreshedAt = new Date().toISOString();
		feed.lastRefreshError = undefined;
		// Only a walk that reached the end of the playlist counts as having read the library. After the
		// loop, so a loop that threw never records a library it didn't finish ingesting. Persisted by
		// the update below rather than by a write of its own.
		if (library.walked && library.complete) {
			feed.libraryWalkVersion = LIBRARY_WALK_VERSION;
			// A **first** walk seeds every note it creates, and the loop has just measured every note in
			// the window, so the weekly description sweep has nothing to learn and its clock honestly
			// starts here. A **re-walk** is the opposite case wearing the same shape: `untracked` drops
			// every tracked video before the item loop, so it touched no existing note and the catalogue is
			// exactly as unswept as it was a moment ago. Stamping would postpone the sweep by a week for
			// nothing — and for a channel that overruns its window every cycle, forever. The sweep is
			// skipped in *this* refresh either way (pairing two ceil(N/50) passes is ~80 units on a
			// 2,000-video channel); a re-walk simply defers it to the next refresh, which won't be forced.
			// See youtube-description-sweep.ts.
			if (library.firstWalk) feed.descriptionSweepAt = new Date().toISOString();
		} else if (library.walked || recentUploadsSlipped) {
			// A run cut short by an exhausted quota hasn't read the library, and this is what makes the
			// next refresh resume — nearly free, since every note it already created is dropped before the
			// item loop sees it. It has to **clear** rather than merely not set, because a forced walk's
			// version is already recorded: leaving it standing would abandon that resume and leave the tail
			// below the last good page unreachable by anything, while looking closed. The outage path joins
			// it here from the other end — its page of 50 can slide past videos exactly as the window can,
			// and the 50 it just ingested will cover the window's floor next time, so there would be no
			// window left to detect it on. A no-op where the field was never set.
			delete feed.libraryWalkVersion;
		}
		// The collaborator pass keeps a version of its own, for the reason COLLABORATOR_WALK_VERSION
		// gives. Recorded only for a pass that read every podcast playlist it meant to, and cleared
		// otherwise so the next refresh retries at the cost of those pages alone — a no-op where it was
		// never set. Nothing here touches descriptionSweepAt: this pass creates notes with their hashes
		// seeded, exactly as the item loop does for any other new video.
		if (collaborators.walked && collaborators.complete) feed.collaboratorWalkVersion = COLLABORATOR_WALK_VERSION;
		else if (collaborators.walked) delete feed.collaboratorWalkVersion;
		await plugin.feedRegistry.update(feed);

		if (newItemCount > 0) {
			await plugin.activityLog.record({
				feedId: feed.feedId,
				feedTitle: feed.title,
				type: 'items-added',
				// The back catalogue arrives once, and saying so is what distinguishes a one-off of two
				// thousand notes from a feed that has suddenly gone haywire. A re-walk earns its own wording
				// for the same reason and a different cause: a hundred notes landing on a channel the user
				// has followed for a year is the same surprise.
				message: !library.walked
					? `Added ${newItemCount} new item${newItemCount === 1 ? '' : 's'}`
					: library.firstWalk
						? `Ingested the back catalogue — added ${newItemCount} new item${newItemCount === 1 ? '' : 's'}`
						: `Caught up past the feed's window — added ${newItemCount} new item${newItemCount === 1 ? '' : 's'}`,
			});
		}
		if (captions && captions.ingested > 0) {
			await plugin.activityLog.record({
				feedId: feed.feedId,
				feedTitle: feed.title,
				type: 'captions-added',
				message: `Added transcripts from YouTube captions to ${captions.ingested} video${captions.ingested === 1 ? '' : 's'}`,
			});
		}
		if (downloads && downloads.episodes + downloads.images > 0) {
			await plugin.activityLog.record({
				feedId: feed.feedId,
				feedTitle: feed.title,
				type: 'media-downloaded',
				message: `Downloaded ${downloadedPhrase(downloads)}`,
			});
		}

		// The window had moved past videos the vault hadn't got, so the library was read again rather than
		// those videos being lost — which has to be said, because a hundred notes arriving on a channel
		// the user has followed for a year otherwise reads as the plugin having gone haywire. Cause before
		// consequence, and deliberately **not** "while the vault was closed": the cause is the window
		// sliding, which also happens to a channel that publishes thirty videos inside one refresh
		// interval with Obsidian open the whole time.
		const caughtUp =
			library.walked && !library.firstWalk
				? ' More had published than its feed still lists, so its library was read again.'
				: '';
		// An interrupted walk says so, rather than reading as a channel that only had 15 videos.
		const incomplete = library.walked && !library.complete ? ' Some of its library is still to come.' : '';
		// Said out loud, because it spent about three units the refresh wouldn't otherwise have.
		const viaApi =
			'outage' in source
				? ` YouTube's feed server answered HTTP ${source.outage.status}, so the channel was read through the Data API instead.`
				: '';
		// A show's first ingestion is its catalogue and the catalogue is the button's — said here, or a
		// switch that is on and a refresh that downloaded nothing reads as the switch not working.
		const catalogueWaits =
			isEpisode &&
			firstIngestion &&
			newItemCount > 0 &&
			(downloadsEpisodes(feed, plugin.settings.downloadEpisodes) || downloadsArtwork(feed, plugin.settings.downloadArtwork))
				? " Downloads: this show's episodes wait for the Download button in its settings."
				: '';
		const pickedUp =
			recoveredCount > 0 ? ` Picked up ${recoveredCount} note${recoveredCount === 1 ? '' : 's'} already in this vault.` : '';
		new Notice(
			`Downlink: "${feed.title}" refreshed — added ${newItemCount} new item(s).${pickedUp}${caughtUp}${incomplete}${viaApi}${captionsSentence(captions)}${downloadsSentence(downloads)}${catalogueWaits}`,
		);
	} catch (error) {
		// Nothing failed, so nothing is recorded: the feed is as due as it was, for whichever copy loads next.
		if (error instanceof PluginUnloadedError) return;
		feed.lastRefreshError = error instanceof Error ? error.message : String(error);
		await plugin.feedRegistry.update(feed);
		await plugin.activityLog.record({
			feedId: feed.feedId,
			feedTitle: feed.title,
			type: 'refresh-error',
			message: feed.lastRefreshError,
		});
		new Notice(`Downlink: failed to refresh "${feed.title}" — ${feed.lastRefreshError}`);
	} finally {
		inFlight.delete(feedId);
		// A progress notice has no duration of its own, so nothing else will ever take it down.
		progress.done();
	}
}

/**
 * Notes for these sources that have turned up since the refresh began, asked for by each pass that is
 * about to make some. Reading a feed takes seconds and a channel's library minutes, which is time enough
 * for another computer's notes to sync, or for a copy of Downlink being turned off to finish its last one.
 */
async function recoverArrivals(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	sourceIds: string[],
): Promise<DownlinkManifestEntry[]> {
	const tracked = new Set(plugin.manifestStore.getByFeedUrl(feed.feedUrl).map((entry) => entry.sourceId));
	return sourceIds.every((sourceId) => tracked.has(sourceId)) ? [] : recoverItemNotes(plugin, feed);
}

/** Re-synced on every refresh (not just at creation) since fields like `complete`, `block`, and
 *  `new-feed-url` can change over a show's lifetime.
 *
 *  `enclosureUrl` is the newest episode's, the evidence `hosting-provider` and `analytics-providers`
 *  are read from — undefined when the feed had no enclosure to judge, which leaves both keys alone. */
async function updateChannelNote(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	podcast: PodcastFeedMetadata,
	networkNote: TFile | undefined,
	episodeCount: number,
	enclosureUrl: string | undefined,
): Promise<void> {
	const channelFile = getFolderNote(plugin, feed);
	if (!channelFile) return;

	// The show's <description> is HTML — same rich-text editor an episode's comes out of — so it goes
	// into the note *body* under its own H1, where Obsidian renders it and the publisher's links stay
	// clickable. Frontmatter gets a flattened copy below; a property can only ever print the tags.
	// Mutates the manifest entry, which the refresh persists after the item loop.
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const { changes: descriptionChanges, wrote: wroteDescription } = await syncShowDescription(
		plugin,
		feed,
		channelEntry,
		channelFile,
		podcast,
	);

	// The feed's own markup, with its <item> elements stripped — each episode's note carries its own.
	// Deliberately not routed through seedEmptyBody the way the description above is: that only writes
	// into a note with no body at all, and by now this one has a `# Description`. Appending when the
	// heading is missing is the safe equivalent, and the same judgement replaceSection makes
	// when it appends a section the user renamed away — nothing already in the note is touched.
	// Mutates the entry, which the refresh persists after the item loop.
	//
	// Carries whether the description pass above wrote to this same note, because an accepted update
	// *replaces* a section and replaceSection slices at offsets read from a metadata cache that write
	// has just invalidated. At most one replace per note per refresh; the other stays divergent and
	// lands on the next one.
	let canWriteBody = !wroteDescription;
	if (channelEntry) {
		// The show's own Base, between the description and the markup — see folder-note-base.ts. It
		// inserts ahead of `# XML` on a note that already has one, which reads cache offsets and so
		// takes the same gate; on a fresh note it's an append and runs in this same pass, so a new show
		// comes out Description → Episodes → XML in one refresh.
		const wroteBase = await syncBaseSection(plugin, channelFile, channelEntry, 'podcast-show', {
			canWriteBody,
			before: XML_HEADING,
			feed,
		});
		canWriteBody &&= !wroteBase;
		await syncXml(plugin, feed, channelFile, channelEntry, podcast.sourceXml, canWriteBody);
		// Every section has been measured against the source now, so the record can speak for itself.
		delete channelEntry.recovered;
	}

	// Read off the cache alone: this refresh wrote nothing to any playlist note, so there is nothing
	// newer than the cache to lay over it. Computed out here so the callback stays a row of assignments.
	// Undefined — leave the key exactly as it is — while a playlist note is still unindexed: a startup
	// refresh can run before the metadata cache has caught up, and reading "not indexed yet" as "not
	// linked" would clear every show's mirror for one cycle and put it back on the next.
	const linkedPlaylists = playlistCacheReady(plugin)
		? linkedPlaylistPaths(playlistLinkStates(plugin), feed.feedUrl)
		: undefined;

	// Who hosts the show and who measures it, read off the newest enclosure — derived, not parsed,
	// which is why neither sits on PodcastFeedMetadata. Both are decided out here so the callback
	// below stays a row of assignments. See src/feeds/podcast-host.ts.
	const hostingProvider = enclosureUrl !== undefined ? identifyPodcastHost(enclosureUrl, feed.feedUrl) : undefined;
	const analyticsProviders = enclosureUrl !== undefined ? identifyAnalyticsPrefixes(enclosureUrl) : [];

	await plugin.app.fileManager.processFrontMatter(channelFile, (fm: Record<string, unknown>) => {
		// Re-asserted on every refresh, not just at creation, so notes that predate the folder-note
		// layout (and any note a user stripped the class off by accident) pick it up.
		ensureFolderNoteCssClass(fm);
		// The note carries a Base, and the class is what lets it run full width — see BASE_CSS_CLASS.
		ensureBaseCssClass(fm);
		// Live, with its history kept — same reasoning as a YouTube channel's: a show is an ongoing
		// entity, and shows do rebrand.
		recordHistory(fm, 'title-history', podcast.title, fm.title, fm.published);
		fm.title = podcast.title;
		// Add-only, so a rebranded show stays findable under the name it used to have.
		ensureAlias(fm, podcast.title);
		fm['feed-url'] = feed.feedUrl;
		// A link to the network's own note, not a bare string — the network is a note in the vault, so
		// this navigates and gives the network note its backlinks. Set-or-delete, because it's derived
		// from where the show's folder sits rather than stored: move the folder out of a network and the
		// key goes with it, instead of leaving the note claiming a network it's no longer in. A network
		// with no note (the user keeps their own `index.md` there) writes nothing rather than falling
		// back to a bare name — one property holding two shapes is worse in Bases than a missing one.
		setOrDelete(
			fm,
			'network',
			networkNote ? aliasedWikilink(plugin, networkNote, channelFile.path, networkName(feedNetworkPath(feed))) : undefined,
		);
		// The playlists on YouTube whose `podcast` key points at this show — derived from those notes
		// the way `network` is derived from the folder, and set-or-delete for the same reason. The
		// playlist note is the record, so a hand edit of this key is overwritten on the next refresh and
		// the place to change a link is the playlist note, or either feed's settings. See
		// `linkedPlaylistPaths` for why this has to come out byte-identical to what a link just made
		// wrote here a moment ago.
		if (linkedPlaylists) applyLinkedPlaylists(plugin, fm, channelFile.path, linkedPlaylists);
		if (podcast.namespaces.length > 0) fm.namespaces = podcast.namespaces;
		if (podcast.atomLink) fm['atom-link'] = podcast.atomLink;
		if (podcast.itunesTitle) fm['itunes-title'] = podcast.itunesTitle;
		if (podcast.link) fm.link = podcast.link;
		// Flattened to plain prose, because the real thing is in the body now. This key is what a Bases
		// column and the Preview mini card read, and both want a blurb rather than markup. Written only
		// when flattening leaves something behind, so a description that was nothing but tags doesn't
		// blank out whatever the note already had.
		if (podcast.description) {
			const blurb = flattenHtmlToText(podcast.description);
			if (blurb) fm.description = blurb;
		}
		if (podcast.language) fm.language = podcast.language;
		if (podcast.copyright) fm.copyright = podcast.copyright;
		if (podcast.location) fm.location = podcast.location;
		if (podcast.imageUrl) fm['image-url'] = podcast.imageUrl;
		if (podcast.author) fm.author = podcast.author;
		if (podcast.ownerName) fm['owner-name'] = podcast.ownerName;
		if (podcast.ownerEmail) fm['owner-email'] = podcast.ownerEmail;
		if (podcast.persons.length > 0) {
			// Index-aligned flat Lists — same reasoning as categories and funding above. The '' filler
			// is what keeps the two the same length, so a credit that names no role can't shift every
			// role after it onto the wrong person.
			fm['person-name'] = podcast.persons.map((p) => p.name);
			fm['person-role'] = podcast.persons.map((p) => p.role ?? '');
		}
		if (podcast.categories.length > 0) {
			// Flattened to "Category > Subcategory" strings: Obsidian's property type inference
			// only understands flat Lists (strings), not arrays of objects. First entry is the
			// primary category — the one Apple Podcasts uses for discovery.
			fm.categories = podcast.categories.map((c) => (c.subcategory ? `${c.category} > ${c.subcategory}` : c.category));
		}
		// How many episodes the feed publishes — the show-level counterpart to a YouTube channel's
		// `video-count`, and like it, one number on the container note rather than anything per-item.
		// It's what the feed says rather than what the vault holds: a windowed feed (one that drops
		// its older episodes) undercounts, but reporting the publisher's own figure is the same
		// honesty every other key here is written with. Re-written on every refresh, so it tracks a
		// show as it publishes — hence a plain assignment rather than a create-once guard.
		fm['episode-count'] = episodeCount;
		if (podcast.explicit !== undefined) fm.explicit = podcast.explicit;
		if (podcast.type) fm.type = podcast.type;
		if (podcast.locked !== undefined) fm.locked = podcast.locked;
		if (podcast.guid) fm['podcast-guid'] = podcast.guid;
		if (podcast.podping !== undefined) fm.podping = podcast.podping;
		if (podcast.newFeedUrl) fm['new-feed-url'] = podcast.newFeedUrl;
		if (podcast.block !== undefined) fm.block = podcast.block;
		if (podcast.complete !== undefined) fm.complete = podcast.complete;
		if (podcast.generator) fm.generator = podcast.generator;
		// Set-or-delete like `network`, because both are derived from what the feed publishes *now*: a
		// show that moves to a host the list doesn't know, or drops a measurement company, loses the
		// stale name rather than keeping it. Skipped entirely — keys left exactly as they are — when
		// the feed gave no enclosure to judge; no evidence is not evidence of "unknown".
		if (enclosureUrl !== undefined) {
			setOrDelete(fm, 'hosting-provider', hostingProvider);
			setOrDelete(fm, 'analytics-providers', analyticsProviders.length > 0 ? analyticsProviders : undefined);
		}
		if (podcast.applePodcastsVerify) fm['apple-podcasts-verify'] = podcast.applePodcastsVerify;
		if (podcast.funding.length > 0) {
			// Index-aligned flat Lists — same reasoning as categories above.
			fm['funding-url'] = podcast.funding.map((f) => f.url);
			fm['funding-text'] = podcast.funding.map((f) => f.text ?? '');
		}
		// Drop the old object-array shape this replaced, so already-refreshed notes don't keep a stale key.
		delete fm.funding;
		// Surfaced the same way an episode's is, so a show whose blurb has been rewritten is findable
		// in Bases alongside the episodes that were. The full list of dates stays in the manifest.
		if (descriptionChanges.length > 0) {
			fm['description-changes'] = descriptionChanges.length;
			fm['description-last-changed'] = descriptionChanges[descriptionChanges.length - 1];
		}
	});
}

/**
 * The show's episode count, which is every `<item>` except the trailers.
 *
 * A trailer is a promo for the show rather than an installment of it — it's what a podcast app plays
 * to someone deciding whether to subscribe — so counting it inflates the show by one or two and puts
 * every "N episodes" figure Downlink shows out of step with the number Apple, Spotify and the show's
 * own site quote. Bonus episodes stay counted: they're content the show published, and a listener
 * working through a feed has them to get through.
 *
 * `itunes:episodeType` is optional, and its absence means "full" per Apple's spec — so this excludes
 * only an explicit `trailer` rather than counting only an explicit `full`, which would zero out every
 * feed that omits the tag. Trailer notes are still created and tracked like any other item; this is
 * the count, not the ingestion.
 */
function countEpisodes(episodes: PodcastEpisode[]): number {
	return episodes.filter((episode) => episode.episodeType !== 'trailer').length;
}

/**
 * Fills in runtimes for the feed's videos, which the Atom feed itself has no duration element for.
 *
 * Only videos whose note doesn't already record one are looked up. A video's length is fixed at
 * publish, so re-requesting it every cycle would buy nothing — and in the steady state, where no new
 * videos have appeared, this makes zero API calls and leaves every tracked note untouched.
 */
async function withVideoDetails(
	plugin: DownlinkPlugin,
	apiKey: string,
	videos: YouTubeVideo[],
	entryBySourceId: Map<string, DownlinkManifestEntry>,
): Promise<YouTubeVideo[]> {
	const missing = videos.filter((video) => {
		const entry = entryBySourceId.get(video.videoId);
		// No entry means the note is about to be created, so nothing can have recorded details yet.
		if (!entry) return true;
		return entry.detailsVersion !== VIDEO_DETAILS_VERSION;
	});
	if (missing.length === 0) return videos;

	const details = await fetchYouTubeVideoDetails(
		apiKey,
		missing.map((video) => video.videoId),
	);
	// One extra unit, and only on refreshes that found new videos — YouTube's category IDs are
	// meaningless numbers, so the names have to come from somewhere.
	const categories = await fetchVideoCategories(apiKey);

	return videos.map((video) => {
		const detail = details.get(video.videoId);
		if (!detail) return video;
		// `??`, so the Atom feed's description wins for a video inside the window and an already-tracked
		// note never re-hashes its body against a second source. A walked video has no feed entry, so
		// this is where its description comes from — see YouTubeVideoDetails.description.
		const description = video.description ?? detail.description;
		// Stamped here rather than after the write: the frontmatter pass below is what consumes these
		// values, and it runs unconditionally for every item the loop touches. The caller persists.
		const entry = entryBySourceId.get(video.videoId);
		if (entry) entry.detailsVersion = VIDEO_DETAILS_VERSION;
		return {
			...video,
			description,
			durationSeconds: detail.durationSeconds,
			keywords: detail.keywords,
			category: detail.categoryId ? categories.get(detail.categoryId) : undefined,
			hasCaptions: detail.hasCaptions,
			projection: detail.projection,
			license: detail.license,
			privacyStatus: detail.privacyStatus,
			madeForKids: detail.madeForKids,
			liveStartedAt: detail.liveStartedAt,
			liveEndedAt: detail.liveEndedAt,
		};
	});
}

/**
 * Mirrors the channel's own playlists into notes, one per playlist, in a `Playlists` subfolder of
 * the feed's item folder.
 *
 * That folder gets a folder note of its own (`Playlists/index.md`, see syncPlaylistsFolderNote) —
 * the channel's playlists hub, the way YouTube's Playlists tab is one page for the whole set. The
 * playlists themselves are ordinary notes in it, exactly as episodes are ordinary notes in a feed's
 * folder.
 *
 * Membership is recorded one level down, as a `playlists` key on each video note — see
 * playlist-videos.ts, which owns both directions of it. It lived here as a `videos` list until a
 * channel of any size made this note a wall of YAML the reader had to scroll past to reach the Base
 * block the note exists to anchor. The write cost that argued for keeping it here is answered by not
 * paying it: a video note is rewritten only where its list actually differs, and no video is looked
 * at at all unless some playlist's membership moved.
 *
 * Only videos already ingested into the vault are recorded. A playlist routinely spans a channel's
 * whole history while the feed exposes ~15 videos, so claiming every entry would name files that
 * don't exist; `item-count` records the playlist's true length and `tracked-count` what the vault
 * actually holds, so the gap is visible rather than silent.
 *
 * Failures here are swallowed. Playlists are an enrichment — a channel that hides them, or an API
 * hiccup partway through, shouldn't fail a refresh that already ingested the videos correctly.
 */
async function syncPlaylists(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	channelId: string,
	apiKey: string,
	options: {
		/**
		 * Re-enumerate every playlist's membership whatever its own count says — a completed library walk,
		 * or a repair that trashed a twin the playlist notes were linking to. See
		 * DownlinkFeed.rebuildPlaylistMembership.
		 */
		forceMembership?: boolean;
		/**
		 * Podcast links the user just chose, applied as each playlist note is written — see
		 * src/feeds/podcast-playlist-link.ts. Only ever supplied by the add-feed flow, where the notes don't
		 * exist yet; an ordinary refresh passes nothing and never touches the key.
		 */
		podcastLinks?: PodcastLinkChoices;
		/**
		 * What the collaborator pass already read this refresh — see youtube-collaborator-videos.ts. It
		 * makes the same playlists.list call and enumerates the same podcast playlists under the same
		 * change detector, so taking its answers is the whole of what keeps a playlist read once per
		 * refresh rather than twice.
		 */
		prefetched?: CollaboratorWalkResult;
	} = {},
): Promise<void> {
	const { forceMembership = false, podcastLinks, prefetched } = options;

	try {
		// Made once per refresh: the collaborator pass needs the same list, and gets here first.
		const playlists = prefetched?.walked === true ? prefetched.playlists : await fetchChannelPlaylists(apiKey, channelId);
		if (playlists.length === 0) return;
		await recoverArrivals(plugin, feed, playlists.map((playlist) => playlist.playlistId));

		const { vault } = plugin.app;
		const folderPath = `${feed.episodeFolderPath}/Playlists`;
		await ensureFolder(vault, folderPath);

		// What each playlist's note is called, decided once for the whole set: a channel that publishes
		// its podcast and a playlist of clips from it under one title gets `Title` and `Title (Podcast)`
		// rather than `Title` and `Title 2`. See src/feeds/playlist-note-name.ts.
		const names = playlistNoteNames(playlists);
		// And the same rule applied to the notes already here, which is the repair for the ones a
		// previous build numbered. Before the loop, so `existing.path` below reads the new name.
		await renameClashingPlaylistNotes(plugin, feed, folderPath, names);

		// videoId -> the note tracking it, so playlist entries can be turned into links.
		const noteByVideoId = new Map(
			plugin.manifestStore
				.getByFeedUrl(feed.feedUrl)
				.filter((entry) => entry.contentType === 'youtube-video')
				.map((entry) => [entry.sourceId, entry]),
		);

		/** Where each playlist's note ended up, for the hub note's own list of them. */
		const playlistPaths: string[] = [];
		/** What each podcast playlist was just told to link to, for the show notes' mirrors below. */
		const linkOverrides = new Map<string, PlaylistLinkState>();
		/**
		 * The video entries each re-enumerated playlist's list was just written from, for the item-level
		 * pass at the end: the note's cache row is stale for the rest of this refresh, and at add time
		 * doesn't exist yet. See EpisodeLinkInputs.membership.
		 */
		const membership = new Map<string, DownlinkManifestEntry[]>();
		/**
		 * The same answer keyed by note path, for the `playlists` key on each video note. Holds only the
		 * playlists this pass actually knows the membership of — the ones re-enumerated, plus any still
		 * carrying a legacy `videos` list to invert. See syncVideoPlaylists.
		 */
		const known: PlaylistMembership = new Map();
		/**
		 * Playlist notes still carrying a `videos` list whose Base block already reads the inbound
		 * direction. Emptied only once that membership is safely on the video notes — see below.
		 */
		const retire: TFile[] = [];

		for (const playlist of playlists) {
			// claimLive rather than a bare find: a record whose note is gone is dropped here, before the
			// note is made again, or the new note's record sits beside the old one for good — and a
			// playlist renamed meanwhile would get a fresh `Title 2.md` on every refresh.
			const existing = await plugin.manifestStore.claimLive(
				feed.feedUrl,
				(entry) => entry.contentType === 'youtube-playlist' && entry.sourceId === playlist.playlistId,
			);

			const tracked = existing ? plugin.manifestStore.fileOf(existing) : undefined;
			let file: TFile;
			/** This playlist's record either way, for the Base-version gate on retiring `videos` below. */
			let entry: DownlinkManifestEntry | undefined;
			/** Change dates for the frontmatter below; empty for a note created this pass. */
			let descriptionChanges: string[] = [];
			if (tracked) {
				file = await flattenPlaylistNote(plugin, folderPath, tracked);
				if (existing) {
					// The description first, then the Base — the order a new note is written in, and where a
					// backfilled section should land. Its text is on this call already (playlists.list is
					// unconditional), so measuring it costs nothing; under Accept the replace is the one body
					// write the review path declines. The Base's own replace takes the gate, because the
					// description's may have just moved the offsets; either one's append is safe unguarded.
					const { changes, wrote } = await syncDescription(
						plugin,
						feed,
						file,
						existing,
						youtubeDescriptionBody(playlist.description),
						DESCRIPTION_HEADING,
						{ legacyBody: legacyYouTubeDescriptionBody(playlist.description) },
					);
					descriptionChanges = changes;
					delete existing.recovered;
					// A note from before playlists carried a Base gets its block appended once — see
					// folder-note-base.ts.
					await syncBaseSection(plugin, file, existing, 'youtube-playlist', { feed, canWriteBody: !wrote });
					entry = existing;
				}
			} else {
				// Already sanitized, and already qualified where a sibling shares the title — the second
				// candidate is the fallback for a podcast playlist whose name is taken by something else.
				const name = names.get(playlist.playlistId);
				const base = name?.base ?? sanitizeFileName(playlist.title);
				const notePath = uniqueNotePath(
					vault,
					`${folderPath}/${base}`,
					name?.qualified ? `${folderPath}/${name.qualified}` : undefined,
				);
				assertLoaded(plugin);
				// Description under its own H1, matching video notes, then the Base listing the videos in
				// the note's own `videos` list. Written once, at creation.
				file = await vault.create(
					notePath,
					joinSections(
						headedSection(DESCRIPTION_HEADING, youtubeDescriptionBody(playlist.description)),
						baseSection('youtube-playlist'),
					),
					// Same reasoning as an item note's, one level up: a channel's playlists sort by when
					// they were made rather than by when Downlink first happened to see them.
					publicationWriteOptions(playlist.publishedAt),
				);
				const downlinkId = await assignDownlinkId(plugin.app, plugin.manifestStore, file, {
					contentType: 'youtube-playlist',
					sourceId: playlist.playlistId,
					feedUrl: feed.feedUrl,
				});
				// Claimed at creation, because the block is already in the body and the cache has no row
				// for the note yet — see seedBaseSection. Persisted the way createItemNote persists its seeds.
				const created = plugin.manifestStore.get(downlinkId);
				entry = created;
				if (created) {
					seedBaseSection(created, 'youtube-playlist');
					// Both description hashes seeded to what was just written — the seed createItemNote makes —
					// so the note reports drift only once the creator actually edits it.
					trackDescriptionDrift(created, youtubeDescriptionBody(playlist.description));
					await plugin.manifestStore.save();
				}
			}
			playlistPaths.push(file.path);

			// The playlist's own count is the cheap change detector: re-enumerating every playlist on
			// every refresh would be one call per 50 entries, per playlist, forever. An equal count
			// isn't proof nothing moved (one added and one removed cancels out), but it's the only
			// signal the API offers short of paying that cost every cycle.
			//
			// It watches the *playlist* side and is blind to the vault's, though, and the library walk
			// changes the vault side wholesale without moving any playlist's count. So the refresh that
			// completes a walk forces one re-enumeration: without it a dormant playlist would still be
			// claimed by only the fifteen videos that named it before the back catalogue landed — forever,
			// with `tracked-count` reporting a gap that has actually closed. That matters most for a
			// playlist marked as a podcast, whose episodes are only reachable through that membership.
			const previousCount = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.['item-count'] as unknown;
			const membershipChanged = forceMembership || previousCount !== playlist.itemCount;

			// Already read, in full, by the collaborator pass before the item loop — the same enumeration
			// this would make, at the same cost, from a call that also had to learn who uploaded each row.
			// Absent means that pass skipped this playlist or couldn't finish it, so the gate above decides.
			// It holds only playlists read to the end, which is what stops a partial list reaching
			// syncVideoPlaylists and stripping the `playlists` key off every video below a lost page.
			const ids =
				prefetched?.members.get(playlist.playlistId) ??
				(membershipChanged ? await fetchPlaylistVideoIds(apiKey, playlist.playlistId) : undefined);
			const members = ids
				?.map((videoId) => noteByVideoId.get(videoId))
				.filter((entry): entry is DownlinkManifestEntry => entry !== undefined);
			if (members) membership.set(playlist.playlistId, members);
			const videoLinks = members
				?.map((video) => wikilinkTo(plugin, video.path, file.path))
				.filter((link): link is string => link !== undefined);

			// What this pass knows about who holds what. A playlist nobody re-enumerated still answers, for
			// exactly as long as its note carries the `videos` list this replaces: that list *is* the
			// membership being inverted, so the first refresh after the change converts a channel's whole
			// set of playlists for no API call and no migration flag.
			const legacy = videosListEntries(plugin, file);
			const effective = members ?? legacy;
			if (effective) known.set(file.path, effective);
			// The Base block above is what reads membership, and it only reads the inbound direction once
			// this note's own block is the current generation. A note whose Bases update is still sitting
			// unaccepted in Review keeps its list and keeps working; it loses it on the refresh after the
			// user accepts. Both halves converge without a second release.
			const baseReadsVideos = entry?.baseSectionVersion === BASE_SECTION_VERSION;
			if (legacy !== undefined && baseReadsVideos) retire.push(file);

			await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
				// A playlist is an ordinary note, not a folder note — reclaimed from the build that
				// briefly gave each one a folder. Its own filename is the playlist's name, so unlike a
				// folder note it needs no alias to be searchable.
				removeFolderNoteCssClass(fm);
				// Not a folder note, but it carries a Base, which is what this class is about.
				ensureBaseCssClass(fm);
				fm.title = playlist.title;
				fm['playlist-id'] = playlist.playlistId;
				fm['playlist-url'] = `https://www.youtube.com/playlist?list=${playlist.playlistId}`;
				if (playlist.publishedAt) fm.published = playlist.publishedAt;
				if (playlist.imageUrl) fm['image-url'] = playlist.imageUrl;
				setOrDelete(fm, 'item-count', playlist.itemCount);
				// Named like a video's `is-short`: a yes/no fact about what the thing is, which reads and
				// filters better in Bases than YouTube's three-valued status string. Set-or-delete, so a
				// playlist that stops being a podcast stops claiming to be one.
				setOrDelete(fm, 'is-podcast', playlist.isPodcast);
				// The same two keys a video note surfaces, so a Bases view can find reworked playlists; the
				// full list of dates stays in the manifest.
				if (descriptionChanges.length > 0) {
					fm['description-changes'] = descriptionChanges.length;
					fm['description-last-changed'] = descriptionChanges[descriptionChanges.length - 1];
				}

				const channelLink = channelNoteLink(plugin, feed, file.path);
				if (channelLink) fm.channel = channelLink;
				// Only where the user made a choice about this playlist. Absent from the map means leave the
				// key exactly as the note has it — which is what makes the note the record.
				const linkedPodcast = podcastLinks?.get(playlist.playlistId);
				if (linkedPodcast !== undefined) applyPodcastLink(plugin, fm, file.path, linkedPodcast);
				// What the vault actually holds, against `item-count`'s true length. One number in place of
				// the list that used to say it, the shape the Shorts folder note already takes — and written
				// only when membership is known, so a refresh that deliberately didn't look it up leaves the
				// previous answer standing rather than clearing it.
				if (effective) fm['tracked-count'] = effective.length;
				// Kept current only for a note whose block still reads it. The retirement is a pass of its own
				// after the inversion below, never here: dropping the list in the same write that records the
				// count would put the only copy of this playlist's membership nowhere for the rest of the
				// function, and a throw in between would lose it with nothing left to rebuild it from.
				if (!baseReadsVideos && videoLinks) fm.videos = videoLinks;
			});

			// Same stamp an item note gets, after the frontmatter for the same reason.
			await stampModifiedTime(plugin, file, playlist.publishedAt);

			// Recorded for the mirror only where YouTube says the playlist is a podcast — the fact the
			// refresh-time derivation filters on — so the list written now and the list a later refresh
			// would write agree.
			const linkedPodcast = podcastLinks?.get(playlist.playlistId);
			if (linkedPodcast !== undefined && playlist.isPodcast === true) {
				linkOverrides.set(playlist.playlistId, {
					playlistId: playlist.playlistId,
					notePath: file.path,
					feedUrl: linkedPodcast,
				});
			}
		}

		// The description hashes moved above are in-place mutations, which flag nothing on their own —
		// the item loop's are persisted by its resumeSaves, and this runs after that window has closed.
		await plugin.manifestStore.save();

		// Membership onto the video notes, now that every playlist has been walked and `known` is whole:
		// a video in two playlists has to be written once holding both, not twice. Before the item-level
		// link pass below, which reads membership back — that pass takes the re-enumerated playlists from
		// `membership` rather than the cache, so the notes just written being stale doesn't reach it.
		await syncVideoPlaylists(plugin, feed, known);

		// And only now the list it replaces, so the membership is never in neither place. A playlist whose
		// Base still reads the outbound direction isn't in here at all and keeps its list.
		for (const file of retire) {
			await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
				delete fm.videos;
			});
		}

		await syncPlaylistsFolderNote(plugin, feed, folderPath, playlistPaths);

		// The shows just linked get their `youtube-playlists` now rather than on their own next refresh.
		// Laid over the cache because these notes were written moments ago and the cache hasn't caught
		// up — see playlistLinkStates. Its own catch, so a failure here isn't reported as the playlists
		// failing after every one of them was written.
		if (podcastLinks && podcastLinks.size > 0) {
			try {
				await syncLinkedPlaylistsOnShows(plugin, podcastLinks.values(), linkOverrides);
			} catch (error) {
				console.error('[Downlink] Failed to mirror podcast links onto show notes:', error);
			}
		}

		// Every playlist's list has just been written from the membership above, so a repair's request to
		// rebuild them is met. Cleared on the success path only, and persisted by the registry update that
		// ends the refresh.
		delete feed.rebuildPlaylistMembership;

		// Then the videos themselves, for every show one of this channel's podcast playlists points at:
		// a new video is in a playlist as of the membership written above, and its episode may already
		// be in the vault. See src/feeds/episode-video-link.ts. Its own catch, for the reason the mirror
		// has one.
		try {
			const states = playlistLinkStates(plugin, linkOverrides);
			const own = new Set(playlists.map((playlist) => playlist.playlistId));
			const showUrls = new Set(
				states.filter((state) => own.has(state.playlistId) && state.feedUrl).map((state) => state.feedUrl),
			);
			for (const feedUrl of showUrls) {
				const show = plugin.feedRegistry.getByFeedUrl(feedUrl);
				if (show?.type === 'podcast') await syncEpisodeLinks(plugin, show, { states, membership });
			}
		} catch (error) {
			console.error('[Downlink] Failed to link videos to episodes:', error);
		}
	} catch (error) {
		// Not this pass's to swallow, or the refresh it belongs to would be recorded as finished.
		if (error instanceof PluginUnloadedError) throw error;
		console.error('[Downlink] Failed to sync playlists:', error);
	}
}

/**
 * Undoes the shape a brief earlier build gave playlists — a folder each, holding an `index.md` —
 * putting the note back as a flat `Playlists/<title>.md`. Returns the note wherever it ends up.
 *
 * Done here rather than as a startup migration because this is the one pass that already enumerates
 * every playlist, and a playlist note only matters when its feed refreshes. A note already flat
 * costs one string comparison; the move happens once.
 *
 * Only the exact shape that build created is undone — an `index.md` whose folder sits directly in
 * this feed's `Playlists` folder. A note the user has filed somewhere of their own is left alone,
 * and the folder is removed only if nothing else ended up in it.
 */
async function flattenPlaylistNote(plugin: DownlinkPlugin, playlistsFolder: string, file: TFile): Promise<TFile> {
	const folder = file.parent;
	if (folder?.path === playlistsFolder) return file;
	if (!folder || folder.parent?.path !== playlistsFolder) return file;
	if (file.basename !== FOLDER_NOTE_BASENAME) return file;

	const { vault, fileManager } = plugin.app;
	// The folder was named for the playlist, so it carries the name the note should go back to.
	const target = uniqueNotePath(vault, `${playlistsFolder}/${folder.name}`);
	// renameFile, not vault.rename: it rewrites every wikilink pointing at this note, including
	// anything the user wrote by hand. The manifest follows via main.ts's 'rename' handler.
	await fileManager.renameFile(file, target);

	if (folder.children.length === 0) await fileManager.trashFile(folder);
	return file;
}

/**
 * Moves a playlist note onto the name the rule in playlist-note-name.ts gives it now, where it's
 * sitting on one Downlink itself numbered. The repair for the pairs an earlier build left as
 * `Title` and `Title 2`; nothing else here is retroactive.
 *
 * Narrow and converging, which is what makes running it on every refresh honest rather than churn —
 * the argument syncShorts' sweep makes. After one pass every note either holds its name or that name
 * is held by something else, and the second case is stable, so the pass that follows writes nothing.
 *
 * Only ever a note Downlink named: tracked, sitting directly in this channel's `Playlists` folder,
 * and carrying one of the two names this playlist could have had or a dedupe variant of one. A note
 * the user renamed or filed somewhere of their own is theirs — the conservatism isManagedLocation
 * already applies to the episode reorganize. A note still in the retired folder-per-playlist shape
 * isn't directly in the folder, so it's left to flattenPlaylistNote and repaired the refresh after.
 */
async function renameClashingPlaylistNotes(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	folderPath: string,
	names: Map<string, PlaylistNoteName>,
): Promise<void> {
	const { vault, fileManager } = plugin.app;

	const entries = plugin.manifestStore
		.getByFeedUrl(feed.feedUrl)
		.flatMap((entry) => {
			const name = entry.contentType === 'youtube-playlist' ? names.get(entry.sourceId) : undefined;
			return name ? [{ entry, name }] : [];
		})
		// A playlist whose name now carries the qualifier goes first, so a podcast note sitting on the
		// bare name frees it before its twin asks for it. Without that the pair takes two refreshes to
		// settle rather than one.
		.sort((a, b) => Number(takesQualifier(b.name)) - Number(takesQualifier(a.name)));

	for (const { entry, name } of entries) {
		const file = plugin.manifestStore.fileOf(entry);
		if (!file) continue;
		if (file.parent?.path !== folderPath) continue;
		if (file.basename.normalize('NFC').toLowerCase() === name.base.normalize('NFC').toLowerCase()) continue;
		if (!namesPlaylist(file.basename, name)) continue;

		const target = `${folderPath}/${name.base}.md`;
		// Not through uniqueNotePath: numbering the target would put back the suffix this exists to
		// remove. A name something else is holding is left alone and tried again next refresh, by which
		// time the note holding it may have moved onto a qualified name of its own.
		if (uniqueNotePath(vault, `${folderPath}/${name.base}`) !== target) continue;

		try {
			// renameFile, not vault.rename: it rewrites every wikilink pointing at this note — each member
			// video note's `playlists` key, the hub note's list, a linked show's `youtube-playlists`
			// mirror. The manifest follows via the 'rename' handler in main.ts, so the loop that follows
			// reads the new path. No suspendSaves wrapper: this is a couple of renames per channel at
			// most, where syncShorts' sweep is a few hundred.
			await fileManager.renameFile(file, target);
		} catch (error) {
			// A note left on its old name is a note with a confusing name, which the next refresh tries
			// again. Failing a refresh that ingested the channel correctly over it is the worse trade.
			console.error(`[Downlink] Could not rename ${entry.path} to ${target}:`, error);
		}
	}
}

/**
 * The `Playlists` folder's own note — one per channel, standing for the whole set the way YouTube's
 * Playlists tab does, and the folder note that makes clicking the folder open something.
 *
 * Written after the playlists themselves so `playlists` can link to notes created this cycle. The
 * list is the point of the note: it's what a future playlists view reads, and it gives every
 * playlist note a backlink to the hub without putting a key on each one.
 */
async function syncPlaylistsFolderNote(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	folderPath: string,
	playlistPaths: string[],
): Promise<void> {
	const { vault } = plugin.app;
	const notePath = `${folderPath}/${FOLDER_NOTE_BASENAME}.md`;

	// claimLive for the reason syncPlaylists uses it: a stale record is dropped before a note is made.
	const existing = await plugin.manifestStore.claimLive(feed.feedUrl, (entry) => entry.contentType === 'youtube-playlists');
	const source = { sourceId: `${feed.feedUrl}#playlists`, feedUrl: feed.feedUrl };
	const tracked = existing
		? plugin.manifestStore.fileOf(existing)
		: await recoverHubNote(plugin, notePath, 'youtube-playlists', source);

	let file: TFile;
	if (tracked) {
		file = tracked;
	} else {
		// Something already at that path which isn't Downlink's is the user's — an `index.md` they
		// wrote themselves. Leave it be rather than stamping an id into it or throwing on create.
		if (vault.getAbstractFileByPath(notePath)) return;

		file = await vault.create(notePath, '');
		await assignDownlinkId(plugin.app, plugin.manifestStore, file, { contentType: 'youtube-playlists', ...source });
	}

	// The Base listing the playlists as cards — see folder-note-base.ts. Body before frontmatter, the
	// order the show note keeps.
	const hubEntry = plugin.manifestStore.getByPath(file.path);
	if (hubEntry) await syncBaseSection(plugin, file, hubEntry, 'youtube-playlists', { feed });

	await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
		ensureFolderNoteCssClass(fm);
		ensureBaseCssClass(fm);
		// Named for the folder it stands for, so the tab reads like the folder. The alias is what
		// makes it findable at all — the file is called `index`, and every channel has one.
		fm.title = 'Playlists';
		ensureAlias(fm, `${feed.title} playlists`);
		fm['playlist-count'] = playlistPaths.length;

		const channelLink = channelNoteLink(plugin, feed, file.path);
		if (channelLink) fm.channel = channelLink;

		fm.playlists = playlistPaths
			.map((path) => wikilinkTo(plugin, path, file.path))
			.filter((link): link is string => link !== undefined);
	});
}


/** Re-synced on every refresh, mirroring updateChannelNote. Everything past the feed URL comes
 *  from the Data API (the Atom feed carries none of it) — see fetchYouTubeChannelMetadata. Counts
 *  in particular are the reason this can't be a create-once write: they change constantly. */
async function updateYouTubeChannelNote(plugin: DownlinkPlugin, feed: DownlinkFeed, channel: YouTubeChannelMetadata): Promise<void> {
	const channelFile = getFolderNote(plugin, feed);
	if (!channelFile) return;

	// The channel's Base — its videos, shorts excluded — is the only body copy this note ever gets from
	// Downlink; its description stays a property (see CLAUDE.md). Appended once, then claimed, so a
	// user who wrote in the note first gets it underneath their prose and a user who deletes it keeps
	// it deleted. See folder-note-base.ts.
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	if (channelEntry) await syncBaseSection(plugin, channelFile, channelEntry, 'youtube-channel', { feed });

	await plugin.app.fileManager.processFrontMatter(channelFile, (fm: Record<string, unknown>) => {
		// See updateChannelNote above for why this is re-asserted rather than written once.
		ensureFolderNoteCssClass(fm);
		ensureBaseCssClass(fm);
		// Unlike an item's title, a channel's stays live. A channel is an ongoing entity rather than a
		// published artifact, and its handle in particular has to be current — the old one stops
		// resolving as a URL the moment it's changed, so a stale value is actively broken rather than
		// merely historical. Renames are rare and never A/B tested, so keeping these current costs no
		// churn. What each one used to be is kept alongside.
		recordHistory(fm, 'title-history', channel.title, fm.title, fm.created ?? channel.createdAt);
		fm.title = channel.title;
		// See updateChannelNote — a renamed channel keeps resolving under its former name.
		ensureAlias(fm, channel.title);
		fm['feed-url'] = feed.feedUrl;
		if (channel.channelUrl) fm['channel-url'] = channel.channelUrl;
		// The one identifier that survives every rename — a channel can change its title and handle
		// freely, but not this. It's also what the feed URL is keyed on, which is why Downlink's own
		// tracking (manifest and registry, both keyed by feed URL) is already rename-proof.
		if (channel.channelId) fm['channel-id'] = channel.channelId;
		if (channel.handle) {
			recordHistory(fm, 'handle-history', channel.handle, fm.handle, fm.created ?? channel.createdAt);
			fm.handle = channel.handle;
		}
		if (channel.description) fm.description = channel.description;
		if (channel.country) fm.country = channel.country;
		// `image-url`, the same key podcast shows use for their cover art, so one Bases column
		// renders artwork across every channel-level note regardless of feed type.
		if (channel.imageUrl) fm['image-url'] = channel.imageUrl;
		if (channel.bannerUrl) fm['banner-url'] = channel.bannerUrl;
		// `created`, not `published`: this is when the channel itself was made (YouTube's UI calls
		// it "Joined"), which is a different fact from an item's release date. Sharing one key
		// would put both meanings in a single Bases column.
		if (channel.createdAt) {
			fm.created = channel.createdAt;
			// Superseded key names, dropped so already-ingested notes don't keep stale duplicates.
			delete fm['published-at'];
			delete fm.published;
		}
		// Set-or-delete, unlike the write-if-present fields above: a channel that starts hiding its
		// subscriber count stops reporting one at all, and leaving the last number behind would
		// strand a stale figure in frontmatter looking current.
		setOrDelete(fm, 'subscriber-count', channel.subscriberCount);
		setOrDelete(fm, 'video-count', channel.videoCount);
		setOrDelete(fm, 'view-count', channel.viewCount);
		setOrDelete(fm, 'subscriber-count-hidden', channel.subscriberCountHidden);
	});
}

/**
 * Removes YouTube's keywords from a note's reserved `tags` key, where an earlier version of Downlink
 * wrongly wrote them.
 *
 * Only the keywords the API just returned are removed, by value — anything else in `tags` is the
 * user's own and survives. That's why this runs off the live keyword list rather than clearing the
 * key outright: a note can hold both, and only one side of it is Downlink's to take back.
 */
function pruneKeywordsFromTags(fm: Record<string, unknown>, keywords: string[]): void {
	const existing = fm.tags;
	if (!Array.isArray(existing)) return;

	const owned = new Set(keywords.map((keyword) => keyword.toLowerCase()));
	const kept = existing.filter((tag) => typeof tag !== 'string' || !owned.has(tag.toLowerCase()));
	if (kept.length === existing.length) return;

	if (kept.length > 0) fm.tags = kept;
	else delete fm.tags;
}

function setOrDelete(fm: Record<string, unknown>, key: string, value: unknown): void {
	if (value === undefined) delete fm[key];
	else fm[key] = value;
}

/**
 * Generation of the videos.list field set a note's frontmatter was written from. Recorded per note
 * on its manifest entry; any note behind it is re-enriched once, on the next refresh.
 *
 * **Bump this whenever the fields written from videos.list change** — added, removed, or renamed.
 * That's the whole point of it: without a version, a note enriched by an older build is invisible to
 * every later improvement, because every gate based on "does key X exist" is satisfied by the keys
 * the old build already wrote.
 *
 * 1 — duration, keywords (as the reserved `tags` key), category, definition, captions, projection,
 *     licence, privacy, made-for-kids, live timestamps.
 * 2 — keywords moved off `tags` to `keywords`, and pruned back out of `tags` where v1 put them.
 * 3 — keywords and definition dropped entirely. Keywords are hidden SEO metadata no viewer sees and
 *     nothing here reads; definition is "hd" on essentially every modern video, so it was a column
 *     that never varied. Both are removed from notes that already carry them.
 */
const VIDEO_DETAILS_VERSION = 3;

/** `YYYY-MM-DD — value`, the shape every history entry is written in. */
const HISTORY_ENTRY_PATTERN = /^\d{4}-\d{2}-\d{2} — (.*)$/s;

/**
 * Appends a newly-observed value to a `*-history` list, if it's one this note hasn't recorded before.
 *
 * Sources rewrite titles constantly — YouTube A/B tests them, podcast publishers re-cut them for SEO,
 * channels rebrand — and the old value is otherwise overwritten with no trace that it existed. This
 * keeps the record, which for a channel manager is data YouTube itself doesn't expose.
 *
 * Deduplication is what makes it safe to run on every refresh: a title alternating between two A/B
 * variants records exactly two entries and then stops writing forever, however many times it flips.
 * The list is only written once there are two entries — a note whose title has never changed carries
 * no history key at all, rather than a single line restating the title above it.
 *
 * `seedDate` stamps that first entry, and should be when the item was published (or the channel
 * created) rather than today: the original value was in force from the beginning, and the drift is
 * only being noticed now.
 */
function recordHistory(
	fm: Record<string, unknown>,
	historyKey: string,
	incoming: string,
	previous: unknown,
	seedDate: unknown,
): void {
	const existing = Array.isArray(fm[historyKey])
		? (fm[historyKey] as unknown[]).filter((entry): entry is string => typeof entry === 'string')
		: [];

	const history = [...existing];
	if (history.length === 0 && typeof previous === 'string' && previous.length > 0) {
		history.push(historyEntry(dateOnly(seedDate) ?? dateOnly(new Date().toISOString()) ?? '', previous));
	}

	if (!history.some((entry) => (HISTORY_ENTRY_PATTERN.exec(entry)?.[1] ?? entry) === incoming)) {
		history.push(historyEntry(dateOnly(new Date().toISOString()) ?? '', incoming));
	}

	// Only assign when something was actually added — reassigning an identical array would rewrite
	// the note on every refresh, which is the churn this whole mechanism exists to avoid.
	if (history.length > 1 && history.length !== existing.length) fm[historyKey] = history;
}

function historyEntry(date: string, value: string): string {
	return date ? `${date} — ${value}` : value;
}

/** Pulls `YYYY-MM-DD` off a stored timestamp, a Date, or a bare date string. */
function dateOnly(value: unknown): string | undefined {
	const raw = value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : undefined;
	return raw ? /^\d{4}-\d{2}-\d{2}/.exec(raw)?.[0] : undefined;
}


async function createItemNote(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	item: PodcastEpisode | YouTubeVideo,
	language: string | undefined,
): Promise<string> {
	const { vault } = plugin.app;
	const isEpisode = feed.type === 'podcast';
	const sourceId = isEpisode ? (item as PodcastEpisode).guid : (item as YouTubeVideo).videoId;

	// Which subfolder of the feed's own folder this note belongs in — '' for the folder itself, which
	// is what a flat feed, an unseasoned episode, or a full-length video all resolve to.
	// `episodeFolderPath` stays the feed root: the playlists folder, the folder note, the network the
	// show sits in and the folder-note migration all key off it, and it is not this note's parent to
	// redefine.
	//
	// The two mediums ask the same question of this slot and answer it from different vocabularies: a
	// podcast by season or year, a channel by year — with `Shorts` winning over whatever the structure
	// says, because a short is a short. The vault default is the medium's own, which is why the two are
	// read together. See src/feeds/subfolders.ts.
	const structure = subfolderStructureFor(feed, vaultSubfolderDefault(plugin.settings, feed.type));
	const subfolder = isEpisode
		? episodeSubfolder(structure, item as PodcastEpisode)
		: videoSubfolder(structure, item as YouTubeVideo);
	const folderPath = subfolder ? `${feed.episodeFolderPath}/${subfolder}` : feed.episodeFolderPath;

	// The episode folder can go missing the same way a channel note can (user deletes it, moves
	// it, etc.) — recreate it rather than letting vault.create() below throw ENOENT. Creating the
	// subfolder is the same call: vault.createFolder makes intermediate folders.
	await ensureFolder(vault, folderPath);

	const notePath = uniqueNotePath(vault, `${folderPath}/${sanitizeFileName(item.title)}`);
	// The source's description becomes the note body up front, under its own H1, so it survives as
	// body content rather than frontmatter. Chapters, transcripts and captions are deferred to their
	// own pass; they'll get their own H1 sections the same way. Written once, here, at creation only
	// — never touched again by updateItemNoteFrontmatter below, per CLAUDE.md's Note Content Safety
	// section.
	//
	// Stamped with the item's own publication date, so the file explorer's "Created time" sort puts
	// this folder in release order. Left alone, a note's creation time is whenever the ingest loop
	// reached it — which matches publication order for the first batch and never again, so every
	// episode picked up later sorts below the entire back catalogue. See src/utils/file-times.ts.
	const publishedAt = isEpisode ? (item as PodcastEpisode).pubDate : (item as YouTubeVideo).publishedAt;
	// The one field on an episode note that can cost a second request: `<podcast:chapters>` and
	// Podlove's external form both name a file on the publisher's server rather than carrying the
	// chapters in the feed. Fetched unconditionally here, because there's nothing yet to compare
	// against; every refresh after this one goes through syncChapters, which polls the same file and
	// watches for the publisher editing it. Podlove's inline form costs nothing — it arrived with the
	// feed, so the note gets its table on this first pass either way.
	const chapters = isEpisode ? await resolveEpisodeChapters(item as PodcastEpisode) : undefined;
	// The other section that costs a request of its own, and the only one that costs a large one — an
	// hour of dialogue against a chapters file's couple of kilobytes. Fetched here for the same reason
	// the chapters are: there's nothing yet to compare against. Every refresh after this goes through
	// syncTranscript, which polls conditionally and on a cadence.
	const transcribed =
		isEpisode && embedsTranscripts(feed, plugin.settings.embedTranscripts)
			? await resolveEpisodeTranscript(item as PodcastEpisode, language)
			: undefined;
	// The publisher's own markup, last — it's the one section nobody opens a note to read, and the
	// only one that isn't Downlink's reading of the feed but the feed itself. Podcasts only, and only
	// where this feed embeds it — its own override, or the vault default it inherits. See
	// src/feeds/xml-section.ts.
	const sourceXml =
		isEpisode && embedsSourceXml(feed, plugin.settings.embedSourceXml) ? (item as PodcastEpisode).sourceXml : undefined;
	// Again, because the two files above can take seconds to arrive.
	assertLoaded(plugin);
	const file = await vault.create(
		notePath,
		joinSections(
			descriptionSection(item, isEpisode),
			chapters ? chaptersSection(chapters) : '',
			transcribed ? transcriptSection(transcribed.fetched.cues) : '',
			xmlSection(sourceXml),
		),
		publicationWriteOptions(publishedAt),
	);

	const downlinkId = await assignDownlinkId(plugin.app, plugin.manifestStore, file, {
		contentType: isEpisode ? 'podcast-episode' : 'youtube-video',
		sourceId,
		feedUrl: feed.feedUrl,
	});

	// Seeds both hashes to what was just written, so the note starts out matching its source and
	// only reports drift once the creator actually edits the description.
	const entry = plugin.manifestStore.get(downlinkId);
	if (entry) {
		trackDescriptionDrift(entry, descriptionBody(item, isEpisode));
		if (!isEpisode) entry.detailsVersion = VIDEO_DETAILS_VERSION;
		// Only once the chapters actually landed. An episode whose chapters file was unreachable leaves
		// both hashes unset, which is what tells the next refresh this note still needs its section
		// written rather than merely watched for drift.
		if (chapters) seedChapterHashes(entry, chapters);
		// The same, and it also records which file the section was built from — see transcriptUrl.
		if (transcribed) seedTranscriptHashes(entry, transcribed.fetched, transcribed.transcript);
		// Only where a block was actually written, for the same reason: leaving both hashes unset is
		// what tells the next refresh this note still needs its section rather than merely watching it.
		if (sourceXml) seedXmlHashes(entry, sourceXml);
		await plugin.manifestStore.save();
	}

	const channelLink = channelNoteLink(plugin, feed, file.path);
	await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
		applyItemFrontmatter(fm, item, isEpisode, channelLink, transcribed?.transcript);
		// Only where a table was actually written — the class is what styles.css reaches the table
		// through, and it says nothing about a note that hasn't got one.
		if (chapters && chapters.length > 0) ensureChaptersCssClass(fm);
	});

	// After the frontmatter, never before it: writing the frontmatter is what bumps the modified time
	// to now, so a stamp applied first would be undone a line later.
	await stampModifiedTime(plugin, file, publishedAt);

	// Returned so the item loop can say which notes this refresh made — the media download pass stamps
	// exactly those as wanted, which is what keeps switching downloads on from reaching the back
	// catalogue. See src/feeds/media-downloads.ts.
	return downlinkId;
}

/** Re-syncs an already-tracked item note's frontmatter on every refresh (a corrected <link>, an
 *  updated itunes:explicit flag, etc. stay current after publish) — but never touches the note
 *  body, which is the user's markdown to edit freely. See CLAUDE.md's Note Content Safety section. */
async function updateItemNoteFrontmatter(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	entry: DownlinkManifestEntry,
	item: PodcastEpisode | YouTubeVideo,
	isEpisode: boolean,
	language: string | undefined,
): Promise<void> {
	const file = plugin.manifestStore.fileOf(entry);
	if (!file) return;

	// First of the four body passes, because most of them can append and appends land at the end of
	// the file — so the order they run in is the order a note gaining several of them comes out in.
	// Mutates the entry; the caller persists the whole feed's worth in one write.
	//
	// `wrote` is carried through the three below because an accepted update *replaces* a section, and
	// replaceSection slices at offsets read from the metadata cache before this write — which Obsidian
	// updates asynchronously. At most one note-body replace per note per refresh; the rest stay
	// divergent and land on the next one.
	const { changes, wrote } = await syncDescription(
		plugin,
		feed,
		file,
		entry,
		descriptionBody(item, isEpisode),
		entryHeading(isEpisode ? 'podcast-episode' : 'youtube-video'),
		// See legacyYouTubeDescription: this is what tells a change to Downlink's own renderer apart
		// from a change the creator made, so only the second one is recorded as one.
		{ legacyBody: legacyDescriptionBody(item, isEpisode) },
	);

	// The same call syncTranscript makes below, and safe to make twice: selectTranscript is a pure
	// function of the episode's transcripts and the show's language, both of which are fixed here. What
	// would *not* be safe is the two of them choosing from different inputs — that leaves a note whose
	// `transcript-url` names one file and whose body came from another.
	const transcript =
		isEpisode && embedsTranscripts(feed, plugin.settings.embedTranscripts)
			? selectTranscript((item as PodcastEpisode).transcripts, { language })
			: undefined;

	const channelLink = channelNoteLink(plugin, feed, file.path);
	await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
		applyItemFrontmatter(fm, item, isEpisode, channelLink, transcript);
		// Surfaced in frontmatter so a Bases view can find reworked items; the full list of dates
		// stays in the manifest rather than adding a growing list to every note.
		if (changes.length > 0) {
			fm['description-changes'] = changes.length;
			fm['description-last-changed'] = changes[changes.length - 1];
		}
	});

	// An enclosure URL that moved after the file was downloaded is recorded and never re-fetched: the
	// archive is the as-published file (see DownlinkMediaDownload.sourceMovedAt). Saved through the
	// store so the item loop's suspended write carries it.
	const media = entry.media;
	if (isEpisode && media?.downloadedAt && media.sourceUrl && !media.sourceMovedAt) {
		const current = (item as PodcastEpisode).enclosureUrl;
		if (current && current !== media.sourceUrl) {
			media.sourceMovedAt = new Date().toISOString();
			await plugin.manifestStore.save();
		}
	}

	// Before the stamp below and after the frontmatter above, for the same reason the stamp is last:
	// these can write to the body, and a modified time set before that write would be undone by it.
	// Mutates the entry; the caller persists the whole feed's worth in one write.
	//
	// An accumulator rather than a lengthening `!wrote && !wroteChapters && …` chain: with four passes
	// that expression is where a copy-paste slip silently mangles somebody's note body.
	let canWrite = !wrote;

	if (isEpisode) {
		const episode = item as PodcastEpisode;

		const wroteChapters = await syncChapters(plugin, feed, file, entry, episode, canWrite);
		canWrite &&= !wroteChapters;

		// After the chapters and before the XML, which is the order the sections sit in. The other two
		// append, so their order here *is* their order in a note that gains both at once; this one
		// inserts ahead of `# XML` precisely because appending would put it after the markup.
		const wroteTranscript = await syncTranscript(plugin, feed, file, entry, episode, language, canWrite);
		canWrite &&= !wroteTranscript;

		await syncXml(plugin, feed, file, entry, episode.sourceXml, canWrite);
	}

	// Every section has been measured against the source now, so the record can speak for itself. Not
	// while a chapters or transcript file couldn't be read: that section is still to measure.
	const unread =
		(isEpisode && (item as PodcastEpisode).chapters !== undefined && entry.sourceChaptersHash === undefined) ||
		(transcript !== undefined && entry.sourceTranscriptHash === undefined);
	if (!unread) delete entry.recovered;

	// Re-stamped after the pass above, because a refresh that did rewrite this note's frontmatter
	// just moved its modified time to now. A refresh that changed nothing wrote nothing, so the time
	// is still correct and this returns without a write.
	await stampModifiedTime(plugin, file, isEpisode ? (item as PodcastEpisode).pubDate : (item as YouTubeVideo).publishedAt);
}

/**
 * An episode's chapters as they stand right now, or undefined when there are none, or when a fetch
 * failed in a way worth retrying.
 *
 * Only used at note *creation*, where there's nothing yet to compare against and the answer goes
 * straight into the body. A refresh of an already-tracked note goes through syncChapters instead,
 * which polls conditionally and measures the result against what the note holds.
 *
 * Nothing here throws. A chapters file is a second server, reached by following a URL out of the
 * feed, and failing the refresh that just ingested the episode because that server was down would be
 * a far worse trade than a note without its chapters table.
 */
async function resolveEpisodeChapters(episode: PodcastEpisode): Promise<PodcastChapter[] | undefined> {
	const source = episode.chapters;
	if (!source) return undefined;
	// Podlove's inline form came with the feed: nothing to fetch, and nothing that can fail.
	if (source.kind === 'inline') return source.chapters;

	const result = await fetchChapters(source.url);
	return result.status === 'fetched' ? result.chapters : undefined;
}

/**
 * The transcript an episode is ingested with, paired with the record it came from — resolveEpisodeChapters
 * for the section next door.
 *
 * The `PodcastTranscript` comes back alongside the cues because two things need it and they must not
 * choose separately: the note's `transcript-url` frontmatter, and the hashes seeded against it. If
 * each called selectTranscript on its own, a change of mind between the two calls would leave a note
 * whose property names one file and whose body came from another.
 *
 * Nothing here throws, for the reason its neighbour doesn't: a transcript is a second server reached
 * by following a URL out of the feed, and failing the refresh that just ingested the episode over it
 * would be a far worse trade than a note without its transcript. An unreachable file leaves both
 * hashes unset, which is exactly what tells the next refresh this note still needs its section.
 */
async function resolveEpisodeTranscript(
	episode: PodcastEpisode,
	language: string | undefined,
): Promise<{ fetched: TranscriptFetched; transcript: PodcastTranscript } | undefined> {
	const transcript = selectTranscript(episode.transcripts, { language });
	if (!transcript) return undefined;

	const fetched = await fetchTranscript(transcript);
	// The whole result, not just the cues: it carries the `ETag` and `Last-Modified` this file just
	// came back with, and seeding those is what lets the *next* refresh ask a conditional question
	// instead of downloading every transcript in the window a second time.
	return fetched.status === 'fetched' ? { fetched, transcript } : undefined;
}

function applyItemFrontmatter(
	fm: Record<string, unknown>,
	item: PodcastEpisode | YouTubeVideo,
	isEpisode: boolean,
	channelLink: string | undefined,
	/** The one of an episode's transcripts the `# Transcript` section is built from, where the feed
	 *  embeds them. Passed in rather than chosen here, so the property and the body can't disagree
	 *  about which file the note holds. */
	transcript?: PodcastTranscript,
): void {
	// Captured once, at ingest, and never overwritten — the title an episode or video carried when it
	// was published is an archival fact, and it's the one the note's filename was built from, so
	// re-syncing it would drift the two apart and break nothing loudly. Later titles are recorded in
	// `title-history` instead, so a rename is visible without the original being lost.
	const publishedAt = isEpisode ? (item as PodcastEpisode).pubDate : (item as YouTubeVideo).publishedAt;
	recordHistory(fm, 'title-history', item.title, fm.title, fm.published ?? publishedAt);
	if (fm.title === undefined) fm.title = item.title;

	if (channelLink) {
		// Named for what the link points at in each medium's own vocabulary — `podcast` on an
		// episode, `channel` on a video — so a Bases column reads naturally instead of showing a
		// generic key. Only rewritten when the channel note actually resolved, so the delete below
		// can't strip a note's only link to its parent.
		fm[isEpisode ? 'podcast' : 'channel'] = channelLink;
		// Drop the old shared key this replaced, so already-refreshed notes don't keep a stale copy.
		delete fm['channel-note'];
	}

	if (isEpisode) {
		const episode = item as PodcastEpisode;
		fm.guid = episode.guid;
		if (episode.link) fm.link = episode.link;
		// One key name across every feed type (podcast `pub-date` / YouTube `published-at` both
		// became `published`), so a single Bases view can sort mixed episodes and videos by date.
		if (episode.pubDate) {
			fm.published = episode.pubDate;
			// Superseded key name, dropped so already-ingested notes don't keep a stale duplicate.
			delete fm['pub-date'];
		}
		if (episode.enclosureUrl) fm['enclosure-url'] = episode.enclosureUrl;
		if (episode.enclosureType) fm['enclosure-type'] = episode.enclosureType;
		writeDuration(fm, episode.durationSeconds);
		if (episode.episodeNumber !== undefined) fm['episode-number'] = episode.episodeNumber;
		if (episode.seasonNumber !== undefined) fm['season-number'] = episode.seasonNumber;
		// podcast:season's `name` attribute — a season's own title, which the number alone can't carry
		// ("The Book of the Dead" rather than "Season 2"). Not used to name the season's folder; see
		// PodcastEpisode.seasonName for why.
		if (episode.seasonName) fm['season-name'] = episode.seasonName;
		if (episode.episodeType) fm['episode-type'] = episode.episodeType;
		if (episode.explicit !== undefined) fm.explicit = episode.explicit;
		if (episode.imageUrl) fm['image-url'] = episode.imageUrl;
		// Where the chapters came from, not the chapters themselves — those are a table in the note
		// body, since a list of five-field objects is exactly what frontmatter can't hold (see the
		// index-aligned Lists below for what that costs). The URL earns its own key regardless: the
		// file lives on the publisher's server and can be edited or withdrawn after publication, so
		// it's what a reader checks the note's table against.
		//
		// Only where there is a file. Podlove's inline chapters have no URL to record and get no key
		// invented for them: the publisher's own `<psc:chapters>` markup is already sitting in this
		// note's `# XML` section, which is the better answer to where the table came from anyway.
		if (episode.chapters?.kind === 'file') fm['chapters-url'] = episode.chapters.url;
		// The same judgement, for the same reason: the transcript itself can't live in frontmatter, but
		// the URL earns its own key as what a reader checks the note's section against — a file on the
		// publisher's server that can be replaced or withdrawn after publication.
		//
		// The *selected* one, not all of them: an episode publishing five language variants gets one
		// key, naming the file this note's section was actually built from. A list would say nothing
		// about which. `transcript-language` and `transcript-type` are deliberately refused — nobody
		// filters a library by transcript mime type, and every <podcast:transcript> element is already
		// sitting verbatim in this note's `# XML` section, which is the better answer anyway.
		if (transcript) fm['transcript-url'] = transcript.url;
		if (episode.alternateEnclosures.length > 0) {
			// Index-aligned flat Lists — same reasoning as categories/funding on channel notes
			// (Obsidian's property type inference doesn't understand arrays of objects). Only
			// the first source URL per alternate is kept: that's the only one playback
			// selection (enclosure-selection.ts) ever reads — the rest are redundant mirrors.
			fm['alternate-enclosure-type'] = episode.alternateEnclosures.map((alt) => alt.type);
			fm['alternate-enclosure-url'] = episode.alternateEnclosures.map((alt) => alt.sources[0] ?? '');
		}
		// Drop the old object-array shape this replaced, so already-refreshed notes don't keep a stale key.
		delete fm['alternate-enclosures'];
	} else {
		const video = item as YouTubeVideo;
		if (video.videoUrl) fm['video-url'] = video.videoUrl;
		if (video.publishedAt) {
			fm.published = video.publishedAt;
			// Superseded key name, dropped so already-ingested notes don't keep a stale duplicate.
			delete fm['published-at'];
		}
		if (video.thumbnailUrl) fm['thumbnail-url'] = video.thumbnailUrl;
		// Write-if-present, not set-or-delete: a back-catalogue video whose shorts lookup didn't answer
		// carries no key rather than a `false` claiming it isn't one. Nothing deletes a key off a note
		// that has a real value, because a walked video is only ever in `items` on the pass that
		// creates it — the Atom window can never re-reach it.
		if (video.isShort !== undefined) fm['is-short'] = video.isShort;
		// The channel that actually uploaded this video, where that is not the feed's own — YouTube's
		// collaborators feature, and otherwise the note would present another channel's upload as this
		// one's with nothing anywhere saying so. Write-if-present, because only the collaborator pass
		// sets it and only where the uploader differs: every ordinary video carries neither field, so
		// every note already in a vault stays byte-identical. A plain string, never a wikilink when the
		// uploader happens to be tracked too — one property holding two shapes is worse in Bases than a
		// missing one, the rule `network` already follows.
		if (video.ownerChannelTitle) fm['uploaded-by'] = video.ownerChannelTitle;
		// Write-if-present, not set-or-delete: a refresh only carries details for videos that didn't
		// already have them (see withVideoDetails), so clearing on absence would wipe the values off
		// every note it had already collected.
		writeDuration(fm, video.durationSeconds);
		// Migration, gated on this refresh having actually re-fetched details — `has-captions` is the
		// one field the API returns for every video without exception, so it marks a real enrichment
		// pass. Without that gate these deletes would run on every refresh and would remove a
		// `keywords` property a user had added themselves.
		if (video.hasCaptions !== undefined) {
			// Both dropped in v3: keywords are hidden SEO metadata nothing here reads, and definition
			// never varies from "hd". Safe to delete outright — only Downlink ever wrote them.
			delete fm.definition;
			delete fm.keywords;
			// v1 put the keywords in Obsidian's reserved `tags` key. Removed by value, so anything the
			// user tagged the note with themselves survives.
			if (video.keywords) pruneKeywordsFromTags(fm, video.keywords);
		}
		if (video.category) fm.category = video.category;
		if (video.hasCaptions !== undefined) fm['has-captions'] = video.hasCaptions;
		if (video.projection) fm.projection = video.projection;
		if (video.license) fm.license = video.license;
		if (video.privacyStatus) fm['privacy-status'] = video.privacyStatus;
		if (video.madeForKids !== undefined) fm['made-for-kids'] = video.madeForKids;
		if (video.liveStartedAt) fm['live-started-at'] = video.liveStartedAt;
		if (video.liveEndedAt) fm['live-ended-at'] = video.liveEndedAt;
	}
}
