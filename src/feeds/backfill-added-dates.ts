// One-time repair of `DownlinkFeed.addedAt` for feeds that were subscribed to before the field
// existed. Every feed added since carries it as a fact, written by addFeed at the moment the user
// subscribed; this is only about the ones that came first.
//
// Nothing here invents a date. Two pieces of evidence are used, best first:
//
//   1. The activity log's own "feed-added" event, which is the exact moment, recorded at the time.
//      It's a bounded log (50 events), so it answers for recently added feeds and no others.
//   2. The feed folder's creation time on disk. Downlink creates that folder as the first act of
//      adding a feed and never stamps it afterwards — unlike the notes inside it, whose creation
//      times are deliberately set to their items' publication dates (see the note-dates rules in
//      CLAUDE.md), which is exactly why the channel note can't be asked this question.
//
// A feed neither can answer keeps no `addedAt` at all, and sorts last under "Date added" — an
// unknown date, shown as unknown. Filling it with "now" would put a five-year-old subscription at
// the top of "newest first" and there'd be no way to tell it had been guessed.

import DownlinkPlugin from '../main';

export async function backfillFeedAddedDates(plugin: DownlinkPlugin): Promise<void> {
	const feeds = Object.values(plugin.feedRegistry.toJSON()).filter((feed) => !feed.addedAt);
	if (feeds.length === 0) return;

	// Oldest first, so a feed added twice in one session (a re-subscribe) keeps the earliest event
	// rather than whichever the array happened to reach last.
	const addedEvents = new Map<string, string>();
	for (const event of plugin.activityLog.list()) {
		if (event.type === 'feed-added') addedEvents.set(event.feedId, event.timestamp);
	}

	let repaired = 0;
	for (const feed of feeds) {
		const addedAt = addedEvents.get(feed.feedId) ?? (await folderCreatedAt(plugin, feed.episodeFolderPath));
		if (!addedAt) continue;
		feed.addedAt = addedAt;
		repaired++;
	}

	// One write for the whole pass, and only when something changed — a startup that repairs nothing
	// shouldn't touch data.json and wake every synced device up for it.
	if (repaired > 0) await plugin.savePluginData();
}

/**
 * When the feed's folder was created, or undefined if that can't be established.
 *
 * `adapter.stat` is public API and answers for folders as well as files. It can still come back
 * without a usable birth time — a filesystem that doesn't record one, a folder the user recreated by
 * hand, a sync client that copied it in last week — so a zero or a future timestamp is treated as no
 * answer rather than as a date, and the feed keeps its blank.
 */
async function folderCreatedAt(plugin: DownlinkPlugin, folderPath: string): Promise<string | undefined> {
	if (!folderPath) return undefined;

	try {
		const stat = await plugin.app.vault.adapter.stat(folderPath);
		const ctime = stat?.ctime;
		if (!ctime || ctime <= 0 || ctime > Date.now()) return undefined;
		return new Date(ctime).toISOString();
	} catch {
		return undefined;
	}
}
