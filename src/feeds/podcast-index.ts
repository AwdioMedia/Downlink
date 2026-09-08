// Thin client for the Podcast Index, the richer of the two directories a podcast can be found in.
//
// What it adds over Apple: the Podcast Index carries the Podcasting 2.0 tags Downlink already parses
// — funding, locked, value, the show's own GUID — so a row can say what a show actually supports
// before it's added, and it publishes a description where Apple publishes none for a show at all.
//
// **It goes through a proxy, and there is no user-supplied key.** The Podcast Index terms state that
// "developer credentials ... may not be embedded in open source projects", and Downlink is GPL-3.0,
// so a key in this file was never available. Asking every user to register for one of their own is
// the friction that keeps a feature from being used. So Downlink calls a Cloudflare Worker that
// holds a single key, normalizes the response to the rows below, and retains nothing — its source is
// published in `worker/` precisely so that claim is checkable. See worker/README.md.
//
// What leaves the vault: the search term the user typed, in a POST body, and nothing else. No vault
// contents, no note titles, no list of what's subscribed. This is off unless the user turns it on
// (`searchPodcastIndex` in settings), because the third party here is Downlink's own server rather
// than a directory the user already deals with, and that difference should be theirs to accept.
//
// And the rule this shares with every other source, unchanged: **only `feedUrl` survives the pick.**
// Title, author, artwork, categories and counts identify a row on screen and go no further. Once a
// show is picked, addFeed fetches the feed and every note is built from the publisher's own XML,
// exactly as it is for a URL the user pasted.

import { requestUrl } from 'obsidian';
import { downlinkUserAgent } from './user-agent';
import { flattenHtmlToText } from '../utils/html-text';
import { httpUrl } from '../utils/urls';

/**
 * Downlink's Podcast Index proxy, deployed from `worker/`.
 *
 * On the product's own domain rather than a `*.workers.dev` subdomain, for two reasons. A reader of
 * this file should be able to tell at a glance that the endpoint is Downlink's own server, which is
 * the entire basis on which a user is asked to route their typing through it. And `*.workers.dev` is
 * heavily abused for phishing — security vendors recommend blocking it outright at proxies and mail
 * gateways — so users behind such a filter would fail *silently*, falling back to Apple Podcasts
 * forever without ever seeing an error.
 *
 * A constant rather than a setting: it's part of the build the way an API endpoint is, and a field
 * for it would be a support burden that answers no question a user has.
 */
const PODCAST_INDEX_ENDPOINT = 'https://search.downlink.io';

/** What Downlink reads out of a search result. Everything but `feedUrl` is for the user's eyes. */
export interface PodcastIndexResult {
	/** The show's RSS feed URL — the only field that goes any further than the picker. */
	feedUrl: string;
	title: string;
	/** The publisher, as the Podcast Index has it. Empty when the listing carries none. */
	author: string;
	/** Square cover art. Absent for the occasional listing with no artwork. */
	artworkUrl?: string;
	/**
	 * The show's own description, flattened to one line of plain prose.
	 *
	 * A podcast `<description>` is HTML by convention, and the caption renders as text nodes — so
	 * unflattened this prints the publisher's tags at the reader. Flattened here rather than in the
	 * Worker because `flattenHtmlToText` parses with a DOMParser, which that runtime doesn't have.
	 */
	description?: string;
	/** Every category the directory files the show under. */
	categories?: string[];
	/**
	 * Episodes the Podcast Index has seen across its whole crawl history — so for a windowed feed
	 * this is usually higher than the `<item>` count, and higher than the show note's own
	 * `episode-count`. That's the fact, and it's the more useful one for judging a show.
	 */
	episodeCount?: number;
	explicit?: boolean;
	/** The directory can no longer fetch this feed. Worth saying before someone subscribes to it. */
	dead?: boolean;
	/** podcast:locked — the publisher has refused imports of this feed to other platforms. */
	locked?: boolean;
	/** When the most recent episode published, as an ISO timestamp. */
	newestItemAt?: string;
	language?: string;
	/** The show's id in the Podcast Index, which is what its page URL is built from. */
	podcastIndexId?: number;
}

/** The proxy's row shape, which is the contract worker/src/index.ts writes. */
interface ProxyRow {
	feedUrl?: string;
	title?: string;
	author?: string;
	artworkUrl?: string;
	description?: string;
	categories?: string[];
	episodeCount?: number;
	explicit?: boolean;
	dead?: boolean;
	locked?: boolean;
	newestItemAt?: string;
	language?: string;
	podcastIndexId?: number;
}

/**
 * How a search failed, in terms of what it means for the user — never inferred from the prose.
 *
 * The proxy's own failures have to read differently from the directory's, and the dashboard's tile
 * has to say which without matching on a sentence that could be reworded. So the classification is
 * made once, here, and both the thrown error and the health record carry it. The same arrangement
 * describeApiError has in youtube-api.ts.
 */
export type PodcastIndexErrorKind = 'rate-limit' | 'service' | 'network' | 'unreadable';

export class PodcastIndexError extends Error {
	constructor(readonly kind: PodcastIndexErrorKind, message: string) {
		super(message);
	}
}

/**
 * Where a search reports how it went, so the dashboard can say whether the service is up.
 *
 * A module-level hook rather than a plugin threaded through this function, which is the arrangement
 * setYouTubeApiReporter already uses and for the same reason: this client is stateless, has no other
 * need of a plugin, and accumulates nothing of its own.
 *
 * It has to be called from **inside** this module. podcastIndexSource swallows the error whenever the
 * Apple fallback answers, which is exactly the case the tile exists to report — a failure recorded
 * any further out would be invisible in it.
 */
export interface PodcastIndexReporter {
	success: () => void;
	error: (kind: PodcastIndexErrorKind, message: string) => void;
}

let reporter: PodcastIndexReporter | undefined;

export function setPodcastIndexReporter(next: PodcastIndexReporter | undefined): void {
	reporter = next;
}

/** Reports the failure, then throws it — the one exit every failed search takes. */
function fail(kind: PodcastIndexErrorKind, message: string): never {
	reporter?.error(kind, message);
	throw new PodcastIndexError(kind, message);
}

/**
 * Searches the Podcast Index by show name.
 *
 * Results with no usable feed URL are dropped rather than shown, and duplicates with them: the one
 * thing a row exists to do is be addable, and a row that can't be added is a dead end the user has
 * no way to see coming. Same reasoning as the Apple source, and the proxy has already applied it
 * once — this is the second guard, because the shape arriving here is still someone else's JSON.
 */
export async function searchPodcastIndex(term: string): Promise<PodcastIndexResult[]> {
	const query = term.trim();
	if (!query) return [];

	let response;
	try {
		response = await requestUrl({
			url: PODCAST_INDEX_ENDPOINT,
			method: 'POST',
			// A POST body rather than a query string, and that is not a style choice: Cloudflare's own
			// request logs record URLs and not bodies, so a GET would write every term a user types
			// into the proxy operator's platform logs without anyone having written a line of logging.
			headers: { 'Content-Type': 'application/json', 'User-Agent': downlinkUserAgent() },
			body: JSON.stringify({ term: query }),
			throw: false,
		});
	} catch (error) {
		// No response at all — DNS, TLS, a timeout, no network. The clearest retry there is, and the
		// one failure that says nothing about whether the service itself is up.
		fail(
			'network',
			`Couldn't reach the Podcast Index search service: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	if (response.status < 200 || response.status >= 300) {
		const { kind, message } = describeSearchError(response.status, response.text);
		fail(kind, message);
	}

	const body = parseJson(response.text);
	const rows = body?.rows;
	if (!Array.isArray(rows)) {
		fail('unreadable', "The Podcast Index returned a response Downlink couldn't read.");
	}

	const shows: PodcastIndexResult[] = [];
	const seen = new Set<string>();
	for (const entry of rows as ProxyRow[]) {
		const feedUrl = httpUrl(entry?.feedUrl);
		const title = text(entry?.title);
		if (!feedUrl || !title || seen.has(feedUrl)) continue;
		seen.add(feedUrl);

		const description = text(entry?.description);
		shows.push({
			feedUrl,
			title,
			author: text(entry?.author) ?? '',
			artworkUrl: httpUrl(entry?.artworkUrl),
			description: description ? flattenHtmlToText(description) : undefined,
			categories: stringList(entry?.categories),
			episodeCount: typeof entry?.episodeCount === 'number' ? entry.episodeCount : undefined,
			explicit: typeof entry?.explicit === 'boolean' ? entry.explicit : undefined,
			dead: typeof entry?.dead === 'boolean' ? entry.dead : undefined,
			locked: typeof entry?.locked === 'boolean' ? entry.locked : undefined,
			newestItemAt: text(entry?.newestItemAt),
			language: text(entry?.language),
			podcastIndexId: typeof entry?.podcastIndexId === 'number' ? entry.podcastIndexId : undefined,
		});
	}

	reporter?.success();
	return shows;
}

/** The show's page in the Podcast Index, for a listener who wants to look at it there. */
export function podcastIndexPageUrl(id: number): string {
	return `https://podcastindex.org/podcast/${id}`;
}

/**
 * What went wrong, in terms of what the user can do about it.
 *
 * The proxy's own failures have to read differently from the directory's, or an outage of Downlink's
 * server reports itself as "the Podcast Index is down" — which sends the user to check something
 * that is working fine. The proxy sends its own sentence for anything it can explain, so that is
 * preferred over anything invented here.
 */
function describeSearchError(status: number, body: string): { kind: PodcastIndexErrorKind; message: string } {
	// The status is what classifies it, never the sentence: the proxy's own message is preferred for
	// reading, and rewording it must not change what the dashboard says about the service.
	const kind: PodcastIndexErrorKind = status === 429 ? 'rate-limit' : 'service';
	const reported = text(parseJson(body)?.error);
	if (reported) return { kind, message: reported };

	if (status === 429) {
		return {
			kind,
			message: 'Podcast Index searches are rate-limited right now. Wait a moment, then search again.',
		};
	}
	if (status >= 500) {
		return { kind, message: `Downlink's Podcast Index search service is unavailable (HTTP ${status}).` };
	}
	return { kind, message: `Podcast Index search failed (HTTP ${status}).` };
}

function parseJson(body: string): Record<string, unknown> | undefined {
	try {
		return JSON.parse(body) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

/** The strings worth showing, or undefined when that leaves nothing. */
function stringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const items: string[] = [];
	for (const entry of value) {
		const item = text(entry);
		if (item && !items.includes(item)) items.push(item);
	}
	return items.length > 0 ? items : undefined;
}

function text(value: unknown): string | undefined {
	const trimmed = typeof value === 'string' ? value.trim() : '';
	return trimmed ? trimmed : undefined;
}
