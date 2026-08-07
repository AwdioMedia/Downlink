// Fetches a feed, diffs it against the manifest to find new items, and creates a note per
// new item. Frontmatter is written directly (no Templates core-plugin dependency — see
// CLAUDE.md's Dependencies section for why).

import { Notice } from 'obsidian';
import DownlinkPlugin from '../main';
import { assignDownlinkId } from '../manifest';
import { DownlinkFeed, PodcastEpisode, YouTubeVideo } from '../types';
import { fetchFeedXml } from './fetch-feed';
import { parsePodcastFeed } from './podcast-rss-parser';
import { parseYouTubeFeed } from './youtube-feed-parser';
import { sanitizeFileName, uniqueNotePath } from '../utils/vault-paths';

export async function refreshFeed(plugin: DownlinkPlugin, feedId: string): Promise<void> {
	const feed = plugin.feedRegistry.get(feedId);
	if (!feed) return;

	try {
		const xml = await fetchFeedXml(feed.feedUrl);
		const trackedSourceIds = new Set(
			plugin.manifestStore
				.getByFeedUrl(feed.feedUrl)
				.filter((entry) => entry.contentType === 'podcast-episode' || entry.contentType === 'youtube-video')
				.map((entry) => entry.sourceId),
		);

		const newItems: (PodcastEpisode | YouTubeVideo)[] =
			feed.type === 'podcast'
				? parsePodcastFeed(xml).episodes.filter((episode) => !trackedSourceIds.has(episode.guid))
				: parseYouTubeFeed(xml).videos.filter((video) => !trackedSourceIds.has(video.videoId));

		for (const item of newItems) {
			await createItemNote(plugin, feed, item);
		}

		feed.lastRefreshedAt = new Date().toISOString();
		feed.lastRefreshError = undefined;
		await plugin.feedRegistry.update(feed);

		if (newItems.length > 0) {
			await plugin.activityLog.record({
				feedId: feed.feedId,
				feedTitle: feed.title,
				type: 'items-added',
				message: `Added ${newItems.length} new item${newItems.length === 1 ? '' : 's'}`,
			});
		}

		new Notice(`Downlink: "${feed.title}" refreshed — added ${newItems.length} new item(s).`);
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

async function createItemNote(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	item: PodcastEpisode | YouTubeVideo,
): Promise<void> {
	const { vault } = plugin.app;
	const isEpisode = feed.type === 'podcast';
	const sourceId = isEpisode ? (item as PodcastEpisode).guid : (item as YouTubeVideo).videoId;

	const notePath = uniqueNotePath(vault, `${feed.episodeFolderPath}/${sanitizeFileName(item.title)}`);
	const file = await vault.create(notePath, '');

	await assignDownlinkId(plugin.app, plugin.manifestStore, file, {
		contentType: isEpisode ? 'podcast-episode' : 'youtube-video',
		sourceId,
		feedUrl: feed.feedUrl,
	});

	await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
		fm.title = item.title;

		if (isEpisode) {
			const episode = item as PodcastEpisode;
			if (episode.pubDate) fm['pub-date'] = episode.pubDate;
			if (episode.enclosureUrl) fm['enclosure-url'] = episode.enclosureUrl;
			if (episode.enclosureType) fm['enclosure-type'] = episode.enclosureType;
			if (episode.durationSeconds !== undefined) fm['duration-seconds'] = episode.durationSeconds;
			if (episode.episodeNumber !== undefined) fm['episode-number'] = episode.episodeNumber;
			if (episode.seasonNumber !== undefined) fm['season-number'] = episode.seasonNumber;
			if (episode.imageUrl) fm['image-url'] = episode.imageUrl;
			if (episode.alternateEnclosures.length > 0) {
				fm['alternate-enclosures'] = episode.alternateEnclosures.map((alt) => ({
					type: alt.type,
					sources: alt.sources,
				}));
			}
		} else {
			const video = item as YouTubeVideo;
			if (video.videoUrl) fm['video-url'] = video.videoUrl;
			if (video.publishedAt) fm['published-at'] = video.publishedAt;
			if (video.thumbnailUrl) fm['thumbnail-url'] = video.thumbnailUrl;
			fm['is-short'] = video.isShort;
		}
	});
}
