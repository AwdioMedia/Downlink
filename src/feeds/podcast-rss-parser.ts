// Parses podcast RSS 2.0 feeds (with iTunes and Podcasting 2.0 namespace tags) into
// structured metadata. Pure function: no network access, no vault writes.

import {
	ParsedPodcastFeed,
	PodcastAlternateEnclosure,
	PodcastCategory,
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
		namespaces: parseNamespaces(doc),
		atomLink: queryText(doc, channel, "atom:link[@rel='self']/@href") ?? queryText(doc, channel, 'atom:link/@href'),
		title,
		itunesTitle: queryText(doc, channel, 'itunes:title'),
		link: queryText(doc, channel, 'link'),
		description: queryText(doc, channel, 'description'),
		language: queryText(doc, channel, 'language'),
		copyright: queryText(doc, channel, 'copyright'),
		imageUrl: parseChannelImage(doc, channel),
		author: queryText(doc, channel, 'itunes:author'),
		ownerName: queryText(doc, channel, 'itunes:owner/itunes:name'),
		ownerEmail: queryText(doc, channel, 'itunes:owner/itunes:email'),
		categories: parseCategories(doc, channel),
		explicit: parseExplicit(queryText(doc, channel, 'itunes:explicit')),
		type: parseShowType(queryText(doc, channel, 'itunes:type')),
		locked: parseExplicit(queryText(doc, channel, 'podcast:locked')),
		guid: queryText(doc, channel, 'podcast:guid'),
		podping: parseExplicit(queryText(doc, channel, 'podcast:podping/@usesPodping')),
		newFeedUrl: queryText(doc, channel, 'itunes:new-feed-url'),
		block: parseExplicit(queryText(doc, channel, 'itunes:block')),
		complete: parseExplicit(queryText(doc, channel, 'itunes:complete')),
		generator: queryText(doc, channel, 'generator'),
		applePodcastsVerify:
			queryText(doc, channel, 'itunes:applepodcastsverify') ??
			queryText(doc, channel, "podcast:txt[@purpose='applepodcastsverify']"),
		funding: parseFunding(doc, channel),
		podroll: parseRemoteItems(doc, channel, 'podcast:podroll/podcast:remoteItem'),
		alternateEnclosures: parseAlternateEnclosures(doc, channel),
	};
}

/**
 * RSS 2.0's own maximum width for `<image>`, from the spec that defines it (the default is 88x31).
 * An element declaring a width at or under it is describing itself as the site logo, not cover art.
 */
const RSS_IMAGE_LOGO_MAX_WIDTH = 144;

interface ChannelImageCandidate {
	url: string;
	/** 1 when the element declares itself the logo RSS 2.0 describes, 0 otherwise. Lower sorts first. */
	logoTier: number;
	/** Declared width x height, or 0 when either is missing — which sorts behind anything that states a size. */
	area: number;
}

/**
 * Picks the show's cover art from the several places one feed can put an image.
 *
 * `<itunes:image>` wins outright, because the two tags don't mean the same thing and only one of
 * them means "cover art". RSS 2.0 defines `<image>` as the small graphic that links back to the
 * site — capped at 144x400, defaulting to 88x31 — while Apple requires `<itunes:image>` to be
 * between 1400x1400 and 3000x3000, and it's what every podcast client displays. Reading `<image>`
 * first (an earlier build did) gives a show a 32px favicon whenever its publisher's CMS emits one.
 *
 * The `<image>` fallback then only matters for feeds carrying no `<itunes:image>` at all, and
 * there it has to survive more than one of them: several `<image>` elements is invalid RSS, but
 * WordPress podcast feeds emit them routinely — the theme's site icon alongside the podcast
 * plugin's artwork — so taking the first is taking whichever plugin ran first.
 *
 * Small ones are ranked last rather than dropped. A feed whose only image is a 32px site icon still
 * gets it: poor art beats none, and it's what such a note carries today.
 */
function parseChannelImage(doc: XMLDocument, channel: Node): string | undefined {
	const itunesImage = queryText(doc, channel, 'itunes:image/@href');
	if (itunesImage) return itunesImage;

	const candidates = queryNodes(doc, channel, 'image')
		.map((node): ChannelImageCandidate | undefined => {
			const url = queryText(doc, node, 'url');
			if (!url) return undefined;
			const width = queryNumber(doc, node, 'width');
			const height = queryNumber(doc, node, 'height');
			return {
				url,
				logoTier: width !== undefined && width <= RSS_IMAGE_LOGO_MAX_WIDTH ? 1 : 0,
				area: width !== undefined && height !== undefined ? width * height : 0,
			};
		})
		.filter((candidate): candidate is ChannelImageCandidate => candidate !== undefined);

	// Sort is stable, so candidates declaring no size at all keep the order the publisher wrote them in.
	candidates.sort((a, b) => a.logoTier - b.logoTier || b.area - a.area);
	return candidates[0]?.url;
}

/** Reads xmlns:* declarations off the <rss> root — presence of itunes/podcast signals feed capabilities. */
function parseNamespaces(doc: XMLDocument): string[] {
	const root = doc.documentElement;
	const namespaces: string[] = [];
	for (const attr of Array.from(root.attributes)) {
		if (attr.name.startsWith('xmlns:')) namespaces.push(attr.name.slice('xmlns:'.length));
	}
	return namespaces;
}

function parseCategories(doc: XMLDocument, channel: Node): PodcastCategory[] {
	return queryNodes(doc, channel, 'itunes:category')
		.map((node): PodcastCategory | undefined => {
			const category = queryText(doc, node, '@text');
			if (!category) return undefined;
			return { category, subcategory: queryText(doc, node, 'itunes:category/@text') };
		})
		.filter((value): value is PodcastCategory => value !== undefined);
}

function parseShowType(value: string | undefined): PodcastFeedMetadata['type'] {
	const lower = value?.toLowerCase();
	return lower === 'episodic' || lower === 'serial' ? lower : undefined;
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

/**
 * The `<podcast:chapters>` element, which points at a JSON file rather than carrying the chapters
 * itself — see src/feeds/chapters.ts for what happens to that URL.
 *
 * Gated on `url` alone. The tag declares `type` required too, but an element with a URL and no type
 * is a chapters file the publisher plainly meant to publish, and dropping it over a missing
 * attribute nothing downstream reads would cost the listener their chapters to enforce a rule
 * against nobody.
 */
function parseChapters(doc: XMLDocument, item: Node): PodcastChapters | undefined {
	const url = queryText(doc, item, 'podcast:chapters/@url');
	if (!url) return undefined;
	return { url, type: queryText(doc, item, 'podcast:chapters/@type') };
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
