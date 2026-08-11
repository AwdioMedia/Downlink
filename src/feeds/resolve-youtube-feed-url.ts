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

export class YouTubeFeedResolutionError extends Error {}

export async function resolveYouTubeFeedUrl(rawInput: string, apiKey: string): Promise<string> {
	const rawUrl = rawInput.trim();

	const bareChannelId = BARE_CHANNEL_ID_PATTERN.exec(rawUrl)?.[1];
	if (bareChannelId) return buildFeedUrl(bareChannelId);

	if (FEED_URL_PATTERN.test(rawUrl)) return rawUrl;

	const directMatch = CHANNEL_URL_ID_PATTERN.exec(rawUrl);
	const directChannelId = directMatch?.[1];
	if (directChannelId) return buildFeedUrl(directChannelId);

	// Both lookups are allowed to come back empty (the API answers "no such channel" with an
	// empty item list, not an error), in which case this falls through to the HTML scrape below.
	const handleMatch = HANDLE_PATTERN.exec(rawUrl);
	const handle = handleMatch?.[1] ?? handleMatch?.[2];
	if (handle) {
		const channelId = await lookupChannelId(apiKey, { handle: `@${handle}` });
		if (channelId) return buildFeedUrl(channelId);
	}

	const username = LEGACY_USERNAME_PATTERN.exec(rawUrl)?.[1];
	if (username) {
		const channelId = await lookupChannelId(apiKey, { username });
		if (channelId) return buildFeedUrl(channelId);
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

	return buildFeedUrl(pageChannelId);
}

function buildFeedUrl(channelId: string): string {
	return `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
}

function firstMatch(patterns: RegExp[], text: string): string | undefined {
	for (const pattern of patterns) {
		const id = pattern.exec(text)?.[1];
		if (id) return id;
	}
	return undefined;
}
