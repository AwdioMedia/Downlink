// Fetches a feed, diffs it against the manifest to find new items, and creates a note per
// new item. Frontmatter is written directly (no Templates core-plugin dependency — see
// CLAUDE.md's Dependencies section for why).

import { Notice, TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { assignDownlinkId } from '../manifest';
import {
	DownlinkFeed,
	DownlinkManifestEntry,
	PodcastEpisode,
	PodcastFeedMetadata,
	YouTubeChannelMetadata,
	YouTubeVideo,
} from '../types';
import { fetchFeedXml } from './fetch-feed';
import { parsePodcastFeed } from './podcast-rss-parser';
import { parseYouTubeFeed } from './youtube-feed-parser';
import {
	fetchChannelPlaylists,
	fetchPlaylistVideoIds,
	fetchVideoCategories,
	fetchYouTubeChannelMetadata,
	fetchYouTubeVideoDetails,
	requireYouTubeApiKey,
} from './youtube-api';
import { formatDuration } from '../utils/duration';
import { ensureFolder, sanitizeFileName, uniqueNotePath } from '../utils/vault-paths';

export async function refreshFeed(plugin: DownlinkPlugin, feedId: string): Promise<void> {
	const feed = plugin.feedRegistry.get(feedId);
	if (!feed) return;

	try {
		const xml = await fetchFeedXml(feed.feedUrl);

		const trackedEntries = plugin.manifestStore
			.getByFeedUrl(feed.feedUrl)
			.filter((entry) => entry.contentType === 'podcast-episode' || entry.contentType === 'youtube-video');

		// A tracked item whose note was deleted (by the user, or lost some other way) is treated
		// as no longer tracked — its stale manifest entry is dropped so the diff below re-creates
		// it as if it were new, as long as it's still present in the live feed. This makes
		// "refresh" restore manually deleted episode/video notes; there's currently no way to
		// permanently drop a single item short of the feed itself removing it upstream.
		const missingEntries = trackedEntries.filter(
			(entry) => !(plugin.app.vault.getAbstractFileByPath(entry.path) instanceof TFile),
		);
		for (const entry of missingEntries) {
			await plugin.manifestStore.unregister(entry.downlinkId);
		}

		const missingIds = new Set(missingEntries.map((entry) => entry.downlinkId));
		const entryBySourceId = new Map(
			trackedEntries.filter((entry) => !missingIds.has(entry.downlinkId)).map((entry) => [entry.sourceId, entry]),
		);

		const isEpisode = feed.type === 'podcast';
		let items: (PodcastEpisode | YouTubeVideo)[];
		/** Set by the YouTube branch, run after the item loop — see the assignment for why. */
		let playlistSync: (() => Promise<void>) | undefined;
		if (feed.type === 'podcast') {
			const parsed = parsePodcastFeed(xml);
			items = parsed.episodes;
			await updateChannelNote(plugin, feed, parsed.podcast);
			// Keeps the dashboard on the show's current name — see the YouTube branch below.
			feed.title = parsed.podcast.title;
		} else {
			// The Atom feed is only the polling signal here — it's what cheaply answers "are there
			// new videos?" (and it's the sole source of the per-video entries). Everything written
			// to the channel note comes from the Data API, which is why a key is mandatory: see
			// CLAUDE.md and src/feeds/youtube-api.ts.
			const apiKey = requireYouTubeApiKey(plugin.app, plugin.settings.youtubeApiKeySecretId);
			const parsed = parseYouTubeFeed(xml);
			items = await withVideoDetails(plugin, apiKey, parsed.videos, entryBySourceId);
			const channel = await fetchYouTubeChannelMetadata(apiKey, parsed.channel);
			await updateYouTubeChannelNote(plugin, feed, channel);
			// Downlink's own bookkeeping, not the user's content, so it tracks the rename: the
			// dashboard, notices and activity log should say what the channel is called now. The
			// channel note's filename and its folder are deliberately left alone — those are the
			// user's to organize, and renaming files under them isn't Downlink's call.
			feed.title = channel.title;
			// Deferred until after the item loop below, so newly created video notes exist to be
			// linked — see the playlistSync call after it.
			playlistSync = () => syncPlaylists(plugin, feed, channel.channelId, apiKey);
		}

		// Every item gets its frontmatter re-synced on every refresh (a corrected <link>, an
		// updated itunes:explicit flag, etc. stay current) — but only newly-seen items get a note
		// body written. An existing note's body is never touched again after creation; see
		// CLAUDE.md's Note Content Safety section for why.
		let newItemCount = 0;
		for (const item of items) {
			const sourceId = isEpisode ? (item as PodcastEpisode).guid : (item as YouTubeVideo).videoId;
			const existingEntry = entryBySourceId.get(sourceId);
			if (existingEntry) {
				await updateItemNoteFrontmatter(plugin, feed, existingEntry, item, isEpisode);
			} else {
				await createItemNote(plugin, feed, item);
				newItemCount++;
			}
		}

		// After the loop: playlist notes link to video notes, and the ones created this cycle only
		// exist as of now.
		if (playlistSync) await playlistSync();

		feed.lastRefreshedAt = new Date().toISOString();
		feed.lastRefreshError = undefined;
		await plugin.feedRegistry.update(feed);

		if (newItemCount > 0) {
			await plugin.activityLog.record({
				feedId: feed.feedId,
				feedTitle: feed.title,
				type: 'items-added',
				message: `Added ${newItemCount} new item${newItemCount === 1 ? '' : 's'}`,
			});
		}

		new Notice(`Downlink: "${feed.title}" refreshed — added ${newItemCount} new item(s).`);
	} catch (error) {
		feed.lastRefreshError = error instanceof Error ? error.message : String(error);
		await plugin.feedRegistry.update(feed);
		await plugin.activityLog.record({
			feedId: feed.feedId,
			feedTitle: feed.title,
			type: 'refresh-error',
			message: feed.lastRefreshError,
		});
		new Notice(`Downlink: failed to refresh "${feed.title}" — ${feed.lastRefreshError}`);
	}
}

/** Re-synced on every refresh (not just at creation) since fields like `complete`, `block`, and
 *  `new-feed-url` can change over a show's lifetime. */
async function updateChannelNote(plugin: DownlinkPlugin, feed: DownlinkFeed, podcast: PodcastFeedMetadata): Promise<void> {
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const channelFile = channelEntry ? plugin.app.vault.getAbstractFileByPath(channelEntry.path) : undefined;
	if (!(channelFile instanceof TFile)) return;

	await plugin.app.fileManager.processFrontMatter(channelFile, (fm: Record<string, unknown>) => {
		// Live, with its history kept — same reasoning as a YouTube channel's: a show is an ongoing
		// entity, and shows do rebrand.
		recordHistory(fm, 'title-history', podcast.title, fm.title, fm.published);
		fm.title = podcast.title;
		fm['feed-url'] = feed.feedUrl;
		if (podcast.namespaces.length > 0) fm.namespaces = podcast.namespaces;
		if (podcast.atomLink) fm['atom-link'] = podcast.atomLink;
		if (podcast.itunesTitle) fm['itunes-title'] = podcast.itunesTitle;
		if (podcast.link) fm.link = podcast.link;
		if (podcast.description) fm.description = podcast.description;
		if (podcast.language) fm.language = podcast.language;
		if (podcast.copyright) fm.copyright = podcast.copyright;
		if (podcast.imageUrl) fm['image-url'] = podcast.imageUrl;
		if (podcast.author) fm.author = podcast.author;
		if (podcast.ownerName) fm['owner-name'] = podcast.ownerName;
		if (podcast.ownerEmail) fm['owner-email'] = podcast.ownerEmail;
		if (podcast.categories.length > 0) {
			// Flattened to "Category > Subcategory" strings: Obsidian's property type inference
			// only understands flat Lists (strings), not arrays of objects. First entry is the
			// primary category — the one Apple Podcasts uses for discovery.
			fm.categories = podcast.categories.map((c) => (c.subcategory ? `${c.category} > ${c.subcategory}` : c.category));
		}
		if (podcast.explicit !== undefined) fm.explicit = podcast.explicit;
		if (podcast.type) fm.type = podcast.type;
		if (podcast.locked !== undefined) fm.locked = podcast.locked;
		if (podcast.guid) fm['podcast-guid'] = podcast.guid;
		if (podcast.podping !== undefined) fm.podping = podcast.podping;
		if (podcast.newFeedUrl) fm['new-feed-url'] = podcast.newFeedUrl;
		if (podcast.block !== undefined) fm.block = podcast.block;
		if (podcast.complete !== undefined) fm.complete = podcast.complete;
		if (podcast.generator) fm.generator = podcast.generator;
		if (podcast.applePodcastsVerify) fm['apple-podcasts-verify'] = podcast.applePodcastsVerify;
		if (podcast.funding.length > 0) {
			// Index-aligned flat Lists — same reasoning as categories above.
			fm['funding-url'] = podcast.funding.map((f) => f.url);
			fm['funding-text'] = podcast.funding.map((f) => f.text ?? '');
		}
		// Drop the old object-array shape this replaced, so already-refreshed notes don't keep a stale key.
		delete fm.funding;
	});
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
		return trackedNoteFrontmatter(plugin, entry)?.['duration-seconds'] === undefined;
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
		return {
			...video,
			durationSeconds: detail.durationSeconds,
			tags: detail.tags,
			category: detail.categoryId ? categories.get(detail.categoryId) : undefined,
			definition: detail.definition,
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
 * Mirrors the channel's own playlists into notes, one per playlist, under a `Playlists` subfolder of
 * the feed's item folder.
 *
 * Membership lives in the playlist note's frontmatter, not its body: it's mutable, and the body is
 * the user's once written (see CLAUDE.md's Note Content Safety). Putting the links here rather than
 * a `playlists` key on every video is also what keeps the write cost bounded — one note per playlist
 * changes, instead of every video that playlist touches. Obsidian resolves frontmatter wikilinks, so
 * a video note still gets its playlists back through backlinks.
 *
 * Only videos already ingested into the vault are linked. A playlist routinely spans a channel's
 * whole history while the feed exposes ~15 videos, so linking every entry would fill notes with
 * hundreds of links to files that don't exist; `item-count` records the playlist's true length so
 * the gap is visible rather than silent.
 *
 * Failures here are swallowed. Playlists are an enrichment — a channel that hides them, or an API
 * hiccup partway through, shouldn't fail a refresh that already ingested the videos correctly.
 */
async function syncPlaylists(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	channelId: string,
	apiKey: string,
): Promise<void> {
	try {
		const playlists = await fetchChannelPlaylists(apiKey, channelId);
		if (playlists.length === 0) return;

		const { vault } = plugin.app;
		const folderPath = `${feed.episodeFolderPath}/Playlists`;
		await ensureFolder(vault, folderPath);

		// videoId -> the note tracking it, so playlist entries can be turned into links.
		const noteByVideoId = new Map(
			plugin.manifestStore
				.getByFeedUrl(feed.feedUrl)
				.filter((entry) => entry.contentType === 'youtube-video')
				.map((entry) => [entry.sourceId, entry]),
		);

		for (const playlist of playlists) {
			const existing = plugin.manifestStore
				.getByFeedUrl(feed.feedUrl)
				.find((entry) => entry.contentType === 'youtube-playlist' && entry.sourceId === playlist.playlistId);

			const tracked = existing ? plugin.app.vault.getAbstractFileByPath(existing.path) : null;
			let file: TFile;
			if (tracked instanceof TFile) {
				file = tracked;
			} else {
				const notePath = uniqueNotePath(vault, `${folderPath}/${sanitizeFileName(playlist.title)}`);
				// Description under its own H1, matching video notes. Written once, at creation.
				file = await vault.create(
					notePath,
					playlist.description ? `# Description\n\n${escapeYouTubeDescription(playlist.description)}\n` : '',
				);
				await assignDownlinkId(plugin.app, plugin.manifestStore, file, {
					contentType: 'youtube-playlist',
					sourceId: playlist.playlistId,
					feedUrl: feed.feedUrl,
				});
			}

			// The playlist's own count is the cheap change detector: re-enumerating every playlist on
			// every refresh would be one call per 50 entries, per playlist, forever. An equal count
			// isn't proof nothing moved (one added and one removed cancels out), but it's the only
			// signal the API offers short of paying that cost every cycle.
			const previousCount = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.['item-count'] as unknown;
			const membershipChanged = previousCount !== playlist.itemCount;

			const videoLinks = membershipChanged
				? (await fetchPlaylistVideoIds(apiKey, playlist.playlistId))
						.map((videoId) => noteByVideoId.get(videoId))
						.filter((entry): entry is DownlinkManifestEntry => entry !== undefined)
						.map((entry) => wikilinkTo(plugin, entry.path, file.path))
						.filter((link): link is string => link !== undefined)
				: undefined;

			await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
				fm.title = playlist.title;
				fm['playlist-id'] = playlist.playlistId;
				fm['playlist-url'] = `https://www.youtube.com/playlist?list=${playlist.playlistId}`;
				if (playlist.publishedAt) fm.published = playlist.publishedAt;
				if (playlist.imageUrl) fm['image-url'] = playlist.imageUrl;
				setOrDelete(fm, 'item-count', playlist.itemCount);

				const channelLink = channelNoteLink(plugin, feed, file.path);
				if (channelLink) fm.channel = channelLink;
				// Only rewritten when the count moved — otherwise the previous list stands, rather than
				// being cleared by a refresh that deliberately didn't look it up.
				if (videoLinks) fm.videos = videoLinks;
			});
		}
	} catch (error) {
		console.error('[Downlink] Failed to sync playlists:', error);
	}
}

/** Shortest wikilink form that still resolves from `sourcePath`, or undefined if the target is gone. */
function wikilinkTo(plugin: DownlinkPlugin, targetPath: string, sourcePath: string): string | undefined {
	const target = plugin.app.vault.getAbstractFileByPath(targetPath);
	if (!(target instanceof TFile)) return undefined;
	return `[[${plugin.app.metadataCache.fileToLinktext(target, sourcePath, true)}]]`;
}

function trackedNoteFrontmatter(
	plugin: DownlinkPlugin,
	entry: DownlinkManifestEntry,
): Record<string, unknown> | undefined {
	const file = plugin.app.vault.getAbstractFileByPath(entry.path);
	if (!(file instanceof TFile)) return undefined;
	return plugin.app.metadataCache.getFileCache(file)?.frontmatter;
}

/** Writes the sortable seconds and the readable timecode together, so the two can't drift apart. */
function writeDuration(fm: Record<string, unknown>, durationSeconds: number | undefined): void {
	if (durationSeconds === undefined) return;
	fm['duration-seconds'] = durationSeconds;
	const formatted = formatDuration(durationSeconds);
	if (formatted) fm.duration = formatted;
}

/** Re-synced on every refresh, mirroring updateChannelNote. Everything past the feed URL comes
 *  from the Data API (the Atom feed carries none of it) — see fetchYouTubeChannelMetadata. Counts
 *  in particular are the reason this can't be a create-once write: they change constantly. */
async function updateYouTubeChannelNote(plugin: DownlinkPlugin, feed: DownlinkFeed, channel: YouTubeChannelMetadata): Promise<void> {
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const channelFile = channelEntry ? plugin.app.vault.getAbstractFileByPath(channelEntry.path) : undefined;
	if (!(channelFile instanceof TFile)) return;

	await plugin.app.fileManager.processFrontMatter(channelFile, (fm: Record<string, unknown>) => {
		// Unlike an item's title, a channel's stays live. A channel is an ongoing entity rather than a
		// published artifact, and its handle in particular has to be current — the old one stops
		// resolving as a URL the moment it's changed, so a stale value is actively broken rather than
		// merely historical. Renames are rare and never A/B tested, so keeping these current costs no
		// churn. What each one used to be is kept alongside.
		recordHistory(fm, 'title-history', channel.title, fm.title, fm.created ?? channel.createdAt);
		fm.title = channel.title;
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

function setOrDelete(fm: Record<string, unknown>, key: string, value: unknown): void {
	if (value === undefined) delete fm[key];
	else fm[key] = value;
}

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

/**
 * Builds a new item note's body: the source description under its own H1 — `# Show Notes` for a
 * podcast episode, `# Description` for a YouTube video, each named in its medium's own vocabulary.
 *
 * The two arrive in different formats, which is why they're not interchangeable. A podcast
 * `<description>` is HTML (the parser already unwrapped its CDATA), and Obsidian renders embedded
 * HTML natively, so it passes through untouched. A YouTube description is plain text, which Obsidian
 * will instead read as Markdown — see escapeYouTubeDescription.
 */
function itemNoteBody(item: PodcastEpisode | YouTubeVideo, isEpisode: boolean): string {
	if (isEpisode) {
		const description = (item as PodcastEpisode).description;
		return description ? `# Show Notes\n\n${description}\n` : '';
	}

	const description = (item as YouTubeVideo).description;
	return description ? `# Description\n\n${escapeYouTubeDescription(description)}\n` : '';
}

/**
 * Neutralizes a leading `#` on any line of a YouTube description.
 *
 * YouTube descriptions are plain text, so Obsidian reads them as Markdown, and a `#` at the start of
 * a line means something there that it didn't mean at the source. Two concrete problems, not just
 * cosmetic ones:
 *
 * - `# ` opens an H1, which would split the `# Description` section in two. The player reads that
 *   section by slicing from its heading to the next H1 (see active-note-sync's readBodySection), so
 *   a heading inside the text would silently truncate the description it's part of.
 * - `#hashtag`, which creators put in descriptions constantly, becomes a real Obsidian tag. Those
 *   land in the vault's global tag namespace, so a few hundred ingested videos would bury the user's
 *   own tags under `#shorts`, `#ad` and whatever else the channel writes.
 *
 * Only the leading `#` is escaped. The rest of the text is left exactly as published — `*`, `_` and
 * `[` can technically be read as Markdown too, but those degrade to slightly-off emphasis rather
 * than to a broken section or a polluted tag pane, and escaping them would litter the user's body
 * text with backslashes for a much smaller gain.
 */
function escapeYouTubeDescription(description: string): string {
	return description.replace(/^(\s*)#/gm, '$1\\#');
}

async function createItemNote(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	item: PodcastEpisode | YouTubeVideo,
): Promise<void> {
	const { vault } = plugin.app;
	const isEpisode = feed.type === 'podcast';
	const sourceId = isEpisode ? (item as PodcastEpisode).guid : (item as YouTubeVideo).videoId;

	// The episode folder can go missing the same way a channel note can (user deletes it, moves
	// it, etc.) — recreate it rather than letting vault.create() below throw ENOENT.
	await ensureFolder(vault, feed.episodeFolderPath);

	const notePath = uniqueNotePath(vault, `${feed.episodeFolderPath}/${sanitizeFileName(item.title)}`);
	// The source's description becomes the note body up front, under its own H1, so it survives as
	// body content rather than frontmatter. Chapters, transcripts and captions are deferred to their
	// own pass; they'll get their own H1 sections the same way. Written once, here, at creation only
	// — never touched again by updateItemNoteFrontmatter below, per CLAUDE.md's Note Content Safety
	// section.
	const file = await vault.create(notePath, itemNoteBody(item, isEpisode));

	await assignDownlinkId(plugin.app, plugin.manifestStore, file, {
		contentType: isEpisode ? 'podcast-episode' : 'youtube-video',
		sourceId,
		feedUrl: feed.feedUrl,
	});

	const channelLink = channelNoteLink(plugin, feed, file.path);
	await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) =>
		applyItemFrontmatter(fm, item, isEpisode, channelLink),
	);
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
): Promise<void> {
	const file = plugin.app.vault.getAbstractFileByPath(entry.path);
	if (!(file instanceof TFile)) return;

	const channelLink = channelNoteLink(plugin, feed, file.path);
	await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) =>
		applyItemFrontmatter(fm, item, isEpisode, channelLink),
	);
}

/**
 * Builds the wikilink an item note stores to point back at its channel-level note. Folders alone
 * can't carry that relationship — a user can move an episode/video note anywhere in the vault —
 * so it lives in the item's own frontmatter, where Obsidian also keeps it correct across renames
 * of the channel note.
 *
 * `fileToLinktext` picks the shortest form that still resolves: the bare basename when it's unique
 * in the vault, the full path when another note shares that name. Returns undefined when the
 * channel note can't be resolved (deleted, or its manifest entry is gone), so a refresh leaves any
 * existing link alone rather than replacing it with a broken one.
 */
function channelNoteLink(plugin: DownlinkPlugin, feed: DownlinkFeed, itemNotePath: string): string | undefined {
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const channelFile = channelEntry ? plugin.app.vault.getAbstractFileByPath(channelEntry.path) : undefined;
	if (!(channelFile instanceof TFile)) return undefined;

	return `[[${plugin.app.metadataCache.fileToLinktext(channelFile, itemNotePath, true)}]]`;
}

function applyItemFrontmatter(
	fm: Record<string, unknown>,
	item: PodcastEpisode | YouTubeVideo,
	isEpisode: boolean,
	channelLink: string | undefined,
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
		if (episode.episodeType) fm['episode-type'] = episode.episodeType;
		if (episode.explicit !== undefined) fm.explicit = episode.explicit;
		if (episode.imageUrl) fm['image-url'] = episode.imageUrl;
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
		fm['is-short'] = video.isShort;
		// Write-if-present, not set-or-delete: a refresh only carries details for videos that didn't
		// already have them (see withVideoDetails), so clearing on absence would wipe the values off
		// every note it had already collected.
		writeDuration(fm, video.durationSeconds);
		if (video.tags) fm.tags = video.tags;
		if (video.category) fm.category = video.category;
		if (video.definition) fm.definition = video.definition;
		if (video.hasCaptions !== undefined) fm['has-captions'] = video.hasCaptions;
		if (video.projection) fm.projection = video.projection;
		if (video.license) fm.license = video.license;
		if (video.privacyStatus) fm['privacy-status'] = video.privacyStatus;
		if (video.madeForKids !== undefined) fm['made-for-kids'] = video.madeForKids;
		if (video.liveStartedAt) fm['live-started-at'] = video.liveStartedAt;
		if (video.liveEndedAt) fm['live-ended-at'] = video.liveEndedAt;
	}
}
