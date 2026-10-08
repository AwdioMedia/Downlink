// Reads a feed URL far enough to say what show is at the end of it: cover, title, publisher, and a
// handful of facts about the run. What the Add feed picker draws under a pasted URL.
//
// Why this exists at all: a directory can only answer a *name*. A feed URL is arbitrary — nothing
// indexes it — so the only general way to know what it points at is to fetch it and read the
// publisher's own <channel>. That's what every other client showing a card for a pasted URL is
// doing, and Downlink already owns both halves of it.
//
// It sits beside apple-podcasts.ts and podcast-index.ts rather than inside the parser, which stays
// pure and network-free: this module is the fetch, the status handling and the wording of what went
// wrong, over parsePodcastFeed.
//
// Nothing here ever reaches a note. It is the same rule the two directory clients follow, and it
// costs nothing to keep: addFeed fetches the feed itself a moment later and builds every note from
// that. This is a picture on the way past — the episode list included, which the picker's show page
// draws and which goes no further than that page.

import { requestUrl } from 'obsidian';
import { PodcastFeedParseError, parsePodcastFeed } from './podcast-rss-parser';
import { downlinkUserAgent } from './user-agent';
import { PodcastEpisode } from '../types';
import { flattenHtmlToText } from '../utils/html-text';
import { httpUrl } from '../utils/urls';

/** What a picker can say about a feed, read out of the feed itself. */
export interface FeedPreview {
	title: string;
	/** itunes:author, falling back to the owner's name. Empty when the feed carries neither. */
	author: string;
	/** The show's cover art. One size — a feed publishes no thumbnail — so it's both the row's
	 *  image and what the fullscreen viewer opens. */
	artworkUrl?: string;
	/** Flattened to plain prose: a <description> is HTML by convention, and the caption renders
	 *  text. See flattenHtmlToText. */
	description?: string;
	/** itunes:category, subcategories included, deduplicated. */
	categories: string[];
	explicit?: boolean;
	/** `<item>`s in the feed's current window — not a crawl history, so it reads lower than the
	 *  Podcast Index's count for a windowed feed. That disagreement is correct. */
	episodeCount: number;
	/**
	 * The window's episodes, in feed order, exactly as the parser read them.
	 *
	 * What the picker's show page lists under the cover. The parsed items are handed over whole
	 * rather than projected down, because the one consumer maps them to rows itself and a second
	 * episode shape would be a second answer to what an episode is. Still a picture on the way past:
	 * nothing in here reaches a note, and the source memoizes the mapped rows rather than this list so
	 * the parsed feed — `sourceXml` per item included — is released once the rows exist.
	 */
	episodes: PodcastEpisode[];
	/** The newest episode's pubDate, already normalized by parsePubDate. */
	latestEpisodeAt?: string;
	/** itunes:complete — the publisher saying there will be no more episodes. */
	complete?: boolean;
	/** podcast:locked — the feed may not be imported to another hosting platform. */
	locked?: boolean;
	/** The show's own website. */
	link?: string;
}

export class FeedPreviewError extends Error {}

/**
 * Fetches a feed and reads its channel header.
 *
 * The whole feed comes down, because that's what a feed is — there's no way to ask a publisher's
 * server for the header alone. Hence the picker's longer debounce before this runs: a directory
 * query is a few kilobytes where this can be several megabytes for a long-running show.
 *
 * `throw: false` for the reason fetchChapters uses it: a status is an answer. A 404 means there's
 * no feed at that URL and the user should check what they pasted; a 500 means a host having a bad
 * day and the same paste will work later. Those are different instructions, and Obsidian's own
 * thrown message doesn't distinguish them.
 */
export async function fetchFeedPreview(feedUrl: string): Promise<FeedPreview> {
	let response;
	try {
		response = await requestUrl({
			url: feedUrl,
			throw: false,
			headers: { 'User-Agent': downlinkUserAgent() },
		});
	} catch (error) {
		// No response at all: DNS, TLS, a timeout, no network.
		throw new FeedPreviewError(
			`Couldn't reach that feed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	if (response.status < 200 || response.status >= 300) {
		throw new FeedPreviewError(describeFetchError(response.status));
	}

	let parsed;
	try {
		parsed = parsePodcastFeed(response.text);
	} catch (error) {
		// A parser's diagnostics are the wrong thing to show someone who pasted a web page. What
		// they need to know is that this URL isn't a feed.
		if (error instanceof PodcastFeedParseError) {
			throw new FeedPreviewError("That URL doesn't look like a podcast RSS feed.");
		}
		throw error;
	}

	const { podcast, episodes } = parsed;
	const description = podcast.description ? flattenHtmlToText(podcast.description) : '';

	return {
		title: podcast.title,
		author: podcast.author ?? podcast.ownerName ?? '',
		artworkUrl: httpUrl(podcast.imageUrl),
		description: description || undefined,
		categories: categoryNames(podcast.categories),
		explicit: podcast.explicit,
		episodeCount: episodes.length,
		episodes,
		latestEpisodeAt: episodes[0]?.pubDate,
		complete: podcast.complete,
		locked: podcast.locked,
		link: httpUrl(podcast.link),
	};
}

/**
 * What went wrong, in terms of what the user can do about it.
 *
 * 404 is the one worth naming: it's what a mistyped or long-dead URL gives, and "check the URL" is
 * a different instruction from "try again later". 401/403 covers a private feed, which is a real
 * thing a user may be pasting and which no amount of retrying will open.
 */
function describeFetchError(status: number): string {
	if (status === 404 || status === 410) return "No feed found at that URL (HTTP 404) — check it's right.";
	if (status === 401 || status === 403) return `That feed is private or refused the request (HTTP ${status}).`;
	if (status === 429) return 'That host is rate-limiting requests. Wait a moment, then try again.';
	return `Couldn't read that feed (HTTP ${status}).`;
}

/** Categories and their subcategories as one flat list, deduplicated — "Society & Culture",
 *  "Personal Journals". Order is the publisher's, so the primary one leads. */
function categoryNames(categories: { category: string; subcategory?: string }[]): string[] {
	const names: string[] = [];
	for (const entry of categories) {
		for (const name of [entry.category, entry.subcategory]) {
			const trimmed = name?.trim();
			if (trimmed && !names.includes(trimmed)) names.push(trimmed);
		}
	}
	return names;
}
