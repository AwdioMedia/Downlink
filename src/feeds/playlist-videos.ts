// The video notes a playlist note's `videos` list names, resolved back through the manifest.
//
// Its own module so the two link modules can both read it without importing each other at runtime:
// podcast-playlist-link.ts uses it for a suggestion's video ids, episode-video-link.ts for the videos
// an item-level pass tries — and the second is called from the first, so a shared helper in either
// would close a cycle. It costs no API call at all: the list is what the last playlist sync wrote, and
// a video it names that the vault doesn't track is dropped rather than guessed at.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkManifestEntry } from '../types';
import { resolveLink } from '../utils/wikilinks';

/**
 * The tracked video notes behind a playlist note's `videos` links, in the list's own order.
 *
 * Read off the metadata cache, so a playlist note written moments ago answers with its previous
 * list — a caller with the fresh membership in hand lays it over this (see
 * `EpisodeLinkInputs.membership`).
 */
export function playlistVideoEntries(plugin: DownlinkPlugin, playlistNotePath: string): DownlinkManifestEntry[] {
	const file = plugin.app.vault.getAbstractFileByPath(playlistNotePath);
	if (!(file instanceof TFile)) return [];

	const videos: unknown = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.videos;
	if (!Array.isArray(videos)) return [];

	const entries: DownlinkManifestEntry[] = [];
	for (const raw of videos) {
		if (typeof raw !== 'string') continue;
		const target = resolveLink(plugin, raw, file.path);
		const video = target ? plugin.manifestStore.getByPath(target.path) : undefined;
		if (video?.contentType === 'youtube-video') entries.push(video);
	}
	return entries;
}
