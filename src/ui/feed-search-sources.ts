// The two places a feed can be searched for, as FeedSearchSource descriptors: what the field says,
// when it searches, what already counts as an answer, and how a source's own result type flattens
// into a row. Everything else about the control is in feed-search.ts, written once.
//
// They're factories rather than constants because both need the plugin — the YouTube one to resolve
// the API key at the moment of the search, and both to be handed to a render that takes them per
// call rather than storing them.

import DownlinkPlugin from '../main';
import { searchApplePodcasts } from '../feeds/apple-podcasts';
import { requireYouTubeApiKey, searchYouTubeChannels } from '../feeds/youtube-api';
import { namesYouTubeChannel, youtubeFeedUrl } from '../feeds/resolve-youtube-feed-url';
import { FeedSearchSource } from './feed-search';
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
				details: [
					...(result.genre ? [result.genre] : []),
					...(result.episodeCount === undefined
						? []
						: [`${result.episodeCount} episode${result.episodeCount === 1 ? '' : 's'}`]),
				],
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
				artwork: result.avatarUrl ? { url: result.avatarUrl, label: 'Avatar', round: true } : undefined,
				// Compact rather than grouped: "16.7M subscribers" is what tells two similarly named
				// channels apart at a glance, where "16,700,000" is a number to be read.
				details: [
					...(result.subscriberCount === undefined ? [] : [`${compact(result.subscriberCount)} subscribers`]),
					...(result.videoCount === undefined ? [] : [`${compact(result.videoCount)} videos`]),
				],
			}));
		},
	};
}

function compact(value: number): string {
	return value.toLocaleString(undefined, { notation: 'compact', maximumFractionDigits: 1 });
}
