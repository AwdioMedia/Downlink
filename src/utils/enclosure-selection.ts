// Selects which enclosure to play for a podcast episode, implementing the HLS-first
// video hierarchy: prefer HLS from <podcast:alternateEnclosure> when present, falling
// back to the standard mp4 <enclosure>. Pure function: no DOM, no network.

import { PodcastEpisode } from '../types';

export type PlaybackKind = 'audio' | 'video';

export interface SelectedSource {
	url: string;
	mimeType: string;
	kind: PlaybackKind;
	isHls: boolean;
}

export interface SelectPlaybackSourceOptions {
	/** When true, always choose the standard mp4 enclosure even if an HLS alternate exists. */
	preferStandardVideoOverHls: boolean;
}

const HLS_MIME_TYPES = ['application/vnd.apple.mpegurl', 'application/x-mpegurl'];

function isHlsMimeType(type: string): boolean {
	return HLS_MIME_TYPES.includes(type.toLowerCase());
}

function classifyKind(mimeType: string | undefined): PlaybackKind {
	return mimeType?.toLowerCase().startsWith('audio/') ? 'audio' : 'video';
}

/** Picks the first HLS alternate enclosure with at least one usable source URI. */
function findHlsSource(episode: PodcastEpisode): SelectedSource | undefined {
	for (const alt of episode.alternateEnclosures) {
		if (!isHlsMimeType(alt.type)) continue;
		const [url] = alt.sources;
		if (!url) continue;
		return { url, mimeType: alt.type, kind: 'video', isHls: true };
	}
	return undefined;
}

function findStandardSource(episode: PodcastEpisode): SelectedSource | undefined {
	if (!episode.enclosureUrl) return undefined;
	const mimeType = episode.enclosureType ?? 'video/mp4';
	return { url: episode.enclosureUrl, mimeType, kind: classifyKind(mimeType), isHls: false };
}

/**
 * Chooses the enclosure to play for an episode.
 * Audio episodes always play their standard enclosure directly (audio streams natively;
 * there's no HLS hierarchy for audio). Video episodes prefer an HLS alternate enclosure
 * unless `preferStandardVideoOverHls` is set, or none is available, in which case the
 * standard mp4 enclosure is used. Returns undefined if nothing playable was found.
 */
export function selectPlaybackSource(
	episode: PodcastEpisode,
	opts: SelectPlaybackSourceOptions,
): SelectedSource | undefined {
	if (classifyKind(episode.enclosureType) === 'audio') {
		return findStandardSource(episode);
	}

	if (!opts.preferStandardVideoOverHls) {
		const hlsSource = findHlsSource(episode);
		if (hlsSource) return hlsSource;
	}

	return findStandardSource(episode);
}
