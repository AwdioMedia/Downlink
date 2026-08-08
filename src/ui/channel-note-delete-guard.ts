// Reacts when a channel-level note (podcast-show/youtube-channel) is deleted: prompts the user
// via StopMonitoringModal to confirm Downlink should give up on that feed. Only channel notes
// trigger this — deleting an episode/video note is just removing an archived item, not
// de-subscribing, so it's left alone.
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
// concurrent prompts (e.g. deleting an entire channel-notes folder full of notes at once) show
// one modal at a time instead of stacking.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry } from '../types';
import { StopMonitoringModal } from './stop-monitoring-modal';

interface PendingPrompt {
	feed: DownlinkFeed;
	entry: DownlinkManifestEntry | undefined;
}

const queue: PendingPrompt[] = [];
let modalOpen = false;

function openNext(plugin: DownlinkPlugin): void {
	if (modalOpen) return;
	const next = queue.shift();
	if (!next) return;

	modalOpen = true;
	new StopMonitoringModal(plugin.app, plugin, next.feed, next.entry, () => {
		modalOpen = false;
		openNext(plugin);
	}).open();
}

export function promptStopMonitoring(plugin: DownlinkPlugin, feed: DownlinkFeed, entry: DownlinkManifestEntry | undefined): void {
	queue.push({ feed, entry });
	openNext(plugin);
}

export function registerChannelNoteDeleteGuard(plugin: DownlinkPlugin): void {
	plugin.registerEvent(
		plugin.app.vault.on('delete', (file) => {
			if (!(file instanceof TFile)) return;

			const entry = plugin.manifestStore.getByPath(file.path);
			if (!entry) return;
			if (entry.contentType !== 'podcast-show' && entry.contentType !== 'youtube-channel') return;

			// Matches by the note's own downlinkId, not feedUrl — feedUrl is shared across
			// duplicate feed registrations (which could still exist from before addFeed's dedup
			// guard), so matching on it would resolve to whichever duplicate happens to be first
			// rather than the one that actually owns this specific note.
			const feed = plugin.feedRegistry.getByChannelNoteDownlinkId(entry.downlinkId);
			if (!feed) return;

			promptStopMonitoring(plugin, feed, entry);
		}),
	);
}
