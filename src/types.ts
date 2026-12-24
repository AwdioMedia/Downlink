// Types produced by parsing a podcast RSS feed (standard RSS 2.0 + iTunes + Podcasting 2.0 namespaces).

export interface PodcastFunding {
	url: string;
	text?: string;
}

/**
 * One person credited on a show or an episode — podcast:person.
 *
 * `role` is kept because it's what separates a host from a guest from an editor, which is the whole
 * reason this tag says more than itunes:author does. `img`, `href` and `group` are deliberately not
 * read: the first two are URLs nothing in Downlink draws (funding URLs earn theirs only because
 * Preview renders them as buttons and the Podcast Standards Project requires it), and `group` is a
 * taxonomy grouping that means nothing without the role already beside it.
 *
 * The spec's default role of "host" is **not** filled in for a person who declares none, the call
 * parseShowType already makes for itunes:type's own spec default: the parser records what the feed
 * said and invents nothing.
 */
export interface PodcastPerson {
	name: string;
	role?: string;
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

/**
 * Where one episode's chapters come from.
 *
 * A union rather than a field per format, because an episode has exactly **one** chapter source. The
 * precedence between `<podcast:chapters>` and Podlove's `<psc:chapters>` is settled once, in
 * parseChapters, so the handful of places that read this can't each decide it differently — and a
 * `kind` they have to narrow is what stops one of them quietly assuming there's a URL to poll.
 *
 * `file` is a chapters document on the publisher's server, which is what makes the whole polling
 * arrangement in chapter-sync.ts necessary and worthwhile: it can be corrected long after the
 * episode is out. `inline` is Podlove's embedded form, which arrives with the feed — no request, and
 * it changes exactly when the `<item>` does.
 */
export type PodcastChapterSource =
	| {
			kind: 'file';
			url: string;
			/** The chapters file's mime type, `application/json+chapters` per the `<podcast:chapters>`
			 *  spec. Optional here though that tag declares it required: plenty of feeds ship the `url`
			 *  alone, and refusing those would throw the chapters away over an attribute nothing
			 *  downstream reads. Absent for a Podlove `<atom:link>`, which declares no type. */
			type?: string;
	  }
	| { kind: 'inline'; chapters: PodcastChapter[] };

/**
 * One of an episode's chapters, however they reached Downlink — an entry in the Podcasting 2.0
 * chapters JSON file, or a `<psc:chapter>` from a Podlove feed. The two formats' fields map 1:1 onto
 * these four, which is why everything downstream of parsing is shared.
 *
 * A deliberate subset of the JSON format. `endTime` is redundant with the next chapter's start, and
 * `location`, `toc` and `value` have nowhere to go in the five-column table a person reads. PSC has
 * no field this leaves behind. See src/feeds/chapters.ts.
 */
export interface PodcastChapter {
	/** Seconds from the start of the episode, keeping the format's float precision. */
	startSeconds: number;
	/** Absent for a "silent" marker — a chapter that exists only to change the artwork. */
	title?: string;
	/** A web page related to this chapter's topic. http(s) only, for httpUrl's reason. */
	url?: string;
	/** Chapter art, shown on the Preview stage while this chapter is playing. http(s) only. */
	imageUrl?: string;
}

export interface PodcastCategory {
	category: string;
	/** A category can carry at most one subcategory per the itunes:category spec. */
	subcategory?: string;
}

export interface PodcastFeedMetadata {
	/** xmlns:* prefixes declared on the <rss> root, e.g. ["itunes", "podcast", "content", "atom"]. */
	namespaces: string[];
	/** atom:link[rel=self] href, falling back to the first atom:link — feed hosts change this on migrations/redirects. */
	atomLink?: string;
	title: string;
	/** itunes:title — a display title specific to Apple Podcasts, distinct from <title>. */
	itunesTitle?: string;
	link?: string;
	description?: string;
	language?: string;
	copyright?: string;
	/**
	 * podcast:location — the place this show is associated with, as the publisher wrote it.
	 *
	 * Ambiguous by spec, and the property says only what the feed said: the tag names the place the
	 * content is *about*, not where it's produced, so a show recorded in London about Rome may
	 * legitimately carry either. Don't read it as a production location.
	 *
	 * The text only. @geo and @osm are read nowhere and written nowhere — nothing here draws a map,
	 * the human-readable name is the half that's worth filtering on, and both attributes are sitting
	 * in the note's `# XML` block for anyone who wants them.
	 */
	location?: string;
	imageUrl?: string;
	author?: string;
	ownerName?: string;
	ownerEmail?: string;
	/** podcast:person — who is credited on the show. A required array, like every other repeatable
	 *  tag here, so `.length > 0` is the single test at the write site. */
	persons: PodcastPerson[];
	categories: PodcastCategory[];
	explicit?: boolean;
	/** itunes:type — defaults to episodic per spec if absent. */
	type?: 'episodic' | 'serial';
	/** podcast:locked — whether the feed may be imported to another hosting platform. */
	locked?: boolean;
	/** podcast:guid — the podcast's globally unique identifier, distinct from item-level guids. */
	guid?: string;
	/** podcast:podping usesPodping — whether the publisher sends Podping update notifications for this feed. */
	podping?: boolean;
	/** itunes:new-feed-url — set by the publisher when the feed has migrated to a new URL. */
	newFeedUrl?: string;
	/** itunes:block — "Yes" hides the whole show from the Apple directory. */
	block?: boolean;
	/** itunes:complete — "Yes" signals no more episodes will ever be published. */
	complete?: boolean;
	/** The hosting provider/software that produced this feed. */
	generator?: string;
	/** itunes:applepodcastsverify, falling back to podcast:txt[purpose=applepodcastsverify]. */
	applePodcastsVerify?: string;
	funding: PodcastFunding[];
	/** podcast:podroll — other podcasts this feed recommends. */
	podroll: PodcastRemoteItem[];
	alternateEnclosures: PodcastAlternateEnclosure[];
	/**
	 * The feed's own XML, re-serialized with every `<item>` removed — what goes in the show note's
	 * `# XML` section. See src/feeds/xml-section.ts.
	 *
	 * The items are stripped rather than kept because each episode's note carries its own `<item>`
	 * already: a show with a long back catalogue would otherwise make its `index.md` the largest file
	 * in the vault and hold a second copy of every episode in it.
	 */
	sourceXml?: string;
}

export interface PodcastEpisode {
	title: string;
	guid: string;
	guidIsPermalink?: boolean;
	link?: string;
	/** UTC `YYYY-MM-DDTHH:mm` when the RSS pubDate could be parsed, otherwise the raw feed value —
	 *  see parsePubDate() for why that exact shape. */
	pubDate?: string;
	description?: string;
	enclosureUrl?: string;
	enclosureType?: string;
	enclosureLength?: number;
	durationSeconds?: number;
	/**
	 * The HLS alternate's own length, from the note's `video-duration-seconds` — measured off its
	 * playlist by src/feeds/hls-duration.ts, never read from a feed. Only `playbackEpisodeFromFrontmatter`
	 * fills it in: it's what lets Preview show the video's length, and judge it against the enclosure,
	 * before anything is streamed.
	 */
	videoDurationSeconds?: number;
	episodeNumber?: number;
	/** itunes:season, falling back to podcast:season — the two say the same thing, and plenty of
	 *  Podcasting 2.0 feeds publish only the newer one. */
	seasonNumber?: number;
	/**
	 * The `name` attribute on `<podcast:season>` — a season's own title, e.g. "The Book of the Dead".
	 *
	 * Recorded on the note and deliberately **not** used to name a season's folder: the attribute is
	 * per-`<item>`, so a publisher who renames a season mid-run, or spells it differently in one
	 * episode, would split one season across two folders. See src/feeds/subfolders.ts.
	 */
	seasonName?: string;
	episodeType?: 'full' | 'trailer' | 'bonus';
	explicit?: boolean;
	imageUrl?: string;
	alternateEnclosures: PodcastAlternateEnclosure[];
	chapters?: PodcastChapterSource;
	transcripts: PodcastTranscript[];
	/** This episode's `<item>` element, re-serialized on its own — what goes in the note's `# XML`
	 *  section. See src/feeds/xml-section.ts. */
	sourceXml?: string;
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
	/** When the channel was created ("Joined" in YouTube's UI), from the Atom feed's root-level
	 *  <published>. UTC `YYYY-MM-DDTHH:mm` when parseable, otherwise the raw feed value — see
	 *  parsePubDate() for why that exact shape. */
	createdAt?: string;
	// Everything below comes from the YouTube Data API (channels.list), not the Atom feed — the
	// public feed exposes none of it. See src/feeds/youtube-api.ts.
	/**
	 * The channel's uploads playlist ("UU…"), from `contentDetails.relatedPlaylists.uploads`.
	 *
	 * **Never written to a note.** It's an address, not a fact about the channel — what it's for is
	 * reaching the back catalogue the Atom feed's 15-entry window can't, once per feed. See
	 * src/feeds/youtube-library.ts.
	 *
	 * **Asked for, never derived.** `contentDetails` rides free on the channels.list call
	 * fetchYouTubeChannelMetadata already makes, so inventing this from the channel id would be
	 * guessing at an answer the API has already given — the `/c/` vs `/user/` mistake in
	 * resolve-youtube-feed-url.ts with none of that case's excuse. (The shorts playlist genuinely has
	 * no endpoint that returns it, which is why `fetchShortVideoIds` is the one place that derives an
	 * id, and why it has to degrade to an absent answer.)
	 */
	uploadsPlaylistId?: string;
	/** The channel's handle including the leading "@", e.g. "@channelname". */
	handle?: string;
	description?: string;
	/** ISO 3166-1 alpha-2 country code the channel is registered in, e.g. "US". */
	country?: string;
	/** Channel avatar, largest square YouTube publishes (800px when available). */
	imageUrl?: string;
	/** Channel banner (the wide header on a YouTube channel page), sized for display. Absent for
	 *  the many channels that never uploaded one. */
	bannerUrl?: string;
	/** Omitted when the channel hides its subscriber count — see subscriberCountHidden. */
	subscriberCount?: number;
	/** True only when the channel has chosen to hide its subscriber count; otherwise undefined.
	 *  YouTube still reports "0" subscribers for those channels, so the count is dropped instead. */
	subscriberCountHidden?: boolean;
	videoCount?: number;
	/** Lifetime views across the whole channel. */
	viewCount?: number;
}

export interface YouTubeVideo {
	videoId: string;
	title: string;
	videoUrl?: string;
	/**
	 * Whether this is a Short. The Data API publishes no field for it on any resource or part, so it
	 * comes from one of two places: the Atom feed's URL path (`/shorts/` vs `/watch`) for a video
	 * inside the feed's window, and the channel's derived shorts playlist for the back catalogue, which
	 * has no such URL — see `fetchShortVideoIds`.
	 *
	 * **Undefined when neither could answer, and no `is-short` key is written.** That's the
	 * `is-podcast` rule one level down: "not a short" and "YouTube didn't say" are different facts, and
	 * since the shorts playlist is a derived id that can stop resolving, a `false` here would quietly
	 * turn a lookup failure into a claim about every video in the channel.
	 */
	isShort?: boolean;
	/**
	 * The channel that actually uploaded this video, when that is **not** the feed's own channel.
	 *
	 * YouTube's collaborators feature gives a video one canonical uploader and up to five collaborator
	 * channels. It is published into every collaborator's subscriber feed, but it lives only on the
	 * uploader's channel — so it appears in no collaborator's uploads playlist and in no collaborator's
	 * Atom feed, which is why a channel can hold a podcast whose episodes Downlink could not see. The
	 * videos resource names no collaborators at all, on any part, so the one place this is knowable is a
	 * playlist row's `snippet.videoOwnerChannelId` — see src/feeds/youtube-collaborator-videos.ts.
	 *
	 * **Set only where the uploader differs from the feed's channel**, so an ordinary feed-carried or
	 * walked video leaves both absent and its note stays byte-identical to what it has always been.
	 * `ownerChannelTitle` becomes the note's `uploaded-by`; the id is what the pass filters on and
	 * reaches no note.
	 */
	ownerChannelId?: string;
	ownerChannelTitle?: string;
	/**
	 * The video's description. From the Atom feed for a video in its window; from videos.list for a
	 * back-catalogue video walked out of the uploads playlist, which has no feed entry — see
	 * YouTubeVideoDetails.description for why not the playlist row's own copy.
	 */
	description?: string;
	thumbnailUrl?: string;
	publishedAt?: string;
	updatedAt?: string;
	viewCount?: number;
	starRatingAverage?: number;
	starRatingCount?: number;
	/**
	 * Runtime in seconds, from the Data API (videos.list) — the Atom feed carries no duration at all.
	 * Absent for a live or upcoming broadcast, which has no final length yet, and absent on refresh
	 * for any video whose note already records one: duration never changes after publish, so it's
	 * fetched once rather than re-requested every cycle.
	 */
	durationSeconds?: number;
	// The rest of the Data API's per-video facts, captured once at note creation alongside the
	// duration. See YouTubeVideoDetails in src/feeds/youtube-api.ts for which of these a creator can
	// still change afterwards (and therefore won't stay current).
	/**
	 * YouTube's per-video keywords. **Not ingested** — carried only to migrate them back out of the
	 * reserved `tags` key an earlier build wrote them into. See CLAUDE.md's Tags section.
	 */
	keywords?: string[];
	/** Resolved category name, e.g. "Science & Technology" — not YouTube's numeric ID. */
	category?: string;
	hasCaptions?: boolean;
	projection?: string;
	license?: string;
	privacyStatus?: string;
	madeForKids?: boolean;
	liveStartedAt?: string;
	liveEndedAt?: string;
}

export interface ParsedYouTubeFeed {
	channel: YouTubeChannelMetadata;
	videos: YouTubeVideo[];
}

// Downlink's own tracking of notes it has created, independent of the RSS/Atom source formats above.

export type DownlinkContentType =
	| 'podcast-episode'
	| 'youtube-video'
	| 'podcast-show'
	/** A podcast network's own note, standing for the folder that holds its shows. */
	| 'podcast-network'
	| 'youtube-channel'
	/** A single playlist — an ordinary note in the channel's `Playlists` folder. */
	| 'youtube-playlist'
	/** Plural, and a different thing: the `Playlists` folder's own note, one per channel, standing
	 *  for the whole set the way YouTube's Playlists tab does. */
	| 'youtube-playlists'
	/** The `Shorts` folder's own note, one per channel, standing for the channel's shorts the way
	 *  YouTube's Shorts tab does. Plural like `youtube-playlists` and for the same reason — but with
	 *  no singular counterpart, because a short is an ordinary `youtube-video` note that happens to
	 *  be filed in that folder, not a kind of its own. */
	| 'youtube-shorts';

export interface DownlinkManifestEntry {
	/** UUID written into the note's `downlink-id` frontmatter field; the entry's key in DownlinkManifest. */
	downlinkId: string;
	/** Last known vault path. Not the identity — used only to detect drift against the live vault. */
	path: string;
	contentType: DownlinkContentType;
	/** The RSS/Atom-native identifier (episode guid, YouTube videoId) this note was ingested from. */
	sourceId: string;
	feedUrl: string;
	/**
	 * Set on a note picked back up with no record of its own (see src/feeds/recover-notes.ts), until a
	 * refresh has read its source.
	 *
	 * While it's set, a section the note hasn't got is left out rather than backfilled. The hashes below
	 * are what tell a section the user deleted from one that was never written, and they went with the
	 * old record, so picking a note up changes none of its text. See `sectionSettled`.
	 */
	recovered?: true;
	/**
	 * Which generation of the Data API field set this note's frontmatter was written from — see
	 * VIDEO_DETAILS_VERSION. Bumping that constant re-enriches every tracked video once, which is how
	 * fields added (or corrected) after a note was ingested reach it. Kept off the note because it's
	 * bookkeeping, not metadata anyone would want in a Bases column.
	 */
	detailsVersion?: number;
	// Description drift tracking — see src/feeds/description-sync.ts. Kept here rather than in
	// frontmatter because it's Downlink's own bookkeeping, and a pair of hashes in the properties
	// panel would be noise.
	/** Hash of the description the note *body* holds. Only moves when the body does: at creation, or
	 *  when the user applies a pending update. */
	descriptionHash?: string;
	/** Hash of the description the *source* last published. Moves whenever the creator edits it.
	 *  Divergence from descriptionHash is exactly "this note has a pending update". */
	sourceDescriptionHash?: string;
	/** `YYYY-MM-DD` for every observed change, oldest first. The note's frontmatter surfaces only the
	 *  count and the latest; the full cadence lives here. */
	descriptionChanges?: string[];
	/**
	 * Which generation of the description *renderer* wrote this note's body — see
	 * DESCRIPTION_RENDER_VERSION. YouTube videos only: a podcast description goes into the body as
	 * the publisher's own HTML, so there is no rendering of it to version.
	 *
	 * Absent means a renderer older than the current one, which is the state every note ingested
	 * before hashtags became links is in. Unlike the two hashes above it says nothing about what the
	 * *source* published — only that Downlink would write this same description differently today,
	 * which is what puts the note in front of the user in Downlink Review.
	 */
	descriptionRenderVersion?: number;
	// Chapter drift tracking — the same two-hash mechanism as the descriptions above, and for the same
	// reason. A Podcasting 2.0 chapters file is a *separate* file from the audio, which is the whole
	// point of the format: a publisher can add chapters the day after release, or fix a typo in one,
	// long after the episode is out. See src/feeds/chapter-sync.ts.
	/** Hash of the chapters the note *body* holds. Only moves when the body does: when the section is
	 *  first written, or when the user applies a pending update. */
	chaptersHash?: string;
	/** Hash of the chapters the *source* last published. Moves whenever the publisher edits the file.
	 *  Divergence from chaptersHash is exactly "this note has a pending chapters update". */
	sourceChaptersHash?: string;
	/** The chapters file's `ETag`, when it sent one. Replayed as `If-None-Match` so an unchanged file
	 *  answers with a bodiless 304 — polling a publisher's server every refresh cycle is worth being
	 *  polite about. Purely an optimization: the hash above is what actually decides. */
	chaptersEtag?: string;
	/** The chapters file's `Last-Modified`, replayed as `If-Modified-Since` for servers that send one
	 *  but no ETag. */
	chaptersModifiedAt?: string;
	// Source-XML drift tracking — the same two-hash mechanism again, over the `# XML` section holding
	// the feed's own markup. Unlike the two above there's no second file to poll: the XML arrives with
	// every refresh already. See src/feeds/xml-section.ts.
	/** Hash of the XML block the note *body* holds. Only moves when the body does: when the section is
	 *  first written, or when the user applies a pending update. */
	xmlHash?: string;
	/** Hash of the XML the *source* last published. Moves whenever the publisher edits the feed.
	 *  Divergence from xmlHash is exactly "this note has a pending XML update". */
	sourceXmlHash?: string;
	// Transcript drift tracking — the same two-hash mechanism a third time, over the `# Transcript`
	// section. Like chapters it's a separate file on the publisher's server, and more so: a transcript
	// is very often added *after* an episode goes out, because automated transcription runs late.
	// See src/feeds/transcript-sync.ts.
	/** Hash of the transcript the note *body* holds. Only moves when the body does: when the section is
	 *  first written, or when the user applies a pending update. */
	transcriptHash?: string;
	/** Hash of the transcript the *source* last published. Moves whenever the publisher replaces the
	 *  file. Divergence from transcriptHash is exactly "this note has a pending transcript update". */
	sourceTranscriptHash?: string;
	/**
	 * The URL the tracked transcript was read from.
	 *
	 * Recorded so the validators below are only ever replayed against the file they came from — a
	 * corrected transcript usually arrives at a *new* filename, and a static host serving both with
	 * the same `Last-Modified` would answer `If-Modified-Since` with a 304 for a file Downlink has
	 * never actually read. Also what tells the collector the publisher has switched formats.
	 */
	transcriptUrl?: string;
	/** The transcript's `ETag`, replayed as `If-None-Match`. Worth more here than it is for chapters:
	 *  a transcript is tens of kilobytes where a chapters file is two. */
	transcriptEtag?: string;
	/** The transcript's `Last-Modified`, replayed as `If-Modified-Since` for servers that send one but
	 *  no ETag. */
	transcriptModifiedAt?: string;
	/**
	 * When the transcript file was last actually polled, ISO.
	 *
	 * Drives the age-based cadence in transcript-sync.ts, which is the one place transcripts
	 * deliberately don't follow the chapters path: an episode years old whose transcript hasn't moved
	 * doesn't need asking after every refresh cycle. Absent means "never polled", which always polls.
	 */
	transcriptCheckedAt?: string;
	// Caption tracking — YouTube videos only. The `# Transcript` section a caption track becomes is hashed
	// with the two transcript hashes above, claimed equal, because captions are never re-downloaded (200
	// units a check — see src/feeds/caption-sync.ts). These record which track it came from and when the
	// video was last asked.
	/** The caption track the section was built from, as YouTube identifies it. */
	captionTrackId?: string;
	/** `standard` for a creator-provided track, `ASR` for YouTube's auto-generated one. */
	captionTrackKind?: 'standard' | 'ASR';
	/** BCP-47, as the track declares it. */
	captionLanguage?: string;
	/**
	 * When captions.list last answered for this video, ISO — stamped only on a settled outcome (a track
	 * ingested, no usable track, a refused download), never on a call that failed on quota or the
	 * network, so those are simply tried again. Drives the re-check cadence for a video with no track yet.
	 */
	captionsCheckedAt?: string;
	/**
	 * When captions.download was refused (403) for this video's track, ISO. Takes the video out of the
	 * re-check cadence: a refusal is a fact about the track's permissions, not about processing that
	 * might finish tomorrow, and re-asking daily would spend 250 units to be refused again.
	 */
	captionRefusedAt?: string;
	/**
	 * When Downlink last settled this video note's `episode` link, ISO — wrote one, or the user declined
	 * the one Downlink Review suggested. See src/feeds/episode-video-link.ts.
	 *
	 * The link itself lives only on the note; this records the action, the class `addedAt` and
	 * `chaptersHash` are in. It's what lets a link the user removed by hand stay removed — the pass
	 * links a video once and never re-scores one it has stamped — what lets a declined suggestion stay
	 * declined, and what lets a playlist moved to another show take the links Downlink derived with it
	 * while leaving hand-made ones alone.
	 */
	episodeLinkedAt?: string;
	/**
	 * The episode Downlink thinks this video is, on evidence short of writing the link itself — see
	 * src/feeds/episode-video-match.ts for what clears that bar and src/feeds/episode-link-review.ts for
	 * how it's offered. Downlink's own inference, not a fact about the note: refreshed by every pass that
	 * scores the video, and cleared when the link is written, declined, or the playlist moves. Stored so
	 * the dashboard can count it without scoring anything.
	 */
	episodeSuggestion?: {
		/** The episode note's manifest id. */
		episode: string;
		strength: 1 | 2;
		evidence: DownlinkEpisodeEvidence;
	};
	/**
	 * Which generation of the `base` code block this container note's body holds — see
	 * src/feeds/folder-note-base.ts. Undefined means the block was never written, which is what the
	 * next refresh backfills on and claims; so a section the user deletes stays deleted. Compared
	 * against BASE_SECTION_VERSION only to find notes a release left behind: by Downlink Review, which
	 * offers them the new block as a diff, and by a refresh under Accept, which applies what the review
	 * would. Never a reason to rewrite a block on an ordinary refresh.
	 */
	baseSectionVersion?: number;
	/**
	 * Hash of the block text Downlink last wrote into this note — what lets a review tell its own text
	 * from the user's, without keeping every past generation's literals around. Undefined where Downlink
	 * never wrote the section (an H1 it claimed on sight), and on version-1 entries, which predate it.
	 */
	baseSectionHash?: string;
	/**
	 * The episode's enclosure on disk — see src/feeds/media-downloads.ts. Podcast episodes only.
	 *
	 * Bookkeeping, not identity: the file itself is bound to the note by the `media-file` wikilink in
	 * its frontmatter, which Obsidian keeps pointed at the file through renames. "Downloaded" is
	 * `downloadedAt`; "present" is whether that link resolves. Absent means the pass was never asked
	 * about this episode, which is the state every note ingested before downloads were switched on is
	 * in — switching them on reaches new episodes only, and the back catalogue by request.
	 */
	media?: DownlinkMediaDownload;
	/** The same, for the note's `image-url` — an episode's own art, or a show's cover. */
	image?: DownlinkImageDownload;
	/**
	 * The last time this episode's HLS video was measured — see src/feeds/hls-duration.ts. Podcast
	 * episodes only.
	 *
	 * This record, not the note's `video-duration` key, is what settles an episode: a stream is asked
	 * once, so a key deleted by hand stays deleted. `url` is the stream that was asked, and a note whose
	 * HLS URL has since moved is asked again. Absent means never asked.
	 */
	videoDuration?: DownlinkVideoDurationCheck;
}

export interface DownlinkVideoDurationCheck {
	/** The HLS URL that was fetched — the note's, before any redirect. */
	url: string;
	/** When it last answered or failed, ISO. */
	checkedAt: string;
	/**
	 * `measured`: the length is on the note. `unmeasurable`: the host answered and the answer has no
	 * settled length (a 4xx, not a playlist, no `#EXT-X-ENDLIST`) — a fact about the stream, never asked
	 * again. `unreachable`: no answer worth reading (a 5xx, the network) — asked again, up to
	 * MAX_VIDEO_DURATION_ATTEMPTS.
	 */
	outcome: 'measured' | 'unmeasurable' | 'unreachable';
	/** Consecutive `unreachable` answers. */
	attempts?: number;
}

/**
 * What the download pass knows about one file it was asked for. `requestedAt` is the whole of
 * candidacy: an entry without it is never downloaded, whatever the settings say.
 */
export interface DownlinkMediaDownload {
	/** When this file was asked for, ISO — by the refresh that created the note, or by the back-catalogue button. */
	requestedAt: string;
	/** When the file landed and the note's link was written, ISO. */
	downloadedAt?: string;
	/** The URL it was fetched from — the note's `enclosure-url` at the time. */
	sourceUrl?: string;
	/** Bytes on disk, from the download itself. Feeds the "On disk" tile's downloads line. */
	bytes?: number;
	/** Failed attempts so far. At MAX_DOWNLOAD_ATTEMPTS the pass leaves it until asked again. */
	attempts?: number;
	failedAt?: string;
	/** The last failure, in a sentence — what the feed settings modal can show. Never a whole URL. */
	lastError?: string;
	/**
	 * When a refresh noticed the source URL had changed *after* the file was downloaded, ISO. Nothing
	 * re-downloads on it: the archive is the as-published file. Recorded so a later review kind could
	 * offer it.
	 */
	sourceMovedAt?: string;
}

export interface DownlinkImageDownload extends DownlinkMediaDownload {
	/**
	 * The episode's `image-url` was the show's cover, so no file was fetched for it — the Preview falls
	 * back to the cover on its own. Settled, never retried.
	 */
	coverShared?: true;
}

/** Keyed by downlinkId. */
export type DownlinkManifest = Record<string, DownlinkManifestEntry>;

// A subscribed feed: the persisted record tying a feed URL to its folder (one per feed, vault root)
// and the channel-level note inside it — see src/feeds/folder-note.ts.

export type DownlinkFeedType = 'podcast' | 'youtube';

/**
 * How the dashboard's feeds list is ordered. Named `<field>-<direction>` so a value reads as what it
 * does; the labels and icons that go with each live in src/ui/dashboard-view.ts, which owns the
 * control. Persisted in settings — see DownlinkSettings.feedSort for why this one sticks and the
 * tab filter beside it doesn't.
 */
export type DownlinkFeedSort = 'name-asc' | 'name-desc' | 'added-desc' | 'added-asc' | 'items-desc' | 'items-asc';

/**
 * How a podcast feed's episode notes are filed *inside* its own folder.
 *
 * A show with a thousand episodes puts a thousand sibling notes in one file-explorer folder, where
 * every episode is a peer of every other and there is nothing to scroll past. The note-dates pass
 * orders that list; this shortens it.
 *
 * Both mediums, sharing one union and differing only in which members each offers. A podcast gets
 * all three; a channel gets Year and None, because a video carries no season until the Data API
 * exposes Shows — see ROADMAP.md — and an option that could never do anything reads as an oversight
 * rather than as a decision, so it is absent from a channel's list rather than disabled in it. The
 * labels these values carry live in SUBFOLDER_STRUCTURE_OPTIONS (src/feeds/subfolders.ts), which is
 * the one place they're spelled.
 */
export type DownlinkSubfolderStructure = 'seasons' | 'years' | 'flat';

/**
 * The subset a YouTube channel can be filed by.
 *
 * A type rather than a runtime guard, so DownlinkSettings.youtubeSubfolderStructure cannot hold a
 * value its own dropdown doesn't list. A hand-edited data.json still can, which is why
 * `videoSubfolder` answers `seasons` with the channel root rather than assuming it away.
 */
export type DownlinkYouTubeSubfolderStructure = Exclude<DownlinkSubfolderStructure, 'seasons'>;

/**
 * What a refresh does when it finds a source has rewritten a section a note already holds.
 *
 * `review` is the default and the whole of what shipped first: the drift is recorded, the dashboard
 * counts it, and a click opens the diff — nothing reaches the note until the user accepts a row.
 *
 * `accept` is opt-in, per kind and per feed, and it is the one thing in Downlink that rewrites body
 * content without being asked each time. It exists because some publishers churn: a chapters file whose
 * image URLs carry a cache-busting query parameter, a `<lastBuildDate>` that moves on every publish.
 * Reviewing those forever is busywork, but Downlink can't decide *for* a user that a publisher's edits
 * are safe to take unseen — so it's a choice they make, never one inferred from the churn.
 *
 * The labels these values carry live in UPDATE_MODE_OPTIONS (src/feeds/update-mode.ts), which is the
 * one place they're spelled.
 */
export type DownlinkUpdateMode = 'review' | 'accept';

/**
 * What a video↔episode match rests on — see src/feeds/episode-video-match.ts, which ranks these. Stored
 * on a manifest entry's `episodeSuggestion` so Downlink Review can say why a link is being proposed.
 */
export type DownlinkEpisodeEvidence =
	| 'publisher-id'
	| 'equal-title'
	| 'body-reference'
	| 'contained-title'
	| 'prose'
	| 'live-cut'
	| 'sequence';

export interface DownlinkFeed {
	/** UUID, this feed's key in DownlinkFeedRegistryData. */
	feedId: string;
	feedUrl: string;
	type: DownlinkFeedType;
	title: string;
	/** downlinkId of the channel/show note tracked in the manifest — this feed's folder note,
	 *  unless the user has moved it out of the folder. */
	channelNoteDownlinkId: string;
	/** Vault-relative folder holding this feed's item-level (episode/video) notes, and its channel
	 *  note as `index.md`. */
	episodeFolderPath: string;
	/**
	 * ISO timestamp of when the user subscribed — what the dashboard's "Date added" sort orders on.
	 *
	 * Recorded here rather than read off the vault because the vault can't answer it: a channel
	 * note's creation time is stamped with the *show's* publication date by the note-dates pass, and
	 * a feed folder's is whatever the filesystem and the user's sync client last agreed on. This is
	 * Downlink's own bookkeeping about its own action, so it lives in Downlink's own record.
	 *
	 * Optional because feeds registered before it existed have none. Those are backfilled once, from
	 * evidence, by src/feeds/backfill-added-dates.ts — and anything left over sorts last rather than
	 * being given an invented date.
	 */
	addedAt?: string;
	lastRefreshedAt?: string;
	lastRefreshError?: string;
	/** Minutes between automatic refreshes. Falls back to DownlinkSettings.refreshIntervalMinutes
	 *  when unset — which is what the feed settings modal's "(default)"-marked entry writes. See
	 *  src/feeds/refresh-scheduler.ts. */
	refreshIntervalMinutes?: number;
	/**
	 * Whether automatic refreshes are suspended for this feed — the "Pause feed" toggle at the bottom
	 * of its settings. A paused feed is skipped by every whole-registry pass (the scheduler's and
	 * "Refresh all feeds"); its row's own refresh button still works, since that is a direct request.
	 * Nothing else changes: the feed stays registered, its notes stay where they are, and unpausing
	 * picks up on the next tick. This is the way to stop following a feed — Downlink never offers to
	 * delete one (see CLAUDE.md, Note Content Safety). Absent means running.
	 */
	paused?: boolean;
	/**
	 * Whether this feed's notes carry a `# XML` section holding the publisher's own markup. Falls back
	 * to DownlinkSettings.embedSourceXml when unset — see `embedsSourceXml` in
	 * src/feeds/xml-section.ts.
	 *
	 * The trade the global setting makes isn't the same for every show: the section roughly doubles an
	 * episode note, which is worth paying for the shows a user produces and often isn't for the ones
	 * they merely follow. Unset means inherit — what the "(default)"-marked entry in the feed settings
	 * modal writes — so a feed the user never touched keeps following the global default when they
	 * change it. Podcasts only; a YouTube note is built from the Data API.
	 */
	embedSourceXml?: boolean;
	/**
	 * How this feed's item notes are filed inside its folder. Falls back to the vault default for this
	 * feed's own medium when unset — see `vaultSubfolderDefault` and `subfolderStructureFor` in
	 * src/feeds/subfolders.ts.
	 *
	 * One field for both mediums, because it is the same question; only the option list differs, and a
	 * channel is never offered `seasons`. A channel's shorts ignore it entirely and are filed by
	 * `Shorts/` whatever it says — see `videoSubfolder`.
	 *
	 * Unset means inherit, exactly as `embedSourceXml` above does, so a feed the user never chose for
	 * keeps following the vault default when it changes. That's what the feed settings modal's
	 * "(default)"-marked entry writes: picking it stores nothing at all. A show that publishes no
	 * seasons gets an explicit value written at ingest instead, because the default that would
	 * otherwise apply is the one that doesn't work for it.
	 */
	subfolderStructure?: DownlinkSubfolderStructure;
	/**
	 * What a refresh does about a description this feed's source has rewritten — see DownlinkUpdateMode.
	 *
	 * Unset means inherit, exactly as the three above do, so a feed the user never chose for keeps
	 * following DownlinkSettings.descriptionUpdateMode when they change it. Read through
	 * `updateModeFor` in src/feeds/update-mode.ts, never directly.
	 *
	 * The one of the three that isn't podcast-only: a YouTube video's description is body copy tracked
	 * the same way.
	 */
	descriptionUpdateMode?: DownlinkUpdateMode;
	/** The same, for this show's chapters tables. Unset means inherit. Podcasts only. */
	chapterUpdateMode?: DownlinkUpdateMode;
	/**
	 * The same, for the archived `# XML` section. Unset means inherit. Podcasts only, and moot for a
	 * feed whose `embedSourceXml` is off — there's no section to update, which is why the feed settings
	 * modal doesn't draw the control there.
	 */
	xmlUpdateMode?: DownlinkUpdateMode;
	/**
	 * The same, for the `# Transcript` section. Unset means inherit. Podcasts only, and moot for a feed
	 * whose `embedTranscripts` is off, exactly as `xmlUpdateMode` is.
	 */
	transcriptUpdateMode?: DownlinkUpdateMode;
	/**
	 * The same, for the `base` code block in this feed's folder notes (and playlist notes). Unset means
	 * inherit. Not podcast-only: every kind of feed has folder notes. Under Accept a refresh replaces a
	 * block Downlink wrote and a release has since changed; one the user edited is left alone either way.
	 */
	baseUpdateMode?: DownlinkUpdateMode;
	/**
	 * The same, for the video↔episode links Downlink infers for this show — a title that gained a word,
	 * matching show notes, a livestream cut into the episode. Unset means inherit. Podcasts only: the
	 * suggestions hang off the show's episodes, which is where the review lists them.
	 */
	linkUpdateMode?: DownlinkUpdateMode;
	/**
	 * Whether this feed's episode notes carry the publisher's transcript.
	 *
	 * Unset means inherit, so a feed the user never chose for keeps following
	 * DownlinkSettings.embedTranscripts. Read through `embedsTranscripts` in transcript-sync.ts, never
	 * directly — `??`, never `||`, or a stored `false` reads back as unset and the off state becomes
	 * unreachable for a single feed.
	 *
	 * Podcasts only, and the one per-feed switch that decides whether any HTTP request is made at all:
	 * a transcript is the only tracked section that costs a fetch of its own per episode.
	 */
	embedTranscripts?: boolean;
	/**
	 * Whether this show's new episodes get their enclosure downloaded into the vault — see
	 * src/feeds/media-downloads.ts. Unset means inherit DownlinkSettings.downloadEpisodes, read through
	 * `downloadsEpisodes` with `??` for the reason `embedTranscripts` gives. Podcasts only: YouTube
	 * offers no file, and its terms forbid fetching one any other way.
	 */
	downloadEpisodes?: boolean;
	/** The same, for the show's cover and its episodes' own art. Unset means inherit. Podcasts only. */
	downloadArtwork?: boolean;
	/**
	 * Which generation of the uploads-playlist walk has read this channel's whole library — see
	 * LIBRARY_WALK_VERSION in src/feeds/youtube-library.ts. YouTube feeds only.
	 *
	 * **Absent means the back catalogue hasn't been read yet**, which is the state every feed
	 * registered before this existed is in: they backfill on their next refresh. Written only after a
	 * walk that actually reached the end of the playlist, and **cleared** by a walk that didn't, so a
	 * run cut short by an exhausted quota leaves nothing recorded and the next refresh picks up where
	 * it left off.
	 *
	 * Clearing, rather than merely not writing, is what a **re-walk** needs: by then the field is
	 * already set, so declining to write would leave the old value standing, the resume would never
	 * happen, and the tail below the failed page would be unreachable while looking read. The outage
	 * path clears it for the mirror-image reason — the uploads page it read instead of the feed can
	 * itself slide past videos, and nothing later would have a window to notice on. See
	 * RecentUploads.continuous.
	 *
	 * **This is not the only thing that starts a walk.** A refresh walks again whenever the Atom
	 * window's oldest entry is untracked — the feed's fifteen entries no longer reaching back to
	 * anything the vault holds, which means videos have published that no other pass would ever find.
	 * See windowSlipped. So this field records "the back catalogue has been read", and never "a walk
	 * will not happen again".
	 *
	 * A **version** rather than a boolean, for the reason DownlinkManifestEntry.detailsVersion is one:
	 * without it, a channel read by an older build could never be asked to read its library again — and
	 * there are real reasons to ask, since a walk can miss videos that were private at the time or past
	 * the page ceiling.
	 *
	 * **Bumping that constant re-walks every YouTube feed in every vault on its next refresh.** That's
	 * cheap rather than free: ceil(N/50) units per channel, and no new notes at all unless the walk
	 * turns up videos the vault hasn't got, because every already-tracked video is dropped before the
	 * item loop sees it. Which is also its limit — a re-walk **adds**, it does not re-enrich, so it
	 * cannot fix a value on a note that already exists. Same warning the chapters columns carry.
	 */
	libraryWalkVersion?: number;
	/**
	 * When this channel's back catalogue last had its descriptions re-read — see
	 * src/feeds/youtube-description-sweep.ts. YouTube feeds only.
	 *
	 * The item loop measures only the videos the Atom feed carries; this is the clock behind the weekly
	 * pass that reaches the rest, at one unit per 50 videos. Absent means never swept, which is what
	 * every channel registered before this existed is, and what a sweep that failed leaves behind so the
	 * next refresh tries again. A refresh that completes a **first** library walk stamps it without
	 * sweeping: every note was either just measured or just created with its hashes seeded. A refresh
	 * that completes a **re-walk** deliberately does neither — it touched no existing note, so the
	 * catalogue is exactly as unswept as it was a moment ago, and stamping would postpone the sweep by
	 * a week for nothing; for a channel that overruns its window every cycle, forever. See
	 * LibraryWalkResult.firstWalk.
	 */
	descriptionSweepAt?: string;
	/**
	 * Set by "Repair note tracking" when it trashed a duplicate video note of this channel's, so the next
	 * refresh re-enumerates every playlist's membership — see DownlinkManifestStore.dropDuplicateItems. A
	 * playlist note's `videos` list was written against whichever twin the manifest answered with last, which
	 * is the one the repair removes, and membership is otherwise only rebuilt when a playlist's own count
	 * moves. Cleared by the refresh that rebuilt them. YouTube feeds only.
	 */
	rebuildPlaylistMembership?: true;
	/**
	 * Whether this channel's videos get their caption tracks ingested as `# Transcript` sections — see
	 * src/feeds/caption-sync.ts. YouTube feeds only, and absent means off.
	 *
	 * Deliberately no vault default to inherit, unlike every other per-feed switch: captions can only be
	 * downloaded for a channel the connected account manages, so a vault-wide "on" would be a promise most
	 * feeds couldn't keep. The feed settings modal offers the switch only where that gate passes.
	 */
	ingestCaptions?: boolean;
	/**
	 * Which generation of the collaborator-video pass has read this channel's podcast playlists — see
	 * COLLABORATOR_WALK_VERSION in src/feeds/youtube-collaborator-videos.ts. YouTube feeds only.
	 *
	 * A video a collaborating channel uploaded is in none of this channel's own uploads, so the library
	 * walk structurally cannot reach it and `libraryWalkVersion` says nothing about whether it has been
	 * looked for. Hence a counter of its own rather than a bump of that one: bumping the walk would
	 * re-read every channel's uploads in every vault to find nothing, and — because `firstWalk` is
	 * derived from its version gate — would stamp `descriptionSweepAt` on every YouTube feed,
	 * postponing the weekly sweep by a week for precisely the reason that field's own doc refuses.
	 *
	 * Recorded only for a pass that completed, and cleared otherwise, so a failure resumes on the next
	 * refresh at the cost of the podcast playlists' own pages.
	 */
	collaboratorWalkVersion?: number;
}

/** Keyed by feedId. */
export type DownlinkFeedRegistryData = Record<string, DownlinkFeed>;

/**
 * The YouTube account Downlink is connected to for caption ingestion — see src/feeds/youtube-oauth.ts.
 *
 * Everything here is public bookkeeping. The refresh token itself lives in Obsidian's keychain under
 * `secretId`, on the device that connected, and never reaches data.json. This record syncs with the
 * vault and the token does not, which is why `youtubeAccountState` treats "record present, keychain entry
 * absent on this device" as a state of its own rather than as an error.
 */
export interface DownlinkYouTubeAccount {
	/** The channel the account manages — what a feed's own channel id is checked against. */
	channelId: string;
	title: string;
	/** "@handle", when the channel has one. */
	handle?: string;
	/** Keychain id holding the refresh token (`downlink-youtube-<slug>`), stored rather than re-derived. */
	secretId: string;
	/** ISO. */
	connectedAt: string;
	/**
	 * Set when a token refresh was refused with `invalid_grant` — the user revoked access, or Google
	 * expired the token (it does so weekly while a consent screen is in Testing). Cleared by any
	 * successful refresh or reconnect. A flag rather than a deletion so the settings tab can say
	 * "expired" rather than "never connected".
	 */
	needsReconnect?: true;
	/**
	 * Set the first time a token refresh succeeds more than a week after `connectedAt` — proof that this
	 * connection is not subject to the seven-day refresh-token expiry Google applies while a consent
	 * screen is external and in Testing.
	 *
	 * Almost every user is in Testing, because taking a screen out of it is an optional step in a
	 * console, so the dashboard predicts a weekly reconnect from `connectedAt` rather than waiting for a
	 * refresh to fail. This is what stops that prediction becoming permanent noise for the few whose
	 * connection never expires. Named for what it observes rather than why: a published screen, an
	 * Internal one, and a rule Google changes later all look identical from here.
	 */
	longLived?: true;
}

// A bounded, append-only log of what Downlink has done recently, for the dashboard's
// activity stream. Newest first.

export type DownlinkActivityEventType =
	| 'feed-added'
	| 'items-added'
	| 'refresh-error'
	| 'feed-removed'
	/** A refresh wrote caption tracks into video notes — see src/feeds/caption-sync.ts. */
	| 'captions-added'
	/** A pass downloaded episode files or artwork into the vault — see src/feeds/media-downloads.ts. */
	| 'media-downloaded';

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
