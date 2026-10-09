// Thin client for Apple's public podcast directory (the iTunes Search API), which is how a user
// finds a show to add: by its name, rather than by knowing where its RSS feed lives.
//
// Why Apple, and why this endpoint: it needs no account, no API key and no registration — the one
// discovery source Downlink can offer every user out of the box — and it indexes essentially every
// podcast that exists, because a show has to be listed there to be in Apple Podcasts at all. What
// it hands back is thin — title, author, cover art, genres, episode count, latest-episode date,
// content rating, its own page URL, feed URL — and only the last of those has to be right: once a
// show is picked, addFeed fetches the feed itself and every note is built from the publisher's own
// XML, exactly as it is for a URL the user pasted. Nothing Apple says about a show is ever written
// into a note — not even the extra fields the artwork viewer's caption reads.
//
// The Podcast Index is the richer second source, reached through a proxy Downlink operates
// (search.downlink.io), because its terms don't allow a key in a public bundle — see
// src/feeds/podcast-index.ts. Off by default, since a search term then leaves for a server of ours.
//
// Search is off unless the user asks for it (see `searchApplePodcasts` in settings.ts). The only
// thing that ever leaves the vault is the search term the user typed.

import { requestUrl } from 'obsidian';
import { downlinkUserAgent } from './user-agent';
import { httpUrl } from '../utils/urls';

const SEARCH_ENDPOINT = 'https://itunes.apple.com/search';

/**
 * Results asked for per query. Apple caps `limit` at 200; 25 is about two screens of a sidebar-width
 * list, and a show a user is looking for by name is in the first handful or isn't in the results at
 * all — paging through a hundred near-matches isn't how anyone finds a podcast.
 */
const RESULT_LIMIT = 25;

/**
 * No `country` is sent, so Apple answers from its US storefront.
 *
 * Podcasts are globally distributed — a show is in every storefront unless its publisher restricts
 * it — so the storefront barely changes what's findable, while guessing one from the user's locale
 * adds a way for the whole search to fail (a region code that isn't a storefront is an error, not an
 * empty result). One predictable catalog beats a slightly better one that sometimes 400s.
 */

/** What Downlink reads out of a search result. Everything but `feedUrl` is for the user's eyes. */
export interface ApplePodcastResult {
	/** The show's RSS feed URL — the only field that goes any further than the picker. */
	feedUrl: string;
	title: string;
	/** The publisher, as Apple has it. Empty when the listing carries none. */
	author: string;
	/** Square cover art, ~100px. Absent for the occasional listing with no artwork. */
	artworkUrl?: string;
	/**
	 * The same cover at 600px, which is what a fullscreen viewer opens.
	 *
	 * Apple publishes both sizes in the same payload, so this costs nothing to read; the row still
	 * wants the small one, where a 600px image is six times the bytes for a 48px square.
	 */
	largeArtworkUrl?: string;
	genre?: string;
	/** Episodes Apple counts in the feed — a rough sense of how long the show has been running. */
	episodeCount?: number;
	/**
	 * Every genre Apple files the show under, `genre` included — "Business", "News", "Business News".
	 * The row shows the primary one alone; the artwork viewer has the room for the rest.
	 */
	genres?: string[];
	/**
	 * When the most recent episode published, as Apple's own ISO timestamp.
	 *
	 * The most useful thing in the payload that isn't already on the row: it's what separates a show
	 * that's still running from one that stopped, and — more to the point — an original from a
	 * re-upload, which Apple lists side by side with the same title and the same cover art.
	 */
	latestEpisodeAt?: string;
	/** "Clean" or "Explicit", as Apple rates the show. */
	contentRating?: string;
	/** The show's page in Apple Podcasts, for a listener who wants to look at it there. */
	applePageUrl?: string;
}

/** The subset of Apple's result shape Downlink reads. Every field is optional: the API omits keys
 *  rather than nulling them, and a listing missing its feed URL is a real (if rare) occurrence. */
interface AppleSearchResult {
	feedUrl?: string;
	collectionName?: string;
	trackName?: string;
	artistName?: string;
	artworkUrl100?: string;
	artworkUrl60?: string;
	artworkUrl600?: string;
	primaryGenreName?: string;
	trackCount?: number;
	genres?: string[];
	releaseDate?: string;
	contentAdvisoryRating?: string;
	collectionViewUrl?: string;
}

/**
 * Apple files every podcast under a literal "Podcasts" genre alongside its real ones, which says
 * nothing in a list of podcasts. Dropped by value, so a show genuinely categorised under something
 * else keeps everything it has.
 */
const FILLER_GENRE = 'Podcasts';

/**
 * `country` is deliberately not read. It reports the **storefront**, not the show: no `country`
 * param is sent, so Apple answers from the US storefront and every result comes back "USA" — a
 * search for the British "The Rest Is History" included. A field that's constant and also wrong is
 * worse than an absent one.
 */

export class ApplePodcastsError extends Error {}

/**
 * Searches the directory by show name, author, or anything else Apple indexes.
 *
 * Results with no usable feed URL are dropped rather than shown: the one thing a row exists to do is
 * be addable, and a row that can't be added is a dead end the user has no way to see coming. Same
 * for duplicates — Apple occasionally lists one feed twice — which would otherwise read as two
 * different shows with the same name.
 */
export async function searchApplePodcasts(term: string): Promise<ApplePodcastResult[]> {
	const query = term.trim();
	if (!query) return [];

	const params = new URLSearchParams({
		media: 'podcast',
		entity: 'podcast',
		limit: String(RESULT_LIMIT),
		term: query,
	});

	let response;
	try {
		response = await requestUrl({
			url: `${SEARCH_ENDPOINT}?${params.toString()}`,
			throw: false,
			headers: { 'User-Agent': downlinkUserAgent() },
		});
	} catch (error) {
		throw new ApplePodcastsError(
			`Couldn't reach Apple Podcasts: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	if (response.status < 200 || response.status >= 300) {
		throw new ApplePodcastsError(describeSearchError(response.status));
	}

	const body = parseJson(response.text);
	const results = body?.results;
	if (!Array.isArray(results)) {
		throw new ApplePodcastsError("Apple Podcasts returned a response Downlink couldn't read.");
	}

	const shows: ApplePodcastResult[] = [];
	const seen = new Set<string>();
	for (const entry of results as AppleSearchResult[]) {
		const feedUrl = httpUrl(entry?.feedUrl);
		const title = text(entry?.collectionName) ?? text(entry?.trackName);
		if (!feedUrl || !title || seen.has(feedUrl)) continue;
		seen.add(feedUrl);

		shows.push({
			feedUrl,
			title,
			author: text(entry?.artistName) ?? '',
			artworkUrl: httpUrl(entry?.artworkUrl100) ?? httpUrl(entry?.artworkUrl60),
			largeArtworkUrl: httpUrl(entry?.artworkUrl600),
			genre: text(entry?.primaryGenreName),
			episodeCount: typeof entry?.trackCount === 'number' ? entry.trackCount : undefined,
			genres: genreList(entry?.genres),
			latestEpisodeAt: text(entry?.releaseDate),
			contentRating: text(entry?.contentAdvisoryRating),
			applePageUrl: httpUrl(entry?.collectionViewUrl),
		});
	}

	return shows;
}

/**
 * What went wrong, in terms of what the user can do about it.
 *
 * 403 is the one worth naming: the endpoint is rate-limited per IP (around 20 calls a minute), which
 * a fast typist can reach even with the picker's debounce, and "wait a moment" is a genuinely
 * different instruction from "try a different search".
 */
function describeSearchError(status: number): string {
	if (status === 403 || status === 429) {
		return 'Apple Podcasts is rate-limiting searches from this device. Wait a moment, then search again.';
	}
	return `Apple Podcasts search failed (HTTP ${status}).`;
}

function parseJson(body: string): Record<string, unknown> | undefined {
	try {
		return JSON.parse(body) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

/** The genres worth showing, or undefined when that leaves nothing. */
function genreList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const genres: string[] = [];
	for (const entry of value) {
		const genre = text(entry);
		if (genre && genre !== FILLER_GENRE && !genres.includes(genre)) genres.push(genre);
	}
	return genres.length > 0 ? genres : undefined;
}

function text(value: unknown): string | undefined {
	const trimmed = typeof value === 'string' ? value.trim() : '';
	return trimmed ? trimmed : undefined;
}
