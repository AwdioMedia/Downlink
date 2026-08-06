// Parses podcast RSS 2.0 feeds (with iTunes and Podcasting 2.0 namespace tags) into
// structured metadata. Pure function: no network access, no vault writes.

import {
	ParsedPodcastFeed,
	PodcastAlternateEnclosure,
	PodcastChapters,
	PodcastEpisode,
	PodcastFeedMetadata,
	PodcastFunding,
	PodcastRemoteItem,
	PodcastTranscript,
} from '../types';
import {
	parseDurationSeconds,
	parseExplicit,
	parsePubDate,
	queryNodes,
	queryNumber,
	queryText,
} from './xpath-utils';

export class PodcastFeedParseError extends Error {}

export function parsePodcastFeed(xml: string): ParsedPodcastFeed {
	const doc = new DOMParser().parseFromString(xml, 'text/xml');

	const parserError = doc.querySelector('parsererror');
	if (parserError) {
		throw new PodcastFeedParseError(`Malformed RSS XML: ${parserError.textContent ?? 'unknown error'}`);
	}

	const [channel] = queryNodes(doc, doc, '/rss/channel');
	if (!channel) {
		throw new PodcastFeedParseError('No <channel> element found in feed.');
	}

	return {
		podcast: parseChannel(doc, channel),
		episodes: queryNodes(doc, channel, 'item').map((item) => parseEpisode(doc, item)),
	};
}

function parseChannel(doc: XMLDocument, channel: Node): PodcastFeedMetadata {
	const title = queryText(doc, channel, 'title');
	if (!title) {
		throw new PodcastFeedParseError('Feed channel is missing a <title>.');
	}

	return {
		title,
		link: queryText(doc, channel, 'link'),
		description: queryText(doc, channel, 'description'),
		language: queryText(doc, channel, 'language'),
		copyright: queryText(doc, channel, 'copyright'),
		imageUrl: queryText(doc, channel, 'image/url') ?? queryText(doc, channel, 'itunes:image/@href'),
		author: queryText(doc, channel, 'itunes:author'),
		ownerName: queryText(doc, channel, 'itunes:owner/itunes:name'),
		ownerEmail: queryText(doc, channel, 'itunes:owner/itunes:email'),
		categories: queryNodes(doc, channel, 'itunes:category/@text')
			.map((node) => node.textContent?.trim())
			.filter((value): value is string => Boolean(value)),
		explicit: parseExplicit(queryText(doc, channel, 'itunes:explicit')),
		guid: queryText(doc, channel, 'podcast:guid'),
		funding: parseFunding(doc, channel),
		podroll: parseRemoteItems(doc, channel, 'podcast:podroll/podcast:remoteItem'),
		alternateEnclosures: parseAlternateEnclosures(doc, channel),
	};
}

function parseEpisode(doc: XMLDocument, item: Node): PodcastEpisode {
	const title = queryText(doc, item, 'title');
	const guid = queryText(doc, item, 'guid');
	if (!title || !guid) {
		throw new PodcastFeedParseError('Episode <item> is missing a <title> or <guid>.');
	}

	return {
		title,
		guid,
		guidIsPermalink: parseExplicit(queryText(doc, item, 'guid/@isPermaLink') ?? 'false'),
		link: queryText(doc, item, 'link'),
		pubDate: parsePubDate(queryText(doc, item, 'pubDate')),
		description: queryText(doc, item, 'description') ?? queryText(doc, item, 'content:encoded'),
		enclosureUrl: queryText(doc, item, 'enclosure/@url'),
		enclosureType: queryText(doc, item, 'enclosure/@type'),
		enclosureLength: queryNumber(doc, item, 'enclosure/@length'),
		durationSeconds: parseDurationSeconds(queryText(doc, item, 'itunes:duration')),
		episodeNumber: queryNumber(doc, item, 'itunes:episode'),
		seasonNumber: queryNumber(doc, item, 'itunes:season'),
		episodeType: parseEpisodeType(queryText(doc, item, 'itunes:episodeType')),
		explicit: parseExplicit(queryText(doc, item, 'itunes:explicit')),
		imageUrl: queryText(doc, item, 'itunes:image/@href'),
		alternateEnclosures: parseAlternateEnclosures(doc, item),
		chapters: parseChapters(doc, item),
		transcripts: parseTranscripts(doc, item),
	};
}

function parseEpisodeType(value: string | undefined): PodcastEpisode['episodeType'] {
	if (value === 'trailer' || value === 'bonus' || value === 'full') return value;
	return undefined;
}

function parseFunding(doc: XMLDocument, context: Node): PodcastFunding[] {
	return queryNodes(doc, context, 'podcast:funding')
		.map((node): PodcastFunding | undefined => {
			const url = queryText(doc, node, '@url');
			if (!url) return undefined;
			return { url, text: queryText(doc, node, '.') };
		})
		.filter((value): value is PodcastFunding => value !== undefined);
}

function parseRemoteItems(doc: XMLDocument, context: Node, expr: string): PodcastRemoteItem[] {
	return queryNodes(doc, context, expr).map((node) => ({
		feedGuid: queryText(doc, node, '@feedGuid'),
		feedUrl: queryText(doc, node, '@feedUrl'),
		itemGuid: queryText(doc, node, '@itemGuid'),
		medium: queryText(doc, node, '@medium'),
	}));
}

function parseAlternateEnclosures(doc: XMLDocument, context: Node): PodcastAlternateEnclosure[] {
	return queryNodes(doc, context, 'podcast:alternateEnclosure')
		.map((node): PodcastAlternateEnclosure | undefined => {
			const type = queryText(doc, node, '@type');
			if (!type) return undefined;
			return {
				type,
				length: queryNumber(doc, node, '@length'),
				bitrate: queryNumber(doc, node, '@bitrate'),
				title: queryText(doc, node, '@title'),
				sources: queryNodes(doc, node, 'podcast:source/@uri')
					.map((sourceNode) => sourceNode.textContent?.trim())
					.filter((value): value is string => Boolean(value)),
			};
		})
		.filter((value): value is PodcastAlternateEnclosure => value !== undefined);
}

function parseChapters(doc: XMLDocument, item: Node): PodcastChapters | undefined {
	const url = queryText(doc, item, 'podcast:chapters/@url');
	const type = queryText(doc, item, 'podcast:chapters/@type');
	return url && type ? { url, type } : undefined;
}

function parseTranscripts(doc: XMLDocument, item: Node): PodcastTranscript[] {
	return queryNodes(doc, item, 'podcast:transcript')
		.map((node): PodcastTranscript | undefined => {
			const url = queryText(doc, node, '@url');
			const type = queryText(doc, node, '@type');
			if (!url || !type) return undefined;
			return {
				url,
				type,
				language: queryText(doc, node, '@language'),
				rel: queryText(doc, node, '@rel'),
			};
		})
		.filter((value): value is PodcastTranscript => value !== undefined);
}
