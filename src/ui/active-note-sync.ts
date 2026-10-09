// Keeps the Preview sidebar passively in sync with whatever Downlink-tracked note is active:
// podcast/YouTube episodes load into the player, shows/channels/playlists render a non-playable
// info card. Never forces the sidebar open — if it's closed, this no-ops, so browsing unrelated
// notes never pops a panel open uninvited.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, PodcastChapter } from '../types';
import { CHAPTERS_HEADING, parseChaptersTable } from '../feeds/chapters';
import { TRANSCRIPT_HEADING, TranscriptCue, parseTranscriptSection } from '../feeds/transcripts';
import { DESCRIPTION_HEADING, SHOW_NOTES_HEADING } from '../feeds/description-sync';
import { readSection } from '../feeds/note-sections';
import { httpUrl } from '../utils/urls';
import { playbackEpisodeFromFrontmatter } from '../utils/enclosure-selection';
import { IMAGE_FILE_KEY, MEDIA_FILE_KEY, linkedFile } from '../feeds/media-downloads';
import { CONTENT_KINDS } from './content-kind';
import { formatCountry, formatDate, text } from './format';
import {
	PreviewCardDisplay,
	PreviewActionLink,
	PreviewMetaRow,
	PreviewMiniCard,
	PreviewView,
	PREVIEW_VIEW_TYPE,
} from './preview-view';
import { EDIT_MISMATCH_TOLERANCE_SECONDS, formatDuration } from '../utils/duration';

export function registerActiveNoteSync(plugin: DownlinkPlugin): void {
	plugin.registerEvent(
		plugin.app.workspace.on('file-open', (file) => {
			if (file) syncNoteToPreview(plugin, file);
		}),
	);
}

/**
 * Syncs the Preview sidebar to a specific note. Exported so callers that reveal/create the
 * preview leaf outside of a 'file-open' event (e.g. the "Open preview" command, run while
 * a Downlink note is already active) can sync it to whatever's already open — revealing a leaf
 * doesn't itself fire 'file-open', so without this the freshly-opened view just sits empty
 * until the next navigation.
 */
export function syncNoteToPreview(plugin: DownlinkPlugin, file: TFile): void {
	const entry = plugin.manifestStore.getByPath(file.path);
	if (!entry) return;

	const [leaf] = plugin.app.workspace.getLeavesOfType(PREVIEW_VIEW_TYPE);
	const view = leaf?.view;
	if (!(view instanceof PreviewView)) return;

	// The user has pinned the panel to what it's showing — usually because they're writing notes on it
	// and opening their own note would otherwise tear the player down mid-episode. Bailing here, rather
	// than inside the view, is what makes the lock total: no read, no render, nothing to go stale.
	if (view.isLocked()) return;

	// The panel is already showing this note, so there is nothing to do — and doing it anyway is
	// destructive rather than merely wasteful: every loader below opens with resetView(), which tears
	// down the MediaPlayer, so re-rendering the panel into itself restarts an episode mid-play. That's
	// what the unlock catch-up did to the note it was locked to, and what switching tabs back to the
	// episode you were playing did. Bailing here rather than in the view skips the frontmatter read and
	// both section reads off disk with it.
	if (view.isShowing(entry.downlinkId)) return;

	const cache = plugin.app.metadataCache.getFileCache(file);
	const fm = cache?.frontmatter;
	if (!fm) return;

	// What the panel is showing, taken straight off the manifest entry — so every case below gets the
	// right one without deciding for itself, and the playlists hub (which borrows the *channel's*
	// card) still says "Playlists" rather than inheriting the channel's kind along with its avatar.
	const kind = CONTENT_KINDS[entry.contentType];

	switch (entry.contentType) {
		case 'podcast-episode': {
			const feed = plugin.feedRegistry.getByFeedUrl(entry.feedUrl);
			// <podcast:funding> is a channel-level tag, so the show's note is the only place it lands —
			// read here for the same reason the cover is, and once for both.
			const showFile = feed ? getChannelNote(plugin, feed) : undefined;
			const showFm = showFile ? plugin.app.metadataCache.getFileCache(showFile)?.frontmatter : undefined;
			const episode = playbackEpisodeFromFrontmatter(fm, String(fm.title ?? file.basename));
			// Downloaded files, where the note links to them — see src/feeds/media-downloads.ts. The
			// art swaps in for its URL outright; the enclosure goes in beside its URL, so the player can
			// fall back to the stream if the file turns out to be gone. An episode whose art *is* the
			// show's cover (the coverShared case, which gets no file of its own) takes the downloaded
			// cover the same way, so opening it asks the publisher's image host for nothing.
			const localCover = showFile && showFm ? localFileUrl(plugin, showFm, IMAGE_FILE_KEY, showFile.path) : undefined;
			const localArt = localFileUrl(plugin, fm, IMAGE_FILE_KEY, file.path);
			if (localArt) episode.imageUrl = localArt;
			else if (localCover && episode.imageUrl !== undefined && episode.imageUrl === text(showFm?.['image-url'])) {
				episode.imageUrl = localCover;
			}
			const localEnclosureUrl = localFileUrl(plugin, fm, MEDIA_FILE_KEY, file.path);
			view.loadEpisode(
				episode,
				{
					channelImageUrl: localCover ?? text(showFm?.['image-url']),
					localEnclosureUrl,
					kind,
					rows: episodeRows(fm, file.path, localEnclosureUrl !== undefined),
					// The show's support links, on the episode the listener is actually playing. An
					// episode is where a podcast asks for support — it's what they came for, and the
					// show note is a note most listeners never open — so a funding target that only
					// reached the show's card reached almost nobody.
					actions: fundingActions(showFm),
					notes: {
						markdown: readSection(plugin, file, SHOW_NOTES_HEADING),
						sourcePath: file.path,
						label: 'Show notes',
					},
					// Out of the note's own `# Chapters` table, not out of the chapters file the feed
					// points at: the panel previews the note in front of the user, and a chapter title
					// they corrected or a row they deleted should read as what the note actually says.
					// It also means browsing between episodes costs no network at all.
					chapters: readChapters(plugin, file),
					// The same, for the same reason: out of the note’s own `# Transcript` section rather than
					// the file the feed points at. A paragraph the reader corrected is the one the panel
					// follows the playhead through.
					transcript: readTranscript(plugin, file),
				},
			);
			break;
		}
		case 'youtube-video': {
			const feed = plugin.feedRegistry.getByFeedUrl(entry.feedUrl);
			view.loadYouTubeVideo(
				{
					videoId: entry.sourceId,
					title: String(fm.title ?? file.basename),
				},
				{
					// The channel note's `image-url` is its avatar (see the youtube-channel case below),
					// read the same way an episode reads its show's cover — off the channel note rather
					// than the video's own frontmatter, so one refresh updating the avatar updates it
					// everywhere instead of leaving thousands of video notes holding a stale URL.
					channelImageUrl: feed ? getChannelFrontmatterField(plugin, feed, 'image-url') : undefined,
					kind,
					rows: youTubeVideoRows(fm, file.path),
					notes: {
						markdown: readSection(plugin, file, DESCRIPTION_HEADING),
						sourcePath: file.path,
						label: 'Description',
					},
					// A caption track ingested into the note's own `# Transcript` section — see
					// src/feeds/caption-sync.ts — read off the note exactly as an episode's is. An empty
					// list for a video without one, which draws no tab.
					transcript: readTranscript(plugin, file),
				},
			);
			break;
		}
		case 'podcast-show': {
			view.showInfoCard({
				title: String(fm.title ?? file.basename),
				kind,
				// The downloaded cover where the note links to one, else the publisher's URL.
				artwork: [{ url: localFileUrl(plugin, fm, IMAGE_FILE_KEY, file.path) ?? text(fm['image-url']), label: 'Cover' }],
				rows: podcastShowRows(fm),
				actions: fundingActions(fm),
				// Off the body, not the `description` property: a show's <description> is publisher HTML,
				// so the property holds a flattened blurb for Bases while the body holds the real thing —
				// which means the links in it stay clickable here, the way an episode's show notes are.
				notes: {
					markdown: readSection(plugin, file, DESCRIPTION_HEADING),
					sourcePath: file.path,
					label: 'Description',
				},
			});
			break;
		}
		case 'podcast-network': {
			// A network note's own frontmatter is a name and a count — everything worth looking at is on
			// the shows it holds, so the card is mostly the grid of them.
			view.showInfoCard({
				title: String(fm.title ?? file.basename),
				kind,
				rows: podcastNetworkRows(fm),
				cards: podcastNetworkCards(plugin, fm, file),
			});
			break;
		}
		case 'youtube-channel': {
			view.showInfoCard({ ...youTubeChannelCard(fm, file), kind });
			break;
		}
		case 'youtube-playlists': {
			// The hub note stands for the whole set the way YouTube's Playlists tab does, and carries no
			// identity of its own — no image, no description, just a count and a list of links. So the
			// card it shows is the channel's, read off the channel note, with the one fact this note
			// actually owns pushed to the top of the rows.
			const feed = plugin.feedRegistry.getByFeedUrl(entry.feedUrl);
			const channelFm = feed ? getChannelFrontmatter(plugin, feed) : undefined;
			const card = channelFm
				? youTubeChannelCard(channelFm, file)
				: // No channel note to borrow from (it was deleted, or this feed predates one). The hub's
					// own title and count still make a card worth showing — better than leaving the panel
					// on whatever note the user was looking at before.
					{ title: String(fm.title ?? file.basename) };
			view.showInfoCard({
				...card,
				// After the spread: the borrowed card is the channel's, and this note is not a channel.
				kind,
				rows: [...playlistsHubRows(fm), ...(card.rows ?? [])],
				// The one thing this note owns outright, and the reason to be on it at all.
				cards: playlistsHubCards(plugin, fm, file),
			});
			break;
		}
		case 'youtube-shorts': {
			// The playlists hub's arrangement exactly, and for the same reason: this note has no identity
			// of its own beyond a count, so the card it shows is the channel's.
			//
			// **No card grid, and that's the difference.** A playlist is a container note, so gridding a
			// channel's playlists is previewing a set of things this note stands over; a short is an
			// item-level note and a channel has hundreds, which is the one thing a card grid is never
			// for. Browsing them is a Bases view over the folder.
			const feed = plugin.feedRegistry.getByFeedUrl(entry.feedUrl);
			const channelFm = feed ? getChannelFrontmatter(plugin, feed) : undefined;
			const card = channelFm
				? youTubeChannelCard(channelFm, file)
				: { title: String(fm.title ?? file.basename) };
			view.showInfoCard({
				...card,
				// After the spread: the borrowed card is the channel's, and this note is not a channel.
				kind,
				rows: [...shortsHubRows(fm), ...(card.rows ?? [])],
			});
			break;
		}
		case 'youtube-playlist': {
			const feed = plugin.feedRegistry.getByFeedUrl(entry.feedUrl);
			view.showInfoCard({
				title: String(fm.title ?? file.basename),
				kind,
				artwork: [
					// Two levels, read the way YouTube's own playlist page reads: the playlist's cover is
					// the image, and the avatar of the channel that owns it sits beside the details as the
					// "by CyanVoxel" line does there.
					{
						url: feed ? getChannelFrontmatterField(plugin, feed, 'image-url') : undefined,
						label: 'Channel',
						shape: 'round',
					},
					// A playlist's cover is one of its videos' thumbnails, stored from YouTube's 16:9 sizes
					// (WIDE_THUMBNAIL_PREFERENCE) so the panel's 16:9 crop takes nothing — cropped square
					// like a podcast cover it would lose the sides of the frame.
					{ url: fm['image-url'] as string | undefined, label: 'Cover', shape: 'wide' },
				],
				rows: playlistRows(fm, file.path),
				actions: playlistActions(fm),
				notes: {
					markdown: readSection(plugin, file, DESCRIPTION_HEADING),
					sourcePath: file.path,
					label: 'Description',
				},
			});
			break;
		}
	}

	// After the switch, because every branch dispatches to a loader and every loader opens with
	// resetView(), which clears this. Set for the empty state loadEpisode falls back to as well: the
	// panel is showing that note's "no playable source", and re-opening the note shouldn't redraw it.
	view.setShowingNote(entry.downlinkId);
}

/**
 * The card for a YouTube channel note's own frontmatter — banner, avatar, @handle, description and
 * counts.
 *
 * Takes the frontmatter rather than reading it, because the playlists hub renders this same card
 * from a *different* note's frontmatter: the channel's. `file` is only the fallback for a title, so
 * it's the active note either way.
 */
function youTubeChannelCard(fm: Record<string, unknown>, file: TFile): PreviewCardDisplay {
	return {
		title: text(fm.title) ?? file.basename,
		artwork: [
			// The banner frames the avatar from above, the way youtube.com's own channel header reads.
			// It's already sized (`=w2560`) at write time in refresh-feed.ts, so it goes in as stored.
			{ url: fm['banner-url'] as string | undefined, label: 'Banner', banner: true },
			{ url: fm['image-url'] as string | undefined, label: 'Avatar', shape: 'round' },
		],
		subtitle: fm.handle as string | undefined,
		subtitleUrl: fm['channel-url'] as string | undefined,
		description: fm.description as string | undefined,
		rows: youTubeChannelRows(fm),
	};
}

/** The one fact a network note owns of its own: how many shows are on it. */
function podcastNetworkRows(fm: Record<string, unknown>): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];
	pushRow(rows, 'Podcasts', formatCount(fm['podcast-count']));
	return rows;
}

/**
 * One mini card per show on the network, each built from that show note's *own* frontmatter — cover,
 * title, description, and what kind of show it is. Registry order isn't used; see resolveLinkedNotes
 * for why the note's own `podcasts` list is the source.
 *
 * The author row and the funding buttons of the full show card are deliberately dropped. The network
 * is already the publisher context, and a wall of Donate buttons on a publisher's page is a solicitation
 * the note wasn't asking to make — the show's own card, one click away, still carries them.
 */
function podcastNetworkCards(
	plugin: DownlinkPlugin,
	fm: Record<string, unknown>,
	file: TFile,
): PreviewMiniCard[] {
	return resolveLinkedNotes(plugin, fm.podcasts, file).map((show) => ({
		title: text(show.fm?.title) ?? show.name,
		imageUrl: text(show.fm?.['image-url']),
		description: text(show.fm?.description),
		rows: show.fm ? showFactRows(show.fm) : [],
		link: show.link,
	}));
}

/**
 * One mini card per playlist on the channel, oldest first.
 *
 * The same shape as a network's shows, from the hub note's `playlists` list — the hub is to its
 * playlists what a network note is to its shows. Two differences, both the source's doing: a
 * playlist's cover is one of its videos' thumbnails, so it's 16:9 rather than square, and a
 * playlist's description lives in its note *body*, so there's none to put on a card without reading
 * every file off disk. A cover, a name, a length and a date is the overview; the note has the rest.
 */
function playlistsHubCards(
	plugin: DownlinkPlugin,
	fm: Record<string, unknown>,
	file: TFile,
): PreviewMiniCard[] {
	return resolveLinkedNotes(plugin, fm.playlists, file)
		.sort(byOldestFirst)
		.map((playlist) => ({
			title: text(playlist.fm?.title) ?? playlist.name,
			imageUrl: text(playlist.fm?.['image-url']),
			imageShape: 'wide' as const,
			rows: playlist.fm ? playlistCardRows(playlist.fm) : [],
			link: playlist.link,
		}));
}

/** How long a playlist is and when it started — the second of those is also what the grid is ordered
 *  by, so showing it is what makes the order legible rather than arbitrary. */
function playlistCardRows(fm: Record<string, unknown>): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];
	pushRow(rows, 'Videos', formatCount(fm['item-count']));
	pushRow(rows, 'Created', formatDate(fm.published));
	return rows;
}

/**
 * Oldest first, by the linked note's `published` date.
 *
 * Undated entries sort **last**, not first: a link that no longer resolves, or a note from before the
 * key was written, has no date — and an empty sort key would otherwise read as "the oldest thing
 * here" and take the top of the grid.
 */
function byOldestFirst(a: LinkedNote, b: LinkedNote): number {
	const aKey = publishedSortKey(a.fm);
	const bKey = publishedSortKey(b.fm);
	if (!aKey) return bKey ? 1 : 0;
	if (!bKey) return -1;
	return aKey.localeCompare(bKey);
}

/** ISO-8601 sorts lexicographically the same way it sorts chronologically, so the stored string is
 *  its own sort key. A value hand-edited down to a bare `YYYY-MM-DD` is read by YAML as a Date, which
 *  is normalized back to the same shape rather than being dropped as unsortable. */
function publishedSortKey(fm: Record<string, unknown> | undefined): string {
	const value = fm?.published;
	if (value instanceof Date) return value.toISOString();
	return text(value) ?? '';
}

/** A note named by a wikilink in another note's frontmatter, resolved as far as it goes. */
interface LinkedNote {
	/** The linked note's frontmatter — undefined when the link doesn't resolve, or the note has none. */
	fm?: Record<string, unknown>;
	/** What to call it when it has no `title` of its own. */
	name: string;
	/** Absent when the link doesn't resolve, which is what keeps the card from being made clickable. */
	link?: { target: string; sourcePath: string };
}

/**
 * Resolves a frontmatter list of wikilinks — a network's `podcasts`, a hub's `playlists` — to the
 * notes they name, so a card can be built from each one's own frontmatter.
 *
 * Read off the list in the note rather than re-derived from the feed registry, because the panel's
 * job is to preview the note in front of the user: a list a user has hand-edited, or one left behind
 * by a show that moved out of its network (nothing refreshes a network no feed is in — see
 * syncPodcastNetworkNote), should show as what the note actually says.
 */
function resolveLinkedNotes(plugin: DownlinkPlugin, value: unknown, file: TFile): LinkedNote[] {
	const notes: LinkedNote[] = [];

	for (const entry of frontmatterList(value)) {
		const raw = text(entry)?.trim();
		if (!raw) continue;

		const parsed = parseWikilink(raw);
		// Not a wikilink at all — a hand-edited bare name. There's no note to read facts off or
		// navigate to, so the name is all there is.
		if (!parsed) {
			notes.push({ name: raw });
			continue;
		}

		const linkedFile = plugin.app.metadataCache.getFirstLinkpathDest(parsed.target, file.path);

		notes.push({
			fm: linkedFile ? plugin.app.metadataCache.getFileCache(linkedFile)?.frontmatter : undefined,
			// The alias the list was written with, falling back to the link's last path segment — never
			// the whole target, which for a folder note ends in "index". Callers prefer the linked note's
			// own live `title` over both; this is what's left when there isn't one.
			name: parsed.alias?.trim() || parsed.target.split('/').pop() || parsed.target,
			// Only once it resolves: openLinkText on a link with no destination *creates* the note, and a
			// broken entry is something that moved or was deleted, not something to conjure back.
			link: linkedFile ? { target: parsed.target, sourcePath: file.path } : undefined,
		});
	}

	return notes;
}

/** The one fact the playlists hub note owns: how many playlists the channel has. */
function playlistsHubRows(fm: Record<string, unknown>): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];
	pushRow(rows, 'Playlists', formatCount(fm['playlist-count']));
	return rows;
}

/** The same, for the shorts folder note: how many of the channel's videos are shorts. */
function shortsHubRows(fm: Record<string, unknown>): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];
	pushRow(rows, 'Shorts', formatCount(fm['shorts-count']));
	return rows;
}

/**
 * A single playlist's detail rows, ranked as YouTube's own playlist page ranks them: whose it is,
 * how long it is, when it started.
 *
 * `item-count` is the playlist's true length, while `tracked-count` counts only the entries that
 * exist as notes in the vault — a playlist spans a channel's whole history while the feed exposes
 * ~15 videos, so the two routinely differ. The second row appears only when they do: it's there to
 * make the gap visible rather than to state twice over that a fully-tracked playlist is fully
 * tracked. A playlist whose membership no refresh has looked up yet carries no `tracked-count` at
 * all, which reads as no row rather than as a gap of unknown size.
 */
function playlistRows(fm: Record<string, unknown>, sourcePath: string): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];

	const channel = wikilinkRow('Channel', fm.channel, sourcePath);
	if (channel) rows.push(channel);

	// Only when it is one. "Type: Playlist" on a playlist card is a row that never varies, and the
	// absence of the row is already the answer.
	if (fm['is-podcast'] === true) pushRow(rows, 'Type', 'Podcast');

	pushRow(rows, 'Videos', formatCount(fm['item-count']));

	const tracked = fm['tracked-count'];
	if (tracked !== undefined && tracked !== fm['item-count']) pushRow(rows, 'In vault', formatCount(tracked));

	pushRow(rows, 'Created', formatDate(fm.published));
	pushRow(rows, 'Playlist ID', text(fm['playlist-id']));

	return rows;
}

/** YouTube's "Play all", as a link out — the playlist itself can't be played in the panel, since the
 *  vault holds notes about its videos rather than the videos. */
function playlistActions(fm: Record<string, unknown>): PreviewActionLink[] {
	const url = externalUrl(fm['playlist-url']);
	return url ? [{ label: 'Play all on YouTube', url, icon: 'youtube' }] : [];
}

/**
 * The episode player's detail rows, in display order: the show it belongs to, when it published,
 * where it sits in the run (season, number, type), and its content rating.
 *
 * Any row whose frontmatter key is absent is skipped rather than shown empty — most of these are
 * optional iTunes tags that plenty of feeds simply never set, so a sparse card is the normal case
 * and not a sign of a failed parse. `sourcePath` is the episode note's own path, needed to resolve
 * the show wikilink the same way Obsidian would resolve it from inside that note.
 */
function episodeRows(fm: Record<string, unknown>, sourcePath: string, downloaded: boolean): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];

	// refresh-feed.ts writes `podcast` as a wikilink to the show note, so this row can be a real
	// link back to the channel rather than a repeat of its name.
	const podcast = wikilinkRow('Podcast', fm.podcast, sourcePath);
	if (podcast) rows.push(podcast);

	pushRow(rows, 'Published', formatDate(fm.published));
	pushRow(rows, 'Length', durationText(fm));
	pushRow(rows, 'Video', videoLengthText(fm));
	// Only where the episode plays from a file in the vault — a row saying "streamed" on every other
	// episode would be a fact about the default.
	if (downloaded) pushRow(rows, 'Media', 'Downloaded');
	pushRow(rows, 'Season', formatNumber(fm['season-number']));
	pushRow(rows, 'Episode', formatNumber(fm['episode-number']));
	// Feeds carry itunes:episodeType lowercase ("full", "trailer", "bonus"); frontmatter keeps it
	// verbatim for filtering, and the reading surface gets the capitalized form.
	pushRow(rows, 'Type', capitalize(text(fm['episode-type'])));
	if (typeof fm.explicit === 'boolean') pushRow(rows, 'Rating', fm.explicit ? 'Explicit' : 'Clean');

	return rows;
}

/**
 * The YouTube video player's detail rows, in display order: the channel it belongs to, when it
 * published, and how long it runs.
 *
 * Per-video view and like counts are deliberately not here. They change constantly, so keeping them
 * current would mean re-reading and rewriting every tracked note on every refresh — the channel
 * note's totals carry that story instead. Length comes from the Data API, so it appears only after
 * a refresh has run with a key linked, and never for a live or upcoming broadcast.
 */
function youTubeVideoRows(fm: Record<string, unknown>, sourcePath: string): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];

	// refresh-feed.ts writes `channel` as a wikilink to the channel note — the video's counterpart to
	// an episode's `podcast` key, named for its own medium so a Bases column reads naturally.
	const channel = wikilinkRow('Channel', fm.channel, sourcePath);
	if (channel) rows.push(channel);

	pushRow(rows, 'Published', formatDate(fm.published));
	pushRow(rows, 'Length', durationText(fm));

	return rows;
}

/**
 * The readable runtime. Prefers the `duration` string refresh-feed writes, falling back to
 * formatting `duration-seconds` for notes ingested before that key existed — the fallback is what
 * keeps a video that has aged out of the feed's window (and so will never be re-synced) from losing
 * its length row.
 */
function durationText(fm: Record<string, unknown>): string | undefined {
	const stored = text(fm.duration);
	if (stored) return stored;

	const seconds = fm['duration-seconds'];
	return typeof seconds === 'number' ? formatDuration(seconds) : undefined;
}

/**
 * The HLS video's length, only where it is a different edit from the enclosure `Length` describes —
 * past the same tolerance the player's edit notice uses, so the row and the notice agree about which
 * episodes differ. A row repeating the length above it would be the `In vault` row telling a fully
 * tracked playlist it's fully tracked. Measured off the playlist at ingest; see hls-duration.ts.
 */
function videoLengthText(fm: Record<string, unknown>): string | undefined {
	const video = fm['video-duration-seconds'];
	const audio = fm['duration-seconds'];
	if (typeof video !== 'number' || typeof audio !== 'number') return undefined;
	if (Math.abs(video - audio) <= EDIT_MISMATCH_TOLERANCE_SECONDS) return undefined;
	return text(fm['video-duration']) ?? formatDuration(video);
}

/**
 * An episode's chapters, read back out of its note's `# Chapters` table.
 *
 * Returns an empty list for a note that has no such section — an episode whose feed carried no
 * `<podcast:chapters>` element, one ingested before the section existed and not yet refreshed, or
 * one whose table the user removed. The panel draws no chapters tab in every one of those cases,
 * which is the same answer for all of them.
 */
async function readChapters(plugin: DownlinkPlugin, file: TFile): Promise<PodcastChapter[]> {
	const markdown = await readSection(plugin, file, CHAPTERS_HEADING);
	return markdown ? parseChaptersTable(markdown) : [];
}

/**
 * An episode's transcript, read back out of its note's `# Transcript` section.
 *
 * readChapters' twin, and empty for all the same reasons — a feed that publishes no transcript, a
 * note ingested before the section existed, a feed whose transcripts are switched off, or a section
 * the user removed. The panel draws no transcript tab in any of them.
 */
async function readTranscript(plugin: DownlinkPlugin, file: TFile): Promise<TranscriptCue[]> {
	const markdown = await readSection(plugin, file, TRANSCRIPT_HEADING);
	return markdown ? parseTranscriptSection(markdown) : [];
}

/**
 * Reads a wikilink frontmatter value — `[[Content Piggies]]`, or `[[Shows/Content Piggies|The
 * Show]]` if a user rewrote it with an alias — into a linked row. The alias is preferred as the
 * label when present, matching how Obsidian renders the same link in a note.
 *
 * A value that isn't a wikilink at all still renders, as plain unlinked text: the key belongs to
 * the user's note and may have been hand-edited to a bare show name, which is worth showing even
 * though there's nothing to navigate to.
 */
function wikilinkRow(label: string, value: unknown, sourcePath: string): PreviewMetaRow | undefined {
	const raw = text(value)?.trim();
	if (!raw) return undefined;

	const parsed = parseWikilink(raw);
	if (!parsed) return { label, value: raw };

	return {
		label,
		value: parsed.alias?.trim() || parsed.target,
		link: { target: parsed.target, sourcePath },
	};
}

/** Splits `[[Fart FM/Content Piggies/index|Content Piggies]]` into the part that resolves and the part
 *  that reads. Undefined for anything that isn't a wikilink at all. */
function parseWikilink(raw: string): { target: string; alias?: string } | undefined {
	const linktext = /^\[\[(.+)\]\]$/.exec(raw)?.[1];
	if (!linktext) return undefined;

	// Split on the first pipe only — an alias may itself contain pipes, and everything before the
	// first one is the part openLinkText resolves.
	const pipeIndex = linktext.indexOf('|');
	if (pipeIndex === -1) return { target: linktext };
	return { target: linktext.slice(0, pipeIndex), alias: linktext.slice(pipeIndex + 1) };
}

function podcastShowRows(fm: Record<string, unknown>): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];
	pushRow(rows, 'Author', text(fm.author));
	rows.push(...showFactRows(fm));
	return rows;
}

/**
 * What kind of show it is — categories, size, rating, type — as distinct from who makes it.
 *
 * Split out for the mini cards on a network's card, which drop the author row: the network is already
 * the answer to who publishes these, so at card scale the rows worth the space are the ones that tell
 * one show on the network apart from another.
 */
function showFactRows(fm: Record<string, unknown>): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];
	pushRow(rows, 'Categories', Array.isArray(fm.categories) ? fm.categories.join(', ') : undefined);
	// The show-level counterpart to a YouTube channel's `Videos` row — how much there is of this
	// show, which is one of the first things anyone wants of a podcast they haven't heard. It's the
	// count the feed publishes, so a note refreshed before the key existed simply has no row until
	// its next refresh writes one.
	pushRow(rows, 'Episodes', formatCount(fm['episode-count']));
	if (typeof fm.explicit === 'boolean') pushRow(rows, 'Rating', fm.explicit ? 'Explicit' : 'Clean');
	pushRow(rows, 'Type', text(fm.type));
	return rows;
}

/**
 * What a `<podcast:funding>` element with no text of its own is labelled. The tag's text is optional
 * in the spec and plenty of feeds ship the bare URL, but a button has to say something — and the
 * generic phrasing is the honest one, since without the publisher's words there's nothing to
 * distinguish one funding target from another.
 */
const FUNDING_FALLBACK_LABEL = 'Support this podcast';

/**
 * A "Support" button per `<podcast:funding>` target on the show.
 *
 * The tag is repeatable — a show can list Patreon, a merch store and a one-off fundraiser at once —
 * so this renders every entry rather than only the first. refresh-feed.ts stores them as two
 * index-aligned Lists (`funding-url` / `funding-text`), so the label is read from the matching
 * position, and a missing or empty one (which is what an untexted element is written as) falls back.
 *
 * Surfacing the tag at all is a Podcast Standards Project certification requirement, not just a
 * nicety: a feed's funding link is meant to reach the listener, and before this it only reached the
 * note's frontmatter. Which is also why it's drawn on an **episode** and not only on the show: the
 * tag is channel-level, but the ask isn't — a listener meets a podcast at an episode, and a show's
 * `index.md` is a note most of them never open. The buttons are the same buttons, read off the show
 * note through `getChannelFrontmatter` exactly as the episode's cover art is, so a publisher who
 * changes their funding target changes it in one place and every episode follows.
 *
 * Takes the frontmatter as possibly-undefined because an episode's show note may not resolve (a feed
 * whose registry entry is gone, a channel note deleted by hand); no show note is no buttons.
 */
function fundingActions(fm: Record<string, unknown> | undefined): PreviewActionLink[] {
	const urls = frontmatterList(fm?.['funding-url']);
	const labels = frontmatterList(fm?.['funding-text']);

	const actions: PreviewActionLink[] = [];
	for (let i = 0; i < urls.length; i++) {
		const url = externalUrl(urls[i]);
		if (!url) continue;
		actions.push({ label: text(labels[i]) ?? FUNDING_FALLBACK_LABEL, url, icon: 'hand-coins' });
	}
	return actions;
}

/** Reads a key Downlink writes as a List, tolerating the scalar a hand-edit (or Obsidian's property
 *  editor, which will collapse a one-item list) can leave behind. */
function frontmatterList(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	return value === undefined || value === null ? [] : [value];
}

/**
 * Passes through http(s) URLs only.
 *
 * A funding target is a URL a stranger published in an XML file, and it goes straight into an href
 * in a renderer with Node integration — a `javascript:` or `file:` scheme there is a real hazard,
 * not a theoretical one. Anything that doesn't parse, or parses to another scheme, renders no button
 * rather than a button that does something unexpected.
 *
 * The rule itself lives in utils/urls.ts, so the chapters parser — which puts publisher-supplied URLs
 * into hrefs and image sources on this same panel — enforces exactly the same one.
 */
function externalUrl(value: unknown): string | undefined {
	return httpUrl(value);
}

/**
 * The YouTube channel card's detail rows, in the order they're displayed. Everything above these
 * rows (avatar, title, handle, description) is rendered structurally by the view; this covers the
 * rest: country, created, subscribers, videos, views, channel ID.
 *
 * Any row whose frontmatter key is absent is simply skipped — a channel note ingested before the
 * Data API became mandatory has none of these keys until its next refresh writes them.
 */
function youTubeChannelRows(fm: Record<string, unknown>): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];
	pushRow(rows, 'Country', formatCountry(fm.country));
	pushRow(rows, 'Created', formatDate(fm.created));
	pushRow(
		rows,
		'Subscribers',
		// A hidden count is worth saying out loud — otherwise the missing row reads as data
		// Downlink failed to fetch rather than a choice the channel made.
		fm['subscriber-count-hidden'] === true ? 'Hidden' : formatCount(fm['subscriber-count']),
	);
	pushRow(rows, 'Videos', formatCount(fm['video-count']));
	pushRow(rows, 'Views', formatCount(fm['view-count']));
	// The one row here anyone copies rather than reads: a channel ID is what you paste into an API
	// console or a URL, and it's a single unbroken token, so selecting it by hand has no word
	// boundary to help. The notice names the medium, because "Channel ID copied" in the corner of the
	// screen has lost the avatar that made "Channel ID" unambiguous.
	pushRow(rows, 'Channel ID', text(fm['channel-id']), {
		copyable: { notice: 'Downlink: YouTube channel ID copied to clipboard.' },
	});
	return rows;
}

/** `extra` carries the row's optional behaviors (a copy button, a link) so callers can opt in without
 *  losing pushRow's skip-when-empty, which is what keeps every row list free of blank entries. */
function pushRow(
	rows: PreviewMetaRow[],
	label: string,
	value: string | undefined,
	extra?: Omit<PreviewMetaRow, 'label' | 'value'>,
): void {
	if (value) rows.push({ label, value, ...extra });
}

/**
 * Season and episode numbers render bare — no locale grouping, unlike formatCount below: these are
 * positions in a run, and "1,000" reads as a quantity rather than "episode 1000". Strings pass
 * through as-is so a hand-edited value ("2A") still shows.
 */
function formatNumber(value: unknown): string | undefined {
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	return text(value);
}

/** Thousands separators per the user's locale: raw "43600000" is near-unreadable at a glance. */
function formatCount(value: unknown): string | undefined {
	if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
	return value.toLocaleString();
}

/** Title-cases a single lowercase feed token ("full" → "Full") for display. */
function capitalize(value: string | undefined): string | undefined {
	if (!value) return undefined;
	return value.charAt(0).toUpperCase() + value.slice(1);
}

/** The feed's channel/show note's frontmatter — what an item note borrows from the note that owns it
 *  (a show's cover, a channel's avatar), and what the playlists hub builds its whole card out of. */
function getChannelNote(plugin: DownlinkPlugin, feed: DownlinkFeed): TFile | undefined {
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const channelFile = channelEntry ? plugin.app.vault.getAbstractFileByPath(channelEntry.path) : undefined;
	return channelFile instanceof TFile ? channelFile : undefined;
}

function getChannelFrontmatter(plugin: DownlinkPlugin, feed: DownlinkFeed): Record<string, unknown> | undefined {
	const channelFile = getChannelNote(plugin, feed);
	return channelFile ? plugin.app.metadataCache.getFileCache(channelFile)?.frontmatter : undefined;
}

/**
 * A `media-file` / `image-file` link as a URL the browser engine can load, when the file is there.
 * `getResourcePath` is the `app://` form Obsidian's own embeds use, mtime-stamped so a replaced file
 * isn't served from cache.
 */
function localFileUrl(plugin: DownlinkPlugin, fm: Record<string, unknown>, key: string, sourcePath: string): string | undefined {
	const target = linkedFile(plugin, fm, key, sourcePath);
	return target ? plugin.app.vault.getResourcePath(target) : undefined;
}

function getChannelFrontmatterField(plugin: DownlinkPlugin, feed: DownlinkFeed, key: string): string | undefined {
	return text(getChannelFrontmatter(plugin, feed)?.[key]);
}
