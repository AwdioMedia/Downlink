// Parses podcast RSS 2.0 feeds (with iTunes and Podcasting 2.0 namespace tags) into
// structured metadata. Pure function: no network access, no vault writes.

import {
	ParsedPodcastFeed,
	PodcastAlternateEnclosure,
	PodcastCategory,
	PodcastChapterSource,
	PodcastEpisode,
	PodcastFeedMetadata,
	PodcastFunding,
	PodcastPerson,
	PodcastRemoteItem,
	PodcastTranscript,
} from '../types';
import { seasonNumberOf } from './subfolders';
import { PODLOVE_CHAPTERS_REL, parsePodloveChapters } from './chapters';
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

	const itemNodes = queryNodes(doc, channel, 'item');
	const ranges = itemRanges(xml);
	// Zipped by position, so a scanner that disagreed with the parser about how many items there are
	// would attach one episode's markup to another — putting the wrong guid and enclosure in a note,
	// silently. Absence is recoverable; misattribution isn't, so a mismatch yields no item XML at all.
	// This is also what covers the odd shapes the scanner doesn't model: a self-closing `<item/>`, an
	// unclosed one, anything that desynchronizes the two counts.
	const aligned = ranges.length === itemNodes.length;

	return {
		podcast: { ...parseChannel(doc, channel), sourceXml: channelHeaderXml(xml, ranges) },
		episodes: itemNodes.map((item, index) => {
			const range = aligned ? ranges[index] : undefined;
			return { ...parseEpisode(doc, item), sourceXml: range && xml.slice(range[0], range[1]) };
		}),
	};
}

/**
 * Where each `<item>` element starts and ends in the feed's own text, as `[start, end)` offsets.
 *
 * The `# XML` sections are cut straight out of the source rather than re-serialized from the DOM,
 * because the whole value of that section is that it's what the publisher actually sent — right down
 * to their indentation, attribute order and entity style. A DOM round-trip normalizes all three, and
 * `XMLSerializer` additionally *invents* `xmlns:` declarations for an extracted `<item>` (Blink emits
 * them either on the element or scattered across whichever children need them; there's no way to ask
 * for none). Stripping those back out of the serialized string is not an option either: a
 * `<description>` holding Word-pasted HTML genuinely contains `xmlns:o="urn:schemas-microsoft-com…"`,
 * and a regex over the whole block would corrupt the archive it exists to preserve.
 *
 * Comments and CDATA are skipped wholesale, which is exactly what makes that safe — a description
 * quoting `</item>`, or discussing `<item>`, can't confuse the scan. `<item` and `</item` match only
 * at a name boundary, so `<items>` and `<itemized>` don't trigger. Items don't nest in RSS, so this
 * is a flat open/close scan with no depth counter.
 */
function itemRanges(xml: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	let start = -1;
	let i = 0;

	while (i < xml.length) {
		if (xml[i] !== '<') {
			i++;
			continue;
		}

		if (xml.startsWith('<!--', i)) {
			const end = xml.indexOf('-->', i + 4);
			i = end === -1 ? xml.length : end + 3;
			continue;
		}

		if (xml.startsWith('<![CDATA[', i)) {
			const end = xml.indexOf(']]>', i + 9);
			i = end === -1 ? xml.length : end + 3;
			continue;
		}

		if (start === -1 && xml.startsWith('<item', i) && endsName(xml[i + 5])) {
			start = i;
			i += 5;
			continue;
		}

		if (start !== -1 && xml.startsWith('</item', i) && endsName(xml[i + 6])) {
			const close = xml.indexOf('>', i + 6);
			if (close === -1) break;
			ranges.push([start, close + 1]);
			start = -1;
			i = close + 1;
			continue;
		}

		i++;
	}

	return ranges;
}

/** Whether this character ends an element name — i.e. `<item` really is `<item`, not `<itemized`. */
function endsName(char: string | undefined): boolean {
	return char === undefined || char === '>' || char === '/' || /\s/.test(char);
}

/**
 * The feed's own text with every `<item>` cut out — what the show note's `# XML` section holds.
 *
 * Items go because each episode's note already carries its own. A comment is left where the first one
 * was: without it the block silently reads as the whole feed, which is the one thing it isn't.
 *
 * Everything else is untouched, `<?xml?>` declaration and root element included — so unlike a
 * serialized copy this preserves `<rss version="2.0" xmlns:…>` in the order the publisher wrote it.
 */
function channelHeaderXml(xml: string, ranges: Array<[number, number]>): string {
	if (ranges.length === 0) return xml;

	const omitted =
		`<!-- ${ranges.length} <item> element${ranges.length === 1 ? '' : 's'} omitted — ` +
		`each episode has its own note, carrying its own <item>. -->`;

	let out = '';
	let cursor = 0;
	for (const [index, [start, end]] of ranges.entries()) {
		const gap = xml.slice(cursor, start);
		// The first gap is the indentation in front of the items, and the comment inherits it. Later
		// gaps are the whitespace *between* items, which is dropped — kept, a feed with 400 episodes
		// would leave 400 blank lines behind. A gap holding anything else (a publisher's own comment
		// between two items) is content, and survives.
		if (index === 0) out += `${gap}${omitted}`;
		else if (gap.trim()) out += gap;
		cursor = end;
	}

	return out + xml.slice(cursor);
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
		location: queryText(doc, channel, 'podcast:location'),
		imageUrl: parseChannelImage(doc, channel),
		author: queryText(doc, channel, 'itunes:author'),
		ownerName: queryText(doc, channel, 'itunes:owner/itunes:name'),
		ownerEmail: queryText(doc, channel, 'itunes:owner/itunes:email'),
		persons: parsePersons(doc, channel),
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
		...parseSeason(doc, item),
		episodeType: parseEpisodeType(queryText(doc, item, 'itunes:episodeType')),
		explicit: parseExplicit(queryText(doc, item, 'itunes:explicit')),
		imageUrl: queryText(doc, item, 'itunes:image/@href'),
		alternateEnclosures: parseAlternateEnclosures(doc, item),
		chapters: parseChapters(doc, item),
		transcripts: parseTranscripts(doc, item),
	};
}

/**
 * Which of the two season tags an episode's `season-number` comes from, and whether
 * `<podcast:season>`'s `name` attribute describes it.
 *
 * The two tags say the same thing — `<itunes:season>` carries the number alone, `<podcast:season>`
 * carries the number plus an optional `name`. Kept as a pure function over the two numbers so the
 * precedence can be read (and tested) without a DOM; parseSeason below does the lookups.
 *
 * **`<itunes:season>` wins the number**, for the reason `<podcast:chapters>` wins over Podlove: it's
 * the tag Downlink already read, so preferring it guarantees no already-ingested note's
 * `season-number` changes value. That matters more here than there — `season-number` is what the
 * reorganize pass files notes by, so a value that changed would move the note with it.
 * `<podcast:season>` is purely additive: it rescues the feeds Apple's tag alone reads as seasonless.
 */
export function resolveSeason(
	itunes: number | undefined,
	podcast: number | undefined,
): { seasonNumber?: number; nameApplies: boolean } {
	// A number that can't be a season must not block the other tag. `??` alone would keep a literal
	// `<itunes:season>0</itunes:season>` — 0 being neither null nor undefined — and leave the episode
	// seasonless with a perfectly good <podcast:season> sitting beside it. Apple specifies a non-zero
	// integer, so a 0 is already outside the spec.
	//
	// The trailing pair is a last resort: where *neither* tag holds a usable season, whatever was
	// published is still recorded rather than dropped, so the property says what the feed said. It
	// can't produce a folder — seasonNumberOf gates that too — but the note keeps the fact.
	const seasonNumber = seasonNumberOf(itunes) ?? seasonNumberOf(podcast) ?? itunes ?? podcast;

	// The name only where the number in force is the one <podcast:season> carried. A feed whose two
	// tags disagree would otherwise label season 2 with season 3's title.
	return { seasonNumber, nameApplies: seasonNumber !== undefined && seasonNumber === podcast };
}

/** resolveSeason against the item's actual tags, shaped for spreading into the episode. */
function parseSeason(doc: XMLDocument, item: Node): { seasonNumber?: number; seasonName?: string } {
	const { seasonNumber, nameApplies } = resolveSeason(
		queryNumber(doc, item, 'itunes:season'),
		queryNumber(doc, item, 'podcast:season'),
	);

	return {
		seasonNumber,
		// The season's own title, which only podcast:season carries. Written to the note; never used
		// to name a folder — see PodcastEpisode.seasonName.
		seasonName: nameApplies ? queryText(doc, item, 'podcast:season/@name') : undefined,
	};
}

function parseEpisodeType(value: string | undefined): PodcastEpisode['episodeType'] {
	if (value === 'trailer' || value === 'bonus' || value === 'full') return value;
	return undefined;
}

/**
 * The people credited on a show or an episode — podcast:person.
 *
 * A person with no name is dropped, because the element's text is the credit and there is nothing
 * left to record without it. A missing @role is kept as-is: that's a credit the publisher simply
 * didn't qualify, and the spec's "host" default is deliberately not filled in here — the same call
 * parseShowType makes for itunes:type, where the parser records what the feed said and invents
 * nothing.
 */
function parsePersons(doc: XMLDocument, context: Node): PodcastPerson[] {
	return queryNodes(doc, context, 'podcast:person')
		.map((node): PodcastPerson | undefined => {
			const name = queryText(doc, node, '.');
			if (!name) return undefined;
			return { name, role: queryText(doc, node, '@role') };
		})
		.filter((value): value is PodcastPerson => value !== undefined);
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
 * Where this episode's chapters come from, out of the three ways a feed can say so.
 *
 * **`<podcast:chapters>` wins.** It's the current standard and the richer format, and it's the only
 * ordering with no migration cost: an episode already tracked through it keeps the exact chapter set
 * its note was hashed against, where letting Podlove overrule it would light up an "Update chapters"
 * button on every dual-source episode in every vault the first time this shipped.
 *
 * Gated on `url` alone. The tag declares `type` required too, but an element with a URL and no type
 * is a chapters file the publisher plainly meant to publish, and dropping it over a missing
 * attribute nothing downstream reads would cost the listener their chapters to enforce a rule
 * against nobody.
 *
 * Then Podlove Simple Chapters, external form before inline, because a file on a server can be
 * corrected after publication and an `<item>` that has already gone out mostly isn't — the same
 * argument chapter-sync.ts is built on. A feed carrying both Podlove forms is unusual either way.
 *
 * **The external link is read at item level only**, deliberately. The spec's wording puts it in
 * `<channel>`, where it would name one chapter file for an entire feed and hand every episode the
 * same chapters, which is plainly not what a per-episode chapter list means. The unprefixed `<link>`
 * is probed alongside `<atom:link>` because the spec's own example writes its sibling elements that
 * way; a plain RSS `<item><link>` carries no `@rel`, so it can't be caught by mistake.
 */
function parseChapters(doc: XMLDocument, item: Node): PodcastChapterSource | undefined {
	const url = queryText(doc, item, 'podcast:chapters/@url');
	if (url) return { kind: 'file', url, type: queryText(doc, item, 'podcast:chapters/@type') };

	const podloveUrl =
		queryText(doc, item, `atom:link[@rel='${PODLOVE_CHAPTERS_REL}']/@href`) ??
		queryText(doc, item, `link[@rel='${PODLOVE_CHAPTERS_REL}']/@href`);
	if (podloveUrl) return { kind: 'file', url: podloveUrl };

	const inline = parsePodloveChapters(doc, item);
	return inline.length > 0 ? { kind: 'inline', chapters: inline } : undefined;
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
