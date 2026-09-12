// Resolves whatever the user enters for a YouTube feed — a bare channel ID, a /channel/UC... URL,
// a handle ("@name" or youtube.com/@name), a legacy /user/ URL, or an already-correct feed URL —
// into the actual Atom feed URL (youtube.com/feeds/videos.xml?channel_id=UC...). YouTube's feed
// endpoint only accepts a channel ID, never a handle.
//
// Handles and usernames go through the Data API (channels.list forHandle/forUsername), which is
// exact and cheap now that a key is mandatory for YouTube ingestion. Fetching the channel page
// and scraping the ID out of its HTML survives only as a last resort, for the inputs the API has
// no lookup for — chiefly legacy /c/ vanity URLs — and because it's scraping, it breaks whenever
// YouTube reshuffles its markup or serves a consent interstitial.

import { requestUrl } from 'obsidian';
import { YouTubeChannelMetadata } from '../types';
import { lookupChannelId } from './youtube-api';

const BARE_CHANNEL_ID_PATTERN = /^(UC[\w-]{22})$/;
const FEED_URL_PATTERN = /\/feeds\/videos\.xml/;
const CHANNEL_URL_ID_PATTERN = /\/channel\/(UC[\w-]{22})/;
/** A bare "@name", or the /@name segment of a channel page URL. */
const HANDLE_PATTERN = /^@([\w.-]+)$|youtube\.com\/@([\w.-]+)/;
const LEGACY_USERNAME_PATTERN = /youtube\.com\/user\/([\w-]+)/;

// Tried in order against the fetched page HTML — YouTube surfaces the channel ID in several
// places depending on region/experiment, so no single one of these is reliable alone.
const PAGE_CHANNEL_ID_PATTERNS = [
	/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/,
	/<meta itemprop="channelId" content="(UC[\w-]{22})"/,
	/"channelId":"(UC[\w-]{22})"/,
	/"externalId":"(UC[\w-]{22})"/,
];

/** Any youtube.com/youtu.be URL, whatever shape. The last resort below fetches the page and scrapes
 *  a channel ID out of it, which is how a legacy /c/ vanity URL still resolves. */
const YOUTUBE_URL_PATTERN = /^https?:\/\/(?:[\w-]+\.)*(?:youtube\.com|youtu\.be)\//i;

export class YouTubeFeedResolutionError extends Error {}

/**
 * Whether this input already *names* a channel, so there's nothing to search for.
 *
 * What the add-feed field checks before spending 100 quota units on a `search.list` it doesn't need:
 * a channel ID, a channel URL, a handle or a feed URL is already the answer the search would have
 * produced, and goes straight to addFeed the way a pasted feed URL does for a podcast.
 *
 * It lives here, built from the resolver's own patterns, so it can't drift from the function whose
 * behaviour it's predicting — a pattern added below has to be added to this list too, and a "yes"
 * from here that resolveYouTubeFeedUrl then can't act on is the one failure worth avoiding.
 *
 * A non-YouTube URL is deliberately *not* direct: it's treated as a search term, which finds the
 * channel more often than a resolution error explains why it didn't.
 */
export function namesYouTubeChannel(rawInput: string): boolean {
	const raw = rawInput.trim();
	return (
		BARE_CHANNEL_ID_PATTERN.test(raw) ||
		FEED_URL_PATTERN.test(raw) ||
		CHANNEL_URL_ID_PATTERN.test(raw) ||
		HANDLE_PATTERN.test(raw) ||
		LEGACY_USERNAME_PATTERN.test(raw) ||
		YOUTUBE_URL_PATTERN.test(raw)
	);
}

/** The Atom feed for a channel ID. YouTube's feed endpoint takes an ID and nothing else, which is
 *  the whole reason the resolution above exists. */
/**
 * A channel's own page on youtube.com — what "View on YouTube" opens.
 *
 * The handle form is the one a reader recognizes, and `channels.list` publishes it as `customUrl`,
 * which is `@name` for every current channel. Anything else falls back to the `/channel/UC…` form,
 * which always resolves: a legacy vanity name would need `/c/` or `/user/` and nothing in the value
 * itself says which, so guessing would produce a link to nowhere.
 */
export function youtubeChannelUrl(channelId: string, handle?: string): string {
	const trimmed = handle?.trim() ?? '';
	if (trimmed.startsWith('@')) return `https://www.youtube.com/${trimmed}`;
	return `https://www.youtube.com/channel/${channelId}`;
}

export function youtubeFeedUrl(channelId: string): string {
	return `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
}

/**
 * A video's own page, in the form its kind is served at.
 *
 * A Short's canonical page is `/shorts/<id>` and a long-form upload's is `/watch?v=<id>`. Either form
 * resolves for either kind, which is how the walked path got away with the watch form for both — but
 * the Atom feed publishes the `/shorts/` URL for a Short, and a walked video's `video-url` should be
 * the one the feed would have written, or one property means two things across one channel.
 *
 * `isShort` carries the same tri-state as everything else on that path: **undefined is not false.**
 * Nothing was learned, so the watch form is the answer that can't be wrong — see YouTubeVideo.isShort.
 */
export function youtubeVideoUrl(videoId: string, isShort?: boolean): string {
	if (isShort === true) return `https://www.youtube.com/shorts/${videoId}`;
	return `https://www.youtube.com/watch?v=${videoId}`;
}

/**
 * The channel id a feed URL carries — youtubeFeedUrl's inverse, and undefined for the shapes it doesn't
 * produce (a pasted `?user=` or `?playlist_id=` feed URL, which FEED_URL_PATTERN also accepts).
 */
export function channelIdFromFeedUrl(feedUrl: string): string | undefined {
	try {
		const channelId = new URL(feedUrl).searchParams.get('channel_id') ?? '';
		return BARE_CHANNEL_ID_PATTERN.test(channelId) ? channelId : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The channel record the Atom feed would have supplied, built from the id alone.
 *
 * What fetchYouTubeChannelMetadata merges its answer over when there is no feed to parse: adding a
 * channel, which needs no feed for a URL that already names the channel, and a refresh while YouTube's
 * feed server is down. Everything the feed's record supplied that reaches a note, the API supplies too —
 * the title, the creation date (`snippet.publishedAt`) and the `/channel/UC…` URL the feed's alternate
 * link is — so a note written from this comes out identical. `title` is a placeholder the API replaces.
 */
export function youtubeChannelRecord(channelId: string, feedUrl: string, title?: string): YouTubeChannelMetadata {
	return { channelId, title: title ?? channelId, channelUrl: youtubeChannelUrl(channelId), feedUrl };
}

/**
 * A hashtag's own page on youtube.com — where a `#podcasts` in a description points at the source.
 *
 * Lowercased because YouTube canonicalizes its hashtag pages that way; the link *text* keeps the
 * publisher's own casing. Encoded because a hashtag is as often non-Latin as a channel name is.
 */
export function youtubeHashtagUrl(tag: string): string {
	return `https://www.youtube.com/hashtag/${encodeURIComponent(tag.toLowerCase())}`;
}

/** Video ids, from any of the shapes a YouTube URL is written in. */
const VIDEO_ID_PATTERNS = [
	/youtube\.com\/watch\?(?:[^\s"'<>]*&)?v=([A-Za-z0-9_-]{11})/g,
	/youtube\.com\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/g,
	/youtu\.be\/([A-Za-z0-9_-]{11})/g,
];

/**
 * Every YouTube video id in a string, in any of the URL shapes a publisher writes.
 *
 * Here rather than beside its first caller because this module is where Downlink keeps what it knows
 * about YouTube URL shapes (see youtubeChannelUrl and youtubeHashtagUrl), and two features now read
 * it: the playlist-level suggestion in podcast-playlist-match.ts, and the item-level pass in
 * episode-video-link.ts, which asks the same question of one episode rather than of a whole show.
 */
export function videoIdsIn(text: string): string[] {
	const ids: string[] = [];
	for (const pattern of VIDEO_ID_PATTERNS) {
		// Each pattern is a module-level global regex, so its lastIndex has to be reset per use.
		pattern.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(text)) !== null) {
			if (match[1]) ids.push(match[1]);
		}
	}
	return ids;
}

export async function resolveYouTubeFeedUrl(rawInput: string, apiKey: string): Promise<string> {
	const rawUrl = rawInput.trim();

	const bareChannelId = BARE_CHANNEL_ID_PATTERN.exec(rawUrl)?.[1];
	if (bareChannelId) return youtubeFeedUrl(bareChannelId);

	if (FEED_URL_PATTERN.test(rawUrl)) return rawUrl;

	const directMatch = CHANNEL_URL_ID_PATTERN.exec(rawUrl);
	const directChannelId = directMatch?.[1];
	if (directChannelId) return youtubeFeedUrl(directChannelId);

	// Both lookups are allowed to come back empty (the API answers "no such channel" with an
	// empty item list, not an error), in which case this falls through to the HTML scrape below.
	const handleMatch = HANDLE_PATTERN.exec(rawUrl);
	const handle = handleMatch?.[1] ?? handleMatch?.[2];
	if (handle) {
		const channelId = await lookupChannelId(apiKey, { handle: `@${handle}` });
		if (channelId) return youtubeFeedUrl(channelId);
	}

	const username = LEGACY_USERNAME_PATTERN.exec(rawUrl)?.[1];
	if (username) {
		const channelId = await lookupChannelId(apiKey, { username });
		if (channelId) return youtubeFeedUrl(channelId);
	}

	// Nothing left that takes a URL — a bare "@handle" the API didn't know can't be fetched as a
	// page, so report it rather than requesting "https://@handle".
	if (!/^https?:\/\//i.test(rawUrl)) {
		throw new YouTubeFeedResolutionError(
			`YouTube has no channel matching "${rawUrl}". Paste the channel's URL, or its channel ID (UC…).`,
		);
	}

	let html: string;
	try {
		html = (await requestUrl({ url: rawUrl })).text;
	} catch (error) {
		throw new YouTubeFeedResolutionError(
			`Couldn't load "${rawUrl}" to find its channel ID: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const pageChannelId = firstMatch(PAGE_CHANNEL_ID_PATTERNS, html);
	if (!pageChannelId) {
		const gotConsentPage = html.includes('consent.youtube.com') || html.includes('id="cookiedialog"');
		throw new YouTubeFeedResolutionError(
			gotConsentPage
				? `YouTube returned a cookie-consent page instead of the channel page, so no channel ID could be ` +
					`read from it. Paste the channel's videos.xml feed URL directly, or a youtube.com/channel/UC... URL.`
				: `Couldn't find a channel ID on that page. Paste the channel's videos.xml feed URL directly, ` +
					`or a youtube.com/channel/UC... URL.`,
		);
	}

	return youtubeFeedUrl(pageChannelId);
}

function firstMatch(patterns: RegExp[], text: string): string | undefined {
	for (const pattern of patterns) {
		const id = pattern.exec(text)?.[1];
		if (id) return id;
	}
	return undefined;
}
