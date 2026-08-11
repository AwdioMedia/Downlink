// Registers a new feed: creates its channel-level note (in the shared channel-notes folder)
// and its episode folder (vault root), registers it in the feed registry, then pulls in the
// initial batch of items via refreshFeed.

import DownlinkPlugin from '../main';
import { assignDownlinkId } from '../manifest';
import { DownlinkFeed, DownlinkFeedType } from '../types';
import { fetchFeedXml } from './fetch-feed';
import { parsePodcastFeed } from './podcast-rss-parser';
import { parseYouTubeFeed } from './youtube-feed-parser';
import { refreshFeed } from './refresh-feed';
import { resolveYouTubeFeedUrl } from './resolve-youtube-feed-url';
import { fetchYouTubeChannelMetadata, requireYouTubeApiKey } from './youtube-api';
import { createUniqueFolder, ensureFolder, sanitizeFileName, uniqueNotePath } from '../utils/vault-paths';

export async function addFeed(plugin: DownlinkPlugin, rawFeedUrl: string, type: DownlinkFeedType): Promise<DownlinkFeed> {
	// Checked before anything is created: a YouTube feed with no key can't be ingested at all, and
	// failing here leaves no half-made note/folder/registry entry behind for the user to clean up.
	const youtubeApiKey =
		type === 'youtube' ? requireYouTubeApiKey(plugin.app, plugin.settings.youtubeApiKeySecretId) : undefined;

	const feedUrl = youtubeApiKey ? await resolveYouTubeFeedUrl(rawFeedUrl, youtubeApiKey) : rawFeedUrl;

	const existing = plugin.feedRegistry.getByFeedUrl(feedUrl);
	if (existing) {
		throw new Error(`Already subscribed to "${existing.title}".`);
	}

	const xml = await fetchFeedXml(feedUrl);
	// The YouTube branch calls the API here rather than trusting the feed's <title>, so a bad or
	// unauthorized key surfaces now — while this is still a cancellable "add feed" action — instead
	// of first appearing as a refresh error on an already-registered feed.
	const title = youtubeApiKey
		? (await fetchYouTubeChannelMetadata(youtubeApiKey, parseYouTubeFeed(xml).channel)).title
		: parsePodcastFeed(xml).podcast.title;

	const { vault } = plugin.app;
	await ensureFolder(vault, plugin.settings.channelNotesFolder);

	const channelNotePath = uniqueNotePath(vault, `${plugin.settings.channelNotesFolder}/${sanitizeFileName(title)}`);
	const channelNoteFile = await vault.create(channelNotePath, '');

	const channelNoteDownlinkId = await assignDownlinkId(plugin.app, plugin.manifestStore, channelNoteFile, {
		contentType: type === 'podcast' ? 'podcast-show' : 'youtube-channel',
		sourceId: feedUrl,
		feedUrl,
	});

	await plugin.app.fileManager.processFrontMatter(channelNoteFile, (fm: Record<string, unknown>) => {
		fm.title = title;
		fm['feed-url'] = feedUrl;
	});

	const episodeFolderPath = await createUniqueFolder(vault, sanitizeFileName(title));

	const feed: DownlinkFeed = {
		feedId: crypto.randomUUID(),
		feedUrl,
		type,
		title,
		channelNoteDownlinkId,
		episodeFolderPath,
	};

	await plugin.feedRegistry.register(feed);
	await plugin.activityLog.record({
		feedId: feed.feedId,
		feedTitle: feed.title,
		type: 'feed-added',
		message: `Added feed "${feed.title}"`,
	});

	await refreshFeed(plugin, feed.feedId);

	return feed;
}
