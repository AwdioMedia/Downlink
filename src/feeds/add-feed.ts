// Registers a new feed: creates its folder (vault root) with the channel-level note inside it as
// `index.md`, registers it in the feed registry, then pulls in the initial batch of items via
// refreshFeed.

import DownlinkPlugin from '../main';
import { assignDownlinkId } from '../manifest';
import { DownlinkFeed, DownlinkFeedType } from '../types';
import { fetchFeedXml } from './fetch-feed';
import { parsePodcastFeed } from './podcast-rss-parser';
import { parseYouTubeFeed } from './youtube-feed-parser';
import { refreshFeed } from './refresh-feed';
import { resolveYouTubeFeedUrl } from './resolve-youtube-feed-url';
import { fetchYouTubeChannelMetadata, requireYouTubeApiKey } from './youtube-api';
import { ensureAlias, ensureFolderNoteCssClass, FOLDER_NOTE_BASENAME } from './folder-note';
import { resolveNetworkFolder } from './podcast-network';
import { createUniqueFolder, ensureFolder, sanitizeFileName } from '../utils/vault-paths';

export interface AddFeedOptions {
	/**
	 * Podcast network folder to nest this show's folder under — a path for one that already exists,
	 * or a name the user just typed. Empty/absent means independent, which is the default.
	 * Ignored for YouTube feeds, which organize by channel. See src/feeds/podcast-network.ts.
	 */
	network?: string;
	/** Whether `network` came from the user's keyboard rather than the list of existing ones. */
	networkIsNew?: boolean;
}

export async function addFeed(
	plugin: DownlinkPlugin,
	rawFeedUrl: string,
	type: DownlinkFeedType,
	options: AddFeedOptions = {},
): Promise<DownlinkFeed> {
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

	// A podcast can belong to a network, which is nothing more than the folder its show folder sits
	// in — so it has to exist before the show folder is created inside it. YouTube feeds skip this:
	// they organize by channel, and a channel is already the top of its own tree.
	const networkFolder = type === 'podcast' ? resolveNetworkFolder(options.network, options.networkIsNew ?? false) : '';
	if (networkFolder) await ensureFolder(vault, networkFolder);

	// The folder comes first, because the channel note now lives in it: the feed's folder *is* the
	// channel, and its note is the hub the folder opens (see src/feeds/folder-note.ts).
	const folderName = sanitizeFileName(title);
	const episodeFolderPath = await createUniqueFolder(
		vault,
		networkFolder ? `${networkFolder}/${folderName}` : folderName,
	);

	const channelNoteFile = await vault.create(`${episodeFolderPath}/${FOLDER_NOTE_BASENAME}.md`, '');

	const channelNoteDownlinkId = await assignDownlinkId(plugin.app, plugin.manifestStore, channelNoteFile, {
		contentType: type === 'podcast' ? 'podcast-show' : 'youtube-channel',
		sourceId: feedUrl,
		feedUrl,
	});

	await plugin.app.fileManager.processFrontMatter(channelNoteFile, (fm: Record<string, unknown>) => {
		fm.title = title;
		fm['feed-url'] = feedUrl;
		// `network` is deliberately not written here: it's a link to the network's own note, which the
		// refresh below creates. Writing a bare name first would put two shapes in one property.
		ensureFolderNoteCssClass(fm);
		ensureAlias(fm, title);
	});

	const feed: DownlinkFeed = {
		feedId: crypto.randomUUID(),
		feedUrl,
		type,
		title,
		channelNoteDownlinkId,
		episodeFolderPath,
		// The moment the user subscribed, which nothing else in the vault records — see the field's
		// own note in types.ts.
		addedAt: new Date().toISOString(),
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
