// Downlink's container notes — a feed's channel/show note, and each YouTube playlist — live
// *inside* the folder they describe, as `index.md`. The folder is then the thing: clicking it in
// the file explorer opens the note (see src/ui/file-explorer.ts), and the note is hidden from that
// folder's own listing so it doesn't read as one more item alongside its contents.
//
//   CyanVoxel/
//     index.md                     <- the channel
//     Playlists/
//       index.md                   <- the channel's playlists, as a set
//       Obsidian.md                <- one playlist: an ordinary note, not a folder note
//     <video notes>
//
// `folderNoteEntry` is the single answer to "what note stands for this folder", and every behavior
// derives from it. A note dragged out of its folder stops being one — which is what keeps the
// behaviors safe, since a hidden note somewhere the user can't get at it is worse than an unhidden
// one.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkContentType, DownlinkManifestEntry } from '../types';

/** Basename every folder note is created with — the web's own name for "the page this directory is". */
export const FOLDER_NOTE_BASENAME = 'index';

/**
 * Added to a folder note's `cssclasses`, so a vault's CSS snippet can style them as folder hubs
 * (dropping the "index" inline title, laying the properties out as a header) without having to key
 * off anything internal to Downlink.
 */
export const FOLDER_NOTE_CSS_CLASS = 'folder-note';

/**
 * Content types that stand for a whole folder rather than one thing inside it.
 *
 * `youtube-playlists` (plural) is the `Playlists` folder's note. A single `youtube-playlist` is
 * deliberately **not** here: a playlist is an ordinary note in that folder, like an episode is in a
 * feed's.
 */
const CONTAINER_TYPES: readonly DownlinkContentType[] = [
	'podcast-show',
	'podcast-network',
	'youtube-channel',
	'youtube-playlists',
];

/**
 * The manifest entry for the note that stands for `folderPath` itself, if it has one.
 *
 * Two ways to be that note, and the second one matters more than it looks:
 *  1. It's the folder's `index.md` — how every folder note is created, and the only way a playlist
 *     folder can be identified, since nothing else records which folder a playlist owns.
 *  2. It's the channel note of the feed whose folder this *is*, whatever the file is called. A feed
 *     folder knows its own note by id (`channelNoteDownlinkId`), so the filename is not load-bearing
 *     there — and it shouldn't be. A note renamed by hand, by a sync conflict, or by Obsidian's own
 *     inline-title rename would otherwise silently stop being its folder's note, which reads as
 *     Downlink breaking rather than as a file being renamed.
 */
export function folderNoteEntry(plugin: DownlinkPlugin, folderPath: string): DownlinkManifestEntry | undefined {
	if (!folderPath) return undefined;

	const indexEntry = containerEntryAt(plugin, folderPath);
	if (indexEntry) return indexEntry;

	const feed = plugin.feedRegistry.getByFolderPath(folderPath);
	if (!feed) return undefined;

	// Only while it's still directly in the folder — one moved elsewhere is an ordinary note there,
	// and this folder has nothing left to open.
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	if (!channelEntry || parentPath(channelEntry.path) !== folderPath) return undefined;
	return CONTAINER_TYPES.includes(channelEntry.contentType) ? channelEntry : undefined;
}

/**
 * The tracked container note that is `folderPath`'s own `index.md`, if the folder is one of
 * Downlink's.
 *
 * For everything owned by a feed, that means the folder sits inside that feed's folder — a feed
 * folder itself, a `Playlists` folder under one. Any other folder is the user's, whatever happens
 * to be sitting in it.
 *
 * A **network** note is its own proof, with no containment test: a network folder holds feed folders
 * rather than sitting in one, and it's created before it has any shows in it, so there's nothing to
 * test against. The folder is a network because that note is in it — which is also why moving the
 * note makes the folder it lands in the network, rather than breaking anything.
 */
function containerEntryAt(plugin: DownlinkPlugin, folderPath: string): DownlinkManifestEntry | undefined {
	const entry = plugin.manifestStore.getByPath(`${folderPath}/${FOLDER_NOTE_BASENAME}.md`);
	if (!entry || !CONTAINER_TYPES.includes(entry.contentType)) return undefined;
	if (entry.contentType === 'podcast-network') return entry;

	return plugin.feedRegistry.getFeedContaining(folderPath) ? entry : undefined;
}

/** The file that stands for `folderPath` itself — what clicking that folder opens. */
export function folderNoteFile(plugin: DownlinkPlugin, folderPath: string): TFile | undefined {
	const entry = folderNoteEntry(plugin, folderPath);
	const file = entry ? plugin.app.vault.getAbstractFileByPath(entry.path) : undefined;
	return file instanceof TFile ? file : undefined;
}

/** Whether `path` is the folder note of the folder it sits in. */
export function isFolderNote(plugin: DownlinkPlugin, path: string): boolean {
	// Cheapest rejection first: this runs against every row in the file explorer, and only a tracked
	// container note can be one — which drops every episode and video note on a map lookup.
	const entry = plugin.manifestStore.getByPath(path);
	if (!entry || !CONTAINER_TYPES.includes(entry.contentType)) return false;

	return folderNoteEntry(plugin, parentPath(path))?.downlinkId === entry.downlinkId;
}

/**
 * What a folder note should be *called*, as opposed to what its file is named.
 *
 * Read from the note's own `title` frontmatter, which every container note keeps current — the feed
 * registry only knows channel titles, and playlists need the same treatment. Undefined for anything
 * that isn't a folder note, and for the moment between a note being created and the metadata cache
 * having parsed it, in which case callers should fall back to the filename.
 */
export function folderNoteTitle(plugin: DownlinkPlugin, file: TFile): string | undefined {
	if (!isFolderNote(plugin, file.path)) return undefined;

	const title: unknown = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.title;
	if (typeof title !== 'string') return undefined;

	const trimmed = title.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * A feed's channel note, resolved by its tracked id rather than by path — undefined once deleted.
 *
 * Distinct from folderNoteFile above: this follows the note wherever the user has put it (that's the
 * whole point of `channelNoteDownlinkId`), so a refresh keeps writing to a channel note that's been
 * moved or renamed out of folder-note shape.
 */
export function getFolderNote(plugin: DownlinkPlugin, feed: { channelNoteDownlinkId: string }): TFile | undefined {
	const entry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const file = entry ? plugin.app.vault.getAbstractFileByPath(entry.path) : undefined;
	return file instanceof TFile ? file : undefined;
}

/** Claims Downlink's entry in the note's `cssclasses`, leaving anything else in there alone. */
export function ensureFolderNoteCssClass(fm: Record<string, unknown>): void {
	ensureListEntry(fm, 'cssclasses', FOLDER_NOTE_CSS_CLASS);
}

/**
 * Takes the class back off a note that is no longer a folder note.
 *
 * By value, so any other class the user has on the note survives — this only reclaims Downlink's
 * own marker. Needed because a build briefly gave individual playlists a folder of their own, and a
 * note left carrying the class would keep picking up whatever a vault styles folder notes with.
 */
export function removeFolderNoteCssClass(fm: Record<string, unknown>): void {
	const existing: unknown = fm.cssclasses;

	if (typeof existing === 'string') {
		if (existing === FOLDER_NOTE_CSS_CLASS) delete fm.cssclasses;
		return;
	}
	if (!Array.isArray(existing)) return;

	const kept = (existing as unknown[]).filter((entry) => entry !== FOLDER_NOTE_CSS_CLASS);
	if (kept.length === existing.length) return;

	if (kept.length > 0) fm.cssclasses = kept;
	else delete fm.cssclasses;
}

/**
 * Makes a folder note searchable under the name it's actually known by.
 *
 * Every folder note is a file called `index.md`, and the quick switcher, search, and `[[` completion
 * all match on filenames — so without this, the one name a user would search for is the one thing
 * that doesn't find it. `aliases` is the key Obsidian resolves names through. (It does nothing for
 * *display*; that's src/ui/folder-note-title.ts.)
 *
 * Add-only, like the class above. A show that rebrands keeps the alias it was known by, which is
 * exactly what an alias is for — old names still find the note — and it means a refresh can never
 * take away an alias a user typed in themselves.
 */
export function ensureAlias(fm: Record<string, unknown>, title: string): void {
	const alias = title.trim();
	if (alias) ensureListEntry(fm, 'aliases', alias);
}

/**
 * Appends `value` to a list-valued frontmatter key, if it isn't already in it.
 *
 * Both keys this serves are Obsidian's own and the user's to add to, so this appends rather than
 * assigns, and leaves the list completely untouched once the value is present — otherwise every
 * refresh would reorder or flatten entries the user put there themselves, rewriting the note each
 * time it ran.
 */
function ensureListEntry(fm: Record<string, unknown>, key: string, value: string): void {
	const existing: unknown = fm[key];

	if (Array.isArray(existing)) {
		const entries = existing as unknown[];
		if (!entries.includes(value)) fm[key] = [...entries, value];
		return;
	}

	// Obsidian accepts a bare string as a one-entry list; normalize it rather than dropping it.
	if (typeof existing === 'string' && existing.length > 0) {
		if (existing !== value) fm[key] = [existing, value];
		return;
	}

	fm[key] = [value];
}

function parentPath(path: string): string {
	const index = path.lastIndexOf('/');
	return index === -1 ? '' : path.slice(0, index);
}
