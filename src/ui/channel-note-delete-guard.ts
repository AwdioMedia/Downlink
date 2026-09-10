// Reacts when the note standing for a feed is deleted — on its own, or with the folder it sits in —
// and prompts via StopMonitoringModal to confirm Downlink should give up on that feed. Only channel
// notes trigger this: deleting an episode/video note is just removing an archived item, not
// de-subscribing, so it's left alone.
//
// Which note is a feed's is answered by `channelNoteDownlinkId`, the 1:1 link from a feed to its
// record, and it's the record's *path* that is tested against the deletion. So a channel note the user
// moved out of its folder isn't reported gone when only the folder is, and one moved *into* a folder
// that's deleted is. Obsidian fires 'delete' once for a folder and never for its descendants, which is
// why the folder case has to be handled by hand at all.
//
// Nothing here removes the other records under a deleted folder, and that is deliberate: a folder
// restored from trash comes back to the same paths, and the records are what makes that seamless.
// Records that are genuinely stale are dropped where they'd do harm — see
// DownlinkManifestStore.claimLive and dropShadowedEntries.
//
// promptStopMonitoring() is also called from main.ts's "Repair note tracking" command, for two
// distinct kinds of drift it finds:
//  1. A manifest entry still exists but its file can't be found anywhere (reconcile()'s `missing`
//     list) — a note deleted before this guard existed, or while Obsidian was closed, so no
//     'delete' event ever fired for it.
//  2. A feed registration whose channelNoteDownlinkId doesn't resolve to any manifest entry at
//     all — not just file-not-found, but the *tracking record itself* is gone (e.g. left behind
//     by the now-fixed bug where a duplicate feed's note-to-feed pairing was matched by feedUrl,
//     which is shared across duplicates, instead of the note's own downlinkId; the wrong
//     duplicate's manifest entry got unregistered while this one's feed registration survived).
// Both feed through the same prompt — case 2 just has no channelEntry to also unregister.
// All three sources (live deletes + both repair cases) share one module-level queue so
// concurrent prompts (a deleted network folder holding several shows, say) show one modal at a
// time instead of stacking — and a feed already waiting, already on screen, or already gone by
// the time its turn comes isn't asked twice.

import { TFile, TFolder } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry } from '../types';
import { StopMonitoringModal } from './stop-monitoring-modal';

interface PendingPrompt {
	feed: DownlinkFeed;
	entry: DownlinkManifestEntry | undefined;
}

const queue: PendingPrompt[] = [];
/** The feed whose modal is on screen, or undefined between prompts. */
let openFeedId: string | undefined;

function openNext(plugin: DownlinkPlugin): void {
	if (openFeedId !== undefined) return;
	const next = queue.shift();
	if (!next) return;
	// An earlier prompt in the same batch may already have removed this feed.
	if (!plugin.feedRegistry.get(next.feed.feedId)) {
		openNext(plugin);
		return;
	}

	openFeedId = next.feed.feedId;
	new StopMonitoringModal(plugin.app, plugin, next.feed, next.entry, () => {
		openFeedId = undefined;
		openNext(plugin);
	}).open();
}

export function promptStopMonitoring(plugin: DownlinkPlugin, feed: DownlinkFeed, entry: DownlinkManifestEntry | undefined): void {
	if (openFeedId === feed.feedId || queue.some((pending) => pending.feed.feedId === feed.feedId)) return;
	queue.push({ feed, entry });
	openNext(plugin);
}

export function registerChannelNoteDeleteGuard(plugin: DownlinkPlugin): void {
	plugin.registerEvent(
		plugin.app.vault.on('delete', (file) => {
			let gone: (path: string) => boolean;
			if (file instanceof TFolder) {
				const prefix = `${file.path}/`;
				gone = (path) => path === file.path || path.startsWith(prefix);
			} else if (file instanceof TFile) {
				gone = (path) => path === file.path;
			} else {
				return;
			}

			for (const feed of Object.values(plugin.feedRegistry.toJSON())) {
				const entry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
				if (entry && gone(entry.path)) promptStopMonitoring(plugin, feed, entry);
			}
		}),
	);
}
