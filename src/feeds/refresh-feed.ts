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
import { fetchYouTubeChannelMetadata, requireYouTubeApiKey } from './youtube-api';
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
		if (feed.type === 'podcast') {
			const parsed = parsePodcastFeed(xml);
			items = parsed.episodes;
			await updateChannelNote(plugin, feed, parsed.podcast);
		} else {
			// The Atom feed is only the polling signal here — it's what cheaply answers "are there
			// new videos?" (and it's the sole source of the per-video entries). Everything written
			// to the channel note comes from the Data API, which is why a key is mandatory: see
			// CLAUDE.md and src/feeds/youtube-api.ts.
			const apiKey = requireYouTubeApiKey(plugin.app, plugin.settings.youtubeApiKeySecretId);
			const parsed = parseYouTubeFeed(xml);
			items = parsed.videos;
			await updateYouTubeChannelNote(plugin, feed, await fetchYouTubeChannelMetadata(apiKey, parsed.channel));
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

/** Re-synced on every refresh, mirroring updateChannelNote. Everything past the feed URL comes
 *  from the Data API (the Atom feed carries none of it) — see fetchYouTubeChannelMetadata. Counts
 *  in particular are the reason this can't be a create-once write: they change constantly. */
async function updateYouTubeChannelNote(plugin: DownlinkPlugin, feed: DownlinkFeed, channel: YouTubeChannelMetadata): Promise<void> {
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const channelFile = channelEntry ? plugin.app.vault.getAbstractFileByPath(channelEntry.path) : undefined;
	if (!(channelFile instanceof TFile)) return;

	await plugin.app.fileManager.processFrontMatter(channelFile, (fm: Record<string, unknown>) => {
		fm.title = channel.title;
		fm['feed-url'] = feed.feedUrl;
		if (channel.channelUrl) fm['channel-url'] = channel.channelUrl;
		if (channel.channelId) fm['channel-id'] = channel.channelId;
		if (channel.handle) fm.handle = channel.handle;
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
	// Description (podcast episodes only) becomes the note body up front, under its own H1, so
	// it survives as body content rather than frontmatter — Obsidian renders embedded HTML
	// natively, and the parser already unwraps CDATA down to that raw HTML string. Chapters and
	// transcripts are deferred to their own pass; they'll get their own H1 sections the same way.
	// Written once, here, at creation only — never touched again by updateItemNoteFrontmatter
	// below, per CLAUDE.md's Note Content Safety section.
	const episodeForBody = isEpisode ? (item as PodcastEpisode) : undefined;
	const initialBody = episodeForBody?.description ? `# Show Notes\n\n${episodeForBody.description}\n` : '';
	const file = await vault.create(notePath, initialBody);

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
	fm.title = item.title;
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
		if (episode.durationSeconds !== undefined) fm['duration-seconds'] = episode.durationSeconds;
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
	}
}
