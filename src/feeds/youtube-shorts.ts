// A channel's Shorts get a folder of their own inside the channel's folder, with a folder note
// standing for it the way `Playlists/index.md` stands for the playlists tab.
//
// Two halves. New shorts are filed at creation — `videoSubfolder` answers that in createItemNote, and
// nothing here is involved. This module is the other half: the sweep that files the shorts a vault
// already has, and the folder note that makes the folder a thing you can click, badge and build a
// Base on.
//
// **The sweep only ever files shorts in, never out**, and that is not tidiness. `is-short` is written
// once, at creation, and never re-derived — a walked video is dropped from the item loop by
// `mergeUploads` before it is ever seen again — so a note sitting in `Shorts/` is there because
// Downlink put it there, and there is no source of truth that could later disagree. One-directional
// also sidesteps a real bug: `metadataCache` catches up asynchronously, so a note created moments ago
// in this same refresh can still read as carrying no `is-short` at all, and a two-way sweep would
// promptly drag it back out of the folder it was just correctly created in.
//
// **It converges, which is what makes it safe to run on every refresh.** A note moves only when it is
// a short sitting directly in the channel's own folder; after one pass there are none, so every later
// refresh reads the manifest and the metadata cache — both already in memory, no disk reads — and
// writes nothing at all. That's the distinction CLAUDE.md's refresh rules actually draw: they exist to
// stop scheduled *writes*, not scheduled *looks*.

import { Notice, TFile } from 'obsidian';

import DownlinkPlugin from '../main';
import { assignDownlinkId } from '../manifest';
import { DownlinkFeed } from '../types';
import { ensureFolder, uniqueNotePath } from '../utils/vault-paths';
import {
	channelNoteLink,
	ensureAlias,
	ensureFolderNoteCssClass,
	FOLDER_NOTE_BASENAME,
} from './folder-note';
import { noteIsShort, SHORTS_FOLDER_NAME } from './subfolders';
import { ensureBaseCssClass, syncBaseSection } from './folder-note-base';
import { recoverHubNote } from './recover-notes';

/** Matches the item loop's, and for the same reason — see DownlinkManifestStore.suspendSaves. */
const MANIFEST_CHECKPOINT = 250;

/**
 * File this channel's shorts into its `Shorts` folder, and keep that folder's note current.
 *
 * Called from the YouTube branch of a refresh, after the item loop and **before** the playlist sync:
 * a playlist note writes a `videos` list of wikilinks to video notes, so a short moved afterwards
 * would force `renameFile` to rewrite the note that had just finished being written.
 *
 * Does nothing for a channel with no shorts — no folder, no note. "If a channel has shorts" is the
 * whole trigger, and a `Shorts` folder standing empty in every channel that has never posted one is
 * exactly the kind of folder that reads as a mistake.
 */
export async function syncShorts(plugin: DownlinkPlugin, feed: DownlinkFeed): Promise<void> {
	const { vault, fileManager, metadataCache } = plugin.app;
	const folderPath = `${feed.episodeFolderPath}/${SHORTS_FOLDER_NAME}`;

	const videos = plugin.manifestStore
		.getByFeedUrl(feed.feedUrl)
		.filter((entry) => entry.contentType === 'youtube-video');

	let filed = 0;
	let moved = 0;

	// Every move fires the vault's rename handler, which rewrites the manifest entry's path and saves
	// data.json — serializing the settings, the whole manifest, the feed registry, the activity log and
	// the health record together each time. A channel whose back catalogue is half shorts makes that a
	// few hundred full writes on the first pass, which is the quadratic cost suspendSaves exists for.
	plugin.manifestStore.suspendSaves();
	try {
		for (const entry of videos) {
			const file = plugin.manifestStore.fileOf(entry);
			if (!file) continue;

			const currentFolder = file.parent?.path ?? '';
			if (currentFolder === folderPath) {
				// Already filed. Counted by where it *is* rather than by what its frontmatter says, which
				// is what lets a note created seconds ago count before the metadata cache has caught up.
				filed++;
				continue;
			}

			// Only ever out of the channel's own folder. A note the user dragged somewhere of their own
			// is theirs, and dragging it back would be Downlink overruling a decision it never made —
			// the same conservatism `isManagedLocation` applies to the episode reorganize.
			//
			// The year structure did **not** widen this, though ROADMAP.md predicted it would: shorts
			// bypass the year entirely, so `videoSubfolder` never creates one into `2024/` and the
			// reorganize pass never moves one there. The channel's own folder stays the only place a
			// stray short can be, and this sweep stays blind to whatever structure is in force.
			if (currentFolder !== feed.episodeFolderPath) continue;
			if (!noteIsShort(metadataCache.getFileCache(file)?.frontmatter)) continue;

			try {
				await ensureFolder(vault, folderPath);
				// renameFile, not vault.rename: it rewrites every wikilink pointing at this note across
				// the vault. The manifest follows via the 'rename' handler in main.ts.
				await fileManager.renameFile(file, uniqueNotePath(vault, `${folderPath}/${file.basename}`));
				filed++;
				moved++;
				if (moved % MANIFEST_CHECKPOINT === 0) await plugin.manifestStore.checkpoint();
			} catch (error) {
				// A note that couldn't be moved is a note in the wrong folder, which the next refresh will
				// try again. Failing the refresh that just ingested this channel's library over it would be
				// a far worse trade — the same argument stampModifiedTime makes.
				console.error(`Downlink: could not file ${entry.path} into ${folderPath}`, error);
			}
		}
	} finally {
		await plugin.manifestStore.resumeSaves();
	}

	if (moved > 0) {
		new Notice(`Downlink: filed ${moved} short${moved === 1 ? '' : 's'} into "${SHORTS_FOLDER_NAME}".`);
	}

	await syncShortsFolderNote(plugin, feed, folderPath, filed);
}

/**
 * The `Shorts` folder's own note — what the folder *is*, so the explorer can badge it, clicking the
 * folder can open it, and a Base can hang off it.
 *
 * Mirrors syncPlaylistsFolderNote, including its refusal to touch an `index.md` Downlink isn't
 * tracking: something already at that path is the user's own file, and stamping an id into it or
 * throwing on create are both worse than leaving it alone.
 *
 * **It carries a count and deliberately no list of the shorts themselves.** A channel's playlists are
 * container notes and few, so the hub lists them; its shorts are item-level notes and run to hundreds,
 * which is the "never list item-level notes under a channel-level one" rule exactly. Browsing them is
 * a Base's job, and the Base reads the folder rather than a list anyone has to keep current.
 *
 * Skipped entirely for a channel with no shorts and no note already — but *not* skipped once a note
 * exists, so a count that has genuinely fallen to zero still gets written rather than left standing at
 * whatever it last was.
 */
async function syncShortsFolderNote(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	folderPath: string,
	count: number,
): Promise<void> {
	const { vault } = plugin.app;
	const notePath = `${folderPath}/${FOLDER_NOTE_BASENAME}.md`;

	// claimLive rather than a bare find: a record whose note is gone is dropped before one is made
	// again — see DownlinkManifestStore.claimLive.
	const existing = await plugin.manifestStore.claimLive(feed.feedUrl, (entry) => entry.contentType === 'youtube-shorts');
	const source = { sourceId: `${feed.feedUrl}#shorts`, feedUrl: feed.feedUrl };
	const tracked = existing
		? plugin.manifestStore.fileOf(existing)
		: await recoverHubNote(plugin, notePath, 'youtube-shorts', source);

	let file: TFile;
	if (tracked) {
		file = tracked;
	} else {
		if (count === 0) return;

		// The user's own index.md — see above.
		if (vault.getAbstractFileByPath(notePath)) return;

		await ensureFolder(vault, folderPath);
		file = await vault.create(notePath, '');
		await assignDownlinkId(plugin.app, plugin.manifestStore, file, { contentType: 'youtube-shorts', ...source });
	}

	// The Base this folder note exists to anchor — see folder-note-base.ts and the doc comment above.
	const entry = plugin.manifestStore.getByPath(file.path);
	if (entry) await syncBaseSection(plugin, file, entry, 'youtube-shorts', { feed });

	await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
		ensureFolderNoteCssClass(fm);
		ensureBaseCssClass(fm);
		// Named for the folder it stands for, so the tab reads like the folder. The alias is what makes
		// it findable at all — the file is called `index`, and every channel has one.
		fm.title = SHORTS_FOLDER_NAME;
		ensureAlias(fm, `${feed.title} shorts`);
		fm['shorts-count'] = count;

		const channelLink = channelNoteLink(plugin, feed, file.path);
		if (channelLink) fm.channel = channelLink;
	});
}
