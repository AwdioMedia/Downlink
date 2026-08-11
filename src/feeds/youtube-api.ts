// Thin client for the YouTube Data API v3 (channels.list). Downlink requires a user-supplied
// key for all YouTube ingestion: the public Atom feed carries only a title, a channel URL and
// the ~15 most recent videos — no avatar, handle, description, country or counts. The feed
// stays in the picture as the cheap polling signal for "is there new content?" (see
// refresh-feed.ts); the API supplies the metadata Downlink actually writes into notes.
//
// The key itself lives in Obsidian's keychain (app.secretStorage), never in plugin settings —
// Downlink stores only the secret's ID and resolves it at the point of use. It's interpolated
// into request URLs here and must never appear in an error message, Notice, or console log:
// every throw below reports only the API's own `error.message`/`error.reason`, never the URL
// that produced it.

import { App, requestUrl } from 'obsidian';
import { YouTubeChannelMetadata } from '../types';
import { parsePubDate } from './xpath-utils';

const API_BASE = 'https://www.googleapis.com/youtube/v3';

/** Channel avatar sizes, best first. YouTube publishes 800/240/88px squares under these keys. */
const THUMBNAIL_PREFERENCE = ['high', 'medium', 'default'];

/**
 * Width appended to `bannerExternalUrl`. The API returns a bare googleusercontent base URL with no
 * size on it; the host serves a resized image only when a `=w<width>` suffix is present, so the
 * raw value is not directly usable as an <img> src. 2560 is the width YouTube itself asks for at
 * the top of a desktop channel page.
 */
const BANNER_WIDTH = 2560;

export class YouTubeApiError extends Error {}

/** Shape of the subset of channels.list we read. Every field is optional: the API omits whole
 *  parts (e.g. `statistics`) rather than nulling them when a channel doesn't expose them. */
interface ApiChannelItem {
	id?: string;
	snippet?: {
		title?: string;
		description?: string;
		/** The channel's handle, e.g. "@YouTubeCreators" (lowercased by the API). */
		customUrl?: string;
		publishedAt?: string;
		country?: string;
		thumbnails?: Record<string, { url?: string } | undefined>;
	};
	statistics?: {
		viewCount?: string;
		subscriberCount?: string;
		hiddenSubscriberCount?: boolean;
		videoCount?: string;
	};
	brandingSettings?: {
		image?: {
			/** Base URL with no size suffix — see BANNER_WIDTH. Absent for channels with no banner. */
			bannerExternalUrl?: string;
		};
	};
}

/**
 * Gate for every YouTube code path: resolves the keychain secret Downlink is pointed at into the
 * actual API key. Read at the moment of use rather than cached, so revoking a key is a matter of
 * deleting the secret in Settings → Keychain and nothing stale keeps working.
 *
 * Each failure names the setup step that fixes it — a missing key is a configuration problem the
 * user can act on, not a transient error worth retrying.
 */
export function requireYouTubeApiKey(app: App, secretId: string): string {
	if (!secretId) {
		throw new YouTubeApiError(
			'A YouTube Data API key is required to ingest YouTube channels. Store your key under ' +
				'Settings → Keychain, then link it in Settings → Downlink → YouTube.',
		);
	}

	// Public API as of Obsidian 1.11.4 (manifest.json's minAppVersion enforces this), but reported
	// rather than left to throw a bare TypeError if a build ever ships without it.
	if (!app.secretStorage) {
		throw new YouTubeApiError("This version of Obsidian has no keychain, so the API key can't be read.");
	}

	const key = app.secretStorage.getSecret(secretId)?.trim();
	if (!key) {
		throw new YouTubeApiError(
			`The keychain has no secret named "${secretId}" (it may have been deleted or renamed). ` +
				'Re-link the key in Settings → Downlink → YouTube.',
		);
	}
	return key;
}

/**
 * Fetches the channel-level metadata the Atom feed can't supply and merges it over `base` (what
 * youtube-feed-parser could read from the feed itself). The API wins on every field it returns —
 * it's the authoritative source now that a key is mandatory — while feed-only fields (feedUrl,
 * and channelUrl, which channels.list doesn't return) survive from `base`.
 */
export async function fetchYouTubeChannelMetadata(
	apiKey: string,
	base: YouTubeChannelMetadata,
): Promise<YouTubeChannelMetadata> {
	if (!base.channelId) {
		throw new YouTubeApiError("Couldn't determine the channel ID for this feed.");
	}

	// Parts are free — quota is charged per call (1 unit), not per part — so ask for everything
	// the channel note writes in this one request.
	const [item] = await listChannels(apiKey, ['snippet', 'statistics', 'brandingSettings'], { id: base.channelId });
	if (!item) {
		throw new YouTubeApiError(`YouTube has no channel with the ID "${base.channelId}".`);
	}

	const { snippet, statistics } = item;
	const hiddenSubscriberCount = statistics?.hiddenSubscriberCount === true;

	return {
		...base,
		channelId: item.id ?? base.channelId,
		title: snippet?.title ?? base.title,
		handle: snippet?.customUrl,
		description: snippet?.description,
		country: snippet?.country,
		imageUrl: pickThumbnail(snippet?.thumbnails),
		bannerUrl: sizeBannerUrl(item.brandingSettings?.image?.bannerExternalUrl),
		createdAt: parsePubDate(snippet?.publishedAt) ?? base.createdAt,
		// A channel that hides its subscriber count still reports "0", so the flag has to suppress
		// the number outright rather than let a wrong zero through.
		subscriberCount: hiddenSubscriberCount ? undefined : parseCount(statistics?.subscriberCount),
		subscriberCountHidden: hiddenSubscriberCount ? true : undefined,
		videoCount: parseCount(statistics?.videoCount),
		viewCount: parseCount(statistics?.viewCount),
	};
}

/**
 * Resolves a channel handle ("@name") or a legacy username to its UC... channel ID. Returns
 * undefined when YouTube knows of no such channel, so callers can fall back to another strategy
 * rather than treating it as a hard failure (see resolve-youtube-feed-url.ts).
 */
export async function lookupChannelId(
	apiKey: string,
	selector: { handle?: string; username?: string },
): Promise<string | undefined> {
	const params: Record<string, string> = selector.handle
		? { forHandle: selector.handle }
		: { forUsername: selector.username ?? '' };
	const [item] = await listChannels(apiKey, ['id'], params);
	return item?.id;
}

async function listChannels(
	apiKey: string,
	parts: string[],
	selector: Record<string, string>,
): Promise<ApiChannelItem[]> {
	const params = new URLSearchParams({ part: parts.join(','), ...selector, key: apiKey });

	let response;
	try {
		// throw: false so a 4xx comes back as a response to inspect — Google puts the actionable
		// reason (bad key, quota exhausted, API not enabled) in the error body, which requestUrl's
		// default throwing behavior discards.
		response = await requestUrl({ url: `${API_BASE}/channels?${params.toString()}`, throw: false });
	} catch (error) {
		throw new YouTubeApiError(
			`Couldn't reach the YouTube Data API: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const body = parseJson(response.text);

	if (response.status < 200 || response.status >= 300) {
		throw new YouTubeApiError(describeApiError(response.status, body));
	}

	const items = body?.items;
	return Array.isArray(items) ? (items as ApiChannelItem[]) : [];
}

/** Turns Google's error envelope into a message that says what the user should actually do. */
function describeApiError(status: number, body: Record<string, unknown> | undefined): string {
	const error = body?.error as { message?: string; errors?: { reason?: string }[] } | undefined;
	const reason = error?.errors?.[0]?.reason;
	const detail = error?.message ?? `HTTP ${status}`;

	switch (reason) {
		case 'quotaExceeded':
		case 'rateLimitExceeded':
			return `YouTube API quota exhausted for today (${detail}). Feeds will pick up again after the quota resets.`;
		case 'keyInvalid':
		case 'badRequest':
			return `YouTube rejected the API key (${detail}). Check the key in Settings → Downlink → YouTube.`;
		case 'accessNotConfigured':
		case 'forbidden':
			return (
				`YouTube refused the request (${detail}). Make sure the YouTube Data API v3 is enabled ` +
				`for this key's Google Cloud project and that the key has no referrer/IP restrictions.`
			);
		default:
			return `YouTube API request failed: ${detail}`;
	}
}

function parseJson(text: string): Record<string, unknown> | undefined {
	try {
		return JSON.parse(text) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

function pickThumbnail(thumbnails: Record<string, { url?: string } | undefined> | undefined): string | undefined {
	if (!thumbnails) return undefined;
	for (const size of THUMBNAIL_PREFERENCE) {
		const url = thumbnails[size]?.url;
		if (url) return url;
	}
	return undefined;
}

/**
 * Turns the API's bare banner base URL into a fetchable image URL by appending a width. Not every
 * channel has a banner, so an absent value stays absent. Any suffix already present is left alone
 * — that shouldn't happen today, but appending a second `=w…` would produce a broken URL if
 * YouTube ever starts returning sized values.
 */
function sizeBannerUrl(bannerExternalUrl: string | undefined): string | undefined {
	if (!bannerExternalUrl) return undefined;
	if (bannerExternalUrl.includes('=')) return bannerExternalUrl;
	return `${bannerExternalUrl}=w${BANNER_WIDTH}`;
}

/** Counts arrive as strings (they can exceed 2^53 in aggregate across the API surface). */
function parseCount(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const count = Number(value);
	return Number.isFinite(count) ? count : undefined;
}
