// The two directions of one relationship: which playlists hold a video, and which videos a playlist
// holds.
//
// Membership is recorded on the *video* note, as a `playlists` list of wikilinks to the playlist notes
// containing it. It sat on the playlist note as a `videos` list until a channel of any size made that
// note a wall of YAML the reader had to scroll past to reach the Base block the note exists to anchor —
// the same problem the Shorts folder note already settles by carrying a count and no list. What makes
// the inversion affordable is that nothing is rewritten unless it differs (see `sameLinks`) and nothing
// is looked at at all unless some playlist's membership actually moved.
//
// Its own module so the two link modules can both read it without importing each other at runtime:
// podcast-playlist-link.ts uses it for a suggestion's video ids, episode-video-link.ts for the videos
// an item-level pass tries — and the second is called from the first, so a shared helper in either
// would close a cycle. It costs no API call at all: every answer comes off the manifest and the
// metadata cache.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry } from '../types';
import { resolveLink, wikilinkTo } from '../utils/wikilinks';
import { stampModifiedTime } from './note-dates';

/** The key on a video note naming the playlists that hold it. */
export const VIDEO_PLAYLISTS_KEY = 'playlists';

/** Playlist note path -> the tracked video notes in it. */
export type PlaylistMembership = Map<string, DownlinkManifestEntry[]>;

/**
 * Writes each video note's `playlists` key from the playlists whose membership this pass knows.
 *
 * `known` is keyed by playlist note path and holds only the playlists actually looked up — the ones
 * whose `item-count` moved, plus, for as long as any vault still carries one, the ones read off a
 * legacy `videos` list. A playlist absent from it is one nobody asked about, so whatever claim the
 * video note already records for it stands: this pass rewrites the playlists it knows and preserves
 * the rest, rather than rewriting the key wholesale from a partial answer.
 *
 * An empty `known` is the steady state and returns immediately. No playlist's membership moved, so no
 * video's list can have — which is what keeps an ordinary refresh from reading a channel's whole
 * library to decide nothing.
 *
 * No `suspendSaves` here, unlike the shorts sweep: these are frontmatter writes rather than renames or
 * manifest registrations, so none of them costs a `data.json` write.
 */
export async function syncVideoPlaylists(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	known: PlaylistMembership,
): Promise<void> {
	if (known.size === 0) return;

	/** Video note path -> the known playlists holding it. */
	const wanted = new Map<string, string[]>();
	for (const [playlistPath, entries] of known) {
		for (const entry of entries) {
			const holders = wanted.get(entry.path) ?? [];
			holders.push(playlistPath);
			wanted.set(entry.path, holders);
		}
	}

	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'youtube-video') continue;
		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;

		const frontmatter = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
		const current: unknown = frontmatter?.[VIDEO_PLAYLISTS_KEY];

		const paths = new Set(wanted.get(file.path) ?? []);
		if (Array.isArray(current)) {
			for (const raw of current) {
				if (typeof raw !== 'string') continue;
				const target = resolveLink(plugin, raw, file.path);
				// Dropped when it no longer resolves, or no longer names a playlist Downlink tracks; kept
				// when this pass had nothing to say about that playlist.
				if (!target || known.has(target.path)) continue;
				if (plugin.manifestStore.getByPath(target.path)?.contentType !== 'youtube-playlist') continue;
				paths.add(target.path);
			}
		}

		// Sorted by path with a bare sort, for the reason linkedPlaylistPaths states: localeCompare is
		// ICU-dependent, and two machines sharing a vault ordering one list two ways is a refresh that
		// rewrites the key for nothing.
		const links = [...paths]
			.sort()
			.map((path) => wikilinkTo(plugin, path, file.path))
			.filter((link): link is string => link !== undefined);
		if (sameLinks(current, links)) continue;

		await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
			if (links.length > 0) fm[VIDEO_PLAYLISTS_KEY] = links;
			else delete fm[VIDEO_PLAYLISTS_KEY];
		});
		// Matters more here than in the item loop: a back-catalogue video is a note no refresh ever walks
		// again, so an mtime let float to now would stand until the user ran the repair command.
		await stampModifiedTime(plugin, file, frontmatter?.published);
	}
}

/** Whether the note already holds exactly these links, in this order. */
function sameLinks(current: unknown, links: string[]): boolean {
	if (!Array.isArray(current)) return current === undefined && links.length === 0;
	return current.length === links.length && current.every((value, index) => value === links[index]);
}

/**
 * The membership of every playlist the given feeds' video notes name, read in one pass.
 *
 * A caller asking about many playlists builds this once rather than paying a scan per playlist — which
 * is what the suggestion pickers and the item-level link pass do, since both loop over every podcast
 * playlist they can see.
 */
export function playlistMembershipIndex(plugin: DownlinkPlugin, feedUrls: Iterable<string>): PlaylistMembership {
	const index: PlaylistMembership = new Map();

	for (const feedUrl of new Set(feedUrls)) {
		if (!feedUrl) continue;
		for (const entry of plugin.manifestStore.getByFeedUrl(feedUrl)) {
			if (entry.contentType !== 'youtube-video') continue;
			const file = plugin.app.vault.getAbstractFileByPath(entry.path);
			if (!(file instanceof TFile)) continue;

			const raw: unknown = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.[VIDEO_PLAYLISTS_KEY];
			if (!Array.isArray(raw)) continue;
			for (const value of raw) {
				if (typeof value !== 'string') continue;
				const target = resolveLink(plugin, value, file.path);
				if (!target) continue;
				const held = index.get(target.path) ?? [];
				held.push(entry);
				index.set(target.path, held);
			}
		}
	}

	return index;
}

/**
 * The same index, for a caller holding playlist *note paths* rather than channel feed urls — which
 * is what the link pass and both suggestion pickers have. Playlists of the same channel collapse to
 * one scan.
 */
export function membershipForPlaylists(
	plugin: DownlinkPlugin,
	playlistNotePaths: Iterable<string>,
): PlaylistMembership {
	const feedUrls: string[] = [];
	for (const path of playlistNotePaths) {
		const entry = plugin.manifestStore.getByPath(path);
		if (entry?.contentType === 'youtube-playlist') feedUrls.push(entry.feedUrl);
	}
	return playlistMembershipIndex(plugin, feedUrls);
}

/**
 * The tracked video notes a playlist holds, found by asking the videos rather than the playlist.
 *
 * Read off the metadata cache, so a video note written moments ago answers with its previous list — a
 * caller with the fresh membership in hand lays it over this (see `EpisodeLinkInputs.membership`).
 *
 * The order is the manifest's, not the playlist's. Nothing reads it as an order today — every caller
 * deduplicates into a `Map` or a `Set` — and a flat `playlists` list on a video cannot carry a position
 * within a playlist; see ROADMAP.md's Playlist view for where that gets picked up.
 *
 * Pass `index` when asking about more than one playlist, or this scans the channel's videos per call.
 */
export function playlistVideoEntries(
	plugin: DownlinkPlugin,
	playlistNotePath: string,
	index?: PlaylistMembership,
): DownlinkManifestEntry[] {
	if (index) return index.get(playlistNotePath) ?? [];

	const playlist = plugin.manifestStore.getByPath(playlistNotePath);
	if (playlist?.contentType !== 'youtube-playlist') return [];
	return playlistMembershipIndex(plugin, [playlist.feedUrl]).get(playlistNotePath) ?? [];
}

/**
 * The membership a playlist note's own `videos` list records, for the one refresh that inverts it.
 *
 * `undefined` means the note carries no list at all, which covers both a note written since the
 * inversion and one whose list has already been converted — distinct from an empty list, which is a
 * playlist known to hold nothing the vault tracks.
 *
 * Deletable along with the rest of the `videos` handling once vaults have moved past it, the shape
 * `legacyYouTubeDescription` and `pruneKeywordsFromTags` already have.
 */
export function videosListEntries(plugin: DownlinkPlugin, file: TFile): DownlinkManifestEntry[] | undefined {
	const videos: unknown = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.videos;
	if (!Array.isArray(videos)) return undefined;

	const entries: DownlinkManifestEntry[] = [];
	for (const raw of videos) {
		if (typeof raw !== 'string') continue;
		const target = resolveLink(plugin, raw, file.path);
		const video = target ? plugin.manifestStore.getByPath(target.path) : undefined;
		if (video?.contentType === 'youtube-video') entries.push(video);
	}
	return entries;
}
