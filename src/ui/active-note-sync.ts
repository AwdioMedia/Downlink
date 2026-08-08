// Keeps the sidebar player passively in sync with whatever Downlink-tracked note is active:
// podcast/YouTube episodes load into the player, podcast-show/youtube-channel notes render a
// non-playable info card. Never forces the sidebar open — if it's closed, this no-ops, so
// browsing unrelated notes never pops a panel open uninvited.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed } from '../types';
import { MediaPlayerView, MEDIA_PLAYER_VIEW_TYPE } from './media-player-view';

export function registerActiveNoteSync(plugin: DownlinkPlugin): void {
	plugin.registerEvent(
		plugin.app.workspace.on('file-open', (file) => {
			if (file) syncNoteToPlayer(plugin, file);
		}),
	);
}

/**
 * Syncs the sidebar player to a specific note. Exported so callers that reveal/create the
 * player leaf outside of a 'file-open' event (e.g. the "Open media player" command, run while
 * a Downlink note is already active) can sync it to whatever's already open — revealing a leaf
 * doesn't itself fire 'file-open', so without this the freshly-opened view just sits empty
 * until the next navigation.
 */
export function syncNoteToPlayer(plugin: DownlinkPlugin, file: TFile): void {
	const entry = plugin.manifestStore.getByPath(file.path);
	if (!entry) return;

	const [leaf] = plugin.app.workspace.getLeavesOfType(MEDIA_PLAYER_VIEW_TYPE);
	const view = leaf?.view;
	if (!(view instanceof MediaPlayerView)) return;

	const fm = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
	if (!fm) return;

	switch (entry.contentType) {
		case 'podcast-episode': {
			const feed = findFeedByUrl(plugin, entry.feedUrl);
			view.loadEpisode(
				{
					title: String(fm.title ?? file.basename),
					// Not stored in episode frontmatter, and unused by playback selection —
					// only the manifest's downlink-id identifies the note, not this field.
					guid: '',
					enclosureUrl: fm['enclosure-url'] as string | undefined,
					enclosureType: fm['enclosure-type'] as string | undefined,
					imageUrl: fm['image-url'] as string | undefined,
					alternateEnclosures: parseAlternateEnclosures(fm['alternate-enclosures']),
					transcripts: [],
				},
				{ feedId: feed?.feedId, channelImageUrl: feed ? getChannelFrontmatterField(plugin, feed, 'image-url') : undefined },
			);
			break;
		}
		case 'youtube-video': {
			view.loadYouTubeVideo({
				videoId: entry.sourceId,
				title: String(fm.title ?? file.basename),
			});
			break;
		}
		case 'podcast-show': {
			view.showChannelInfo({
				title: String(fm.title ?? file.basename),
				imageUrl: fm['image-url'] as string | undefined,
				author: fm.author as string | undefined,
				categories: Array.isArray(fm.categories) ? (fm.categories as string[]) : undefined,
				explicit: typeof fm.explicit === 'boolean' ? fm.explicit : undefined,
				type: fm.type as string | undefined,
				description: fm.description as string | undefined,
			});
			break;
		}
		case 'youtube-channel': {
			view.showChannelInfo({
				title: String(fm.title ?? file.basename),
				link: fm['channel-url'] as string | undefined,
				publishedAt: fm['published-at'] as string | undefined,
			});
			break;
		}
	}
}

function findFeedByUrl(plugin: DownlinkPlugin, feedUrl: string): DownlinkFeed | undefined {
	return Object.values(plugin.feedRegistry.toJSON()).find((feed) => feed.feedUrl === feedUrl);
}

function getChannelFrontmatterField(plugin: DownlinkPlugin, feed: DownlinkFeed, key: string): string | undefined {
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const channelFile = channelEntry ? plugin.app.vault.getAbstractFileByPath(channelEntry.path) : undefined;
	if (!(channelFile instanceof TFile)) return undefined;

	const value = plugin.app.metadataCache.getFileCache(channelFile)?.frontmatter?.[key] as unknown;
	return typeof value === 'string' ? value : undefined;
}

function parseAlternateEnclosures(value: unknown): { type: string; sources: string[] }[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((entry): entry is { type?: unknown; sources?: unknown } => typeof entry === 'object' && entry !== null)
		.map((entry) => ({
			type: typeof entry.type === 'string' ? entry.type : '',
			sources: Array.isArray(entry.sources) ? entry.sources.filter((s): s is string => typeof s === 'string') : [],
		}))
		.filter((alt) => alt.type.length > 0);
}
