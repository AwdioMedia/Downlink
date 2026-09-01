// Filesystem timestamps that follow an item's publication date, so the file explorer's date sorts
// read as release order rather than as the order the ingest loop happened to write notes in.
//
// Two entry points over one conversion:
//  - stampModifiedTime(), called by the refresh right after a note's frontmatter is written, for the
//    vaults running the modified-date fallback (see NEEDS_MODIFIED_DATE_FALLBACK).
//  - syncNoteDates(), the "Set note dates from publication dates" command, which backfills whatever
//    is already tracked — notes ingested before any of this existed, and notes recreated by hand or
//    restored from a backup, which come back stamped with the day they were restored.
//
// The backfill is a command rather than something a refresh does. Every note it touches is a write,
// and rewriting timestamps across a whole vault on a schedule is exactly the churn CLAUDE.md's
// refresh rules exist to avoid — this is the user asking for it, once.

import { Notice, TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { resortFileExplorers } from '../ui/file-explorer';
import {
	CAN_SET_CREATED_TIME,
	fileTimeMatches,
	NEEDS_MODIFIED_DATE_FALLBACK,
	publicationTimestamp,
	setNoteTimes,
} from '../utils/file-times';

/**
 * Stamps a note that was just written with its item's publication date as the *modified* date —
 * only for vaults that turned the fallback on, and only when the time has actually drifted.
 *
 * Called after the frontmatter pass rather than folded into it as a DataWriteOptions. `vault.process`
 * (which is what processFrontMatter runs on) returns early when the transform leaves the content
 * unchanged — `if (transformed === original) return` — and skipping the write skips its write
 * options along with it, so options handed to processFrontMatter would land only on the refreshes
 * that happened to rewrite something. Checking the time and writing only on drift is the opposite
 * arrangement, and the correct one. Verified against obsidian-1.13.7.asar.
 *
 * Failures are logged, not raised. A timestamp that didn't move is a sort reading slightly wrong;
 * failing the refresh that just ingested the episode would be a far worse trade for it.
 */
export async function stampModifiedTime(plugin: DownlinkPlugin, file: TFile, published: unknown): Promise<void> {
	if (!plugin.settings.setModifiedDateFromPublished) return;

	const mtime = publicationTimestamp(published);
	if (mtime === undefined || fileTimeMatches(file.stat.mtime, mtime)) return;

	try {
		await setNoteTimes(plugin.app, file, { mtime });
	} catch (error) {
		console.error(`Downlink: could not set the modified date on ${file.path}`, error);
	}
}

export async function syncNoteDates(plugin: DownlinkPlugin): Promise<void> {
	const setsCreated = CAN_SET_CREATED_TIME;
	const setsModified = plugin.settings.setModifiedDateFromPublished;

	if (!setsCreated && !setsModified) {
		// Said plainly rather than reported as a failure: nothing went wrong, this platform simply
		// has no birth time to set. On Linux there's something the user can do about it, so the
		// notice names it instead of leaving them at a dead end.
		new Notice(
			NEEDS_MODIFIED_DATE_FALLBACK
				? 'Downlink: this platform cannot set creation dates. Turn on "Set modified dates from publication dates" in Settings → Downlink → Advanced.'
				: 'Downlink: creation dates can only be set on Windows and macOS.',
		);
		return;
	}

	const entries = Object.values(plugin.manifestStore.toJSON());
	if (entries.length === 0) {
		new Notice('Downlink: no tracked notes to update.');
		return;
	}

	let updated = 0;
	let failed = 0;

	for (const entry of entries) {
		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		// A path that no longer resolves is the manifest's problem, not this command's — "Repair
		// note tracking" is what re-finds a moved note, and running it first is the fix.
		if (!(file instanceof TFile)) continue;

		// `published` on an item, `created` on a YouTube channel — the two keys that record when the
		// thing a note stands for came into being. Notes carrying neither (a podcast show, a network,
		// a playlists hub) are passed over rather than given a date invented from somewhere else.
		const frontmatter = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
		const target = publicationTimestamp(frontmatter?.published ?? frontmatter?.created);
		if (target === undefined) continue;

		// Each stamp is claimed only if this vault sets it at all *and* it's actually adrift, so a
		// second run over a corrected vault writes nothing. Both go in one call: two writes per note
		// would double the work and leave a window where only half the repair had landed.
		const ctime = setsCreated && !fileTimeMatches(file.stat.ctime, target) ? target : undefined;
		const mtime = setsModified && !fileTimeMatches(file.stat.mtime, target) ? target : undefined;
		if (ctime === undefined && mtime === undefined) continue;

		try {
			await setNoteTimes(plugin.app, file, { ctime, mtime });
			updated++;
		} catch (error) {
			// One unwritable note shouldn't cost the user the rest of the pass, so the loop carries
			// on and the count is reported at the end.
			console.error(`Downlink: could not set the dates on ${entry.path}`, error);
			failed++;
		}
	}

	if (updated > 0) resortFileExplorers(plugin);

	const failures = failed > 0 ? `, ${failed} could not be written` : '';
	new Notice(
		updated === 0 && failed === 0
			? 'Downlink: every dated note already matches its publication date.'
			: `Downlink: updated the dates on ${updated} note(s)${failures}.`,
	);
}
