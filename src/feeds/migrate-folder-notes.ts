// One-time move of already-ingested channel notes out of the old shared channel-notes folder
// (default "Downlink/") and into each feed's own folder as its `index.md` folder note — see
// src/feeds/folder-note.ts for what that shape buys.
//
// Runs off the legacy `channelNotesFolder` value still sitting in data.json, which is dropped from
// settings on load: a vault that never had it (a fresh install) skips this entirely, and once the
// key is gone the migration can't run again.
//
// Deliberately conservative — only a note still in that legacy folder is moved. A channel note the
// user has already filed somewhere of their own is left exactly where they put it; folder notes are
// resolved through the manifest, not by path, so Downlink keeps working either way.

import { Notice, TFolder } from 'obsidian';
import DownlinkPlugin from '../main';
import { FOLDER_NOTE_BASENAME } from './folder-note';
import { ensureFolder, uniqueNotePath } from '../utils/vault-paths';

export async function migrateChannelNotesIntoFeedFolders(plugin: DownlinkPlugin, legacyFolder: string): Promise<void> {
	if (!legacyFolder) return;

	const { vault, fileManager } = plugin.app;
	let moved = 0;

	for (const feed of Object.values(plugin.feedRegistry.toJSON())) {
		const entry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
		if (!entry) continue;

		const file = vault.getAbstractFileByPath(entry.path);
		if (!file || file.parent?.path !== legacyFolder) continue;

		try {
			// The feed folder can be missing the same way any other user-managed folder can.
			await ensureFolder(vault, feed.episodeFolderPath);
			// Normally free, since a feed folder holds at most one folder note — uniqueNotePath only
			// matters if the user happens to keep an `index.md` of their own in there already.
			const target = uniqueNotePath(vault, `${feed.episodeFolderPath}/${FOLDER_NOTE_BASENAME}`);
			// renameFile, not vault.rename: it rewrites every wikilink pointing at this note across the
			// vault, which is exactly the `podcast`/`channel` link on every episode note. The manifest
			// follows via the 'rename' handler in main.ts.
			await fileManager.renameFile(file, target);
			moved++;
		} catch (error) {
			console.error(`[Downlink] Failed to move the channel note for "${feed.title}" into its folder:`, error);
		}
	}

	// Only ever removed once it's empty — anything else in there is the user's, and an untouched
	// folder is a far better outcome than a surprise deletion. Through trashFile, so even this much
	// follows whatever the vault's deletion preference is.
	const folder = vault.getAbstractFileByPath(legacyFolder);
	if (folder instanceof TFolder && folder.children.length === 0) {
		try {
			await fileManager.trashFile(folder);
		} catch (error) {
			console.error(`[Downlink] Failed to remove the now-empty "${legacyFolder}" folder:`, error);
		}
	}

	// Persist regardless of whether anything moved: this is what drops the legacy setting from
	// data.json, and dropping it is what stops this running again.
	await plugin.saveSettings();

	if (moved > 0) {
		new Notice(
			`Downlink: moved ${moved} channel note${moved === 1 ? '' : 's'} into their feed folders. ` +
				'Each feed folder now opens its own note.',
		);
	}
}
