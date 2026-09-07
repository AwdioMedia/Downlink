// The two places a feed can be searched for, as FeedSearchSource descriptors: what the field says,
// when it searches, what already counts as an answer, and how a source's own result type flattens
// into a row. Everything else about the control is in feed-search.ts, written once.
//
// They're factories rather than constants because both need the plugin — the YouTube one to resolve
// the API key at the moment of the search, and both to be handed to a render that takes them per
// call rather than storing them.

import DownlinkPlugin from '../main';
import { ApplePodcastResult, searchApplePodcasts } from '../feeds/apple-podcasts';
import { YouTubeChannelResult, requireYouTubeApiKey, searchYouTubeChannels } from '../feeds/youtube-api';
import { namesYouTubeChannel, youtubeChannelUrl, youtubeFeedUrl } from '../feeds/resolve-youtube-feed-url';
import { FeedSearchSource } from './feed-search';
import { LightboxCaption } from './image-lightbox';
import { formatCountry, formatDate } from './format';
import { DownlinkFeedType } from '../types';
import { httpUrl } from '../utils/urls';

/**
 * Which source (if any) the source field is for a given feed type — the one answer both add-feed
 * surfaces ask, so neither can end up offering a search the other doesn't.
 *
 * `undefined` means the field is the plain URL/ID box it has always been: the user turned that
 * source's search off, or — for YouTube — there's no key to search with, since the search runs
 * against the same Data API key ingestion does.
 */
export function activeFeedSearchSource(plugin: DownlinkPlugin, type: DownlinkFeedType): FeedSearchSource | undefined {
	if (type === 'podcast') return plugin.settings.searchApplePodcasts ? applePodcastsSource() : undefined;
	if (type !== 'youtube' || !plugin.settings.searchYouTube) return undefined;

	// Linked, and to a secret the keychain still holds — checked through listSecrets rather than
	// getSecret, the way the dashboard's health tile checks it: the key itself is never read to
	// decide what a field looks like. Without one the search would offer itself and then fail on the
	// first Enter, which is worse than a field that never claimed to search.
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
		name: 'Apple Podcasts',
		itemPlural: 'podcasts',
		placeholder: 'Search Apple Podcasts or paste feed URL',
		trigger: 'debounce',
		direct: (term) => httpUrl(term),
		directNotice: 'Feed URL — Downlink will add this feed directly.',
		emptyError: 'search for a podcast, or paste its feed URL.',
		unselectedError: 'select a podcast from the search results.',
		search: async (term) =>
			(await searchApplePodcasts(term)).map((result) => ({
				feedUrl: result.feedUrl,
				title: result.title,
				subtitle: result.author,
				artwork: result.artworkUrl
					? { url: result.artworkUrl, largeUrl: result.largeArtworkUrl, label: 'Cover' }
					: undefined,
				details: [...(result.genre ? [result.genre] : []), ...episodes(result.episodeCount)],
				caption: showCaption(result),
			})),
	};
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
		name: 'YouTube',
		itemPlural: 'channels',
		placeholder: 'Search YouTube or paste Channel ID',
		trigger: 'submit',
		submitPrompt: 'Press Enter to search YouTube — a search spends 100 units of today’s API quota.',
		direct: (term) => (namesYouTubeChannel(term) ? term.trim() : undefined),
		directNotice: 'Channel ID or URL — Downlink will add this channel directly, without searching.',
		emptyError: 'search for a channel, or paste its channel ID or URL.',
		unselectedError: 'select a channel from the search results.',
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
 * A show's caption: what the row shows, plus the fields it had no room for.
 *
 * The latest-episode date is the one that earns its place twice over. It says whether a show is
 * still running, and it is what separates an original from a re-upload — Apple lists both, with the
 * same title and the same cover art, and until this there was nothing on screen that told them
 * apart at any size.
 *
 * There is no description, because Apple publishes none for a show: that field exists only on its
 * podcastEpisode entity, and the picker deliberately doesn't fetch a feed to go and find one.
 */
function showCaption(result: ApplePodcastResult): LightboxCaption {
	const latest = formatDate(result.latestEpisodeAt);
	return {
		title: result.title,
		subtitle: result.author,
		details: [
			result.genres ?? (result.genre ? [result.genre] : []),
			episodes(result.episodeCount),
			[...(latest ? [`Latest episode ${latest}`] : []), ...(result.contentRating ? [result.contentRating] : [])],
		],
		...(result.applePageUrl ? { link: { url: result.applePageUrl, label: 'View on Apple Podcasts' } } : {}),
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
