// Fetches raw feed XML. Separated from the parsers (which stay pure/network-free) so that
// add-feed.ts and refresh-feed.ts share one fetch path — and so the drift collectors and the Review
// view, which re-read a feed on a click, inherit the same retry and the same error wording.
//
// One request used to be the whole of it, and the first time YouTube's feed server hiccupped that
// cost an add: `youtube.com/feeds/videos.xml` was verified answering HTTP 500 *and* 404 for a live
// channel, and 200 nine times in a row a minute later. Every other fetcher here already reads a 5xx
// or a no-response as "try again" (fetchChapters, fetchTranscript, searchPodcastIndex); this is the
// one fetch that gates both adding and refreshing a feed, so it is the one that most needed to.

import { requestUrl } from 'obsidian';
import { downlinkUserAgent } from './user-agent';

/**
 * A feed that couldn't be fetched, with the status (absent when nothing answered at all) and the URL
 * that was asked. Nobody branches on either today — every catch site surfaces `message`, which names
 * the host and says whether the failure is worth retrying — but they're here for whoever does.
 */
export class FeedFetchError extends Error {
	constructor(
		message: string,
		public readonly url: string,
		public readonly status?: number,
	) {
		super(message);
		this.name = 'FeedFetchError';
	}
}

/** Waits between attempts, so the worst case adds about four seconds to an add or a refresh. */
const RETRY_DELAYS_MS = [1_000, 3_000];

export async function fetchFeedXml(feedUrl: string): Promise<string> {
	const host = hostOf(feedUrl);
	const attempts = RETRY_DELAYS_MS.length + 1;

	for (let attempt = 1; ; attempt++) {
		let response;
		try {
			// throw: false so a status is read as a value to branch on rather than reconstructed from
			// Obsidian's "Request failed, status N", which names no server.
			response = await requestUrl({ url: feedUrl, throw: false, headers: { 'User-Agent': downlinkUserAgent() } });
		} catch (error) {
			// No response at all — DNS, TLS, a timeout, no network. The clearest retry there is.
			const reason = error instanceof Error ? error.message : String(error);
			if (attempt < attempts) {
				console.warn(`[Downlink] Feed fetch from ${host} failed (attempt ${attempt} of ${attempts}): ${reason}`);
				await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 0);
				continue;
			}
			throw new FeedFetchError(
				`Couldn't reach ${host} to fetch the feed (tried ${attempts} times): ${reason}. ` +
					`Check your connection, or try again in a moment.`,
				feedUrl,
			);
		}

		if (response.status < 400) return response.text;

		// A server having a bad day. Retried, because the answer a moment later is usually the feed.
		if (response.status >= 500) {
			if (attempt < attempts) {
				console.warn(
					`[Downlink] Feed fetch from ${host} answered HTTP ${response.status} (attempt ${attempt} of ${attempts}); retrying.`,
				);
				await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 0);
				continue;
			}
			throw new FeedFetchError(
				`Couldn't fetch the feed from ${host} — the server answered HTTP ${response.status} (tried ${attempts} times). ` +
					`This is usually temporary; try again in a moment.`,
				feedUrl,
				response.status,
			);
		}

		// Retrying straight into a rate limit is the wrong reflex, so this one 4xx gets its own line
		// and no retry — the number the server wants is "later", not "again".
		if (response.status === 429) {
			throw new FeedFetchError(
				`${host} is rate limiting feed requests (HTTP 429). Try again in a few minutes.`,
				feedUrl,
				response.status,
			);
		}

		// A 4xx is normally an answer rather than a hiccup, so it isn't retried. The second clause is
		// earned: the same YouTube outage that answered 500 also answered 404 for a channel that exists.
		throw new FeedFetchError(
			`The feed at ${host} answered HTTP ${response.status} — the feed URL may be wrong, or the server may be ` +
				`having trouble; try again in a moment.`,
			feedUrl,
			response.status,
		);
	}
}

/** The host a message can name. A feed URL carries no secret (the Data API is a separate module with
 *  its own rule), so this is safe to surface; the host rather than the whole URL keeps a Notice one line. */
function hostOf(url: string): string {
	try {
		return new URL(url).hostname || url;
	} catch {
		return url;
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, ms));
}
