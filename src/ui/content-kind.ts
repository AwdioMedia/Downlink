// What a tracked note *is*, in a word and a glyph — "Podcast network", "YouTube channel", "Episode".
//
// One map, because the answer shows up in several places at once and they have to agree: the Preview
// panel's kind line, the per-note tab icon, and the file explorer's folder badges. The icons were
// already duplicated across two of those before this existed.
//
// The labels are Downlink's names for these things as a *reader* would say them, not the content-type
// slugs: a `podcast-show` is a podcast, and a `youtube-playlists` hub is that channel's playlists.

import { DownlinkContentType } from '../types';
import { FEED_ICONS } from './file-explorer';

export interface ContentKind {
	label: string;
	/** Lucide icon id. */
	icon: string;
}

export const CONTENT_KINDS: Record<DownlinkContentType, ContentKind> = {
	'podcast-show': { label: 'Podcast', icon: FEED_ICONS.podcast },
	'podcast-episode': { label: 'Episode', icon: FEED_ICONS.podcast },
	// A publisher of shows rather than a feed of its own, so it gets the node-tree mark instead of the
	// waveform its shows carry — matching the explorer badge in src/ui/file-explorer.ts.
	'podcast-network': { label: 'Podcast network', icon: 'network' },
	'youtube-channel': { label: 'YouTube channel', icon: FEED_ICONS.youtube },
	'youtube-video': { label: 'Video', icon: FEED_ICONS.youtube },
	// Distinct from the plain YouTube mark: these are collections, not videos, and a tab strip is where
	// that difference is least obvious from the title alone. The label is what tells the two apart —
	// the hub stands for the whole set, the way YouTube's Playlists tab does.
	'youtube-playlists': { label: 'Playlists', icon: 'list-video' },
	'youtube-playlist': { label: 'Playlist', icon: 'list-video' },
	// A phone held upright, for the same reason the explorer badges one: a short is vertical video, and
	// the shape says it where a word would have to. There's no singular entry beside this one — a short
	// is a `youtube-video` that happens to be filed in that folder, and its kind line should say so.
	'youtube-shorts': { label: 'Shorts', icon: 'smartphone' },
};
