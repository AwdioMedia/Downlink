// One-time pass that gives every note already carrying a chapters table the `cssclasses` entry the
// stylesheet reaches it through (see CHAPTERS_CSS_CLASS in chapters.ts).
//
// It exists because a refresh only ever walks a feed's window. Every episode that has scrolled out
// of it — which, on a show of any age, is nearly all of them — is never written to again, so a
// class claimed at write time would reach the newest handful of episodes and nothing else. Those
// back-catalogue notes are exactly the ones whose tables are read rather than re-fetched.
//
// Nothing is inferred from the vault: the manifest already records, per note, whether a chapters
// section was written into it. A note whose hash says its chapter set was empty never had a table
// and doesn't get the class.
//
// Gated by `chaptersCssClassClaimed` in settings, and it runs at most once per vault. Every note it
// touches is a write — the churn the refresh rules exist to avoid — so doing it a second time would
// be a full re-upload of a synced vault for nothing.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { CHAPTERS_CSS_CLASS, ensureChaptersCssClass, hashChapters } from './chapters';
import { hasListEntry } from '../utils/frontmatter';

/** What a note holds when its chapters file was reachable and had nothing in it. An empty chapter
 *  set hashes equal to an empty chapter set, so this is what separates "has a table" from "was
 *  polled, and there was nothing to write". */
const EMPTY_CHAPTERS_HASH = hashChapters([]);

export async function claimChaptersCssClasses(plugin: DownlinkPlugin): Promise<void> {
	if (plugin.settings.chaptersCssClassClaimed) return;

	for (const entry of Object.values(plugin.manifestStore.toJSON())) {
		if (entry.contentType !== 'podcast-episode') continue;
		if (entry.chaptersHash === undefined || entry.chaptersHash === EMPTY_CHAPTERS_HASH) continue;

		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;

		// processFrontMatter rewrites the file whether or not the callback changed anything, so a
		// note that already has the class — one written since this shipped — is left alone rather
		// than given a new modified time for no change.
		const frontmatter = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
		if (hasListEntry(frontmatter, 'cssclasses', CHAPTERS_CSS_CLASS)) continue;

		try {
			await plugin.app.fileManager.processFrontMatter(file, ensureChaptersCssClass);
		} catch (error) {
			// A note that can't be written is one note styled the old way, not a reason to stop —
			// and not a reason to run the whole pass again on the next startup either.
			console.warn('[Downlink] Could not add the chapters class to', entry.path, error);
		}
	}

	plugin.settings.chaptersCssClassClaimed = true;
	await plugin.savePluginData();
}
