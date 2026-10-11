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
// that produced it. The same rule covers the second credential this client can send — an OAuth
// bearer token from the connected account (see youtube-oauth.ts), which travels in a header and
// never in a URL, and which the captions endpoints require where a key won't do.

import { App, requestUrl } from 'obsidian';
import { downlinkUserAgent } from './user-agent';
import { YouTubeChannelMetadata, YouTubeVideo } from '../types';
import { YouTubeApiErrorKind } from './youtube-api-health';
import { parsePubDate } from './xpath-utils';

const API_BASE = 'https://www.googleapis.com/youtube/v3';

/** Channel avatar sizes, best first. YouTube publishes 800/240/88px squares under these keys. */
const THUMBNAIL_PREFERENCE = ['high', 'medium', 'default'];

/**
 * Sizes for a playlist's cover, best first — and only the 16:9 ones.
 *
 * The same keys mean different shapes on a video than on a channel. `medium` (320×180) and
 * `maxres` (1280×720) are the 16:9 frame YouTube composes for every video whatever shape it was
 * uploaded in — a square video is pillarboxed inside it. `default` (120×90), `high` (480×360) and
 * `standard` (640×480) are the legacy 4:3 sizes, and they are that frame *padded to 4:3*: a 16:9
 * video gets black bars top and bottom, but a square one fills the full height. So cropping a 4:3
 * size back to 16:9 — which is what the Preview panel does to a playlist cover — takes 12.5% off
 * the top and bottom of exactly the videos that had no bars to lose. A podcast's audio-only
 * playlist is the common case: its cover is the show's square art, `high` was the pick, and the
 * title and the bottom of the art went with the crop.
 *
 * Taken from a 16:9 size, the panel's crop is exact by construction. Not every video has a
 * `maxres`; `medium` is soft at the panel's 360px but never wrong. Nothing here falls through to
 * a 4:3 size — a slightly soft cover beats a cropped one.
 */
const WIDE_THUMBNAIL_PREFERENCE = ['maxres', 'medium'];

/**
 * Width appended to `bannerExternalUrl`. The API returns a bare googleusercontent base URL with no
 * size on it; the host serves a resized image only when a `=w<width>` suffix is present, so the
 * raw value is not directly usable as an <img> src. 2560 is the width YouTube itself asks for at
 * the top of a desktop channel page.
 */
const BANNER_WIDTH = 2560;

/** Maximum items any of these list endpoints returns in one request. */
const VIDEO_BATCH_SIZE = 50;

/** Runaway guard on paginated walks — see listAllPages. */
const PAGE_LIMIT = 200;

/**
 * What one `search.list` call costs — 100× the price of an ingestion call, and until captions
 * arrived (CAPTIONS_LIST_UNITS, CAPTIONS_DOWNLOAD_UNITS) the only endpoint here that wasn't 1 unit.
 *
 * It buys the one thing no other endpoint offers: finding a channel by its *name*, which is what a
 * user has, rather than by an ID they'd have to go and look up. But against Google's default grant
 * of 10,000 units a day that's a hundred searches, so it is never fired on a keystroke — see the
 * `submit` trigger in src/ui/feed-search.ts, which is what keeps this deliberate.
 */
const SEARCH_UNITS = 100;

/** Channels asked for per search. The cost is per call whatever this is, so a smaller page saves
 *  nothing; 25 is what the picker shows before a name that isn't in the results was never going to
 *  be, which is also why apple-podcasts.ts settled on the same number. */
const SEARCH_RESULT_LIMIT = 25;

/**
 * What `captions.list` costs — 50 units to learn which caption tracks a video has. Only the connected
 * account can ask (an API key is refused), so it's spent only by the caption pass in caption-sync.ts.
 */
export const CAPTIONS_LIST_UNITS = 50;

/**
 * What `captions.download` costs — 200 units, the dearest call Downlink makes. A video with one track
 * is therefore 250 units all told, which is what bounds the caption pass to a handful of videos per
 * refresh rather than a channel per refresh.
 */
export const CAPTIONS_DOWNLOAD_UNITS = 200;

export class YouTubeApiError extends Error {
	constructor(message: string, readonly kind: YouTubeApiErrorKind = 'unknown') {
		super(message);
	}
}

/**
 * How a request is authenticated.
 *
 * `key` is the user's Data API key, which every ingestion call has always sent. `bearer` is an OAuth
 * access token from the account connected in settings (see youtube-oauth.ts), which the captions
 * endpoints require and which YouTube charges to the same project. A bearer request sends no key: the
 * token already names the project, and the two never travel together.
 */
export type YouTubeAuth = { key: string } | { bearer: string };

/**
 * A failed call, classified. `reason` is Google's own `errors[0].reason`, which is what a caller that
 * tolerates some failures keys on — never the status alone, since `quotaExceeded` is a 403 exactly as
 * a video the account doesn't manage is.
 */
export interface YouTubeApiFailure {
	status: number;
	kind: YouTubeApiErrorKind;
	reason?: string;
	message: string;
}

/**
 * Where this client reports what its requests cost and how they went. The client itself stays
 * stateless — a module-level hook the plugin registers once, rather than a context object threaded
 * through all six exported entry points, none of which otherwise needs to know a plugin exists.
 *
 * Unset outside a loaded plugin (tests, an unloading plugin), where every call is simply unreported.
 */
export interface YouTubeApiReporter {
	/** A successful call, worth `units` of daily quota. */
	call(units: number): void;
	/** A call that failed, carrying the API's own message — never a URL. */
	error(kind: YouTubeApiErrorKind, message: string): void;
}

let reporter: YouTubeApiReporter | undefined;

export function setYouTubeApiReporter(next: YouTubeApiReporter | undefined): void {
	reporter = next;
}

/** Shape of the subset of channels.list we read. Every field is optional: the API omits whole
 *  parts (e.g. `statistics`) rather than nulling them when a channel doesn't expose them. */
interface ApiChannelItem {
	id?: string;
	snippet?: {
		title?: string;
		description?: string;
		/** The channel's handle, e.g. "@channelname" (lowercased by the API). */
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
	contentDetails?: {
		relatedPlaylists?: {
			/** The channel's uploads playlist ("UU…") — every video it has published, which the Atom
			 *  feed's 15-entry window can never reach. See fetchUploadsPlaylistVideos. */
			uploads?: string;
		};
	};
}

/** Shape of the subset of search.list we read. Unlike every other endpoint here, the id is an
 *  object rather than a string — a search can return videos and playlists too, so which kind of id
 *  came back is part of the answer. */
interface ApiSearchItem {
	id?: { channelId?: string };
	snippet?: {
		title?: string;
		thumbnails?: Record<string, { url?: string } | undefined>;
	};
}

/** Shape of the subset of videos.list we read. */
interface ApiVideoItem {
	id?: string;
	snippet?: {
		tags?: string[];
		/** Numeric ID; resolved to a name via videoCategories.list — see fetchVideoCategories. */
		categoryId?: string;
		/** The video's full description. Read for the back catalogue only — a walked video has no Atom
		 *  entry to take one from. See YouTubeVideoDetails.description. */
		description?: string;
	};
	contentDetails?: {
		/** ISO 8601 duration, e.g. "PT4M13S". */
		duration?: string;
		/** Stringified boolean, not a real one — the API returns "true"/"false" here. */
		caption?: string;
		/** "rectangular" or "360". */
		projection?: string;
	};
	status?: {
		/** "youtube" (standard licence) or "creativeCommon". */
		license?: string;
		privacyStatus?: string;
		madeForKids?: boolean;
	};
	/** Present only for streams and premieres. */
	liveStreamingDetails?: {
		actualStartTime?: string;
		actualEndTime?: string;
	};
}

/** Shape of the subset of playlists.list we read. */
interface ApiPlaylistItem {
	id?: string;
	snippet?: {
		title?: string;
		description?: string;
		publishedAt?: string;
		thumbnails?: Record<string, { url?: string } | undefined>;
	};
	contentDetails?: {
		/** The playlist's true length, including videos not ingested into the vault. */
		itemCount?: number;
	};
	status?: {
		/** "enabled" once a creator has marked the playlist as a podcast, "disabled"/"unspecified"
		 *  otherwise. Absent on any response where the status part wasn't returned. */
		podcastStatus?: string;
		// TODO(youtube-shows): YouTube Studio lets a creator add *show features* to a playlist —
		// seasons and episodes, which is the same shape Downlink already models for podcast episodes
		// (season-number / episode-number). No API field exposes it yet: checked 2026-09-12 and again
		// 2026-09-13, nothing on playlists, playlistItems, videos or channelSections. If one shows up on
		// this resource it costs no extra quota — `status` is already requested here. Note a show's own
		// URL needs nothing from this resource: it is `show/VL` + the playlist id. Only the designation
		// is missing, which is what makes this the field to watch. See ROADMAP.md.
	};
}

/** Shape of the subset of playlistItems.list we read for membership — ids and nothing else. */
interface ApiPlaylistEntry {
	contentDetails?: {
		videoId?: string;
	};
}

/**
 * Shape of the subset of playlistItems.list we read when a row has to stand in for an Atom
 * `<entry>` rather than merely name a video — a channel's *uploads* playlist, and a podcast playlist
 * being read for videos the channel did not upload.
 *
 * Deliberately no `description`: that comes from videos.list, which withVideoDetails already calls
 * for every walked video, and whose copy is known to be the full text.
 */
interface ApiPlaylistRow {
	snippet?: {
		title?: string;
		thumbnails?: Record<string, { url?: string } | undefined>;
		/** The channel that uploaded the video. **Not** `snippet.channelId`, which is whoever added the
		 *  row to the playlist: for an uploads playlist the two agree, and for any other playlist they
		 *  need not. Absent on a deleted or private placeholder row, which is why callers test presence
		 *  rather than difference — `!== channelId` alone reads "didn't say" as "somebody else". */
		videoOwnerChannelId?: string;
		videoOwnerChannelTitle?: string;
	};
	contentDetails?: {
		videoId?: string;
		/** When the *video* was published. Not `snippet.publishedAt`, which is when it was added to
		 *  the playlist — for an uploads playlist those usually agree, and nothing guarantees it.
		 *  Absent for an entry the key can't see, which is half of the placeholder filter. */
		videoPublishedAt?: string;
	};
	status?: {
		/** "private" for an upload that has been taken private since. YouTube still lists it, as a
		 *  placeholder titled "Private video" — in the *caller's* locale, which is why the filter
		 *  tests this rather than the title. */
		privacyStatus?: string;
	};
}

/** Shape of the subset of captions.list we read. */
interface ApiCaptionItem {
	id?: string;
	snippet?: {
		videoId?: string;
		lastUpdated?: string;
		/** "standard" (creator-provided), "ASR" (auto-generated) or "forced". */
		trackKind?: string;
		/** BCP-47. */
		language?: string;
		name?: string;
		/** "primary", "commentary", "descriptive" or "unknown". */
		audioTrackType?: string;
		isCC?: boolean;
		/** A draft is not publicly visible. */
		isDraft?: boolean;
		isAutoSynced?: boolean;
		/** "serving", "syncing" or "failed". */
		status?: string;
	};
}

/**
 * Per-video facts sourced from the Data API rather than the Atom feed.
 *
 * Captured once, when a video's note is created, and never re-requested — see
 * fetchYouTubeVideoDetails. Duration and the live timestamps are genuinely immutable; the rest
 * (tags, privacy, licence) a creator *can* change later, and those edits won't be picked up. That's
 * the deliberate trade for not rewriting every note in the vault on every refresh.
 */
export interface YouTubeVideoDetails {
	durationSeconds?: number;
	/**
	 * YouTube's per-video keywords. **Never written to a note** — Downlink doesn't ingest these (see
	 * CLAUDE.md's Tags section). They're carried only so the migration in applyItemFrontmatter can
	 * remove, by value, the ones an earlier build wrote into the reserved `tags` key. Once vaults
	 * have migrated, this and the `snippet` part it needs can go.
	 */
	keywords?: string[];
	categoryId?: string;
	/**
	 * The video's full description.
	 *
	 * Only the back catalogue needs it: a video inside the Atom feed's window already carries its
	 * description from the feed, and that one wins so an already-tracked note's body never re-hashes.
	 * A walked video has no Atom entry at all, and this is the one source whose copy is known to be
	 * the whole text — hence videos.list rather than the uploads playlist row, on a call
	 * withVideoDetails was making for that video anyway.
	 */
	description?: string;
	/** Whether the video has any caption track. The track contents need OAuth, so this is as far as
	 *  an API key alone reaches. */
	hasCaptions?: boolean;
	/** Only set for 360° video; ordinary rectangular video leaves it undefined rather than noise. */
	projection?: string;
	license?: string;
	privacyStatus?: string;
	madeForKids?: boolean;
	liveStartedAt?: string;
	liveEndedAt?: string;
}

/** A playlist owned by the channel being tracked. */
export interface YouTubePlaylist {
	playlistId: string;
	title: string;
	description?: string;
	publishedAt?: string;
	imageUrl?: string;
	/** The playlist's own total, which counts videos that aren't in the vault. */
	itemCount?: number;
	/**
	 * Whether the creator has designated this playlist as a podcast in YouTube Studio — the thing
	 * that makes it show up under YouTube Music's Podcasts, with episodes rather than videos.
	 *
	 * Undefined when the API returned no status at all, which is deliberately distinct from `false`:
	 * "not a podcast" and "YouTube didn't say" are different facts, and only the first should be
	 * written to a note.
	 */
	isPodcast?: boolean;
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

	// Doesn't guess at a cause. Deletion and renaming are the rarer ones: keychain entries are per
	// device, so a vault synced to a second computer arrives linked to a name that keychain never
	// held, and Obsidian stops showing a vault's entries if it re-registers the vault. This line is
	// repeated on every YouTube feed's row, so the explanation is in the settings row it points at.
	const key = app.secretStorage.getSecret(secretId)?.trim();
	if (!key) {
		throw new YouTubeApiError(
			`This device's keychain has no secret named "${secretId}". Add the key under Settings → Keychain ` +
				'with that name, or link another in Settings → Downlink → YouTube.',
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
	// the channel note writes in this one request. `contentDetails` rides along for the uploads
	// playlist id, which reaches no note: it's the address of the channel's whole library, and the
	// only reason the back catalogue is reachable at all. See fetchUploadsPlaylistVideos.
	const [item] = await listChannels(
		apiKey,
		['snippet', 'statistics', 'brandingSettings', 'contentDetails'],
		{ id: base.channelId },
	);
	if (!item) {
		throw new YouTubeApiError(`YouTube has no channel with the ID "${base.channelId}".`);
	}

	const { snippet, statistics } = item;
	const hiddenSubscriberCount = statistics?.hiddenSubscriberCount === true;

	return {
		...base,
		channelId: item.id ?? base.channelId,
		// Asked for, never derived — see the field's own note in types.ts.
		uploadsPlaylistId: item.contentDetails?.relatedPlaylists?.uploads,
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
 * Looks up video runtimes in seconds, keyed by video ID. The Atom feed carries no duration at all,
 * so this is the only source for it.
 *
 * Deliberately limited to duration: it's the one per-video fact that never changes after publish,
 * which is what makes it cheap to collect. Per-video view and like counts move constantly and would
 * mean re-reading and rewriting every tracked note on every refresh — see CLAUDE.md.
 *
 * Requests are batched at 50 IDs (the endpoint's maximum), so a channel's whole back catalogue costs
 * ceil(N/50) units. IDs YouTube doesn't return — deleted or newly private videos, which can still be
 * listed in a cached feed — are simply absent from the map, as are live and upcoming broadcasts,
 * which have no final runtime yet.
 */
export async function fetchYouTubeVideoDetails(
	apiKey: string,
	videoIds: string[],
): Promise<Map<string, YouTubeVideoDetails>> {
	const details = new Map<string, YouTubeVideoDetails>();

	for (let i = 0; i < videoIds.length; i += VIDEO_BATCH_SIZE) {
		const batch = videoIds.slice(i, i + VIDEO_BATCH_SIZE);
		// Every part beyond the first is free — quota is per call, not per part — so this asks for
		// everything a video note records in the one request it was going to make anyway.
		const items = await listResource<ApiVideoItem>(
			apiKey,
			'videos',
			['snippet', 'contentDetails', 'status', 'liveStreamingDetails'],
			{ id: batch.join(',') },
		);

		for (const item of items) {
			if (!item.id) continue;
			const { snippet, contentDetails, status, liveStreamingDetails } = item;
			details.set(item.id, {
				durationSeconds: parseIsoDuration(contentDetails?.duration),
				keywords: snippet?.tags && snippet.tags.length > 0 ? snippet.tags : undefined,
				categoryId: snippet?.categoryId,
				description: snippet?.description || undefined,
				// The API sends this one as the string "true"/"false", unlike the real booleans in status.
				hasCaptions: contentDetails?.caption === undefined ? undefined : contentDetails.caption === 'true',
				// Recorded only when it's noteworthy: "rectangular" on every ordinary video would be a
				// frontmatter key that never varies.
				projection: contentDetails?.projection === 'rectangular' ? undefined : contentDetails?.projection,
				license: status?.license,
				privacyStatus: status?.privacyStatus,
				madeForKids: status?.madeForKids,
				liveStartedAt: parsePubDate(liveStreamingDetails?.actualStartTime),
				liveEndedAt: parsePubDate(liveStreamingDetails?.actualEndTime),
			});
		}
	}

	return details;
}

/**
 * Maps YouTube's numeric video category IDs to their names ("28" → "Science & Technology"), so notes
 * can record something a human reads instead of an opaque number.
 *
 * Pinned to the US region rather than the channel's own country: the ID set is effectively global,
 * but the *names* are localized per region, and letting them vary by feed would put "Wissenschaft &
 * Technik" and "Science & Technology" in the same Bases column.
 */
export async function fetchVideoCategories(apiKey: string): Promise<Map<string, string>> {
	const items = await listResource<{ id?: string; snippet?: { title?: string } }>(
		apiKey,
		'videoCategories',
		['snippet'],
		{ regionCode: 'US' },
	);

	const categories = new Map<string, string>();
	for (const item of items) {
		if (item.id && item.snippet?.title) categories.set(item.id, item.snippet.title);
	}
	return categories;
}

/**
 * Lists the playlists a channel publishes. Only the channel's own — the API has **no reverse
 * lookup** from a video to the playlists containing it, so third-party playlists a video appears in
 * are simply not discoverable at any price.
 *
 * Two callers, one call: syncPlaylists mirrors these as notes, and the collaborator pass reads the
 * podcast-marked ones for videos the channel published but did not upload. The pass runs first and
 * hands its answer on, so a refresh makes this call once.
 */
export async function fetchChannelPlaylists(apiKey: string, channelId: string): Promise<YouTubePlaylist[]> {
	// `status` rides along on a call already being made — quota is charged per call, not per part.
	const { items } = await listAllPages<ApiPlaylistItem>(
		apiKey,
		'playlists',
		['snippet', 'contentDetails', 'status'],
		{ channelId },
	);

	const playlists: YouTubePlaylist[] = [];
	for (const item of items) {
		const playlist = toPlaylist(item);
		if (playlist) playlists.push(playlist);
	}
	return playlists;
}

/**
 * The same playlists by id, for the review's collector — a playlist's description is tracked for
 * drift like a video's, and a playlist id sent to `videos.list` comes back as nothing. `playlists.list`
 * takes up to 50 ids per call, so a channel's pending playlists cost ceil(N/50) units, exactly as its
 * videos do. Ids YouTube doesn't return (a deleted playlist) are absent from the map, which the
 * collector settles as gone.
 */
export async function fetchYouTubePlaylistDetails(
	apiKey: string,
	playlistIds: string[],
): Promise<Map<string, YouTubePlaylist>> {
	const playlists = new Map<string, YouTubePlaylist>();

	for (let i = 0; i < playlistIds.length; i += VIDEO_BATCH_SIZE) {
		const batch = playlistIds.slice(i, i + VIDEO_BATCH_SIZE);
		const items = await listResource<ApiPlaylistItem>(
			apiKey,
			'playlists',
			['snippet', 'contentDetails', 'status'],
			{ id: batch.join(',') },
		);
		for (const item of items) {
			const playlist = toPlaylist(item);
			if (playlist) playlists.set(playlist.playlistId, playlist);
		}
	}

	return playlists;
}

/** One API row as the playlist Downlink records, or nothing for a row missing its id or title. */
function toPlaylist(item: ApiPlaylistItem): YouTubePlaylist | undefined {
	if (!item.id || !item.snippet?.title) return undefined;
	return {
		playlistId: item.id,
		title: item.snippet.title,
		description: item.snippet.description,
		publishedAt: parsePubDate(item.snippet.publishedAt),
		// A cover the Preview panel crops to 16:9, so it has to come from a 16:9 size — see
		// WIDE_THUMBNAIL_PREFERENCE. The note's `image-url` is rewritten on every playlist sync, so
		// a note still holding a 4:3 pick takes this one on its next refresh.
		imageUrl: pickThumbnail(item.snippet.thumbnails, WIDE_THUMBNAIL_PREFERENCE),
		itemCount: item.contentDetails?.itemCount,
		isPodcast: parsePodcastStatus(item.status?.podcastStatus),
	};
}

/**
 * "enabled" is the only value that means the creator marked the playlist as a podcast; "disabled"
 * and "unspecified" both mean they didn't.
 *
 * An absent status stays undefined rather than becoming false — that's the case where YouTube told
 * us nothing (an older response, a part the key wasn't allowed), and recording it as "not a podcast"
 * would be inventing an answer. Unknown values are treated the same way, so a state YouTube adds
 * later reads as "don't know" instead of silently as "no".
 */
function parsePodcastStatus(podcastStatus: string | undefined): boolean | undefined {
	if (podcastStatus === 'enabled') return true;
	if (podcastStatus === 'disabled' || podcastStatus === 'unspecified') return false;
	return undefined;
}

/** What a walk of a channel's uploads playlist found, and whether it got to the end of it. */
export interface YouTubeUploadsWalk {
	/** One per accessible entry, in playlist order — which for an uploads playlist is newest first. */
	videos: YouTubeVideo[];
	end: PageWalkEnd;
}

/**
 * Walks a channel's uploads playlist ("UU…"), returning a YouTubeVideo per accessible entry.
 *
 * This is the only way to reach a channel's back catalogue. The Atom feed carries a fixed window of
 * ~15 entries, so everything older is unreachable through it at any price — see
 * src/feeds/youtube-library.ts for the once-per-feed gate this sits behind.
 *
 * **Cost: 1 unit per page of 50 — ceil(N/50) for a channel of N uploads.** Forty units for a
 * 2,000-video channel, once, against a default daily grant of 10,000. Parts are free, so snippet,
 * contentDetails and status all ride on the call each page was going to make anyway.
 *
 * **The uploads playlist, never the channel's own playlists**, and that isn't a preference: a
 * channel's playlists can hold other creators' videos, where the uploads playlist holds nothing but
 * its own. `fetchChannelPlaylists` answers a different question and must not be used to build *this*
 * — the library. A playlist the channel has marked as a podcast is a separate and much narrower
 * source, read by fetchPlaylistVideos below for the videos this walk structurally cannot see.
 *
 * **Nothing here throws.** A failed page ends the walk with what it has and an `end` of 'error',
 * which is what the caller reads to decide the library still hasn't been read. Swallowing it hides
 * nothing — listPage has already reported the failure to the health tile — and it means a quota
 * ceiling reached part-way through leaves the notes it did create rather than losing the pass.
 *
 * `isShort` and `videoUrl` are both left unset here, and for the same reason: a playlist row carries
 * no `/shorts/` URL to read the marking off, and no video URL at all. `withShorts` in
 * youtube-library.ts settles both together, because the URL's form depends on the marking — see
 * fetchShortVideoIds and youtubeVideoUrl.
 */
export async function fetchUploadsPlaylistVideos(
	apiKey: string,
	uploadsPlaylistId: string,
	options: { onProgress?: (found: number) => void; maxPages?: number } = {},
): Promise<YouTubeUploadsWalk> {
	const { items, end } = await listAllPages<ApiPlaylistRow>(
		apiKey,
		'playlistItems',
		['snippet', 'contentDetails', 'status'],
		{ playlistId: uploadsPlaylistId },
		{ tolerateFailure: true, maxPages: options.maxPages, onPage: (_page, total) => options.onProgress?.(total) },
	);

	const videos: YouTubeVideo[] = [];
	for (const item of items) {
		const video = playlistItemVideo(item);
		if (video) videos.push(video);
	}

	return { videos, end };
}

/**
 * The video ids in a channel's shorts playlist, for **marking** videos the uploads walk has already
 * collected — never as a catalogue of its own.
 *
 * The Data API publishes no shorts field on any resource or part, so there is nothing to ask. What
 * exists is a set of per-channel playlists YouTube derives from the channel id — "UUSH…" for shorts,
 * "UULF…" for long-form — and `relatedPlaylists` returns none of them, so this id is **derived**,
 * against the rule that says ask rather than guess.
 *
 * Two things earn the exception, and both have to stay true:
 *
 * 1. **It can only ever add a marking.** The catalogue comes from "UU…", which is asked for. Walking
 *    the sub-playlists *instead* could lose videos outright — "UULF" + "UUSH" is not verified to
 *    equal "UU", and there is a "UULV" for live streams besides — so this is additive and nothing
 *    else.
 * 2. **It degrades to an absent answer, never a wrong one.** `undefined` means nothing was learned and
 *    no `is-short` key is written; an **empty set** is the stronger claim that this channel has no
 *    shorts, and is only returned once the derivation has been shown to still work. That's the
 *    `is-podcast` rule one level down: "not a short" and "YouTube didn't say" are different facts, and
 *    a value that quietly reads as "no" is worse than a missing one.
 *
 * Cost: 1 unit per page of 50 shorts — a handful for most channels, and for a channel with none, one
 * unit for the 404 plus one for the check that the 404 meant what it looked like.
 *
 * `maxPages` is fetchRecentUploads' — one page is enough to mark the newest 50 uploads, see there.
 */
export async function fetchShortVideoIds(
	apiKey: string,
	channelId: string,
	options: { maxPages?: number } = {},
): Promise<Set<string> | undefined> {
	// "UCxxxx" -> "UUSHxxxx". A channel id that isn't in that form can't produce one.
	if (!channelId.startsWith('UC')) return undefined;
	const suffix = channelId.slice(2);

	const { items, end } = await listAllPages<ApiPlaylistEntry>(
		apiKey,
		'playlistItems',
		['contentDetails'],
		{ playlistId: `UUSH${suffix}` },
		{ tolerateFailure: true, maxPages: options.maxPages },
	);

	if (end === 'end' || end === 'limit') {
		const ids = new Set<string>();
		for (const item of items) {
			if (item.contentDetails?.videoId) ids.add(item.contentDetails.videoId);
		}
		return ids;
	}

	// A page that failed for any other reason — no network, an exhausted quota, a rejected key — has
	// told us nothing at all, and there is nothing a second request could add. Spending a unit to be
	// refused twice is worse than admitting the lookup didn't happen.
	if (end === 'error') return undefined;

	// The shorts playlist doesn't exist, and that has two very different meanings: this channel has
	// posted no shorts, so YouTube never made the playlist (the same way there is no "UULV…" for a
	// channel that has never gone live), or the derivation has stopped working. Answering "no shorts"
	// for the second would write a wrong value onto every video in the channel.
	//
	// One page of the long-form playlist tells them apart for a single unit: if "UULF…" resolves then
	// the scheme still works for this channel, so the shorts playlist's absence is a real absence and
	// an empty set is the true answer. If it doesn't, nothing here knows anything, and undefined leaves
	// every video without an `is-short` key rather than with a made-up one.
	return (await playlistResolves(apiKey, `UULF${suffix}`)) ? new Set() : undefined;
}

/** Whether a playlist id resolves at all, for one unit — a single page, of a single item, discarded.
 *  Used only to tell a genuinely empty derived playlist from a derivation that has stopped working. */
async function playlistResolves(apiKey: string, playlistId: string): Promise<boolean> {
	try {
		await listPage<ApiPlaylistEntry>(apiKey, 'playlistItems', ['contentDetails'], {
			playlistId,
			maxResults: '1',
		});
		return true;
	} catch {
		// Already reported to the health tile by listPage; here it's only an answer to "does this exist".
		return false;
	}
}

/** The video IDs in a playlist, in playlist order. Paginated at 50 per call, 1 unit each. */
export async function fetchPlaylistVideoIds(apiKey: string, playlistId: string): Promise<string[]> {
	const { items } = await listAllPages<ApiPlaylistEntry>(apiKey, 'playlistItems', ['contentDetails'], {
		playlistId,
	});

	return items
		.map((item) => item.contentDetails?.videoId)
		.filter((videoId): videoId is string => typeof videoId === 'string');
}

/**
 * One playlistItems row as a YouTubeVideo, or undefined for a row naming no usable video.
 *
 * Shared by every full-row read of a playlist, so the uploads walk and the collaborator pass cannot
 * drift about what a row means. It deliberately sets **no** owner fields: in an uploads playlist the
 * uploader is the channel itself, so a row that carried `ownerChannelTitle` would put an
 * `uploaded-by` on every video in the vault. fetchPlaylistVideos attaches them where they mean
 * something.
 */
function playlistItemVideo(item: ApiPlaylistRow): YouTubeVideo | undefined {
	const videoId = item.contentDetails?.videoId;
	const title = item.snippet?.title;
	const publishedAt = parsePubDate(item.contentDetails?.videoPublishedAt);
	// An upload taken private, or deleted, is still listed as a placeholder. Both tests are
	// structural because the placeholder's *title* is localized — matching "Private video" would
	// ingest every one of them for a non-English user and none for an English one.
	if (!videoId || !title || !publishedAt) return undefined;
	if (item.status?.privacyStatus === 'private') return undefined;

	return {
		videoId,
		title,
		// Deliberately the 4:3 `high`, not the 16:9 pick a playlist cover takes: the Atom feed hands
		// every video in its window `hqdefault.jpg`, and a walked video's `thumbnail-url` should be the
		// size the feed would have written, or one field means two things across one channel.
		// Nothing crops a video's thumbnail — Preview shows the embed instead.
		thumbnailUrl: pickThumbnail(item.snippet?.thumbnails),
		publishedAt,
	};
}

/**
 * Every video in a playlist as a full row, each carrying the channel that uploaded it.
 *
 * `fetchPlaylistVideoIds` above answers "what is in this playlist"; this answers "what is in it, and
 * who published each one" — which is the only way to reach a video a *collaborating* channel
 * uploaded, since such a video appears in no uploads playlist and no Atom feed of the channel it was
 * published under. See src/feeds/youtube-collaborator-videos.ts.
 *
 * **Same endpoint, same pages, same cost.** Quota is charged per call rather than per part, so asking
 * for snippet and status alongside contentDetails is free.
 *
 * **Throws on a failed page rather than returning what it has**, `tolerateFailure` being off — the
 * rule every membership enumeration keeps, because a half-read playlist that looked whole would
 * strip the `playlists` key off every video below the lost page. `end` is returned for the same
 * reason: only 'end' means this is the whole list, and a caller recording membership must check it.
 */
export async function fetchPlaylistVideos(
	apiKey: string,
	playlistId: string,
): Promise<{ videos: YouTubeVideo[]; end: PageWalkEnd }> {
	const { items, end } = await listAllPages<ApiPlaylistRow>(
		apiKey,
		'playlistItems',
		['snippet', 'contentDetails', 'status'],
		{ playlistId },
	);

	const videos: YouTubeVideo[] = [];
	for (const item of items) {
		const video = playlistItemVideo(item);
		if (!video) continue;

		const ownerChannelId = item.snippet?.videoOwnerChannelId;
		videos.push(
			ownerChannelId ? { ...video, ownerChannelId, ownerChannelTitle: item.snippet?.videoOwnerChannelTitle } : video,
		);
	}

	return { videos, end };
}

/** What Downlink reads out of a channel search. Everything but `channelId` is for the user's eyes —
 *  the ID is what becomes a feed URL, and nothing here is ever written into a note. */
export interface YouTubeChannelResult {
	channelId: string;
	title: string;
	/** "@handle", or '' when the enrichment call below didn't answer for this channel. */
	handle: string;
	avatarUrl?: string;
	subscriberCount?: number;
	videoCount?: number;
	/** Plain text, as the Data API publishes it — there is no markup here to render or flatten. */
	description?: string;
	/** Views across the whole channel, not any one video. */
	viewCount?: number;
	/** When the channel was created, as the API's own ISO timestamp. */
	createdAt?: string;
	/** ISO 3166-1 alpha-2. The **channel's** own country, unlike Apple's storefront field. */
	country?: string;
	/** Fetchable banner URL — already sized, so it can go straight into an `<img src>`. */
	bannerUrl?: string;
}

/**
 * Searches YouTube for channels by name — how a user finds a channel to add, rather than by knowing
 * its UC... ID or having its URL to hand.
 *
 * Two calls, 101 units. `search.list` is the expensive one (SEARCH_UNITS) and answers the actual
 * question; `channels.list` then costs a single unit for everything `search.list` doesn't return and
 * which is what tells two channels with nearly the same name apart: the handle, the counts, the
 * description, the banner. All of them are free on that one call, because quota is charged per call
 * rather than per part — which is the only reason asking for all of them isn't a decision. That second call is allowed to fail without taking the search with it: the
 * rows are still addable without it, and listPage has already reported the failure to the health
 * tile either way.
 *
 * Nothing YouTube says here goes any further than the picker. Once a channel is chosen, addFeed
 * fetches its Atom feed and its channel metadata exactly as it does for a pasted channel ID.
 */
export async function searchYouTubeChannels(apiKey: string, term: string): Promise<YouTubeChannelResult[]> {
	const query = term.trim();
	if (!query) return [];

	const items = await listResource<ApiSearchItem>(
		apiKey,
		'search',
		['snippet'],
		{ type: 'channel', q: query, maxResults: String(SEARCH_RESULT_LIMIT) },
		SEARCH_UNITS,
	);

	const results: YouTubeChannelResult[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		const channelId = item.id?.channelId;
		const title = item.snippet?.title?.trim();
		// A row exists to be addable, so one with no channel ID is a dead end the user can't see
		// coming. Duplicates would read as two different channels with the same name.
		if (!channelId || !title || seen.has(channelId)) continue;
		seen.add(channelId);
		results.push({ channelId, title, handle: '', avatarUrl: pickThumbnail(item.snippet?.thumbnails) });
	}

	if (results.length === 0) return results;

	try {
		// brandingSettings rides along free: quota is charged per call, not per part, so this is the
		// same single unit the handle and the counts already cost.
		const details = await listChannels(apiKey, ['snippet', 'statistics', 'brandingSettings'], {
			id: results.map((result) => result.channelId).join(','),
		});
		const byId = new Map(details.map((item) => [item.id, item] as const));
		for (const result of results) {
			const { snippet, statistics, brandingSettings } = byId.get(result.channelId) ?? {};
			result.handle = snippet?.customUrl ?? '';
			result.description = snippet?.description?.trim() || undefined;
			result.createdAt = snippet?.publishedAt;
			result.country = snippet?.country;
			result.viewCount = parseCount(statistics?.viewCount);
			// Never the raw brandingSettings value: it arrives with no size suffix and is not usable
			// as an <img src> until one is appended.
			result.bannerUrl = sizeBannerUrl(brandingSettings?.image?.bannerExternalUrl);
			// A channel hiding its count still reports "0", so the flag has to suppress the number
			// rather than let a wrong zero onto the row — same rule as the channel note's.
			result.subscriberCount =
				statistics?.hiddenSubscriberCount === true ? undefined : parseCount(statistics?.subscriberCount);
			result.videoCount = parseCount(statistics?.videoCount);
		}
	} catch {
		// The search succeeded; a row without a handle and a count is worse than one with them and
		// far better than no results at all.
	}

	return results;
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

function listChannels(
	auth: YouTubeAuth | string,
	parts: string[],
	selector: Record<string, string>,
): Promise<ApiChannelItem[]> {
	return listResource<ApiChannelItem>(auth, 'channels', parts, selector);
}

/**
 * The channel the connected account manages — what a feed's own channel id is checked against before
 * any caption is asked for. One unit, charged to the account's project like every bearer call.
 */
export async function fetchMyYouTubeChannel(auth: {
	bearer: string;
}): Promise<{ channelId: string; title: string; handle?: string } | undefined> {
	const [item] = await listChannels(auth, ['snippet'], { mine: 'true' });
	if (!item?.id) return undefined;
	return { channelId: item.id, title: item.snippet?.title ?? item.id, handle: item.snippet?.customUrl };
}

/** One caption track as YouTube lists it. The API's own strings are kept for `trackKind` and `status`
 *  rather than narrowed to unions, so a value YouTube adds later isn't misread as one of the known ones. */
export interface YouTubeCaptionTrack {
	id: string;
	videoId: string;
	/** BCP-47, as the track declares it. */
	language: string;
	name: string;
	/** "standard" (creator-provided), "ASR" (auto-generated) or "forced". */
	trackKind: string;
	audioTrackType?: string;
	isCC: boolean;
	isDraft: boolean;
	isAutoSynced: boolean;
	/** "serving", "syncing" or "failed"; absent when the API didn't say. */
	status?: string;
	lastUpdated?: string;
}

/**
 * What captions.list answered. `forbidden` is an answer, not an outage: the connected account can't
 * read this video's tracks, which is what YouTube says about a video the account doesn't manage.
 */
export type CaptionListing =
	| { status: 'listed'; tracks: YouTubeCaptionTrack[] }
	| { status: 'forbidden' }
	| { status: 'notFound' };

/**
 * The caption tracks a video has — CAPTIONS_LIST_UNITS, bearer only.
 *
 * A 403 `forbidden` and a 404 are returned rather than thrown and never reach the health tile, for the
 * reason a missing derived playlist doesn't: they are facts about the video, not about the API. A
 * quota, network or auth failure still throws, as every other call's does.
 */
export async function listCaptionTracks(auth: { bearer: string }, videoId: string): Promise<CaptionListing> {
	const answer = await apiRequest(auth, {
		path: 'captions',
		params: { part: 'snippet', videoId },
		units: CAPTIONS_LIST_UNITS,
		tolerate: (failure) => failure.reason === 'forbidden' || failure.kind === 'notFound' || failure.status === 404,
	});
	if (!answer.ok) {
		return answer.failure.kind === 'notFound' || answer.failure.status === 404
			? { status: 'notFound' }
			: { status: 'forbidden' };
	}

	const items = answer.body?.items;
	const tracks: YouTubeCaptionTrack[] = [];
	for (const item of (Array.isArray(items) ? items : []) as ApiCaptionItem[]) {
		const { snippet } = item;
		if (!item.id || !snippet?.videoId) continue;
		tracks.push({
			id: item.id,
			videoId: snippet.videoId,
			language: snippet.language ?? '',
			name: snippet.name ?? '',
			trackKind: snippet.trackKind ?? 'standard',
			audioTrackType: snippet.audioTrackType,
			isCC: snippet.isCC === true,
			isDraft: snippet.isDraft === true,
			isAutoSynced: snippet.isAutoSynced === true,
			status: snippet.status,
			lastUpdated: snippet.lastUpdated,
		});
	}
	return { status: 'listed', tracks };
}

/**
 * What captions.download answered. Three refusals are answers rather than outages: a track the account
 * may not download (YouTube refuses auto-generated tracks for some channels — see caption-sync.ts), a
 * track that no longer exists, and a track YouTube couldn't render in the format asked for.
 */
export type CaptionDownload =
	| { status: 'downloaded'; text: string }
	| { status: 'forbidden' }
	| { status: 'notFound' }
	| { status: 'couldNotConvert' };

/**
 * One caption track's contents — CAPTIONS_DOWNLOAD_UNITS, bearer only.
 *
 * Not a list call: the body is the caption file itself (`application/octet-stream`, which for the two
 * text formats asked for here is plain UTF-8), so this reads `text` rather than `items`. The same
 * tolerated refusals as listCaptionTracks, plus `couldNotConvert`, which the caller answers by asking
 * for the other format once.
 */
export async function downloadCaptionTrack(
	auth: { bearer: string },
	trackId: string,
	format: 'vtt' | 'srt',
): Promise<CaptionDownload> {
	const answer = await apiRequest(auth, {
		path: `captions/${encodeURIComponent(trackId)}`,
		params: { tfmt: format },
		units: CAPTIONS_DOWNLOAD_UNITS,
		tolerate: (failure) =>
			failure.reason === 'forbidden' ||
			failure.reason === 'couldNotConvert' ||
			failure.kind === 'notFound' ||
			failure.status === 404,
	});
	if (answer.ok) return { status: 'downloaded', text: answer.text };

	const { reason, kind, status } = answer.failure;
	if (reason === 'couldNotConvert') return { status: 'couldNotConvert' };
	if (kind === 'notFound' || status === 404) return { status: 'notFound' };
	return { status: 'forbidden' };
}

/**
 * Why a paginated walk stopped.
 *
 * A union rather than a boolean because the answers are acted on differently and none of them may be
 * assumed: `end` is the whole list, `limit` is PAGE_LIMIT reached (so the tail is missing but asking
 * again would only cut off in the same place), `missing` is the playlist not existing at all, and
 * `error` is a page that failed — the one state where the caller has not seen the list and must come
 * back for it. The same reasoning `PodcastChapterSource` follows: every reader has to narrow it.
 *
 * **`missing` is a complete answer and `error` is not, which is the whole point of separating them.**
 * YouTube does not create a playlist that would be empty: a channel with no uploads has no `UU…`, and
 * one that has never posted a Short has no `UUSH…`. Collapsing that into `error` makes an empty
 * channel permanently unfinished — it can never record its walk, so it re-asks on every refresh,
 * forever, and each of those requests is one Google bills for.
 */
export type PageWalkEnd = 'end' | 'limit' | 'missing' | 'error';

/**
 * Walks every page of a paginated list endpoint. Pages are capped at 50 items, and PAGE_LIMIT stops
 * a runaway loop from spending the whole daily quota if a nextPageToken ever fails to terminate —
 * 200 pages is 10,000 playlist entries, far past anything a real channel publishes.
 *
 * `tolerateFailure` decides whether a failed page throws or ends the walk with what it has. It is
 * **off** by default, and every caller enumerating a playlist's membership leaves it off: a
 * half-enumerated playlist would silently under-report a note's `videos` list, where a throw leaves
 * the list that's already there standing. It is on only where a partial answer is additive.
 */
async function listAllPages<T>(
	auth: YouTubeAuth | string,
	resource: string,
	parts: string[],
	selector: Record<string, string>,
	options: { onPage?: (items: T[], total: number) => void; tolerateFailure?: boolean; maxPages?: number } = {},
): Promise<{ items: T[]; end: PageWalkEnd }> {
	const all: T[] = [];
	let pageToken: string | undefined;

	// Fewer pages than the runaway guard allows, for a caller that wants the newest page rather than the
	// list (fetchRecentUploads); stopping on it ends in 'limit', the answer the guard itself gives.
	const pageLimit = Math.min(PAGE_LIMIT, options.maxPages ?? PAGE_LIMIT);
	for (let page = 0; page < pageLimit; page++) {
		const params = { ...selector, maxResults: String(VIDEO_BATCH_SIZE), ...(pageToken ? { pageToken } : {}) };

		let items: T[];
		let nextPageToken: string | undefined;
		try {
			({ items, nextPageToken } = await listPage<T>(auth, resource, parts, params));
		} catch (error) {
			if (!options.tolerateFailure) throw error;
			// A playlist that doesn't exist is an answer rather than a failure, and only on the first
			// page: a walk that has already read pages and then loses one mid-way has genuinely failed,
			// whatever the status says. listPage has already reported everything else to the health
			// tile, so nothing is being swallowed here — only downgraded from an exception to an answer.
			const missing = page === 0 && error instanceof YouTubeApiError && error.kind === 'notFound';
			return { items: all, end: missing ? 'missing' : 'error' };
		}

		all.push(...items);
		options.onPage?.(items, all.length);
		if (!nextPageToken) return { items: all, end: 'end' };
		pageToken = nextPageToken;
	}

	return { items: all, end: 'limit' };
}

async function listResource<T>(
	auth: YouTubeAuth | string,
	resource: string,
	parts: string[],
	selector: Record<string, string>,
	units?: number,
): Promise<T[]> {
	return (await listPage<T>(auth, resource, parts, selector, units)).items;
}

/**
 * `units` is what this call costs the daily quota, and it defaults to 1 because that's what every
 * ingestion endpoint charges whatever parts are asked for. `search.list` differs at 100 (SEARCH_UNITS),
 * and the two captions endpoints at 50 and 200 — those go through apiRequest directly, since one of
 * them isn't a list at all. Passing the cost in rather than deriving it from `resource` keeps
 * apiRequest the one place that reports, which is what keeps the tally exact, and keeps a new
 * endpoint's price something its caller has to state out loud.
 */
async function listPage<T>(
	auth: YouTubeAuth | string,
	resource: string,
	parts: string[],
	selector: Record<string, string>,
	units = 1,
): Promise<{ items: T[]; nextPageToken?: string }> {
	const answer = await apiRequest(toAuth(auth), {
		path: resource,
		params: { part: parts.join(','), ...selector },
		units,
	});
	// apiRequest hands back a failure only where the request tolerated one, and a list never does.
	if (!answer.ok) throw new YouTubeApiError(answer.failure.message, answer.failure.kind);

	const items = answer.body?.items;
	const nextPageToken = answer.body?.nextPageToken;
	return {
		items: Array.isArray(items) ? (items as T[]) : [],
		nextPageToken: typeof nextPageToken === 'string' ? nextPageToken : undefined,
	};
}

/** A bare string is the API key — the form every ingestion caller has always passed. */
function toAuth(auth: YouTubeAuth | string): YouTubeAuth {
	return typeof auth === 'string' ? { key: auth } : auth;
}

interface ApiRequest {
	/** Under API_BASE: a resource ("captions") or a resource and an id ("captions/<id>"). */
	path: string;
	params: Record<string, string>;
	/** What the call costs, stated by every caller. */
	units: number;
	/**
	 * Failures that are answers rather than outages — returned instead of thrown, and never reported to
	 * the health tile. Keyed on the classified failure (its `reason`, its kind) and never on a bare
	 * status. Quota, network and auth failures are never tolerable whatever this says: each of those is
	 * a fact about the service or the connection, not about the thing asked for.
	 */
	tolerate?: (failure: YouTubeApiFailure) => boolean;
}

type ApiAnswer =
	| { ok: true; status: number; text: string; body: Record<string, unknown> | undefined }
	| { ok: false; failure: YouTubeApiFailure };

const NEVER_TOLERATED: ReadonlySet<YouTubeApiErrorKind> = new Set(['quota', 'network', 'auth']);

/**
 * The one function every YouTube request goes through: it attaches the credential, reports what the
 * call cost, and classifies what went wrong. Everything above it is a reading of the answer.
 */
async function apiRequest(auth: YouTubeAuth, request: ApiRequest): Promise<ApiAnswer> {
	const params = new URLSearchParams(request.params);
	// The key rides in the URL as it always has; the bearer never does — a header is not in any
	// request log, and it is not the URL an error message might quote.
	if ('key' in auth) params.set('key', auth.key);
	const headers: Record<string, string> = { 'User-Agent': downlinkUserAgent() };
	if ('bearer' in auth) headers.Authorization = `Bearer ${auth.bearer}`;

	let response;
	try {
		// throw: false so a 4xx comes back as a response to inspect — Google puts the actionable
		// reason (bad key, quota exhausted, API not enabled) in the error body, which requestUrl's
		// default throwing behavior discards.
		response = await requestUrl({
			url: `${API_BASE}/${request.path}?${params.toString()}`,
			throw: false,
			headers,
		});
	} catch (error) {
		// Obsidian's own wording for a failed request, which is the one string here Downlink didn't
		// write. There is no reason to think it ever quotes the URL — but the URL carries the key, this
		// message is persisted to data.json by the reporter, and one line of code is a stronger
		// guarantee than "no reason to think so".
		const message = `Couldn't reach the YouTube Data API: ${withoutKey(
			error instanceof Error ? error.message : String(error),
			auth,
		)}`;
		reporter?.error('network', message);
		throw new YouTubeApiError(message, 'network');
	}

	const body = parseJson(response.text);

	if (response.status < 200 || response.status >= 300) {
		const failure = describeApiError(response.status, body, auth);
		if (request.tolerate?.(failure) && !NEVER_TOLERATED.has(failure.kind)) return { ok: false, failure };
		// A notFound is deliberately not reported: it says the resource asked for doesn't exist, which
		// is a fact about that resource and not about the API. Reporting it would light the tile up
		// with "Failing" every time a channel turns out to have no Shorts — and, because a success
		// clears the record, it would flicker rather than persist, which is worse than either state.
		if (failure.kind !== 'notFound') reporter?.error(failure.kind, failure.message);
		throw new YouTubeApiError(failure.message, failure.kind);
	}

	reporter?.call(request.units);
	return { ok: true, status: response.status, text: response.text, body };
}

/**
 * Turns Google's error envelope into a message that says what the user should actually do, plus the
 * classification behind it.
 *
 * Both come from one place so the thrown error and the health record the dashboard's tile reads can
 * never disagree about what went wrong — the alternative is the tile string-matching prose, which
 * would break the first time one of these sentences is reworded.
 */
function describeApiError(
	status: number,
	body: Record<string, unknown> | undefined,
	auth: YouTubeAuth,
): YouTubeApiFailure {
	const error = body?.error as { message?: string; errors?: { reason?: string }[] } | undefined;
	const reason = error?.errors?.[0]?.reason;
	const detail = error?.message ?? `HTTP ${status}`;
	const bearer = 'bearer' in auth;
	const failure = (kind: YouTubeApiErrorKind, message: string): YouTubeApiFailure => ({
		status,
		kind,
		reason,
		message,
	});

	// The connection, not the thing asked for: an expired or revoked token (401), or one that was never
	// granted the scope. Tested before the reason switch because a 401 can arrive with no reason at all.
	if (status === 401 || reason === 'authError' || reason === 'unauthorized' || reason === 'insufficientPermissions') {
		return failure(
			'auth',
			`YouTube no longer accepts Downlink's connection to your account (${detail}). Reconnect it in ` +
				`Settings → Downlink → YouTube.`,
		);
	}

	switch (reason) {
		case 'quotaExceeded':
		case 'rateLimitExceeded':
			return failure(
				'quota',
				`YouTube API quota exhausted for today (${detail}). Feeds will pick up again after the quota resets.`,
			);
		case 'keyInvalid':
		case 'badRequest':
			// Under a bearer there is no key to check, and "check the key" about a token would send the
			// user to the wrong setting.
			return bearer
				? failure('unknown', `YouTube API request failed: ${detail}`)
				: failure('key', `YouTube rejected the API key (${detail}). Check the key in Settings → Downlink → YouTube.`);
		case 'accessNotConfigured':
		case 'forbidden':
			return bearer
				? failure(
						'access',
						`YouTube refused this request for the connected account (${detail}). Captions can only be ` +
							`read for videos that account manages.`,
					)
				: failure(
						'access',
						`YouTube refused the request (${detail}). Make sure the YouTube Data API v3 is enabled ` +
							`for this key's Google Cloud project and that the key has no referrer/IP restrictions.`,
					);
		case 'playlistNotFound':
		case 'channelNotFound':
		case 'videoNotFound':
		case 'captionNotFound':
			// An answer, not a failure — the resource genuinely isn't there. Kept distinct because two
			// of Downlink's callers ask about playlists whose ids are *derived* ("UUSH…", "UULF…") or
			// implied ("UU…" for a channel with no uploads), where "there is no such playlist" is
			// exactly the fact being asked for. See YouTubeApiErrorKind and listAllPages' 'missing'.
			return failure('notFound', `YouTube has no such resource: ${detail}`);
		default:
			return failure('unknown', `YouTube API request failed: ${detail}`);
	}
}

/** `text` with the API key removed, should it be in there. split/join rather than a regex: a key can
 *  hold characters a pattern would read as syntax. */
function withoutKey(text: string, auth: YouTubeAuth): string {
	return 'key' in auth && auth.key ? text.split(auth.key).join('[redacted]') : text;
}

function parseJson(text: string): Record<string, unknown> | undefined {
	try {
		return JSON.parse(text) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

function pickThumbnail(
	thumbnails: Record<string, { url?: string } | undefined> | undefined,
	preference: readonly string[] = THUMBNAIL_PREFERENCE,
): string | undefined {
	if (!thumbnails) return undefined;
	for (const size of preference) {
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

/**
 * Converts an ISO 8601 duration ("PT4M13S", "PT1H2M3S") to seconds.
 *
 * Only the day/hour/minute/second components are handled — those are all YouTube emits for a video
 * length, and the year/month parts of the wider ISO grammar have no fixed duration to convert
 * anyway. Returns undefined for a zero-length result, which is what a live or upcoming broadcast
 * reports ("P0D"): a "00:00:00" length row would read as a failed parse rather than a stream that
 * hasn't finished.
 */
function parseIsoDuration(duration: string | undefined): number | undefined {
	if (!duration) return undefined;

	const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(duration);
	if (!match) return undefined;

	const [, days, hours, minutes, seconds] = match;
	const total =
		Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0);

	return total > 0 ? Math.round(total) : undefined;
}

/** Counts arrive as strings (they can exceed 2^53 in aggregate across the API surface). */
function parseCount(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const count = Number(value);
	return Number.isFinite(count) ? count : undefined;
}
