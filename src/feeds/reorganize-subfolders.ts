// Moves item notes that already exist into the subfolders the current structure calls for.
//
// A button in the feed's own settings rather than something a refresh does — for the reason
// syncNoteDates is a command. Every note this touches is a write, a move is a rename every wikilink in
// the vault has to be rewritten against, and doing that on a schedule is exactly the churn CLAUDE.md's
// refresh rules exist to avoid. A refresh only ever decides where a *new* note goes.
//
// It is asked per feed and never vault-wide. The question is "what about the episodes I already have?",
// and it's asked at the moment one show's structure changes, about that show. A palette command running
// the pass over every feed at once was tried and removed: it moves notes for shows the user wasn't
// thinking about, and it can't be aimed at the one they were.
//
// Placement is read off each note's own frontmatter, never re-fetched from the feed. Two reasons, both
// load-bearing: a feed's window doesn't reach a back catalogue, so re-fetching would leave most of a
// long-running show unreachable; and a season number or date the user corrected by hand is the one that
// should decide where their note goes.
//
// Both mediums, since a channel gained a Year structure of its own. The pass differs between them in
// exactly two places — which notes it walks, and which function answers where one belongs — because
// everything else about the question is the same. What it will *not* do for a channel is file a note
// out of `Shorts/`: that folder isn't a managed location (see `isStructureFolderName`, which
// deliberately excludes it), so the shorts sweep stays the only thing that touches it, and only ever
// inward.

import { Notice, TFile, TFolder } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed } from '../types';
import {
	isStructureFolderName,
	noteSubfolder,
	noteVideoSubfolder,
	subfolderStructureFor,
	vaultSubfolderDefault,
} from './subfolders';
import { ensureFolder, uniqueNotePath } from '../utils/vault-paths';

/** Matches the item loop's and the shorts sweep's — see DownlinkManifestStore.suspendSaves. */
const MANIFEST_CHECKPOINT = 250;

interface ReorganizeTally {
	moved: number;
	failed: number;
}

/**
 * Files every tracked item note of `feeds` where its feed's structure says it belongs.
 *
 * Podcasts and YouTube channels alike. A channel's videos were exempt while `videoSubfolder` had no
 * structure to read; now that it has one, a channel that switches to Year has the same back catalogue
 * question a show does, and the same button next to the dropdown that just raised it.
 */
export async function reorganizeSubfolders(plugin: DownlinkPlugin, feeds: DownlinkFeed[]): Promise<void> {
	if (feeds.length === 0) {
		new Notice('Downlink: no feeds to reorganize.');
		return;
	}

	const tally: ReorganizeTally = { moved: 0, failed: 0 };
	// Collected across every feed and pruned at the end, once nothing is left to move into them.
	const touchedFolders = new Set<string>();

	// Every move fires the vault's rename handler, which rewrites the manifest entry's path and saves
	// data.json — serializing the settings, the whole manifest, the feed registry, the activity log and
	// the health record together each time. A channel whose library has been walked is a couple of
	// thousand notes on the first pass, which is the quadratic cost suspendSaves exists for; a
	// long-running show is the same problem one medium over, so both get it.
	plugin.manifestStore.suspendSaves();
	try {
		for (const feed of feeds) {
			await reorganizeFeed(plugin, feed, tally, touchedFolders);
		}
	} finally {
		await plugin.manifestStore.resumeSaves();
	}

	await pruneEmptyFolders(plugin, touchedFolders);

	const failures = tally.failed > 0 ? `, ${tally.failed} could not be moved` : '';
	new Notice(
		tally.moved === 0 && tally.failed === 0
			? 'Downlink: every note is already in the right folder.'
			: `Downlink: moved ${tally.moved} note(s)${failures}.`,
	);
}

async function reorganizeFeed(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	tally: ReorganizeTally,
	touchedFolders: Set<string>,
): Promise<void> {
	const { vault, fileManager, metadataCache } = plugin.app;
	const isPodcast = feed.type === 'podcast';
	const itemType = isPodcast ? 'podcast-episode' : 'youtube-video';
	const structure = subfolderStructureFor(feed, vaultSubfolderDefault(plugin.settings, feed.type));

	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		// Item notes only. A channel's folder also holds its own note, its `Playlists` and `Shorts`
		// folder notes and a note per playlist, none of which a structure has anything to say about.
		if (entry.contentType !== itemType) continue;

		const file = vault.getAbstractFileByPath(entry.path);
		// A path that no longer resolves is the manifest's problem, not this command's — "Repair note
		// tracking" is what re-finds a moved note, and running it first is the fix. Same stance as
		// syncNoteDates.
		if (!(file instanceof TFile)) continue;

		const currentFolder = file.parent?.path ?? '';
		// Only notes sitting where Downlink would have put them. A note the user filed under a folder
		// of their own — "Best of", "To edit" — is theirs, and a reorganize that dragged it back out
		// would be Downlink overruling a decision it never made. Same conservatism as the folder-note
		// migration, which moves only notes still in the folder it put them in.
		if (!isManagedLocation(feed, currentFolder)) continue;

		const frontmatter = metadataCache.getFileCache(file)?.frontmatter;
		// The shorts axis lives inside `noteVideoSubfolder`, so a short still sitting at the channel
		// root is filed into `Shorts/` here exactly as the sweep would file it — the two agree because
		// they read the same rule. A short already in `Shorts/` never reaches this line: that folder
		// isn't managed, so the loop skipped it above.
		const subfolder = isPodcast
			? noteSubfolder(structure, frontmatter)
			: noteVideoSubfolder(structure, frontmatter);
		const targetFolder = subfolder ? `${feed.episodeFolderPath}/${subfolder}` : feed.episodeFolderPath;
		if (targetFolder === currentFolder) continue;

		// Recorded before the move, not after: this is the folder that may be about to become empty.
		if (currentFolder !== feed.episodeFolderPath) touchedFolders.add(currentFolder);

		try {
			await ensureFolder(vault, targetFolder);
			// renameFile, not vault.rename: it rewrites every wikilink pointing at this note across the
			// vault. The manifest follows via the 'rename' handler in main.ts.
			await fileManager.renameFile(file, uniqueNotePath(vault, `${targetFolder}/${file.basename}`));
			tally.moved++;
			if (tally.moved % MANIFEST_CHECKPOINT === 0) await plugin.manifestStore.checkpoint();
		} catch (error) {
			// One unmovable note shouldn't cost the user the rest of the pass.
			console.error(`Downlink: could not move ${entry.path} into ${targetFolder}`, error);
			tally.failed++;
		}
	}
}

/**
 * Whether a note at `folderPath` is one this command may move: directly in its feed's folder, or in a
 * folder one of the structures produces.
 *
 * All three structures are tested rather than only the active one, because switching *away* from a
 * structure is exactly when the notes needing to move are sitting in that structure's folders. Both
 * mediums' names are tested at once for the same reason and at no cost: `Season 2` never matches a
 * channel's folder anyway.
 *
 * `Shorts` is not one of them, which is what keeps this pass out of that folder — see the module
 * comment, and `isStructureFolderName`, where the same omission also keeps `pruneEmptyFolders` off it.
 */
function isManagedLocation(feed: DownlinkFeed, folderPath: string): boolean {
	if (folderPath === feed.episodeFolderPath) return true;

	const prefix = `${feed.episodeFolderPath}/`;
	if (!folderPath.startsWith(prefix)) return false;

	const remainder = folderPath.slice(prefix.length);
	// One level only. A note two folders deep is inside something the user built, whatever the folder
	// above it happens to be called.
	return !remainder.includes('/') && isStructureFolderName(remainder);
}

/**
 * Removes the structure folders this pass emptied.
 *
 * Only ones that are genuinely empty, and only ones matching a name a structure produces — anything
 * else in there is the user's, and an untouched folder is a far better outcome than a surprise
 * deletion. Through trashFile, so even this much follows the vault's own deletion preference.
 */
async function pruneEmptyFolders(plugin: DownlinkPlugin, folders: Set<string>): Promise<void> {
	const { vault, fileManager } = plugin.app;

	for (const path of folders) {
		const folder = vault.getAbstractFileByPath(path);
		if (!(folder instanceof TFolder) || folder.children.length > 0) continue;
		if (!isStructureFolderName(folder.name)) continue;

		try {
			await fileManager.trashFile(folder);
		} catch (error) {
			console.error(`Downlink: could not remove the now-empty "${path}" folder`, error);
		}
	}
}
