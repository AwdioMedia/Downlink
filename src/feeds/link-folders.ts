// Putting the folder back into links Obsidian has shortened.
//
// Downlink writes every link between its notes with the folder in it (see src/utils/wikilinks.ts), but
// that isn't the last word on it: when a note is moved or renamed, Obsidian rewrites the links to it in
// the user's link format, and the default one leaves the folder out while no other note has the name.
// Reorganizing a show or renaming its folder does that to every link at once. Most of them no refresh
// writes again: a video is linked to its episode once, and an item that has left its feed isn't touched.

import DownlinkPlugin from '../main';
import { DownlinkManifestEntry } from '../types';
import { aliasedWikilink, resolveUnambiguousLink } from '../utils/wikilinks';
import { EPISODE_LINK_KEY, LINKED_VIDEOS_KEY } from './episode-video-link';
import { stampModifiedTime } from './note-dates';
import { VIDEO_PLAYLISTS_KEY } from './playlist-videos';
import { LINKED_PLAYLISTS_KEY, PODCAST_LINK_KEY } from './podcast-playlist-link';

/** The properties Downlink keeps links to its own notes in. A link anywhere else is the user's. */
const LINK_KEYS = [
	PODCAST_LINK_KEY,
	'channel',
	'network',
	'podcasts',
	VIDEO_PLAYLISTS_KEY,
	LINKED_PLAYLISTS_KEY,
	EPISODE_LINK_KEY,
	LINKED_VIDEOS_KEY,
];

/**
 * Rewrites the links in these notes that give only a name, while that name still means one note. Once two
 * notes have it there's no telling which was meant, and the link is left as it is.
 *
 * Off the metadata cache, and a note with nothing to put right isn't written, so an ordinary refresh pays
 * a few lookups per note. **Never ahead of a pass that replaces a section**: those slice at offsets the
 * cache read before this write (see `replaceSection`), and a longer link moves everything below it.
 */
export async function restoreLinkFolders(plugin: DownlinkPlugin, entries: DownlinkManifestEntry[]): Promise<void> {
	for (const entry of entries) {
		if (plugin.unloaded) return;
		const file = plugin.manifestStore.fileOf(entry);
		const frontmatter = file && plugin.app.metadataCache.getFileCache(file)?.frontmatter;
		if (!file || !frontmatter || !restoreIn(plugin, { ...frontmatter }, file.path)) continue;

		await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
			restoreIn(plugin, fm, file.path);
		});
		await stampModifiedTime(plugin, file, frontmatter.published);
	}
}

/** Puts right what it can in a frontmatter object, in place; true when that changed anything. */
function restoreIn(plugin: DownlinkPlugin, fm: Record<string, unknown>, sourcePath: string): boolean {
	let changed = false;
	const restored = (value: unknown): unknown => {
		const link = withFolder(plugin, value, sourcePath);
		if (link === undefined || link === value) return value;
		changed = true;
		return link;
	};
	for (const key of LINK_KEYS) {
		const value = fm[key];
		if (Array.isArray(value)) fm[key] = value.map(restored);
		else if (value !== undefined) fm[key] = restored(value);
	}
	return changed;
}

/** A link that gives only the name of a note Downlink tracks, with its folder; undefined for anything else. */
function withFolder(plugin: DownlinkPlugin, value: unknown, sourcePath: string): string | undefined {
	const parts = typeof value === 'string' ? /^\[\[([^\]|/]+)(?:\|([^\]]*))?\]\]$/.exec(value.trim()) : null;
	if (!parts) return undefined;
	const target = resolveUnambiguousLink(plugin, parts[0], sourcePath);
	if (!target || !plugin.manifestStore.getByPath(target.path)) return undefined;
	return aliasedWikilink(plugin, target, sourcePath, parts[2] ?? target.basename);
}
