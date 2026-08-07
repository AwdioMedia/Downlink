// Types produced by parsing a podcast RSS feed (standard RSS 2.0 + iTunes + Podcasting 2.0 namespaces).

export interface PodcastFunding {
	url: string;
	text?: string;
}

export interface PodcastRemoteItem {
	feedGuid?: string;
	feedUrl?: string;
	itemGuid?: string;
	medium?: string;
}

export interface PodcastAlternateEnclosure {
	type: string;
	length?: number;
	bitrate?: number;
	title?: string;
	sources: string[];
}

export interface PodcastTranscript {
	url: string;
	type: string;
	language?: string;
	rel?: string;
}

export interface PodcastChapters {
	url: string;
	type: string;
}

export interface PodcastFeedMetadata {
	title: string;
	link?: string;
	description?: string;
	language?: string;
	copyright?: string;
	imageUrl?: string;
	author?: string;
	ownerName?: string;
	ownerEmail?: string;
	categories: string[];
	explicit?: boolean;
	/** podcast:guid — the podcast's globally unique identifier, distinct from item-level guids. */
	guid?: string;
	funding: PodcastFunding[];
	/** podcast:podroll — other podcasts this feed recommends. */
	podroll: PodcastRemoteItem[];
	alternateEnclosures: PodcastAlternateEnclosure[];
}

export interface PodcastEpisode {
	title: string;
	guid: string;
	guidIsPermalink?: boolean;
	link?: string;
	/** ISO 8601 timestamp when the RSS pubDate could be parsed, otherwise the raw feed value. */
	pubDate?: string;
	description?: string;
	enclosureUrl?: string;
	enclosureType?: string;
	enclosureLength?: number;
	durationSeconds?: number;
	episodeNumber?: number;
	seasonNumber?: number;
	episodeType?: 'full' | 'trailer' | 'bonus';
	explicit?: boolean;
	imageUrl?: string;
	alternateEnclosures: PodcastAlternateEnclosure[];
	chapters?: PodcastChapters;
	transcripts: PodcastTranscript[];
}

export interface ParsedPodcastFeed {
	podcast: PodcastFeedMetadata;
	episodes: PodcastEpisode[];
}

// Types produced by parsing a YouTube channel Atom feed
// (https://www.youtube.com/feeds/videos.xml?channel_id=...).

export interface YouTubeChannelMetadata {
	channelId: string;
	title: string;
	channelUrl?: string;
	feedUrl?: string;
	/** ISO 8601 timestamp when the feed's <published> could be parsed, otherwise the raw feed value. */
	publishedAt?: string;
}

export interface YouTubeVideo {
	videoId: string;
	title: string;
	videoUrl?: string;
	/** Derived from the video URL path (/shorts/ vs /watch); YouTube's feed has no explicit short-form tag. */
	isShort: boolean;
	description?: string;
	thumbnailUrl?: string;
	publishedAt?: string;
	updatedAt?: string;
	viewCount?: number;
	starRatingAverage?: number;
	starRatingCount?: number;
}

export interface ParsedYouTubeFeed {
	channel: YouTubeChannelMetadata;
	videos: YouTubeVideo[];
}

// Downlink's own tracking of notes it has created, independent of the RSS/Atom source formats above.

export type DownlinkContentType = 'podcast-episode' | 'youtube-video' | 'podcast-show' | 'youtube-channel';

export interface DownlinkManifestEntry {
	/** UUID written into the note's `downlink-id` frontmatter field; the entry's key in DownlinkManifest. */
	downlinkId: string;
	/** Last known vault path. Not the identity — used only to detect drift against the live vault. */
	path: string;
	contentType: DownlinkContentType;
	/** The RSS/Atom-native identifier (episode guid, YouTube videoId) this note was ingested from. */
	sourceId: string;
	feedUrl: string;
}

/** Keyed by downlinkId. */
export type DownlinkManifest = Record<string, DownlinkManifestEntry>;

// A subscribed feed: the persisted record tying a feed URL to its channel-level note
// (in the shared channel-notes folder) and its episode folder (one per feed, vault root).

export type DownlinkFeedType = 'podcast' | 'youtube';

export interface DownlinkFeedSettings {
	/** undefined = inherit DownlinkSettings.preferStandardVideoOverHls */
	preferStandardVideoOverHls?: boolean;
}

export interface DownlinkFeed {
	/** UUID, this feed's key in DownlinkFeedRegistryData. */
	feedId: string;
	feedUrl: string;
	type: DownlinkFeedType;
	title: string;
	/** downlinkId of the channel/show note tracked in the manifest. */
	channelNoteDownlinkId: string;
	/** Vault-relative folder holding this feed's item-level (episode/video) notes. */
	episodeFolderPath: string;
	settings: DownlinkFeedSettings;
	lastRefreshedAt?: string;
	lastRefreshError?: string;
}

/** Keyed by feedId. */
export type DownlinkFeedRegistryData = Record<string, DownlinkFeed>;

// A bounded, append-only log of what Downlink has done recently, for the dashboard's
// activity stream. Newest first.

export type DownlinkActivityEventType = 'feed-added' | 'items-added' | 'refresh-error';

export interface DownlinkActivityEvent {
	id: string;
	/** ISO timestamp. */
	timestamp: string;
	feedId: string;
	feedTitle: string;
	type: DownlinkActivityEventType;
	message: string;
}

/** Newest first. */
export type DownlinkActivityLogData = DownlinkActivityEvent[];
