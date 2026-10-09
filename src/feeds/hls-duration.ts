// An episode's HLS video length, measured off its playlist at ingest — see SPEC.md → "What is written
// to the note" for the contract.
//
// The video can be a different edit from the enclosure (SPEC.md → "The video can be a different
// edit"): Podnews Weekly Review's HLS runs minutes longer than its MP3, and `<itunes:duration>`
// describes the MP3. The player learns the stream's length only once hls.js has read the playlist,
// which is after a press of play. But a VOD playlist is a text file listing every segment and how long
// it runs, so the length is two small requests away — the master playlist, then one of its variants —
// and no media at all. Written as `video-duration` / `video-duration-seconds` beside the enclosure's
// pair, it's a Bases column, and it lets Preview show the video's length and say it differs before
// anything is streamed.
//
// Three facts shape the module:
//
// **Once per episode, settled by a stamp.** `entry.videoDuration` records the URL that was asked and
// how it answered; a stream is never asked twice unless its URL moves or it couldn't be reached. The
// key on the note is not the gate, so a `video-duration` deleted by hand stays deleted — the rule
// downloads follow ("Candidacy is a stamp"). ROADMAP.md's objection to a media-host fetch at ingest
// was "one request per HLS episode on every refresh"; this is one per episode, ever.
//
// **A few per refresh, newest first.** New episodes sort first and are measured in the refresh that
// creates them; a back catalogue fills in HLS_DURATIONS_PER_REFRESH at a time, so a show of three
// hundred episodes is thirty refreshes of ~300 KB each rather than one burst at its host.
//
// **Only a playlist that says it's finished is summed.** Without `#EXT-X-ENDLIST` the playlist is live
// or still being written, and its segments so far are not the episode's length.
//
// The requests go through `fetchText`, not `requestUrl`: a master playlist names its variants by
// relative path, Buzzsprout's answers from a different host than the feed points at, and `requestUrl`
// doesn't say where it ended up. They carry Downlink's own User-Agent, like every request it makes.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry, DownlinkVideoDurationCheck } from '../types';
import { DownloadError, fetchText, hostOf } from '../utils/download-to-file';
import { writeDuration } from '../utils/duration';
import { hlsStreamUrl, playbackEpisodeFromFrontmatter } from '../utils/enclosure-selection';
import { downlinkUserAgent } from './user-agent';
import { noteFrontmatter } from './note-frontmatter';
import { stampModifiedTime } from './note-dates';

/** Episodes measured per refresh — two small text requests each. */
export const HLS_DURATIONS_PER_REFRESH = 10;
/** Consecutive unreachable answers before a stream stops being asked. */
export const MAX_VIDEO_DURATION_ATTEMPTS = 3;
/** The key prefix `writeDuration` puts on the enclosure's pair: `video-duration`, `video-duration-seconds`. */
export const VIDEO_DURATION_PREFIX = 'video-';

/** Twenty seconds per playlist: they're a few kilobytes, so a host that takes longer isn't answering. */
const PLAYLIST_TIMEOUT_MS = 20_000;

export interface HlsVariant {
	url: string;
	bandwidth?: number;
	/** Whether the variant carries a picture — a `RESOLUTION`, or a video codec in `CODECS`. */
	video: boolean;
}

/** What one stream's playlist says about its length. */
export type HlsDurationResult =
	| { seconds: number }
	/** The host answered, and the answer has no settled length. Not asked again. */
	| { unmeasurable: string }
	/** No answer worth reading. Asked again next refresh; `offline` stops this one. */
	| { unreachable: string; offline: boolean };

/** Whether `text` is an HLS playlist at all — `#EXTM3U` on its first line. */
export function isPlaylist(text: string): boolean {
	return text.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U');
}

/**
 * A master playlist's variants, each `#EXT-X-STREAM-INF` paired with the URI on the line after it and
 * resolved against `baseUrl` — the URL the playlist came from after redirects. `#EXT-X-I-FRAME-STREAM-INF`
 * (a trick-play index) and `#EXT-X-MEDIA` renditions aren't variants and aren't read.
 */
export function parseMasterPlaylist(text: string, baseUrl: string): HlsVariant[] {
	const lines = text.split(/\r?\n/).map((line) => line.trim());
	const variants: HlsVariant[] = [];
	lines.forEach((line, i) => {
		if (!line.startsWith('#EXT-X-STREAM-INF:')) return;
		const attributes = line.slice('#EXT-X-STREAM-INF:'.length);
		const uri = lines.slice(i + 1).find((next) => next.length > 0 && !next.startsWith('#'));
		if (!uri) return;
		let url: string;
		try {
			url = new URL(uri, baseUrl).toString();
		} catch {
			return;
		}
		// Anchored on a separator: `AVERAGE-BANDWIDTH=` also ends in `BANDWIDTH=`.
		const bandwidth = /(?:^|,)BANDWIDTH=(\d+)/.exec(attributes)?.[1];
		const codecs = /(?:^|,)CODECS="([^"]*)"/.exec(attributes)?.[1] ?? '';
		variants.push({
			url,
			bandwidth: bandwidth ? Number(bandwidth) : undefined,
			video: /(?:^|,)RESOLUTION=/.test(attributes) || /\b(avc[13]|hvc1|hev1|vp09|av01)\b/.test(codecs),
		});
	});
	return variants;
}

/**
 * A media playlist's length: the sum of its `#EXTINF` segment durations, or undefined unless the
 * playlist ends in `#EXT-X-ENDLIST` and lists at least one segment.
 */
export function mediaPlaylistSeconds(text: string): number | undefined {
	if (!/^#EXT-X-ENDLIST\s*$/m.test(text)) return undefined;
	let total = 0;
	let segments = 0;
	for (const match of text.matchAll(/^#EXTINF:\s*([0-9]*\.?[0-9]+)/gm)) {
		total += Number(match[1]);
		segments++;
	}
	return segments > 0 && Number.isFinite(total) && total > 0 ? total : undefined;
}

/**
 * Which variant to measure: the lowest-bandwidth one carrying a picture — the smallest playlist for
 * the video the player shows — or the first variant when none says it has one. Every rendition of one
 * package runs the same length to within a frame, so the cheapest is as good as any.
 */
export function pickVariant(variants: HlsVariant[]): HlsVariant | undefined {
	const video = variants.filter((variant) => variant.video);
	const pool = video.length > 0 ? video : variants.slice(0, 1);
	return pool.reduce<HlsVariant | undefined>((best, variant) => {
		if (!best) return variant;
		return (variant.bandwidth ?? Infinity) < (best.bandwidth ?? Infinity) ? variant : best;
	}, undefined);
}

/** Measures the stream at `url`: the master playlist, then the variant `pickVariant` chooses. */
export async function fetchHlsDuration(url: string): Promise<HlsDurationResult> {
	try {
		const master = await fetchText(url, { userAgent: downlinkUserAgent(), timeoutMs: PLAYLIST_TIMEOUT_MS });
		if (!isPlaylist(master.text)) return { unmeasurable: `${hostOf(master.finalUrl)} answered with something that isn't a playlist` };

		// A feed may point straight at a media playlist; then this is the one to sum.
		if (/^#EXTINF:/m.test(master.text)) return settledLength(master.text, master.finalUrl);

		const variant = pickVariant(parseMasterPlaylist(master.text, master.finalUrl));
		if (!variant) return { unmeasurable: `the playlist on ${hostOf(master.finalUrl)} lists no streams` };

		const media = await fetchText(variant.url, { userAgent: downlinkUserAgent(), timeoutMs: PLAYLIST_TIMEOUT_MS });
		if (!isPlaylist(media.text)) return { unmeasurable: `${hostOf(media.finalUrl)} answered with something that isn't a playlist` };
		return settledLength(media.text, media.finalUrl);
	} catch (error) {
		return classifyFailure(error, url);
	}
}

function settledLength(text: string, url: string): HlsDurationResult {
	const seconds = mediaPlaylistSeconds(text);
	return seconds !== undefined
		? { seconds }
		: { unmeasurable: `the playlist on ${hostOf(url)} isn't finished (no #EXT-X-ENDLIST)` };
}

/**
 * A 4xx, a redirect loop or a body too big to be a playlist is the stream's own answer, and asking
 * again tomorrow gets the same one. A 5xx, a 429 or no answer is the host's state today.
 */
function classifyFailure(error: unknown, url: string): HlsDurationResult {
	if (!(error instanceof DownloadError)) return { unreachable: `couldn't reach ${hostOf(url)}`, offline: false };
	switch (error.kind) {
		case 'network':
			return { unreachable: error.message, offline: true };
		case 'aborted':
			return { unreachable: error.message, offline: false };
		case 'http':
			if (error.status === undefined) return { unmeasurable: error.message };
			if (error.status === 429 || error.status >= 500) return { unreachable: error.message, offline: false };
			return { unmeasurable: error.message };
		default:
			return { unmeasurable: error.message };
	}
}

/** Whether an episode whose HLS stream is `url` should be measured, given its last check. */
export function wantsMeasuring(check: DownlinkVideoDurationCheck | undefined, url: string): boolean {
	if (!check || check.url !== url) return true;
	return check.outcome === 'unreachable' && (check.attempts ?? 1) < MAX_VIDEO_DURATION_ATTEMPTS;
}

interface Candidate {
	entry: DownlinkManifestEntry;
	file: TFile;
	url: string;
	published: unknown;
	/** `published` when it's a string — `YYYY-MM-DDTHH:mm`, which orders as text — and '' otherwise. */
	sortKey: string;
}

/**
 * Measures up to HLS_DURATIONS_PER_REFRESH of this feed's episodes whose HLS stream hasn't been, newest
 * first, writing `video-duration` / `video-duration-seconds` onto each. The scan reads frontmatter the
 * metadata cache already holds (falling back to the file for notes this refresh just created) and
 * fetches nothing for an episode that's settled, so a refresh with nothing new to measure costs no
 * request at all. Podcast episodes only; the caller runs it in its own try/catch.
 */
export async function syncHlsDurations(plugin: DownlinkPlugin, feed: DownlinkFeed): Promise<void> {
	const candidates: Candidate[] = [];
	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'podcast-episode') continue;
		const file = plugin.manifestStore.fileOf(entry);
		if (!file) continue;
		const fm = await noteFrontmatter(plugin, file);
		if (!fm) continue;
		const url = hlsStreamUrl(playbackEpisodeFromFrontmatter(fm, file.basename));
		if (!url || !wantsMeasuring(entry.videoDuration, url)) continue;
		const published: unknown = fm.published;
		candidates.push({ entry, file, url, published, sortKey: typeof published === 'string' ? published : '' });
	}
	if (candidates.length === 0) return;

	// Newest first, so this refresh's new episodes are measured in it; an undated one sorts last. Code-unit
	// order rather than localeCompare, which is ICU-dependent and has nothing to add to ISO dates.
	candidates.sort((a, b) => (a.sortKey < b.sortKey ? 1 : a.sortKey > b.sortKey ? -1 : 0));

	plugin.manifestStore.suspendSaves();
	try {
		for (const { entry, file, url, published } of candidates.slice(0, HLS_DURATIONS_PER_REFRESH)) {
			const result = await fetchHlsDuration(url);
			const checkedAt = new Date().toISOString();

			if ('seconds' in result) {
				// Whole seconds, as `duration-seconds` is, so the two compare and sort as one column.
				const seconds = Math.round(result.seconds);
				await plugin.app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
					writeDuration(frontmatter, seconds, VIDEO_DURATION_PREFIX);
				});
				// A frontmatter write floats the mtime to now; the note-dates rule puts it back.
				await stampModifiedTime(plugin, file, published);
				entry.videoDuration = { url, checkedAt, outcome: 'measured' };
			} else if ('unmeasurable' in result) {
				console.warn('[Downlink] Could not measure an HLS video on', hostOf(url), '—', result.unmeasurable);
				entry.videoDuration = { url, checkedAt, outcome: 'unmeasurable' };
			} else {
				console.warn('[Downlink] Could not reach an HLS video playlist on', hostOf(url), '—', result.unreachable);
				const previous = entry.videoDuration;
				const attempts = previous?.url === url && previous.outcome === 'unreachable' ? (previous.attempts ?? 1) + 1 : 1;
				entry.videoDuration = { url, checkedAt, outcome: 'unreachable', attempts };
			}
			await plugin.manifestStore.save();

			// Every episode after this would meet the same wall: the network, not the stream.
			if ('offline' in result && result.offline) break;
		}
	} finally {
		await plugin.manifestStore.resumeSaves();
	}
}
