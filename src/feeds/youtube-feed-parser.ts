// Parses YouTube channel Atom feeds (yt/media namespaces) into structured metadata.
// Pure function: no network access, no vault writes. Limited to what the free public
// feed exposes (most recent ~15 videos, no duration/stats beyond views); richer data
// requires the YouTube Data API, which is deferred.

import { ParsedYouTubeFeed, YouTubeChannelMetadata, YouTubeVideo } from '../types';
import { parsePubDate, queryNodes, queryNumber, queryText } from './xpath-utils';

export class YouTubeFeedParseError extends Error {}

export function parseYouTubeFeed(xml: string): ParsedYouTubeFeed {
	const doc = new DOMParser().parseFromString(xml, 'text/xml');

	const parserError = doc.querySelector('parsererror');
	if (parserError) {
		throw new YouTubeFeedParseError(`Malformed Atom XML: ${parserError.textContent ?? 'unknown error'}`);
	}

	const [feed] = queryNodes(doc, doc, '/atom:feed');
	if (!feed) {
		throw new YouTubeFeedParseError('No <feed> element found in feed.');
	}

	return {
		channel: parseChannel(doc, feed),
		videos: queryNodes(doc, feed, 'atom:entry').map((entry) => parseVideo(doc, entry)),
	};
}

function parseChannel(doc: XMLDocument, feed: Node): YouTubeChannelMetadata {
	const title = queryText(doc, feed, 'atom:title');
	if (!title) {
		throw new YouTubeFeedParseError('Feed is missing a <title>.');
	}

	const channelUrl = queryText(doc, feed, 'atom:link[@rel="alternate"]/@href');

	return {
		channelId: extractChannelId(channelUrl) ?? queryText(doc, feed, 'yt:channelId') ?? '',
		title,
		channelUrl,
		feedUrl: queryText(doc, feed, 'atom:link[@rel="self"]/@href'),
		publishedAt: parsePubDate(queryText(doc, feed, 'atom:published')),
	};
}

function parseVideo(doc: XMLDocument, entry: Node): YouTubeVideo {
	const videoId = queryText(doc, entry, 'yt:videoId');
	const title = queryText(doc, entry, 'atom:title');
	if (!videoId || !title) {
		throw new YouTubeFeedParseError('Feed <entry> is missing a videoId or title.');
	}

	const videoUrl = queryText(doc, entry, 'atom:link[@rel="alternate"]/@href');

	return {
		videoId,
		title,
		videoUrl,
		isShort: videoUrl?.includes('/shorts/') ?? false,
		description: queryText(doc, entry, 'media:group/media:description'),
		thumbnailUrl: queryText(doc, entry, 'media:group/media:thumbnail/@url'),
		publishedAt: parsePubDate(queryText(doc, entry, 'atom:published')),
		updatedAt: parsePubDate(queryText(doc, entry, 'atom:updated')),
		viewCount: queryNumber(doc, entry, 'media:group/media:community/media:statistics/@views'),
		starRatingAverage: queryNumber(
			doc,
			entry,
			'media:group/media:community/media:starRating/@average',
		),
		starRatingCount: queryNumber(doc, entry, 'media:group/media:community/media:starRating/@count'),
	};
}

/** YouTube's channel-level <yt:channelId> is sometimes truncated (missing the "UC" prefix), so the
 * full ID is extracted from the channel URL instead. */
function extractChannelId(channelUrl: string | undefined): string | undefined {
	if (!channelUrl) return undefined;
	const match = /\/channel\/([^/?#]+)/.exec(channelUrl);
	return match?.[1];
}
