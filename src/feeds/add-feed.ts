// Registers a new feed: creates its folder (vault root) with the channel-level note inside it as
// `index.md`, registers it in the feed registry, then pulls in the initial batch of items via
// refreshFeed. A feed this vault already holds the folder of is registered on that folder instead.

import { Notice } from 'obsidian';
import DownlinkPlugin from '../main';
import { assignDownlinkId } from '../manifest';
import { DownlinkFeed, DownlinkFeedType, DownlinkSubfolderStructure, ParsedPodcastFeed, PodcastEpisode } from '../types';
import { fetchFeedXml } from './fetch-feed';
import { parsePodcastFeed } from './podcast-rss-parser';
import { parseYouTubeFeed } from './youtube-feed-parser';
import { isFeedRefreshing, refreshFeed } from './refresh-feed';
import { channelIdFromFeedUrl, resolveYouTubeFeedUrl, youtubeChannelRecord } from './resolve-youtube-feed-url';
import { fetchChannelPlaylists, fetchPlaylistVideoIds, fetchYouTubeChannelMetadata, requireYouTubeApiKey } from './youtube-api';
import { restoreLinkFolders } from './link-folders';
import { PodcastLinkChoices, PodcastPlaylistRow } from './podcast-playlist-link';
import { suggestPodcastForVideos } from './podcast-playlist-match';
import { ensureAlias, ensureFolderNoteCssClass, FOLDER_NOTE_BASENAME } from './folder-note';
import { ensureBaseCssClass } from './folder-note-base';
import { resolveNetworkFolder } from './podcast-network';
import { FeedNote, feedNoteType, findFeedNotes, trackFeedNote } from './recover-notes';
import { feedPublishesSeasons } from './subfolders';
import { createUniqueFolder, ensureFolder, qualifiedFileName, sanitizeFileName } from '../utils/vault-paths';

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
	 * How this feed's item notes should be filed inside its folder. Absent means inherit the vault
	 * default for this medium, and is stored as absent — see DownlinkFeed.subfolderStructure.
	 *
	 * Both mediums. A channel takes it verbatim, with no equivalent of the seasonless gate below: Year
	 * always files something for a channel that has published anything, so there is nothing to refuse.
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
	/**
	 * Asked for a YouTube channel that publishes playlists marked as podcasts in Studio — which podcast
	 * in the vault each one is the video half of. See src/feeds/podcast-playlist-link.ts.
	 *
	 * A callback for the same reason `resolveSeasonlessStructure` is: this module reports the question and
	 * acts on the answer without importing a dialog. Unlike that one it is **not** a gate — an empty map
	 * means "link nothing", and the add carries on regardless, so a caller with no UI simply omits it.
	 */
	resolvePodcastLinks?: (title: string, rows: PodcastPlaylistRow[]) => Promise<PodcastLinkChoices>;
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

	// A podcast's parsed feed is kept rather than read once for its title: its episodes are what say
	// whether the show publishes seasons, which is what the subfolder structure below turns on.
	//
	// A channel's Atom feed isn't fetched at all when the resolved URL names the channel, which is
	// everything resolveYouTubeFeedUrl produces: channels.list answers whether the channel exists, and a
	// bad or unauthorized key surfaces now, while this is still a cancellable "add feed" action, rather
	// than as a refresh error on an already-registered feed. The refresh below is where the feed is
	// first polled, and it reads the Data API instead when YouTube's feed server is down — the failure
	// that answered 500 to the add this was written after. Only a pasted feed URL of another shape
	// (?user=, ?playlist_id=) still has to be read for the channel it names.
	let parsed: ParsedPodcastFeed | undefined;
	let title: string;
	/** The channel's id, kept for the podcast-playlist question below. Only ever set for YouTube. */
	let channelId = '';
	/** The channel's `@handle`, kept for the folder name below. Only ever set for YouTube, and only when the API gave one. */
	let handle: string | undefined;
	if (youtubeApiKey) {
		const named = channelIdFromFeedUrl(feedUrl);
		const base = named ? youtubeChannelRecord(named, feedUrl) : parseYouTubeFeed(await fetchFeedXml(feedUrl)).channel;
		const channel = await fetchYouTubeChannelMetadata(youtubeApiKey, base);
		title = channel.title;
		channelId = channel.channelId;
		handle = channel.handle;
	} else {
		parsed = parsePodcastFeed(await fetchFeedXml(feedUrl));
		title = parsed.podcast.title;
	}

	// The folder Downlink made for this feed before, if it's here: from a Downlink that has since been
	// reinstalled or lost its data file, or from another computer the vault syncs with. Carried on with,
	// or every episode in it would be made again in a `Title (RSS)` beside it.
	const [held] = await findFeedNotes(plugin, feedUrl, type);

	// Settled here, before anything is created, for the reason the YouTube key is checked at the top:
	// this can end in the user cancelling, and cancelling has to leave no folder, note or registry
	// entry behind for them to clean up.
	//
	// Only a podcast is put through `resolveSubfolderStructure`, which exists solely to catch a show
	// filed by a season it doesn't publish. A channel's answer is taken verbatim: Season isn't on offer
	// there, and Year files something for any channel that has published anything.
	const subfolderStructure = parsed
		? await resolveSubfolderStructure(plugin, options, title, parsed.episodes)
		: options.subfolderStructure;

	// Asked here, before anything is created, for the same reason the seasonless question is: it's a
	// dialog, and a dialog in the middle of an add has to be answerable without leaving a half-made feed
	// behind. Ahead of the refresh rather than after it, too — that refresh reads the channel's whole
	// library and can run for minutes, and a question that surfaced at the end of it is one the user has
	// walked away from.
	//
	// Not asked of a channel whose notes are already here: its playlist notes hold the answers, and "Not
	// linked" would clear them.
	const podcastLinks =
		youtubeApiKey && !held
			? await resolvePodcastLinks(plugin, options, youtubeApiKey, channelId, title)
			: undefined;

	// The last moment a link that gives only a note's name is sure to mean one note: this feed brings an
	// `index.md`, and may bring episodes named like another show's. A feed being refreshed right now is left
	// to that refresh, which may be part-way through replacing a section.
	const refreshing = new Set(
		Object.values(plugin.feedRegistry.toJSON())
			.filter((each) => isFeedRefreshing(each.feedId))
			.map((each) => each.feedUrl),
	);
	const settled = Object.values(plugin.manifestStore.toJSON()).filter((entry) => !refreshing.has(entry.feedUrl));
	try {
		await restoreLinkFolders(plugin, settled);
	} catch (error) {
		console.error('[Downlink] Failed to put the folders back into links:', error);
	}

	if (held) await trackFeedNote(plugin, held, feedUrl, type);
	const note = held ?? (await createFeedNote(plugin, feedUrl, type, title, handle, options));

	const feed: DownlinkFeed = {
		feedId: crypto.randomUUID(),
		feedUrl,
		type,
		title,
		channelNoteDownlinkId: note.downlinkId,
		episodeFolderPath: note.folderPath,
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
		message: `Added feed "${feed.title}"${held ? ', using the folder already in the vault' : ''}`,
	});
	// Said out loud, because the folder is wherever it was, whatever network the form asked for.
	if (held) {
		new Notice(
			`Downlink: "${title}" already has a folder in this vault ("${held.folderPath}"), so Downlink is using it rather than making a second one.`,
		);
	}

	// The choices travel into the refresh because it's the pass that writes the playlist notes — they
	// don't exist yet, so there is nothing here to write them to.
	await refreshFeed(plugin, feed.feedId, { podcastLinks });

	return feed;
}

/** Makes a new feed's folder and the note that stands for it. The refresh that follows fills it in. */
async function createFeedNote(
	plugin: DownlinkPlugin,
	feedUrl: string,
	type: DownlinkFeedType,
	title: string,
	handle: string | undefined,
	options: AddFeedOptions,
): Promise<FeedNote> {
	const { vault } = plugin.app;

	// A podcast can belong to a network, which is nothing more than the folder its show folder sits
	// in — so it has to exist before the show folder is created inside it. YouTube feeds skip this:
	// they organize by channel, and a channel is already the top of its own tree.
	const networkFolder = type === 'podcast' ? resolveNetworkFolder(options.network, options.networkIsNew ?? false) : '';
	if (networkFolder) await ensureFolder(vault, networkFolder);

	// The folder comes first, because the channel note now lives in it: the feed's folder *is* the
	// channel, and its note is the hub the folder opens (see src/feeds/folder-note.ts).
	//
	// Its name is the title, and only when that's already taken — a podcast and its YouTube simulcast
	// share a title by design — does it say what kind of feed this is: `Title (@handle)` for a channel,
	// `Title (RSS)` for a show, with ` 2` left as the last resort for a name the user already holds.
	// Collision-only so nothing changes for the vault that never collides, and so the pair sorts
	// together in the explorer (a bare `@handle` sorts above every letter, far from its twin). `RSS`
	// rather than `Podcast` because it's shorter and names the source. The handle is read once, here:
	// a channel that later changes it keeps its folder, the same rule a renamed title follows.
	const qualifier = type === 'youtube' ? (handle?.trim() || 'YouTube') : 'RSS';
	const parent = networkFolder ? `${networkFolder}/` : '';
	const folderPath = await createUniqueFolder(
		vault,
		`${parent}${sanitizeFileName(title)}`,
		`${parent}${qualifiedFileName(title, qualifier)}`,
	);

	const file = await vault.create(`${folderPath}/${FOLDER_NOTE_BASENAME}.md`, '');

	const downlinkId = await assignDownlinkId(plugin.app, plugin.manifestStore, file, {
		contentType: feedNoteType(type),
		sourceId: feedUrl,
		feedUrl,
	});

	await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
		fm.title = title;
		fm['feed-url'] = feedUrl;
		// `network` is deliberately not written here: it's a link to the network's own note, which the
		// refresh below creates. Writing a bare name first would put two shapes in one property.
		ensureFolderNoteCssClass(fm);
		ensureBaseCssClass(fm);
		ensureAlias(fm, title);
	});

	return { file, downlinkId, folderPath };
}

/**
 * Asks which podcast each of the channel's podcast-marked playlists belongs to.
 *
 * Costs one `playlists.list` call, plus ceil(N/50) per *podcast* playlist to read the video ids a
 * suggestion is made from. That's a few units for the one to three playlists a channel marks, and it is
 * knowingly paid twice — the refresh a moment later enumerates the same playlists, now in the
 * collaborator pass, whose answer syncPlaylists then reuses rather than making a third read. Reusing
 * *this* pass's ids on top would mean threading them through a refresh that hasn't started yet, to
 * save a few units once per feed.
 *
 * Every failure here degrades to no question at all: the playlists are enrichment, and a channel that
 * can't be asked about should still be added.
 */
async function resolvePodcastLinks(
	plugin: DownlinkPlugin,
	options: AddFeedOptions,
	apiKey: string,
	channelId: string,
	title: string,
): Promise<PodcastLinkChoices | undefined> {
	if (!options.resolvePodcastLinks || !channelId) return undefined;

	try {
		// `isPodcast === true` specifically: undefined means YouTube didn't say, which is not a yes.
		const podcastPlaylists = (await fetchChannelPlaylists(apiKey, channelId)).filter(
			(playlist) => playlist.isPodcast === true,
		);
		if (podcastPlaylists.length === 0) return undefined;

		const rows: PodcastPlaylistRow[] = [];
		for (const playlist of podcastPlaylists) {
			const videoIds = new Set(await fetchPlaylistVideoIds(apiKey, playlist.playlistId));
			rows.push({
				playlistId: playlist.playlistId,
				title: playlist.title,
				itemCount: playlist.itemCount,
				suggestion: await suggestPodcastForVideos(plugin, videoIds),
			});
		}

		return await options.resolvePodcastLinks(title, rows);
	} catch (error) {
		console.error(`[Downlink] Couldn't read "${title}"'s playlists to ask about podcast links.`, error);
		return undefined;
	}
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
