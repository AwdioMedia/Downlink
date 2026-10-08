// The places a feed can be looked for, as FeedSearchSource descriptors: what the field says, when it
// searches, what already counts as an answer, and how a source's own result type flattens into a row.
// Everything else about the control is in feed-search.ts, written once.
//
// feedSearchTabs is what a surface asks for: the sources on offer for a feed type, plus the plain box
// a URL is pasted into, in the order the tabs over the field are drawn.
//
// They're factories rather than constants because both need the plugin — the YouTube one to resolve
// the API key at the moment of the search, and both to be handed to a render that takes them per
// call rather than storing them.
//
// Each source also says what a row's *page* lists under its cover — a show's episodes, read out of
// the feed; a channel's recent videos, read out of its Atom feed — as a LightboxListing on the
// caption. The viewer fetches it on dwell, and the memo is here rather than there because the
// caption outlives any one viewer: it's built once per search result and sits in the picker's state,
// so arrowing back to a pane or reopening the page from the same results costs nothing.

import DownlinkPlugin from '../main';
import { ApplePodcastResult, searchApplePodcasts } from '../feeds/apple-podcasts';
import { PodcastIndexResult, podcastIndexPageUrl, searchPodcastIndex } from '../feeds/podcast-index';
import { FeedPreview, fetchFeedPreview } from '../feeds/feed-preview';
import { fetchFeedXml } from '../feeds/fetch-feed';
import { YouTubeChannelResult, requireYouTubeApiKey, searchYouTubeChannels } from '../feeds/youtube-api';
import { YouTubeFeedParseError, parseYouTubeFeed } from '../feeds/youtube-feed-parser';
import { namesYouTubeChannel, youtubeChannelUrl, youtubeFeedUrl } from '../feeds/resolve-youtube-feed-url';
import { FeedSearchResult, FeedSearchSource } from './feed-search';
import { LightboxCaption } from './image-lightbox';
import { LightboxListing, ListingItem } from './lightbox-listing';
import { formatCountry, formatDate } from './format';
import { DownlinkFeedType, PodcastEpisode, YouTubeVideo } from '../types';
import { formatRuntime } from '../utils/duration';
import { htmlToProse } from '../utils/html-text';
import { httpUrl } from '../utils/urls';

/**
 * One way in to a feed: a directory to search, or the plain box an identifier is pasted into.
 *
 * `source` absent *is* that plain box — the same thing this module's old activeFeedSearchSource
 * returning undefined meant, so both surfaces' existing "a search, or a field" branch is what draws
 * it, unchanged.
 *
 * `label` is separate from `source.name` on purpose. The name is a phrase inside a sentence
 * ("Searching the Podcast Index…"), article and all; a tab is a heading, and reads "Podcast Index".
 */
export interface FeedSearchTab {
	/** Stable, and the same string as `source.id` where there is a source. Held by the surface as the
	 *  tab it's showing, and matched back against the list on the next render. */
	id: string;
	label: string;
	/** What the field says when it's empty — the source's own, or the shape of the identifier the
	 *  plain box takes. Here rather than in each surface, which held a copy of it each. */
	placeholder: string;
	source?: FeedSearchSource;
}

/**
 * The tab that isn't a search: an identifier typed straight in.
 *
 * Still the whole of the YouTube field where there's no key to search with — a tab with no
 * `source`, which is what both surfaces branch on to draw a plain box. A podcast's RSS tab has
 * outgrown it: it takes the same feed URL it always did, but it now goes and reads what's at the
 * end of one, so it's a source that *resolves* rather than a field that does nothing. See
 * rssFeedSource.
 */
const DIRECT_TAB_ID = 'direct';

/**
 * Every way in on offer for a feed type, in the order the tabs are drawn — the one answer both
 * add-feed surfaces ask, so neither can end up offering a search the other doesn't.
 *
 * A podcast has up to three: the directories the user has switched on, then RSS, which is always
 * there. The Podcast Index leads where it's on, which is what keeps the old default — it's off
 * unless the user went and asked for it, since it's the one search that sends the term to Downlink's
 * own server rather than to a directory they already deal with. See searchPodcastIndex in settings.ts.
 *
 * A YouTube feed has exactly **one**, searchable or not. That's what keeps the tab bar off a YouTube
 * field without either surface knowing anything about feed types: a bar is drawn only where there's
 * a choice to make.
 */
export function feedSearchTabs(plugin: DownlinkPlugin, type: DownlinkFeedType): FeedSearchTab[] {
	if (type === 'youtube') {
		const source = youtubeSource(plugin);
		return [
			{
				id: source?.id ?? DIRECT_TAB_ID,
				label: 'YouTube',
				// "Channel ID" stays the truth where searching isn't on offer to explain.
				placeholder: source?.placeholder ?? 'Channel ID',
				source,
			},
		];
	}

	const tabs: FeedSearchTab[] = [];
	if (plugin.settings.searchPodcastIndex) tabs.push(searchTab('Podcast Index', podcastIndexSource()));
	if (plugin.settings.searchApplePodcasts) tabs.push(searchTab('Apple Podcasts', applePodcastsSource()));
	tabs.push(searchTab('RSS', rssFeedSource()));
	return tabs;
}

/**
 * The tab a surface should be showing: the one it last had, or the first on offer.
 *
 * The fallback is the whole of "a search switched off in settings takes its tab with it". Saving a
 * setting fires 'data-changed', the dashboard re-renders, and a tab id that no longer names anything
 * resolves to the next one along rather than to a field that can't search.
 */
export function activeFeedSearchTab(
	plugin: DownlinkPlugin,
	type: DownlinkFeedType,
	tabId: string | undefined,
): FeedSearchTab {
	const tabs = feedSearchTabs(plugin, type);
	// The list is never empty — RSS and YouTube are both unconditional — but the last fallback keeps
	// that from being something every caller has to know.
	return tabs.find((tab) => tab.id === tabId) ?? tabs[0] ?? { id: DIRECT_TAB_ID, label: 'RSS', placeholder: '' };
}

function searchTab(label: string, source: FeedSearchSource): FeedSearchTab {
	return { id: source.id, label, placeholder: source.placeholder, source };
}

/**
 * A feed URL, read rather than searched.
 *
 * The tab that has always taken a pasted URL, and still does — `direct` is `httpUrl` exactly as
 * the two directories' is, so the Add button goes live the moment the URL is valid and nothing has
 * to be picked. What's new is that it draws what's at the end of it: no index can answer an
 * arbitrary URL, so the only way to know what show it is, is to fetch the feed and read the
 * publisher's own channel. That's `preview`.
 *
 * **No `search`.** There is no directory here to look a name up in, and saying so is what keeps a
 * half-typed URL silent rather than answered with "No feeds found for https://feeds.meg". Someone
 * who wants to search by name has the two directory tabs beside this one.
 */
export function rssFeedSource(): FeedSearchSource {
	return {
		id: 'rss',
		name: 'RSS',
		itemPlural: 'feeds',
		placeholder: 'https://example.com/feed.xml',
		trigger: 'debounce',
		direct: (term) => httpUrl(term),
		// Verbatim from the two directories, as their two errors are from each other: a pasted feed
		// URL has to behave identically whichever tab happens to be open.
		directNotice: 'Feed URL — Downlink will add this feed directly.',
		emptyError: 'paste a podcast feed URL.',
		unselectedError: 'paste a podcast feed URL.',
		pickLabel: 'Select this show',
		preview: feedPreviewRow,
	};
}

/**
 * What a pasted feed URL turns out to be, as a row — the same shape a directory's answer takes, so
 * the picker draws it with no branch of its own.
 *
 * The row's `feedUrl` is the URL the user pasted rather than the feed's own `atom:link`, because
 * it's what addFeed will register and therefore what "already in your vault" has to be tested
 * against. Nothing else here goes any further than the picker: addFeed fetches the feed itself and
 * builds every note from that, exactly as it does for a show picked out of a directory.
 */
async function feedPreviewRow(term: string): Promise<FeedSearchResult> {
	const feedUrl = httpUrl(term) ?? term.trim();
	const preview = await fetchFeedPreview(feedUrl);
	return {
		feedUrl,
		title: preview.title,
		subtitle: preview.author,
		// No largeUrl: a feed publishes one cover, so the row's own image is what the viewer opens —
		// the same case a YouTube avatar and a Podcast Index row are.
		artwork: preview.artworkUrl ? { url: preview.artworkUrl, label: 'Cover' } : undefined,
		details: [
			...(preview.categories[0] ? [preview.categories[0]] : []),
			...episodes(preview.episodeCount),
			...(preview.complete ? ['No longer updated'] : []),
		],
		caption: feedCaption(preview),
	};
}

/**
 * A previewed show's caption: the row's fields plus the ones a 48px row has no room for.
 *
 * `beside`, like every other captioned pane — and here it matters twice over, since a publisher's
 * own cover art is routinely 3000px and would take the whole screen stacked, squeezing the show's
 * facts into a strip along the bottom. See indexCaption.
 *
 * The episode count is the feed's current window rather than a crawl history, so it reads lower
 * than the Podcast Index's number for the same show. That disagreement is correct: this one counts
 * what the publisher is actually serving right now.
 *
 * The listing is the preview's own episodes, already parsed: the feed came down to draw this row,
 * so the page lists it without a second fetch. The rows are mapped once, here, for the reason
 * memoListing gives — the caption lives as long as the result does.
 */
function feedCaption(preview: FeedPreview): LightboxCaption {
	const latest = formatDate(preview.latestEpisodeAt);
	const items = episodeItems(preview.episodes, preview.artworkUrl);
	return {
		layout: 'beside',
		title: preview.title,
		subtitle: preview.author,
		details: [
			preview.categories,
			[...episodes(preview.episodeCount), ...(preview.explicit ? ['Explicit'] : [])],
			[
				...(latest ? [`Latest episode ${latest}`] : []),
				...(preview.complete ? ['No longer updated'] : []),
			],
			[...(preview.locked ? ['Import locked'] : [])],
		],
		description: preview.description,
		...(preview.link ? { link: { url: preview.link, label: 'Visit website' } } : {}),
		listing: { heading: episodesHeading, load: () => Promise.resolve(items) },
	};
}

/**
 * A show's episodes, fetched from its feed the first time its page is looked at.
 *
 * A directory row carries only the feed URL, so the feed has to come down to list anything — the
 * same download fetchFeedPreview makes for a pasted URL, and the same wording when it fails. Mapped
 * to rows and memoized as rows: the parsed feed carries every item's source XML and is several
 * megabytes for a long-running show, and once the rows exist nothing needs it.
 */
function podcastListing(feedUrl: string): LightboxListing {
	return {
		heading: episodesHeading,
		load: memoListing(async () => {
			const preview = await fetchFeedPreview(feedUrl);
			return episodeItems(preview.episodes, preview.artworkUrl);
		}),
	};
}

/**
 * A channel's recent videos, from its Atom feed — the same `videos.xml` the row's feedUrl names and
 * that ingestion reads, which costs no API quota at all and needs no key.
 *
 * That is the whole reason it's the feed and not the Data API: a page opens on a dwell, and a
 * fetch that spent quota on a dwell would be a cost nobody pressed a button for (see
 * youtube-search-cost in the rules). The trade is the feed's own limits — its ~15 newest videos,
 * no durations — and the row says "most recent" so the count reads as a window rather than a
 * catalogue. fetchFeedXml retries the 5xx the feed server has been seen returning for live channels.
 */
function channelListing(feedUrl: string): LightboxListing {
	return {
		heading: (count) => `${count} most recent video${count === 1 ? '' : 's'}`,
		load: memoListing(async () => {
			const xml = await fetchFeedXml(feedUrl);
			try {
				return videoItems(parseYouTubeFeed(xml).videos);
			} catch (error) {
				// The parser's diagnostics name XML elements; what the reader needs to know is that the
				// feed couldn't be read, in the words the podcast preview uses for the same case.
				if (error instanceof YouTubeFeedParseError) throw new Error("Couldn't read this channel's feed.");
				throw error;
			}
		}),
	};
}

function episodesHeading(count: number): string {
	return count === 0 ? 'No episodes in this feed' : `${count} episode${count === 1 ? '' : 's'}`;
}

/**
 * Runs `load` once and hands every later call the same promise — unless it rejected, in which case
 * the next call asks again. A host having a bad day shouldn't leave a page broken for as long as the
 * results are on screen, and the viewer's own "requested" flag is cleared on the same failure so the
 * two agree.
 */
function memoListing(load: () => Promise<ListingItem[]>): () => Promise<ListingItem[]> {
	let cached: Promise<ListingItem[]> | undefined;
	return () => {
		cached ??= load().catch((error: unknown) => {
			cached = undefined;
			throw error;
		});
		return cached;
	};
}

/**
 * Feed items as rows, in feed order.
 *
 * The leader is what a podcast app prints in front of a title: the episode number where there is
 * one, with its season in front where the feed publishes one — "S2 E1" — and the type where the
 * type is what matters, since a bonus or a trailer is rarely numbered and when it is, "BONUS" says
 * more than "E0". The season is in the leader and not only in the details because a serial feed
 * restarts its numbering: read down a list, "E100" followed by "E1" is a mistake until the season
 * says it isn't. Both go in the detail column's facts too, where there's room for the words.
 *
 * The artwork is the episode's own where it published one, and the show's cover otherwise — what a
 * podcast app draws on an episode page in that case, and better than a blank where the detail column
 * expects a picture. The show's cover is the only artwork most feeds have, so most rows take it.
 *
 * The description is a thunk, not a string: a feed's show notes are HTML, flattening is a DOM parse
 * each, and a decade-old daily show has thousands of them. Done on selection, for the row that's
 * actually looked at.
 */
function episodeItems(items: PodcastEpisode[], showArtworkUrl: string | undefined): ListingItem[] {
	return items.map((episode) => {
		const type = episode.episodeType;
		const typeLabel = type === 'bonus' ? 'Bonus' : type === 'trailer' ? 'Trailer' : undefined;
		const season = episode.seasonNumber === undefined ? '' : `S${episode.seasonNumber} `;
		const leader = typeLabel
			? typeLabel.toUpperCase()
			: episode.episodeNumber === undefined
				? undefined
				: `${season}E${episode.episodeNumber}`;
		const link = httpUrl(episode.link);
		const description = episode.description;
		return {
			leader,
			title: episode.title,
			facts: [formatDate(episode.pubDate), formatRuntime(episode.durationSeconds)].filter(
				(fact): fact is string => fact !== undefined,
			),
			explicit: episode.explicit,
			details: [
				...(episode.seasonNumber === undefined ? [] : [`Season ${episode.seasonNumber}`]),
				...(episode.episodeNumber === undefined ? [] : [`Episode ${episode.episodeNumber}`]),
				...(typeLabel ? [typeLabel] : []),
			],
			imageUrl: httpUrl(episode.imageUrl) ?? showArtworkUrl,
			description: description ? () => htmlToProse(description) : undefined,
			...(link ? { link: { url: link, label: 'Episode page' } } : {}),
		};
	});
}

/**
 * Atom entries as rows. A Short is marked where the feed's URL shape says so, which is the one
 * place that's knowable without the API; there is no duration to show, because the feed carries
 * none. The thumbnail is the feed's own, so every video has one. The description is plain text
 * already, so the thunk is just the field.
 */
function videoItems(videos: YouTubeVideo[]): ListingItem[] {
	return videos.map((video) => {
		const link = httpUrl(video.videoUrl);
		const text = video.description;
		return {
			leader: video.isShort ? 'SHORT' : undefined,
			title: video.title,
			facts: [formatDate(video.publishedAt)].filter((fact): fact is string => fact !== undefined),
			details: [],
			imageUrl: httpUrl(video.thumbnailUrl),
			description: text ? () => [{ text }] : undefined,
			...(link ? { link: { url: link, label: 'Watch on YouTube' } } : {}),
		};
	});
}

/**
 * YouTube's search, where there is one to offer: switched on, and linked to a secret the keychain
 * still holds.
 *
 * Checked through listSecrets rather than getSecret, the way the dashboard's health tile checks it:
 * the key itself is never read to decide what a field looks like. Without one the search would offer
 * itself and then fail on the first Enter, which is worse than a field that never claimed to search.
 */
function youtubeSource(plugin: DownlinkPlugin): FeedSearchSource | undefined {
	if (!plugin.settings.searchYouTube) return undefined;
	const secretId = plugin.settings.youtubeApiKeySecretId;
	const linked = secretId !== '' && (plugin.app.secretStorage?.listSecrets() ?? []).includes(secretId);
	return linked ? youtubeChannelsSource(plugin) : undefined;
}

/**
 * Apple's public podcast directory: no account, no API key, no registration, and a catalogue that
 * contains a show by definition if it's in Apple Podcasts at all. Searches as the user types,
 * because a search here costs nothing but politeness to a rate limit.
 */
export function applePodcastsSource(): FeedSearchSource {
	return {
		id: 'apple',
		name: 'Apple Podcasts',
		itemPlural: 'podcasts',
		placeholder: 'Search Apple Podcasts or paste feed URL',
		trigger: 'debounce',
		direct: (term) => httpUrl(term),
		directNotice: 'Feed URL — Downlink will add this feed directly.',
		emptyError: 'search for a podcast, or paste its feed URL.',
		unselectedError: 'select a podcast from the search results.',
		pickLabel: 'Select this show',
		// The same row the RSS tab draws. A URL pasted here is answered by the feed rather than by
		// Apple, which is the only source that can answer it — and it's what makes a paste behave
		// identically whichever tab the user happens to be on.
		preview: feedPreviewRow,
		search: appleRows,
	};
}

/** Apple's answers as rows. A function of its own rather than an inline `search`, because the
 *  Podcast Index falls back to it — see podcastIndexSource. */
async function appleRows(term: string): Promise<FeedSearchResult[]> {
	return (await searchApplePodcasts(term)).map((result) => ({
		feedUrl: result.feedUrl,
		title: result.title,
		subtitle: result.author,
		artwork: result.artworkUrl
			? { url: result.artworkUrl, largeUrl: result.largeArtworkUrl, label: 'Cover' }
			: undefined,
		details: [...(result.genre ? [result.genre] : []), ...episodes(result.episodeCount)],
		caption: showCaption(result),
	}));
}

/**
 * YouTube's own catalogue, through the Data API key the user has already linked for ingestion.
 *
 * `submit` rather than `debounce`, and that is the whole shape of this source: search.list costs 100
 * quota units where every other call Downlink makes costs 1, so at a default grant of 10,000 a day a
 * keystroke-debounced field could spend a day's quota before a single channel was added. The user
 * asks for each search, and the field says what it costs before they do.
 *
 * Anything that already names a channel skips the search outright — an ID, a channel URL, an
 * @handle, a feed URL — which is both free and, for a user who came with the ID in hand, faster.
 * The key is resolved here, at the moment of the search, rather than captured when the field was
 * built: deleting the keychain secret has to take effect immediately, and the message
 * requireYouTubeApiKey throws is exactly what the picker's error line should say.
 */
export function youtubeChannelsSource(plugin: DownlinkPlugin): FeedSearchSource {
	return {
		id: 'youtube',
		name: 'YouTube',
		itemPlural: 'channels',
		placeholder: 'Search YouTube or paste Channel ID',
		trigger: 'submit',
		submitPrompt: 'Press Enter to search YouTube — a search spends 100 units of today’s API quota.',
		direct: (term) => (namesYouTubeChannel(term) ? term.trim() : undefined),
		directNotice: 'Channel ID or URL — Downlink will add this channel directly, without searching.',
		emptyError: 'search for a channel, or paste its channel ID or URL.',
		unselectedError: 'select a channel from the search results.',
		pickLabel: 'Select this channel',
		search: async (term) => {
			const apiKey = requireYouTubeApiKey(plugin.app, plugin.settings.youtubeApiKeySecretId);
			return (await searchYouTubeChannels(apiKey, term)).map((result) => ({
				// The same URL the registry holds for a channel already subscribed to, so the
				// "already in your vault" test needs no special case.
				feedUrl: youtubeFeedUrl(result.channelId),
				title: result.title,
				subtitle: result.handle,
				// The banner rides along on the avatar rather than becoming an image of its own, so the
				// viewer still steps one result per arrow press. A channel without one simply has none.
				artwork: result.avatarUrl
					? { url: result.avatarUrl, label: 'Avatar', round: true, bannerUrl: result.bannerUrl }
					: undefined,
				details: counts(result.subscriberCount, result.videoCount),
				caption: channelCaption(result),
			}));
		},
	};
}

/**
 * The Podcast Index, reached through the proxy in worker/ rather than through a key of the user's own.
 *
 * The richer of the two podcast directories: a row can say whether a show is still being crawled and
 * whether its publisher has locked the feed against imports, neither of which Apple reports, and it
 * publishes a show description, which Apple doesn't have for a show at all. Its episode count is over
 * the directory's whole crawl history rather than the feed's current window, so it's the better
 * number for judging how long a show has been running.
 *
 * **A singleton, unlike the two above, and for one specific reason:** whether the last search fell
 * back to Apple has to survive from the search finishing to the results being painted, and a
 * re-render — which a background refresh causes — would otherwise hand the painter a descriptor that
 * had forgotten. It needs no plugin, so there's nothing per-vault to keep out of it.
 */
let podcastIndexDescriptor: FeedSearchSource | undefined;

export function podcastIndexSource(): FeedSearchSource {
	if (podcastIndexDescriptor) return podcastIndexDescriptor;

	/** Whether the rows now on screen came from Apple because the proxy couldn't be reached. */
	let fellBack = false;

	podcastIndexDescriptor = {
		id: 'podcast-index',
		// Lowercased article and all: this reads into "Searching the Podcast Index…" rather than
		// sitting in that sentence as a bare proper noun.
		name: 'the Podcast Index',
		itemPlural: 'podcasts',
		placeholder: 'Search the Podcast Index or paste feed URL',
		// Costs the user nothing per search, so Apple's debounce applies unchanged. The proxy carries
		// its own rate limit, which is a ceiling on abuse rather than on how fast someone types.
		trigger: 'debounce',
		// The next four are verbatim from the Apple source. A pasted feed URL has to behave
		// identically whichever directory the field happens to be searching, and the two errors are
		// about podcasts rather than about where they were looked up.
		direct: (term) => httpUrl(term),
		directNotice: 'Feed URL — Downlink will add this feed directly.',
		emptyError: 'search for a podcast, or paste its feed URL.',
		unselectedError: 'select a podcast from the search results.',
		pickLabel: 'Select this show',
		preview: feedPreviewRow,
		notice: () =>
			fellBack
				? 'The Podcast Index search service was unavailable, so these are Apple Podcasts results.'
				: undefined,
		search: async (term) => {
			try {
				const rows = (await searchPodcastIndex(term)).map(indexRow);
				fellBack = false;
				return rows;
			} catch (error) {
				// The realistic failure here isn't a rare outage. The proxy runs on a free plan with a
				// daily request cap, so it goes dark at a predictable cliff and comes back at midnight
				// UTC — and adding a podcast shouldn't stop working for the rest of the day over it.
				// The notice above is what keeps this from being a silent swap of one directory's
				// answers for another's, which would be worse than a search that admitted it failed.
				try {
					const rows = await appleRows(term);
					fellBack = true;
					return rows;
				} catch {
					// Apple is unreachable too, so the failure worth reporting is the one the user
					// actually asked for.
					throw error;
				}
			}
		},
	};

	return podcastIndexDescriptor;
}

function indexRow(result: PodcastIndexResult): FeedSearchResult {
	return {
		feedUrl: result.feedUrl,
		title: result.title,
		subtitle: result.author,
		// No largeUrl: the directory publishes one size, so the row's own image is what the viewer
		// opens — the same case a YouTube avatar is.
		artwork: result.artworkUrl ? { url: result.artworkUrl, label: 'Cover' } : undefined,
		details: [
			...(result.categories?.[0] ? [result.categories[0]] : []),
			...episodes(result.episodeCount),
			...(result.dead ? ['No longer updated'] : []),
		],
		caption: indexCaption(result),
	};
}

/**
 * A show's caption, as the Podcast Index has it — the row's fields plus the ones it had no room for.
 *
 * `beside`, like every other captioned pane. This one was stacked until the Podcast Index started
 * answering with cover art several times the size Apple's does: stacked, the image takes every pixel
 * the caption doesn't need, so a 3000px cover claimed the screen and squeezed the show's own facts
 * into a strip along the bottom — including the description, which is the block that most needed the
 * room. A row gives the two a column each, and it is what makes the description scrollable at all:
 * only `is-beside` has the definite height its overflow resolves against.
 *
 * The episode count is worth knowing about: it's what the directory has seen across its whole crawl
 * history, so for a windowed feed it runs ahead of the `<item>` count and ahead of the show note's
 * own `episode-count`. That's the honest number for judging how long a show has been running, and
 * the disagreement with the note is correct rather than a bug.
 */
function indexCaption(result: PodcastIndexResult): LightboxCaption {
	const latest = formatDate(result.newestItemAt);
	return {
		layout: 'beside',
		title: result.title,
		subtitle: result.author,
		details: [
			result.categories ?? [],
			[...episodes(result.episodeCount), ...(result.explicit ? ['Explicit'] : [])],
			[...(latest ? [`Latest episode ${latest}`] : []), ...(result.dead ? ['No longer updated'] : [])],
			// What this directory knows and Apple's doesn't. Thinner than it was meant to be: the
			// value-for-value flag was designed in and then removed, because search/byterm answers with
			// the directory's `feed_search` object and that carries no `value` field — reaching it
			// would cost a second lookup per row. See the note in worker/src/index.ts.
			[...(result.locked ? ['Import locked'] : [])],
		],
		description: result.description,
		...(result.podcastIndexId === undefined
			? {}
			: { link: { url: podcastIndexPageUrl(result.podcastIndexId), label: 'View on Podcast Index' } }),
		listing: podcastListing(result.feedUrl),
	};
}

/**
 * A show's caption: what the row shows, plus the fields it had no room for.
 *
 * The latest-episode date is the one that earns its place twice over. It says whether a show is
 * still running, and it is what separates an original from a re-upload — Apple lists both, with the
 * same title and the same cover art, and until this there was nothing on screen that told them
 * apart at any size.
 *
 * There is no description, because Apple publishes none for a show: that field exists only on its
 * podcastEpisode entity, and the caption is drawn from the search payload alone. The feed is
 * fetched only once the page is dwelt on, for the episode list — and the show's own description
 * could ride along on that fetch, but it would then arrive a beat after the caption it belongs in,
 * which reads as the page changing its mind. The Podcast Index tab has it from the search.
 *
 * `beside` even so, and the emptier column it leaves is the price. Apple and the Podcast Index answer
 * the same question about the same kind of thing, and a show that changed shape on screen depending
 * on which search happened to be switched on would read as two different features.
 */
function showCaption(result: ApplePodcastResult): LightboxCaption {
	const latest = formatDate(result.latestEpisodeAt);
	return {
		layout: 'beside',
		title: result.title,
		subtitle: result.author,
		details: [
			result.genres ?? (result.genre ? [result.genre] : []),
			episodes(result.episodeCount),
			[...(latest ? [`Latest episode ${latest}`] : []), ...(result.contentRating ? [result.contentRating] : [])],
		],
		...(result.applePageUrl ? { link: { url: result.applePageUrl, label: 'View on Apple Podcasts' } } : {}),
		listing: podcastListing(result.feedUrl),
	};
}

/**
 * A channel's caption, which is the richest either source offers: unlike Apple, YouTube publishes a
 * description, and it arrives as plain text needing neither rendering nor flattening.
 *
 * Every field here rides free on the `channels.list` call the search already makes for the handle
 * and the counts — quota is charged per call rather than per part. That is why they are read, and
 * it is emphatically not a reason to write any of them into a note: nothing YouTube says in a search
 * row ever leaves the picker.
 */
function channelCaption(result: YouTubeChannelResult): LightboxCaption {
	const joined = formatDate(result.createdAt);
	const country = formatCountry(result.country);
	return {
		// A row under the banner, the way youtube.com's own channel header reads — and the only
		// arrangement that gives the description a column rather than the dregs of the pane's height.
		layout: 'beside',
		title: result.title,
		subtitle: result.handle,
		details: [
			[
				...counts(result.subscriberCount, result.videoCount),
				...(result.viewCount === undefined ? [] : [`${compact(result.viewCount)} views`]),
			],
			[...(joined ? [`Joined ${joined}`] : []), ...(country ? [country] : [])],
		],
		description: result.description,
		link: { url: youtubeChannelUrl(result.channelId, result.handle), label: 'View on YouTube' },
		listing: channelListing(youtubeFeedUrl(result.channelId)),
	};
}

/** Compact rather than grouped: "16.7M subscribers" is what tells two similarly named channels apart
 *  at a glance, where "16,700,000" is a number to be read. */
function counts(subscribers: number | undefined, videos: number | undefined): string[] {
	return [
		...(subscribers === undefined ? [] : [`${compact(subscribers)} subscribers`]),
		...(videos === undefined ? [] : [`${compact(videos)} videos`]),
	];
}

function episodes(count: number | undefined): string[] {
	return count === undefined ? [] : [`${count} episode${count === 1 ? '' : 's'}`];
}

function compact(value: number): string {
	return value.toLocaleString(undefined, { notation: 'compact', maximumFractionDigits: 1 });
}
