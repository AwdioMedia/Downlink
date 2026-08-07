// Resolves whatever the user enters for a YouTube feed — a bare channel ID (the primary,
// recommended input, since it needs no scraping), a /channel/UC... URL, a channel page URL
// like youtube.com/@handle, or an already-correct feed URL — into the actual Atom feed URL
// (youtube.com/feeds/videos.xml?channel_id=UC...). YouTube's public feed endpoint only
// accepts a numeric channel ID, not a handle, and there's no unauthenticated API for
// handle -> ID lookup — so for anything that isn't already a channel ID, a /channel/UC... URL,
// or a feed URL, this falls back to fetching the channel page HTML and pulling the ID out of
// it directly.

import { requestUrl } from 'obsidian';

const BARE_CHANNEL_ID_PATTERN = /^(UC[\w-]{22})$/;
const FEED_URL_PATTERN = /\/feeds\/videos\.xml/;
const CHANNEL_URL_ID_PATTERN = /\/channel\/(UC[\w-]{22})/;

// Tried in order against the fetched page HTML — YouTube surfaces the channel ID in several
// places depending on region/experiment, so no single one of these is reliable alone.
const PAGE_CHANNEL_ID_PATTERNS = [
	/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/,
	/<meta itemprop="channelId" content="(UC[\w-]{22})"/,
	/"channelId":"(UC[\w-]{22})"/,
	/"externalId":"(UC[\w-]{22})"/,
];

export class YouTubeFeedResolutionError extends Error {}

export async function resolveYouTubeFeedUrl(rawInput: string): Promise<string> {
	const rawUrl = rawInput.trim();

	const bareChannelId = BARE_CHANNEL_ID_PATTERN.exec(rawUrl)?.[1];
	if (bareChannelId) return buildFeedUrl(bareChannelId);

	if (FEED_URL_PATTERN.test(rawUrl)) return rawUrl;

	const directMatch = CHANNEL_URL_ID_PATTERN.exec(rawUrl);
	const directChannelId = directMatch?.[1];
	if (directChannelId) return buildFeedUrl(directChannelId);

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
