// Re-reads the descriptions of a channel's back catalogue once a week, so an edit to a video the
// Atom feed no longer carries still reaches Downlink Review.
//
// The item loop measures a description against its note on every refresh — but only for the ~15
// videos the feed carries. Everything the library walk ingested is walked by no refresh at all, so a
// creator sweeping their older videos (new affiliate links, an updated sponsor line) was never
// noticed, and the review's collector reaches the whole catalogue only for entries already pending.
// This is the other half: every tracked video the loop didn't see, re-read from `videos.list` at one
// unit per 50, through the same syncDescription the loop runs — so Review records the drift and
// Accept applies it, with no new kind and no new control.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry } from '../types';
import { ProgressNotice } from '../ui/progress-notice';
import {
	DESCRIPTION_HEADING,
	legacyYouTubeDescriptionBody,
	syncDescription,
	youtubeDescriptionBody,
} from './description-sync';
import { stampModifiedTime } from './note-dates';
import { fetchYouTubeVideoDetails } from './youtube-api';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a channel's back catalogue goes between sweeps.
 *
 * A constant rather than a setting: nothing here is hashed, so a knob would be safe, but it's a knob
 * nobody asked for. Weekly is the trade between a creator's edit landing promptly and a 2,000-video
 * channel costing 40 of the day's 10,000 units every pass — daily would be 280 a week for a library
 * whose older descriptions mostly never move.
 */
export const DESCRIPTION_SWEEP_INTERVAL_MS = 7 * DAY_MS;

/** Targets in one sweep before progress is worth reporting — the item loop's own threshold. */
const PROGRESS_MIN_TARGETS = 50;

/**
 * Whether this channel's catalogue is due a sweep: never swept, or swept over an interval ago.
 *
 * Every clause that could hide a change answers "sweep" — an absent stamp, an unparseable one — the
 * rule pollDue follows for transcripts.
 */
export function descriptionSweepDue(feed: DownlinkFeed, now = Date.now()): boolean {
	if (feed.descriptionSweepAt === undefined) return true;
	const sweptAt = Date.parse(feed.descriptionSweepAt);
	if (Number.isNaN(sweptAt)) return true;
	return now - sweptAt >= DESCRIPTION_SWEEP_INTERVAL_MS;
}

/**
 * Re-measures every tracked video the refresh's item loop did not, and stamps the feed on success.
 *
 * `seen` is the loop's own items by videoId — the window the feed carried, plus whatever the walk
 * created this refresh. Those were measured moments ago, and skipping them is also what keeps the
 * one-body-replace-per-note-per-refresh rule: nothing here touches a note the loop touched, so the
 * metadata-cache offsets an Accept-mode replaceSection slices at are current. It runs before the
 * shorts sweep and the playlist sync for the same reason — syncEpisodeLinks writes `episode`
 * frontmatter onto video notes, which moves every heading below it.
 *
 * Stamped only on success, the rule libraryWalkVersion follows: a sweep that threw — quota refused at
 * the first call, the network gone — is tried again on the next tick. That costs nothing while the
 * API is refusing, because listPage counts only calls that succeeded.
 *
 * The clock is also stamped *without* a sweep by a refresh that completes a **first** library walk,
 * where every note was either just measured or just seeded. A **re-walk** is the exception, and it is
 * the opposite case wearing the same shape: it drops every tracked video before the item loop, so it
 * touches no existing note and learns nothing about any description. It still skips the sweep for that
 * refresh — two ceil(N/50) passes in one is ~80 units on a 2,000-video channel — but leaves the clock
 * alone, so the sweep lands on the next refresh rather than being postponed a week. See
 * LibraryWalkResult.firstWalk.
 *
 * Entries are mutated in place, as the item loop mutates them, and persisted in one write at the end.
 * The stamp itself rides on the registry update that ends the refresh.
 */
export async function sweepYouTubeDescriptions(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	apiKey: string,
	entryBySourceId: Map<string, DownlinkManifestEntry>,
	seen: Set<string>,
	progress: ProgressNotice,
): Promise<void> {
	const targets = [...entryBySourceId.values()].filter((entry) => !seen.has(entry.sourceId));

	if (targets.length > 0) {
		if (targets.length > PROGRESS_MIN_TARGETS) {
			progress.update(`Downlink: checking descriptions across "${feed.title}"'s library…`);
		}

		const details = await fetchYouTubeVideoDetails(
			apiKey,
			targets.map((entry) => entry.sourceId),
		);

		for (const entry of targets) {
			const file = plugin.manifestStore.fileOf(entry);
			if (!file) continue;

			// A video YouTube no longer returns — deleted, gone private — reads as publishing nothing, and
			// syncDescription leaves both hashes alone for that rather than blanking the note's copy.
			const description = details.get(entry.sourceId)?.description;
			const { changes, wrote } = await syncDescription(
				plugin,
				feed,
				file,
				entry,
				youtubeDescriptionBody(description),
				DESCRIPTION_HEADING,
				{ legacyBody: legacyYouTubeDescriptionBody(description) },
			);
			// A video's description is its only section with a source to measure, and this was that.
			if (description !== undefined) delete entry.recovered;

			if (changes.length > 0) {
				// The same two keys the item loop surfaces, for a Bases view over reworked videos. A no-op
				// write when they already say this: vault.process returns early on unchanged content.
				await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
					fm['description-changes'] = changes.length;
					fm['description-last-changed'] = changes[changes.length - 1];
				});
			}
			if (wrote || changes.length > 0) {
				// After every write, for the reason the item loop stamps last. A no-op unless the Linux
				// fallback is on.
				const published = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.published as unknown;
				await stampModifiedTime(plugin, file, published);
			}
		}

		await plugin.manifestStore.save();
	}

	feed.descriptionSweepAt = new Date().toISOString();
}
