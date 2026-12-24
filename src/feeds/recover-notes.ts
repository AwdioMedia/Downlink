// Picks Downlink's own notes back up when this vault has no record of them, so they're carried on with
// rather than made a second time.
//
// Whether an item already has a note is decided off the manifest, and the manifest can be missing a
// note that is sitting right there: Downlink was reinstalled, its data file was lost or restored from
// an older copy, Obsidian quit before the last save, or another computer running Downlink made the note
// and sync delivered it. Each of those used to end in a `Title 2.md` beside the note, or a whole
// `Show (RSS)` folder beside `Show`.
//
// **The note is the proof, as it is everywhere else.** It has to carry a `downlink-id`, which only
// Downlink writes, and name its source (`sourceIdIn`). A note with no id is the user's, whatever else
// is in it, and is never taken. One whose id is already on record is a copy of a tracked note — the
// user's, or a sync service's conflict copy — and is left alone too.
//
// **It's tracked under the id it already has**, never re-stamped, so two computers sharing a vault come
// to agree on which note is which.
//
// **Picking a note up changes none of its text.** What the old record knew about the note's sections is
// gone, so the new one is marked `recovered` until a refresh has read its source — see sectionSettled.

import { getFrontMatterInfo, TAbstractFile, TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { downlinkIdIn, sourceIdIn } from '../manifest';
import { DownlinkContentType, DownlinkFeed, DownlinkFeedType, DownlinkManifestEntry } from '../types';
import { sanitizeFileName } from '../utils/vault-paths';
import { resolveUnambiguousLink } from '../utils/wikilinks';
import { DESCRIPTION_RENDER_VERSION } from './description-sync';
import { FOLDER_NOTE_BASENAME } from './folder-note';
import { BaseContainerType, recoverBaseSection } from './folder-note-base';
import { noteFrontmatter } from './note-frontmatter';

/** What a record says that its note can't: which source, of which feed. */
type NoteSource = Pick<DownlinkManifestEntry, 'sourceId' | 'feedUrl'>;

/** What an item is matched against: a feed, or a folder that might be about to become one. */
type FeedScope = Pick<DownlinkFeed, 'type' | 'feedUrl' | 'episodeFolderPath'>;

interface ItemNote {
	file: TFile;
	frontmatter: Record<string, unknown>;
	downlinkId: string;
	contentType: DownlinkContentType;
	sourceId: string;
}

/** Stands in for the hash of a transcript a video note already holds. Captions are downloaded once and
 *  never compared with their source again, so all it has to be is present — see isTranscriptUntracked. */
const HELD_TRANSCRIPT = 'recovered';

/**
 * Tracks this feed's episode, video and playlist notes that are in the vault and not on record. Returns
 * the records it made; an ordinary refresh finds none, for the price of a map lookup per note.
 *
 * Only a source with no record gets one, so a twin already in the vault stays as it is. Where several
 * notes name one source, the one in the feed's folder wins, then one that still has the name Downlink
 * gave it, which a ` 2`, a `(conflicted copy)` and a copy the user made and renamed all haven't.
 */
export async function recoverItemNotes(plugin: DownlinkPlugin, feed: DownlinkFeed): Promise<DownlinkManifestEntry[]> {
	const { manifestStore } = plugin;
	const untracked = plugin.app.vault.getMarkdownFiles().filter((file) => !manifestStore.getByPath(file.path));
	const notes = await itemNotesOf(plugin, feed, untracked);
	if (notes.length === 0) return [];

	const outside = ({ file }: ItemNote) => Number(!isInside(file, feed.episodeFolderPath));
	const renamed = ({ file, frontmatter }: ItemNote) => Number(!isNamedForTitle(frontmatter, file.basename));
	notes.sort((a, b) => outside(a) - outside(b) || renamed(a) - renamed(b) || a.file.path.length - b.file.path.length);

	const key = (entry: { contentType: DownlinkContentType; sourceId: string }) => `${entry.contentType}\n${entry.sourceId}`;
	const tracked = new Set(manifestStore.getByFeedUrl(feed.feedUrl).map(key));
	const recovered: DownlinkManifestEntry[] = [];
	// A reinstall picks up a whole library at once, and each record is otherwise a write of its own.
	manifestStore.suspendSaves();
	try {
		for (const note of notes) {
			// The id is asked about here rather than above, so a copy made beside the original is refused
			// by the original having just been picked up.
			if (tracked.has(key(note)) || manifestStore.get(note.downlinkId)) continue;
			const entry = await itemRecord(plugin, feed, note);
			await manifestStore.track(entry);
			tracked.add(key(note));
			recovered.push(entry);
		}
	} finally {
		await manifestStore.resumeSaves();
	}
	return recovered;
}

/**
 * The notes among `files` that Downlink made for this feed's items.
 *
 * In the feed's folder a note Obsidian hasn't indexed yet is read off disk, because one that arrived
 * while Obsidian was closed is exactly what this is looking for. Elsewhere only the cache is asked: a
 * vault being opened cold is not one to read from end to end.
 */
async function itemNotesOf(plugin: DownlinkPlugin, feed: FeedScope, files: TFile[]): Promise<ItemNote[]> {
	const kinds: DownlinkContentType[] =
		feed.type === 'podcast' ? ['podcast-episode'] : ['youtube-video', 'youtube-playlist'];
	const notes: ItemNote[] = [];
	for (const file of files) {
		const frontmatter = isInside(file, feed.episodeFolderPath)
			? await noteFrontmatter(plugin, file)
			: cachedFrontmatter(plugin, file);
		const downlinkId = frontmatter && downlinkIdIn(frontmatter);
		if (!frontmatter || !downlinkId) continue;

		for (const contentType of kinds) {
			const sourceId = sourceIdIn(contentType, frontmatter);
			if (!sourceId || !(await isItemOf(plugin, feed, file, frontmatter))) continue;
			notes.push({ file, frontmatter, downlinkId, contentType, sourceId });
		}
	}
	return notes;
}

/**
 * Whether an item note is this feed's: the feed its link up (`podcast` / `channel`) leads to, wherever
 * the item has been filed, or where the link doesn't say, the feed whose folder it's in.
 *
 * Its source alone isn't enough to go on: two shows can publish one guid, and one video can rightly
 * have a note under each of two channels.
 */
async function isItemOf(
	plugin: DownlinkPlugin,
	feed: FeedScope,
	item: TFile,
	frontmatter: Record<string, unknown>,
): Promise<boolean> {
	const link: unknown = frontmatter[feed.type === 'podcast' ? 'podcast' : 'channel'];
	const linked = typeof link === 'string' ? resolveUnambiguousLink(plugin, link, item.path) : undefined;
	const linkedFeed = await feedUrlIn(plugin, linked);
	if (linkedFeed) return linkedFeed === feed.feedUrl;

	// Nearest folder first: a show can be filed inside another's.
	for (let folder = item.parent; folder; folder = folder.parent) {
		if (folder.path === feed.episodeFolderPath) return true;
		const folderNote = plugin.app.vault.getAbstractFileByPath(`${folder.path}/${FOLDER_NOTE_BASENAME}.md`);
		const folderFeed = await feedUrlIn(plugin, folderNote);
		if (folderFeed) return folderFeed === feed.feedUrl;
	}
	return false;
}

/** The feed a show's or channel's note stands for. Undefined for any other note, and for none. */
async function feedUrlIn(plugin: DownlinkPlugin, note: TAbstractFile | null | undefined): Promise<string | undefined> {
	const frontmatter = note instanceof TFile ? await noteFrontmatter(plugin, note) : undefined;
	return frontmatter && sourceIdIn('podcast-show', frontmatter);
}

async function itemRecord(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	{ file, frontmatter, downlinkId, contentType, sourceId }: ItemNote,
): Promise<DownlinkManifestEntry> {
	const entry: DownlinkManifestEntry = {
		downlinkId,
		path: file.path,
		contentType,
		sourceId,
		feedUrl: feed.feedUrl,
		recovered: true,
	};
	if (contentType === 'youtube-playlist') {
		recoverBaseSection(entry, contentType, await bodyOf(plugin, file));
	}
	if (contentType === 'youtube-video') {
		// Taken as current, the way every section is. Left out, it reads as an old renderer's work, and
		// a channel's whole back catalogue lands in Downlink Review.
		entry.descriptionRenderVersion = DESCRIPTION_RENDER_VERSION;
		// Written only when a caption track became this note's transcript, so asking YouTube again would
		// spend 250 units on a section the note has, or on one the user has since deleted.
		if (frontmatter['caption-kind'] !== undefined) {
			entry.transcriptHash = HELD_TRANSCRIPT;
			entry.sourceTranscriptHash = HELD_TRANSCRIPT;
		}
	}
	return entry;
}

/** A show's or channel's own note, with the folder it stands for. */
export interface FeedNote {
	file: TFile;
	downlinkId: string;
	folderPath: string;
}

/** The content type of the note that stands for a feed. */
export function feedNoteType(type: DownlinkFeedType): 'podcast-show' | 'youtube-channel' {
	return type === 'podcast' ? 'podcast-show' : 'youtube-channel';
}

/**
 * The notes Downlink has made for this feed that no feed in this vault answers for, best first — what
 * adding the feed again carries on from, instead of ingesting the whole of it beside itself.
 *
 * What's reused is the folder, so the note has to stand for one: an `index.md`, or a note renamed since
 * whose folder still holds this feed's items. Best is a folder that holds some, then one still named
 * after the feed, which neither a copy of the folder nor a `Title (RSS)` twin is.
 */
export async function findFeedNotes(plugin: DownlinkPlugin, feedUrl: string, type: DownlinkFeedType): Promise<FeedNote[]> {
	const files = plugin.app.vault.getMarkdownFiles();
	const found: (FeedNote & { hasItems: boolean; isNamedForIt: boolean })[] = [];
	for (const file of files) {
		const folder = file.parent;
		if (!folder || folder.isRoot()) continue;

		const isIndex = file.basename === FOLDER_NOTE_BASENAME;
		const frontmatter = isIndex ? await noteFrontmatter(plugin, file) : cachedFrontmatter(plugin, file);
		const downlinkId = frontmatter && downlinkIdIn(frontmatter);
		if (!frontmatter || !downlinkId || sourceIdIn(feedNoteType(type), frontmatter) !== feedUrl) continue;
		// Another feed's, whatever its `feed-url` has been edited to say.
		if (plugin.feedRegistry.getByChannelNoteDownlinkId(downlinkId)) continue;

		const inside = files.filter((item) => isInside(item, folder.path));
		const hasItems = (await itemNotesOf(plugin, { type, feedUrl, episodeFolderPath: folder.path }, inside)).length > 0;
		if (!isIndex && !hasItems) continue;
		const isNamedForIt = isNamedForTitle(frontmatter, folder.name);
		found.push({ file, downlinkId, folderPath: folder.path, hasItems, isNamedForIt });
	}
	return found.sort(
		(a, b) =>
			Number(b.hasItems) - Number(a.hasItems) ||
			Number(b.isNamedForIt) - Number(a.isNamedForIt) ||
			a.file.path.length - b.file.path.length,
	);
}

/** Records a note `findFeedNotes` found, for the feed that is about to be registered on it. */
export async function trackFeedNote(
	plugin: DownlinkPlugin,
	note: FeedNote,
	feedUrl: string,
	type: DownlinkFeedType,
): Promise<void> {
	// A record can outlive its feed, and that one's path may be where the note used to be.
	await plugin.manifestStore.unregister(note.downlinkId);
	await trackFolderNote(plugin, note.file, note.downlinkId, feedNoteType(type), { sourceId: feedUrl, feedUrl });
}

/**
 * Puts a feed back onto the note in its own folder, where that note is Downlink's under an id this feed
 * doesn't know. Returns whether there was one.
 *
 * Two computers each added the feed before their vaults synced, and the other's note is the copy that was
 * kept. Without this the feed reports its note as missing while it sits in the folder.
 */
export async function recoverFeedNote(plugin: DownlinkPlugin, feed: DownlinkFeed): Promise<boolean> {
	const note = (await findFeedNotes(plugin, feed.feedUrl, feed.type)).find(
		({ folderPath }) => folderPath === feed.episodeFolderPath,
	);
	if (!note) return false;
	await plugin.manifestStore.unregister(feed.channelNoteDownlinkId);
	feed.channelNoteDownlinkId = note.downlinkId;
	await trackFeedNote(plugin, note, feed.feedUrl, feed.type);
	return true;
}

/** The count Downlink keeps on each kind of hub note. They name no source, so it's what says which kind one is. */
const HUB_COUNT_KEYS = {
	'podcast-network': 'podcast-count',
	'youtube-playlists': 'playlist-count',
	'youtube-shorts': 'shorts-count',
} as const;

/**
 * The hub note at `path` — a network's, or a channel's `Playlists` or `Shorts` folder's — tracked again
 * where all it's missing is its record. Undefined means there's nothing there, or it's the user's.
 *
 * Asked by the three places that make one, each of which otherwise takes any `index.md` it has no
 * record of to be the user's and leaves it. Right for theirs; for Downlink's it meant a hub that
 * quietly stopped being kept up to date.
 */
export async function recoverHubNote(
	plugin: DownlinkPlugin,
	path: string,
	contentType: keyof typeof HUB_COUNT_KEYS,
	source: NoteSource,
): Promise<TFile | undefined> {
	const file = plugin.app.vault.getAbstractFileByPath(path);
	if (!(file instanceof TFile) || plugin.manifestStore.getByPath(path)) return undefined;

	const frontmatter = await noteFrontmatter(plugin, file);
	const downlinkId = frontmatter && downlinkIdIn(frontmatter);
	if (!frontmatter || !downlinkId || plugin.manifestStore.get(downlinkId)) return undefined;
	if (frontmatter[HUB_COUNT_KEYS[contentType]] === undefined) return undefined;

	await trackFolderNote(plugin, file, downlinkId, contentType, source);
	return file;
}

/**
 * Records a folder note under the id it carries.
 *
 * Folder notes are created empty and filled in by the refresh that follows, so one with no body was cut
 * off before that and is left for the next refresh to fill in as new. Otherwise its Base is claimed
 * here, which is all the body most of them have. A show's also holds the feed's own description and XML,
 * whose record has to wait for a refresh to read the feed.
 */
async function trackFolderNote(
	plugin: DownlinkPlugin,
	file: TFile,
	downlinkId: string,
	contentType: BaseContainerType,
	source: NoteSource,
): Promise<void> {
	const entry: DownlinkManifestEntry = { downlinkId, path: file.path, contentType, ...source };
	const body = await bodyOf(plugin, file);
	if (body) {
		recoverBaseSection(entry, contentType, body);
		if (contentType === 'podcast-show') entry.recovered = true;
	}
	await plugin.manifestStore.track(entry);
}

/** Whether `name` is what Downlink calls a note, or the folder it stands for, from the title it carries. */
function isNamedForTitle(frontmatter: Record<string, unknown>, name: string): boolean {
	return typeof frontmatter.title === 'string' && sanitizeFileName(frontmatter.title) === name;
}

async function bodyOf(plugin: DownlinkPlugin, file: TFile): Promise<string> {
	const content = await plugin.app.vault.cachedRead(file);
	return content.slice(getFrontMatterInfo(content).contentStart).trim();
}

function cachedFrontmatter(plugin: DownlinkPlugin, file: TFile): Record<string, unknown> | undefined {
	return plugin.app.metadataCache.getFileCache(file)?.frontmatter;
}

function isInside(file: TFile, folderPath: string): boolean {
	return file.path.startsWith(`${folderPath}/`);
}
