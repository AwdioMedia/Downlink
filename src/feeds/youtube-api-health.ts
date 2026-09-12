// What the dashboard's YouTube API tile is built from: today's quota spend and the outcome of the
// last call Downlink made. Neither can be derived from anything already in data.json — a failure
// only ever landed in that feed's `lastRefreshError` (cleared by the next success) and in one
// activity event that ages out after fifty — so this is the one place either is recorded.
//
// The tally is exact rather than an estimate. Every YouTube request Downlink makes goes through a
// single function (apiRequest in youtube-api.ts), which is told what each call costs: one unit per
// call for the ingestion endpoints — channels, videos, playlists, playlistItems, videoCategories —
// whatever parts are asked for, and the three priced exceptions state their own cost at the call:
// search.list (100), captions.list (50), captions.download (200). Only calls that succeeded are
// counted, which is the one way this can read low: Google bills a refused request too.
//
// NEVER record a request URL here: it carries the API key, and data.json is unencrypted and syncs
// with the vault. Only the API's own error.message is kept, which is the same rule youtube-api.ts
// follows for everything it throws.

import { debounce } from 'obsidian';

/** How Google's error reason is classified, so the tile can say what to do about it. */
/**
 * How a request failed.
 *
 * `notFound` is the odd one out, and it is deliberately **not** a fact about the service: it means
 * YouTube answered perfectly well and the thing asked for does not exist. A channel that has never
 * uploaded has no uploads playlist; one that has never posted a Short has no `UUSH…`. That's the
 * reading `fetchChapters` already gives a 4xx — an answer, not an outage — and it's why this kind
 * never reaches the health record: a tile reading "Failing" because a channel hasn't published
 * anything tells the user the opposite of the truth.
 *
 * `auth` is the account's counterpart to `key`: YouTube no longer accepts the OAuth bearer token
 * Downlink sent — expired, revoked, or never granted the scope — and the fix is reconnecting in
 * settings, which is why the dashboard tile makes it a click target. See src/feeds/youtube-oauth.ts.
 */
export type YouTubeApiErrorKind = 'quota' | 'key' | 'access' | 'auth' | 'network' | 'notFound' | 'unknown';

export interface YouTubeApiFailure {
	at: string;
	kind: YouTubeApiErrorKind;
	/** The API's own message. Never a URL — see the file header. */
	message: string;
}

export interface YouTubeApiHealthData {
	/**
	 * The Pacific calendar day `unitsUsed` belongs to, YYYY-MM-DD. Google resets the daily quota at
	 * midnight Pacific regardless of where the user is, so that — not the local day — is what the
	 * tally rolls on.
	 */
	quotaDay?: string;
	unitsUsed: number;
	lastSuccessAt?: string;
	lastError?: YouTubeApiFailure;
}

/** What the dashboard reads: the figures already rolled forward to the current quota day. */
export interface YouTubeApiHealthSnapshot {
	unitsUsed: number;
	lastSuccessAt?: string;
	lastError?: YouTubeApiFailure;
}

/**
 * Google's quota day, as YYYY-MM-DD in Pacific time. `en-CA` is the locale that formats a date in
 * that order, and Electron ships full ICU, so no timezone library is needed.
 */
function quotaDayOf(date: Date): string {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(date);
}

/**
 * In-memory record + an onChange callback, the same shape as DownlinkActivityLog and
 * DownlinkFeedRegistry.
 *
 * Successful calls save on a debounce: a playlist re-enumeration can make hundreds of them in a row,
 * and one data.json write per API request would be absurd. Nothing is lost by the delay — any other
 * savePluginData() in the meantime serializes the whole object and carries the counter along, and a
 * refresh always ends in one (feedRegistry.update). Errors save immediately: they're rare, and the
 * tile reporting them is the point.
 */
export class DownlinkYouTubeApiHealth {
	private readonly saveSoon: ReturnType<typeof debounce>;

	constructor(private readonly data: YouTubeApiHealthData, private readonly onChange: () => Promise<void>) {
		this.saveSoon = debounce(() => void this.onChange(), 2000, false);
	}

	toJSON(): YouTubeApiHealthData {
		return this.data;
	}

	/**
	 * Today's figures. A tally left over from a previous quota day reads as zero **without being
	 * rewritten** — a dashboard opened the next morning has to show the right number, and making a
	 * render write to disk to get there would be the wrong way round.
	 *
	 * An exhausted-quota error is dropped on the same rollover, for the same reason it was recorded:
	 * it was a fact about a day that has ended. Every other kind survives until something works —
	 * a rejected key is still rejected tomorrow — but a tile still reading "Quota exhausted" after
	 * the quota reset would be telling the user the opposite of the truth.
	 */
	snapshot(): YouTubeApiHealthSnapshot {
		const today = quotaDayOf(new Date());
		const stale = this.data.quotaDay !== today;
		const lastError = this.data.lastError;
		const expired = lastError?.kind === 'quota' && quotaDayOf(new Date(lastError.at)) !== today;

		return {
			unitsUsed: stale ? 0 : this.data.unitsUsed,
			lastSuccessAt: this.data.lastSuccessAt,
			lastError: expired ? undefined : lastError,
		};
	}

	/** One successful API call, worth `units` of quota. */
	recordCall(units = 1): void {
		const today = quotaDayOf(new Date());
		if (this.data.quotaDay !== today) {
			this.data.quotaDay = today;
			this.data.unitsUsed = 0;
		}
		this.data.unitsUsed += units;
		this.data.lastSuccessAt = new Date().toISOString();
		// A call that got through settles whatever the last one failed at.
		this.data.lastError = undefined;
		this.saveSoon();
	}

	/** A call that failed. A rejected request still costs no quota, so nothing is tallied here. */
	recordError(kind: YouTubeApiErrorKind, message: string): void {
		this.data.lastError = { at: new Date().toISOString(), kind, message };
		// Straight to disk rather than on the debounce the successes use: an error is rare, and it's
		// the one thing on this record the user is waiting to be told about.
		this.saveSoon.cancel();
		void this.onChange();
	}

	/** Writes out a pending debounced save — for unload, where there's no later write to ride on. */
	flush(): void {
		this.saveSoon.run();
	}
}
