// Works out what a podcast episode can play — the audio and the video it publishes, as two
// independently selectable tracks — implementing the HLS-first video hierarchy: prefer HLS from
// <podcast:alternateEnclosure> when present, falling back to the standard mp4 <enclosure>.
// Pure function: no DOM, no network.

import { PodcastEpisode } from '../types';

export type PlaybackKind = 'audio' | 'video';

export interface SelectedSource {
	url: string;
	mimeType: string;
	kind: PlaybackKind;
	isHls: boolean;
	/**
	 * Set on the source built from the standard `<enclosure>`, and on nothing else — not an alternate,
	 * not a fallback. It's the file the episode's timed sections were made against: a host transcribes
	 * the enclosure and `<itunes:duration>` describes it, so when an alternate turns out to be a
	 * different edit, this is the side the transcript and chapters still follow (see
	 * MediaPlayer's onEditMismatch).
	 */
	fromEnclosure?: true;
	/**
	 * Set when `url` is a file in the vault — the downloaded enclosure, handed in through
	 * `localEnclosureUrl` — rather than the publisher's server. The Preview says so in its rows, and
	 * nothing is requested from the host unless the file turns out to be missing.
	 */
	local?: true;
	/**
	 * Where playback goes if this source turns out to be unplayable. Two sources carry one: the
	 * standard enclosure sitting behind an HLS alternate, and the publisher's URL sitting behind a
	 * downloaded file. Same kind as the source it backs, so a failed HLS video falls back to video
	 * rather than dropping the listener into the audio track without saying so.
	 */
	fallback?: { url: string; mimeType: string };
}

/**
 * The two things one episode can play. Both present is what earns the panel's audio/video toggle —
 * the reason a feed publishes an HLS alternate beside a standard enclosure at all.
 *
 * Either can be absent: an audio-only show has no video, and a video-only one has no separate audio.
 * Never both, for anything that reached here with a playable enclosure.
 */
export interface PlaybackTracks {
	audio?: SelectedSource;
	video?: SelectedSource;
}

export interface SelectPlaybackSourceOptions {
	/** When true, always choose the standard mp4 enclosure even if an HLS alternate exists. */
	preferStandardVideoOverHls: boolean;
	/**
	 * A playable URL for the enclosure as it sits in the vault (`Vault.getResourcePath`), when the
	 * episode's file has been downloaded — see src/feeds/media-downloads.ts. It takes the enclosure's
	 * slot outright, with the publisher's URL as its fallback: a file on disk is what the download was
	 * for, and the chapters and transcript are timed to this very file.
	 */
	localEnclosureUrl?: string;
}

const HLS_MIME_TYPES = ['application/vnd.apple.mpegurl', 'application/x-mpegurl'];

function isHlsMimeType(type: string): boolean {
	return HLS_MIME_TYPES.includes(type.toLowerCase());
}

function classifyKind(mimeType: string | undefined): PlaybackKind {
	return mimeType?.toLowerCase().startsWith('audio/') ? 'audio' : 'video';
}

/** Picks the first HLS alternate enclosure with at least one usable source URI. HLS is treated as
 *  video: the mime type says nothing either way, and a feed that goes to the trouble of publishing
 *  an adaptive stream beside its enclosure is publishing the picture. */
function findHlsSource(episode: PodcastEpisode): SelectedSource | undefined {
	for (const alt of episode.alternateEnclosures) {
		if (!isHlsMimeType(alt.type)) continue;
		const [url] = alt.sources;
		if (!url) continue;
		return { url, mimeType: alt.type, kind: 'video', isHls: true };
	}
	return undefined;
}

/**
 * The HLS stream an episode publishes, whichever video source the player would pick — what
 * src/feeds/hls-duration.ts measures. The same pick `selectPlaybackTracks` makes, so the length on the
 * note is the stream Preview plays whenever it plays one, and is still recorded when the
 * prefer-standard-video setting means it doesn't.
 */
export function hlsStreamUrl(episode: PodcastEpisode): string | undefined {
	return findHlsSource(episode)?.url;
}

function findStandardSource(episode: PodcastEpisode, localUrl: string | undefined): SelectedSource | undefined {
	if (!episode.enclosureUrl) return undefined;
	const mimeType = episode.enclosureType ?? 'video/mp4';
	const remote: SelectedSource = { url: episode.enclosureUrl, mimeType, kind: classifyKind(mimeType), isHls: false, fromEnclosure: true };
	// The downloaded file stands in for the enclosure, which is exactly what it is — the same bytes the
	// publisher served, on disk. The publisher's URL stays behind it for the day the file is gone.
	if (!localUrl) return remote;
	return { ...remote, url: localUrl, local: true, fallback: { url: remote.url, mimeType } };
}

/**
 * The first alternate enclosure whose own mime type declares it to be `kind` — how a feed publishes
 * the other half of a show that ships as both, e.g. an audio/mpeg alternate beside a video enclosure.
 *
 * Matched on the type's own prefix rather than through classifyKind, which answers "audio or not"
 * and so reads anything unrecognized as video. That default is right for the standard <enclosure>,
 * where a missing type is a malformed feed and video is the safer guess; it is wrong here, where the
 * alternates are a list to search and a wrong match would offer the reader a toggle to a subtitle
 * file. An untyped alternate is skipped for the same reason.
 */
function findAlternateSource(episode: PodcastEpisode, kind: PlaybackKind): SelectedSource | undefined {
	for (const alt of episode.alternateEnclosures) {
		if (!alt.type.toLowerCase().startsWith(`${kind}/`)) continue;
		const [url] = alt.sources;
		if (!url) continue;
		return { url, mimeType: alt.type, kind, isHls: false };
	}
	return undefined;
}

/**
 * Everything this episode can play, split by kind.
 *
 * The standard <enclosure> claims whichever slot its own mime type names — it's the canonical
 * source, the one every podcast client plays — and the alternates fill what it leaves. Video is
 * where the hierarchy applies: an HLS alternate wins unless `preferStandardVideoOverHls` inverts it,
 * with whichever lost becoming the other's fallback.
 */
export function selectPlaybackTracks(episode: PodcastEpisode, opts: SelectPlaybackSourceOptions): PlaybackTracks {
	const standard = findStandardSource(episode, opts.localEnclosureUrl);

	const audio = standard?.kind === 'audio' ? standard : findAlternateSource(episode, 'audio');

	const hls = findHlsSource(episode);
	const standardVideo = standard?.kind === 'video' ? standard : findAlternateSource(episode, 'video');
	// A downloaded video enclosure wins its slot whatever the HLS preference says: the stream is
	// what plays when there's no file, and the file is what the download was for.
	const [preferred, backup] =
		opts.preferStandardVideoOverHls || standardVideo?.local ? [standardVideo, hls] : [hls, standardVideo];

	// A fallback is attached only where the player has a route to one. HLS has it when hls.js gives
	// up; a downloaded file has it when the element reports the file unplayable — gone, most likely —
	// and findStandardSource has already attached the publisher's URL there. A plain remote mp4 that
	// fails to load fails inside the element with nothing to hand off to, so it carries none: that
	// would be a promise nothing can keep.
	const video =
		preferred?.isHls && backup
			? { ...preferred, fallback: { url: backup.url, mimeType: backup.mimeType } }
			: (preferred ?? backup);

	return { audio, video };
}

/**
 * Which track an episode opens on when the user hasn't said.
 *
 * **Video, whenever there is one.** A publisher who goes to the trouble of shipping an HLS alternate
 * beside their audio enclosure is shipping a show meant to be watched — the enclosure is audio
 * because that's what every podcast app in the world can play, not because it's the better of the
 * two. Preview isn't a podcast app and has no such constraint, so it opens on the richer one and the
 * toggle is there for anyone who'd rather listen.
 *
 * Not a per-episode reading of the `<enclosure>` type: that made an audio-first feed with video
 * alternates open on audio forever, which is the case this whole feature exists to serve.
 *
 * An audio-only episode has no video track, and resolveTrackKind corrects to what actually exists —
 * so this is a preference, not an assertion.
 */
export const DEFAULT_TRACK: PlaybackKind = 'video';

/**
 * The track an episode opens on when the viewer hasn't chosen one this session: a downloaded track
 * over a streamed one, else DEFAULT_TRACK. The file is what the download was for, and "Preview plays
 * from the file when it's there" has to hold for an audio enclosure sitting beside an HLS alternate —
 * the common shape — not only for a downloaded video. A choice the viewer made (`preferredTrack`)
 * still wins; this is only the default it replaces.
 */
export function defaultTrackFor(tracks: PlaybackTracks): PlaybackKind {
	if (tracks.audio?.local && !tracks.video?.local) return 'audio';
	return DEFAULT_TRACK;
}

/**
 * The track to actually load: `preferred` when this episode has it, the other one when it doesn't,
 * and undefined when there's nothing playable at all.
 *
 * The fallback to the other kind is what lets a remembered preference outlive the episodes that
 * can't honor it — choosing video on one episode shouldn't leave the next audio-only one silent, and
 * shouldn't forget the choice either.
 */
export function resolveTrackKind(tracks: PlaybackTracks, preferred: PlaybackKind): PlaybackKind | undefined {
	if (tracks[preferred]) return preferred;
	const other: PlaybackKind = preferred === 'audio' ? 'video' : 'audio';
	return tracks[other] ? other : undefined;
}

/**
 * The playable shape of an episode, read off its note's frontmatter.
 *
 * Preview and the video-link review both play an episode from its note rather than from a feed, and
 * both have to agree about which keys hold the sources — so the read lives beside the selector that
 * consumes it. Only what playback needs is filled in: the title, the enclosure, the cover, and the
 * index-aligned alternate-enclosure lists refresh-feed.ts flattens, read back here into structured
 * pairs. Chapters and transcripts are the caller's, since they come off the body.
 */
export function playbackEpisodeFromFrontmatter(fm: Record<string, unknown>, title: string): PodcastEpisode {
	return {
		title,
		guid: stringField(fm.guid) ?? '',
		enclosureUrl: stringField(fm['enclosure-url']),
		enclosureType: stringField(fm['enclosure-type']),
		imageUrl: stringField(fm['image-url']),
		// The published length, so the transport can read it before the media has loaded — the player
		// fetches nothing until a gesture, and a scrubber with no end isn't a scrubber. See
		// MediaPlayer.load.
		durationSeconds: numberField(fm['duration-seconds']),
		// The HLS video's own length, measured off its playlist at ingest — what the video track reads
		// before it has loaded, where `duration-seconds` describes the enclosure. See hls-duration.ts.
		videoDurationSeconds: numberField(fm['video-duration-seconds']),
		alternateEnclosures: parseAlternateEnclosures(fm),
		transcripts: [],
	};
}

function stringField(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberField(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Reads the index-aligned alternate-enclosure-type/-url lists back into structured pairs (mirrors
 *  the flattening refresh-feed.ts does when writing them). */
function parseAlternateEnclosures(fm: Record<string, unknown>): { type: string; sources: string[] }[] {
	const types = fm['alternate-enclosure-type'];
	const urls = fm['alternate-enclosure-url'];
	if (!Array.isArray(types) || !Array.isArray(urls)) return [];

	const result: { type: string; sources: string[] }[] = [];
	for (let i = 0; i < types.length; i++) {
		const type = types[i] as unknown;
		const url = urls[i] as unknown;
		if (typeof type === 'string' && typeof url === 'string' && type.length > 0 && url.length > 0) {
			result.push({ type, sources: [url] });
		}
	}
	return result;
}
