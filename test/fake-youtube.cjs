'use strict';
// A YouTube channel: its feed, the Data API and sign-in, answered through the stand-in's `routes`.

const { openVault, range, routes } = require('./harness.cjs');

const DAY_MS = 24 * 60 * 60 * 1000;
const CHANNEL = { id: `UC${'A'.repeat(22)}`, title: 'Chan A' };
const CHANNEL_URL = `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL.id}`;
/** The playlists YouTube keeps for every channel, each under the channel's id with other letters in front. */
const UPLOADS = CHANNEL.id.replace('UC', 'UU');
const SHORTS = CHANNEL.id.replace('UC', 'UUSH');
const LONG_VIDEOS = CHANNEL.id.replace('UC', 'UULF');

const videoId = (n) => `vid-${String(n).padStart(7, '0')}`;
/** One a day from the start of 2026. */
const publishedAt = (n) => new Date(Date.UTC(2026, 0, 1) + n * DAY_MS).toISOString().replace('.000', '');
const thumbnail = (id) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

/** The channel's nth upload. Every tenth is a Short. */
function upload(n) {
	const about = `What video ${n} is about.`;
	return { id: videoId(n), title: `Video ${n}`, at: publishedAt(n), short: n % 10 === 0, about };
}

/** Uploaded by a collaborator, so it's only in the podcast playlist and not among the channel's uploads. */
const guest = {
	id: videoId(900),
	title: 'Guest video',
	at: publishedAt(20),
	about: 'Uploaded by a friend.',
	uploader: { id: 'UCfriendfriendfriendfrie', title: 'A Friend' },
};

/** A podcast playlist and an ordinary one, under one title. */
const twoPlaylists = () => [
	{ id: 'PLpod', title: 'The Pod', podcast: true, ids: [1, 2, 3, 900].map(videoId) },
	{ id: 'PLclips', title: 'The Pod', podcast: false, ids: [4, 5].map(videoId) },
];

function atomFeed(videos) {
	const entries = videos.map(({ id, title, at, short, about }) => [
		`<entry><yt:videoId>${id}</yt:videoId><title>${title}</title>`,
		`<link rel="alternate" href="https://www.youtube.com/${short ? 'shorts/' : 'watch?v='}${id}"/>`,
		`<published>${at}</published><updated>${at}</updated>`,
		`<media:group><media:title>${title}</media:title>`,
		`<media:thumbnail url="${thumbnail(id)}" width="480" height="360"/>`,
		`<media:description>${about}</media:description></media:group></entry>`,
	]);
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"',
		` xmlns="http://www.w3.org/2005/Atom"><link rel="self" href="${CHANNEL_URL}"/>`,
		`<yt:channelId>${CHANNEL.id.slice(2)}</yt:channelId><title>${CHANNEL.title}</title>`,
		`<link rel="alternate" href="https://www.youtube.com/channel/${CHANNEL.id}"/>`,
		'<published>2020-01-01T00:00:00+00:00</published>',
		...entries.flat(),
		'</feed>',
	].join('');
}

const list = (items) => ({ body: { items } });
const NOT_FOUND = { status: 404, body: { error: { message: 'not there', errors: [{ reason: 'playlistNotFound' }] } } };

function page(items, { pageToken = 0, maxResults = 50 }) {
	const start = Number(pageToken);
	const end = start + Number(maxResults);
	return { body: { items: items.slice(start, end), nextPageToken: end < items.length ? String(end) : undefined } };
}

/**
 * Publishes a channel, by default with forty uploads. Changing what this returns changes what's published.
 *
 * `captions` holds the words of each video that has any, by id. `calls` counts the requests made of the
 * API, by kind, and `captionsAskedFor` lists the videos whose captions were looked up.
 */
function publishChannel({ videos = range(40).map(upload), playlists = twoPlaylists(), captions = {} } = {}) {
	const channel = { videos, playlists, captions, calls: {}, captionsAskedFor: [] };
	const videoOf = (id) => [...channel.videos, guest].find((video) => video.id === id);
	const newestFirst = () => [...channel.videos].sort((a, b) => b.at.localeCompare(a.at));

	const inPlaylist = ({ id, title, at, uploader = CHANNEL }) => ({
		snippet: {
			title,
			videoOwnerChannelId: uploader.id,
			videoOwnerChannelTitle: uploader.title,
			thumbnails: { high: { url: thumbnail(id) } },
		},
		contentDetails: { videoId: id, videoPublishedAt: at },
		status: { privacyStatus: 'public' },
	});

	const api = {
		channels: () => list([{
			id: CHANNEL.id,
			snippet: {
				title: CHANNEL.title,
				description: 'What the channel is about.',
				customUrl: '@chana',
				publishedAt: '2020-01-01T00:00:00Z',
				country: 'US',
				thumbnails: { high: { url: 'https://yt3.ggpht.com/a' } },
			},
			statistics: { viewCount: '1000', subscriberCount: '50', videoCount: String(channel.videos.length) },
			contentDetails: { relatedPlaylists: { uploads: UPLOADS } },
		}]),
		videoCategories: () => list([{ id: '28', snippet: { title: 'Science & Technology' } }]),
		videos: ({ id }) => list(id.split(',').map(videoOf).filter(Boolean).map((video) => ({
			id: video.id,
			snippet: { title: video.title, description: video.about, categoryId: '28' },
			contentDetails: {
				duration: 'PT10M5S',
				caption: String(video.id in channel.captions),
				projection: 'rectangular',
			},
			status: { license: 'youtube', privacyStatus: 'public', madeForKids: false },
		}))),
		playlists: (query) => {
			const wanted = channel.playlists.filter(({ id }) => !query.id || query.id.split(',').includes(id));
			return page(wanted.map(({ id, title, podcast, ids }) => ({
				id,
				snippet: {
					title,
					description: `About playlist ${id}.`,
					publishedAt: '2024-01-01T00:00:00Z',
					thumbnails: { maxres: { url: 'https://i.ytimg.com/p' } },
				},
				contentDetails: { itemCount: ids.length },
				status: { podcastStatus: podcast ? 'enabled' : 'unspecified' },
			})), query);
		},
		playlistItems: (query) => {
			const shorts = newestFirst().filter(({ short }) => short);
			const found = {
				[UPLOADS]: newestFirst(),
				[SHORTS]: shorts.length > 0 ? shorts : undefined,
				[LONG_VIDEOS]: newestFirst().filter(({ short }) => !short),
			}[query.playlistId] ?? channel.playlists.find(({ id }) => id === query.playlistId)?.ids.map(videoOf);
			return found ? page(found.map(inPlaylist), query) : NOT_FOUND;
		},
		captions: ({ videoId: id }) => {
			channel.captionsAskedFor.push(id);
			return list(id in channel.captions ? [{
				id: `track-${id}`,
				snippet: {
					videoId: id,
					trackKind: 'standard',
					language: 'en',
					name: '',
					status: 'serving',
					lastUpdated: '2026-01-01T00:00:00Z',
				},
			}] : []);
		},
		'captions.download': (query, track) => {
			const words = channel.captions[track.replace('track-', '')];
			return { body: `WEBVTT\n\n00:00:00.000 --> 00:00:04.000\n${words}\n` };
		},
	};

	routes.push((url) => {
		const { host, pathname, searchParams } = new URL(url);
		if (url === CHANNEL_URL) return { body: atomFeed(newestFirst().slice(0, 15)) };
		if (host === 'oauth2.googleapis.com') {
			const scope = 'https://www.googleapis.com/auth/youtube.force-ssl';
			return { body: { access_token: 'a-token', expires_in: 3600, scope, token_type: 'Bearer' } };
		}
		if (host !== 'www.googleapis.com') return undefined;
		const [resource, track] = pathname.replace('/youtube/v3/', '').split('/');
		const call = track ? `${resource}.download` : resource;
		channel.calls[call] = (channel.calls[call] ?? 0) + 1;
		return api[call]?.(Object.fromEntries(searchParams), track);
	});
	return channel;
}

/** The API calls made since this was last asked. */
function callsTo(channel) {
	const { calls } = channel;
	channel.calls = {};
	return calls;
}

/** Opens a vault with an API key in its keychain, and signed in to the channel's own account. */
async function openSignedIn(root, options) {
	const secrets = { 'an-api-key': 'key', 'a-client-secret': 'secret', 'downlink-youtube-chana': 'refresh-token' };
	const v = await openVault(root, { secrets, ...options });
	Object.assign(v.plugin.settings, {
		youtubeApiKeySecretId: 'an-api-key',
		youtubeOAuthClientId: 'client.apps.googleusercontent.com',
		youtubeOAuthClientSecretId: 'a-client-secret',
		youtubeAccount: {
			channelId: CHANNEL.id,
			title: CHANNEL.title,
			handle: '@chana',
			secretId: 'downlink-youtube-chana',
			connectedAt: new Date().toISOString(),
		},
	});
	return v;
}

module.exports = { CHANNEL_URL, callsTo, openSignedIn, publishChannel, publishedAt, upload, videoId };
