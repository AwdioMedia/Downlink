// Moves episode notes that already exist into the subfolders the current structure calls for.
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

import { Notice, TFile, TFolder } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed } from '../types';
import { isStructureFolderName, noteSubfolder, subfolderStructureFor } from './subfolders';
import { ensureFolder, uniqueNotePath } from '../utils/vault-paths';

interface ReorganizeTally {
	moved: number;
	failed: number;
}

/**
 * Files every tracked episode note of `feeds` where its feed's structure says it belongs.
 *
 * Podcast feeds only — a YouTube channel has no structure to apply yet (see ROADMAP.md), and walking
 * its videos would be a long pass that could only ever decide to leave every one of them alone.
 */
export async function reorganizeSubfolders(plugin: DownlinkPlugin, feeds: DownlinkFeed[]): Promise<void> {
	const podcasts = feeds.filter((feed) => feed.type === 'podcast');
	if (podcasts.length === 0) {
		new Notice('Downlink: no podcast feeds to reorganize.');
		return;
	}

	const tally: ReorganizeTally = { moved: 0, failed: 0 };
	// Collected across every feed and pruned at the end, once nothing is left to move into them.
	const touchedFolders = new Set<string>();

	for (const feed of podcasts) {
		await reorganizeFeed(plugin, feed, tally, touchedFolders);
	}

	await pruneEmptyFolders(plugin, touchedFolders);

	const failures = tally.failed > 0 ? `, ${tally.failed} could not be moved` : '';
	new Notice(
		tally.moved === 0 && tally.failed === 0
			? 'Downlink: every episode note is already in the right folder.'
			: `Downlink: moved ${tally.moved} episode note(s)${failures}.`,
	);
}

async function reorganizeFeed(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	tally: ReorganizeTally,
	touchedFolders: Set<string>,
): Promise<void> {
	const { vault, fileManager, metadataCache } = plugin.app;
	const structure = subfolderStructureFor(feed, plugin.settings.subfolderStructure);

	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'podcast-episode') continue;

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

		const subfolder = noteSubfolder(structure, metadataCache.getFileCache(file)?.frontmatter);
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
 * structure is exactly when the notes needing to move are sitting in that structure's folders.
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
