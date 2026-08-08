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
			const parsed = parseYouTubeFeed(xml);
			items = parsed.videos;
			await updateYouTubeChannelNote(plugin, feed, parsed.channel);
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
				await updateItemNoteFrontmatter(plugin, existingEntry, item, isEpisode);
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

/** Re-synced on every refresh, mirroring updateChannelNote. YouTube's public Atom feed exposes
 *  far less than podcast RSS (no channel art or description at all), so this is deliberately thin. */
async function updateYouTubeChannelNote(plugin: DownlinkPlugin, feed: DownlinkFeed, channel: YouTubeChannelMetadata): Promise<void> {
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const channelFile = channelEntry ? plugin.app.vault.getAbstractFileByPath(channelEntry.path) : undefined;
	if (!(channelFile instanceof TFile)) return;

	await plugin.app.fileManager.processFrontMatter(channelFile, (fm: Record<string, unknown>) => {
		fm.title = channel.title;
		fm['feed-url'] = feed.feedUrl;
		if (channel.channelUrl) fm['channel-url'] = channel.channelUrl;
		if (channel.publishedAt) fm['published-at'] = channel.publishedAt;
	});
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

	await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => applyItemFrontmatter(fm, item, isEpisode));
}

/** Re-syncs an already-tracked item note's frontmatter on every refresh (a corrected <link>, an
 *  updated itunes:explicit flag, etc. stay current after publish) — but never touches the note
 *  body, which is the user's markdown to edit freely. See CLAUDE.md's Note Content Safety section. */
async function updateItemNoteFrontmatter(
	plugin: DownlinkPlugin,
	entry: DownlinkManifestEntry,
	item: PodcastEpisode | YouTubeVideo,
	isEpisode: boolean,
): Promise<void> {
	const file = plugin.app.vault.getAbstractFileByPath(entry.path);
	if (!(file instanceof TFile)) return;

	await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => applyItemFrontmatter(fm, item, isEpisode));
}

function applyItemFrontmatter(fm: Record<string, unknown>, item: PodcastEpisode | YouTubeVideo, isEpisode: boolean): void {
	fm.title = item.title;

	if (isEpisode) {
		const episode = item as PodcastEpisode;
		fm.guid = episode.guid;
		if (episode.link) fm.link = episode.link;
		if (episode.pubDate) fm['pub-date'] = episode.pubDate;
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
		if (video.publishedAt) fm['published-at'] = video.publishedAt;
		if (video.thumbnailUrl) fm['thumbnail-url'] = video.thumbnailUrl;
		fm['is-short'] = video.isShort;
	}
}
