// The two whole-registry refresh passes: the scheduler's automatic due-feed poll, and the manual
// "refresh all" behind the dashboard button and the command. Both run sequentially, which spreads
// load on the source servers and keeps the activity log readable, and both take the same in-flight
// guard, so a timer tick can't land in the middle of a user-triggered pass and run a second pass.
//
// That guard stops two *passes*. Two refreshes of one *feed* — a tick landing inside an add-time library
// walk, or a row's refresh button pressed during one — are stopped by refreshFeed's own per-feed guard,
// which is the one that actually prevents duplicate notes; the pass below skips in-flight feeds so that
// guard's Notice is only ever reached by a direct gesture.
//
// A feed is "due" once its effective interval (its own override, falling back to the global default
// in DownlinkSettings) has elapsed since lastRefreshedAt; a feed that's never been refreshed is
// always due.

import { Notice } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed } from '../types';
import { needsLibraryWalk } from './youtube-library';
import { isFeedRefreshing, refreshFeed } from './refresh-feed';

export const REFRESH_INTERVAL_OPTIONS: { value: number; label: string }[] = [
	{ value: 15, label: 'Every 15 minutes' },
	{ value: 30, label: 'Every 30 minutes' },
	{ value: 60, label: 'Every hour' },
	{ value: 1440, label: 'Every day' },
	{ value: 10080, label: 'Every week' },
];

/**
 * The intervals a *feed's* own dropdown offers: the same five, with the one matching the vault
 * default naming itself.
 *
 * Five entries rather than six. A separate "Use default (every day)" row sat directly above the
 * "Every day" row that refreshes this feed on exactly the same schedule, and the only difference
 * between them — whether the feed follows the vault default when that default later changes — is
 * invisible in a dropdown. Merging them keeps the behaviour (picking the marked entry stores
 * nothing, so the feed keeps inheriting) and drops the duplicate row.
 *
 * A default matching no option is only reachable from a hand-edited data.json, but it still gets an
 * entry of its own — without one, inherit would be unreachable for every feed in the vault.
 */
export function refreshIntervalChoices(defaultIntervalMinutes: number): { value: number; label: string }[] {
	const known = REFRESH_INTERVAL_OPTIONS.some((option) => option.value === defaultIntervalMinutes);
	const choices = REFRESH_INTERVAL_OPTIONS.map((option) => ({
		value: option.value,
		label: option.value === defaultIntervalMinutes ? `${option.label} (default)` : option.label,
	}));
	return known ? choices : [{ value: defaultIntervalMinutes, label: 'Use default' }, ...choices];
}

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

/** True while any whole-registry pass is running. Module-level rather than held by a caller,
 *  because the passes it guards start from three places that can't see each other's state: the
 *  startup/timer poll, the dashboard's button, and the command. */
let refreshInFlight = false;

export function isRefreshingAllFeeds(): boolean {
	return refreshInFlight;
}

async function refreshEach(plugin: DownlinkPlugin, feeds: DownlinkFeed[]): Promise<void> {
	if (refreshInFlight) return;
	refreshInFlight = true;
	try {
		announceLibraryWalks(feeds);
		for (const feed of feeds) {
			// Silently: a tick landing on a feed still being added is expected, and refreshFeed's own
			// "already refreshing" Notice would otherwise fire every five minutes for as long as a walk runs.
			if (isFeedRefreshing(feed.feedId)) continue;
			await refreshFeed(plugin, feed.feedId);
		}
	} finally {
		refreshInFlight = false;
	}
}

/**
 * Says once, up front, that several channels are about to have their back catalogues read.
 *
 * Each one reports its own progress as it goes, but on the first pass after a vault gains this
 * feature that's a run of unexplained minutes with no way to see the shape of it. One line makes it
 * finite and obviously one-time. Only for more than one feed — a single channel's own progress notice
 * already says what's happening, and naming it twice reads as a stutter.
 */
function announceLibraryWalks(feeds: DownlinkFeed[]): void {
	const pending = feeds.filter(needsLibraryWalk).length;
	if (pending < 2) return;
	new Notice(`Downlink: reading the back catalogue for ${pending} channels — this runs once.`);
}

/** Called on layout-ready (covers "Obsidian just opened") and on a recurring timer. Feeds that
 *  aren't due yet are skipped rather than force-refreshed, so reopening Obsidian frequently
 *  doesn't burn the user's YouTube/Podcast Index API quota on feeds that don't need it. */
export async function refreshDueFeeds(plugin: DownlinkPlugin): Promise<void> {
	const dueFeeds = plugin.feedRegistry
		.unique()
		.filter((feed) => !feed.paused && isFeedDue(feed, plugin.settings.refreshIntervalMinutes));
	await refreshEach(plugin, dueFeeds);
}

/** Every feed, due or not — the user asked for it, so the interval doesn't get a say. refreshFeed
 *  notices its own result per feed, so the only notice added here is for the one case that would
 *  otherwise produce none at all: a vault with nothing subscribed, where silence reads as the
 *  command having misfired. */
export async function refreshAllFeeds(plugin: DownlinkPlugin): Promise<void> {
	// A paused feed sits this out too: "all" means every feed being followed, and a user who paused one
	// did so to stop it polling. Its row's own refresh button is the direct request that still reaches it.
	const feeds = plugin.feedRegistry.unique().filter((feed) => !feed.paused);
	if (feeds.length === 0) {
		new Notice('Downlink: no feeds to refresh.');
		return;
	}
	await refreshEach(plugin, feeds);
}
