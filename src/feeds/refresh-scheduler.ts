// Periodically refreshes feeds without user action, mirroring how podcast apps poll for new
// episodes. A feed is "due" once its effective interval (its own override, falling back to the
// global default in DownlinkSettings) has elapsed since lastRefreshedAt; a feed that's never been
// refreshed is always due. Runs due feeds sequentially, same reasoning as the dashboard's "sync
// all" (spreads load on source servers, keeps the activity log readable).

import DownlinkPlugin from '../main';
import { DownlinkFeed } from '../types';
import { refreshFeed } from './refresh-feed';

export const REFRESH_INTERVAL_OPTIONS: { value: number; label: string }[] = [
	{ value: 15, label: 'Every 15 minutes' },
	{ value: 30, label: 'Every 30 minutes' },
	{ value: 60, label: 'Every hour' },
	{ value: 1440, label: 'Every day' },
	{ value: 10080, label: 'Every week' },
];

/** How often the interval timer re-checks for due feeds. Short enough to keep the shortest
 *  selectable interval (15 minutes) reasonably accurate without polling excessively. */
export const SCHEDULER_TICK_MINUTES = 5;

export function getEffectiveRefreshIntervalMinutes(feed: DownlinkFeed, defaultIntervalMinutes: number): number {
	return feed.refreshIntervalMinutes ?? defaultIntervalMinutes;
}

/** When a feed is next due for an automatic refresh, or undefined if it's never been refreshed
 *  (already due, same as a past due date). Shared by the scheduler's own due-check and by the
 *  "last refreshed" UI in the dashboard and feed settings modal, so they can't drift apart. */
export function getNextRefreshDueAt(feed: DownlinkFeed, defaultIntervalMinutes: number): Date | undefined {
	if (!feed.lastRefreshedAt) return undefined;
	const intervalMinutes = getEffectiveRefreshIntervalMinutes(feed, defaultIntervalMinutes);
	return new Date(new Date(feed.lastRefreshedAt).getTime() + intervalMinutes * 60_000);
}

function isFeedDue(feed: DownlinkFeed, defaultIntervalMinutes: number): boolean {
	const nextDueAt = getNextRefreshDueAt(feed, defaultIntervalMinutes);
	return !nextDueAt || nextDueAt.getTime() <= Date.now();
}

/** Called on layout-ready (covers "Obsidian just opened") and on a recurring timer. Feeds that
 *  aren't due yet are skipped rather than force-refreshed, so reopening Obsidian frequently
 *  doesn't burn the user's YouTube/Podcast Index API quota on feeds that don't need it. */
export async function refreshDueFeeds(plugin: DownlinkPlugin): Promise<void> {
	const dueFeeds = Object.values(plugin.feedRegistry.toJSON()).filter((feed) =>
		isFeedDue(feed, plugin.settings.refreshIntervalMinutes),
	);
	for (const feed of dueFeeds) {
		await refreshFeed(plugin, feed.feedId);
	}
}
