// Registers a new feed: creates its folder (vault root) with the channel-level note inside it as
// `index.md`, registers it in the feed registry, then pulls in the initial batch of items via
// refreshFeed.

import DownlinkPlugin from '../main';
import { assignDownlinkId } from '../manifest';
import { DownlinkFeed, DownlinkFeedType, DownlinkSubfolderStructure, ParsedPodcastFeed, PodcastEpisode } from '../types';
import { fetchFeedXml } from './fetch-feed';
import { parsePodcastFeed } from './podcast-rss-parser';
import { parseYouTubeFeed } from './youtube-feed-parser';
import { refreshFeed } from './refresh-feed';
import { resolveYouTubeFeedUrl } from './resolve-youtube-feed-url';
import { fetchYouTubeChannelMetadata, requireYouTubeApiKey } from './youtube-api';
import { ensureAlias, ensureFolderNoteCssClass, FOLDER_NOTE_BASENAME } from './folder-note';
import { resolveNetworkFolder } from './podcast-network';
import { feedPublishesSeasons } from './subfolders';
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
	/**
	 * How this show's episode notes should be filed inside its folder. Absent means inherit the vault
	 * default, and is stored as absent — see DownlinkFeed.subfolderStructure. Ignored for YouTube.
	 */
	subfolderStructure?: DownlinkSubfolderStructure;
	/**
	 * Asked when the effective structure is `seasons` and the feed turns out to publish no season
	 * metadata at all. Returning a structure files the show that way instead; returning undefined
	 * cancels the whole add.
	 *
	 * A callback so this module stays free of modals, the same separation `network` above keeps: the
	 * UI reports a choice, addFeed acts on it. Absent — a caller with no UI to ask through — falls
	 * back to filing the show flat, which is what `seasons` would have done for it anyway.
	 */
	resolveSeasonlessStructure?: (title: string) => Promise<DownlinkSubfolderStructure | undefined>;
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

	// A podcast's parsed feed is kept rather than read once for its title: its episodes are what say
	// whether the show publishes seasons, which is what the subfolder structure below turns on.
	//
	// The YouTube branch calls the API for the title rather than trusting the feed's <title>, so a bad
	// or unauthorized key surfaces now — while this is still a cancellable "add feed" action — instead
	// of first appearing as a refresh error on an already-registered feed.
	let parsed: ParsedPodcastFeed | undefined;
	let title: string;
	if (youtubeApiKey) {
		title = (await fetchYouTubeChannelMetadata(youtubeApiKey, parseYouTubeFeed(xml).channel)).title;
	} else {
		parsed = parsePodcastFeed(xml);
		title = parsed.podcast.title;
	}

	// Settled here, before anything is created, for the reason the YouTube key is checked at the top:
	// this can end in the user cancelling, and cancelling has to leave no folder, note or registry
	// entry behind for them to clean up. Only ever set for a podcast, since `parsed` is.
	const subfolderStructure = parsed
		? await resolveSubfolderStructure(plugin, options, title, parsed.episodes)
		: undefined;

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
		// Left off entirely when the user took the vault default, which is what keeps this feed
		// following it later. Present only where they chose for this show specifically — including the
		// re-choice a seasonless feed forces.
		...(subfolderStructure ? { subfolderStructure } : {}),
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

/**
 * What to store as this show's subfolder structure — undefined to inherit the vault default.
 *
 * The whole of the work here is the seasonless case. Filing a show with no season metadata by season
 * isn't destructive (every episode resolves to no folder and lands in the show's own, which is what
 * Flat does) but it reads as the setting having silently failed, and the user can't tell whether
 * Downlink or the publisher is at fault. So the choice goes back to them, with the reason, while
 * this is still a cancellable action.
 *
 * The re-choice is stored **explicitly**, unlike a plain "use default" pick: the vault default is
 * what just failed for this show, so re-attaching it to that default would only ask the same question
 * again on some future refresh.
 */
async function resolveSubfolderStructure(
	plugin: DownlinkPlugin,
	options: AddFeedOptions,
	title: string,
	episodes: PodcastEpisode[],
): Promise<DownlinkSubfolderStructure | undefined> {
	const chosen = options.subfolderStructure;
	const effective = chosen ?? plugin.settings.subfolderStructure;
	if (effective !== 'seasons' || feedPublishesSeasons(episodes)) return chosen;

	// No way to ask (a caller with no UI attached): file it flat, which is what `seasons` would have
	// amounted to for this feed anyway, rather than failing an add over a folder layout.
	if (!options.resolveSeasonlessStructure) return 'flat';

	const replacement = await options.resolveSeasonlessStructure(title);
	if (!replacement) throw new Error(`Adding "${title}" was cancelled.`);
	return replacement;
}
