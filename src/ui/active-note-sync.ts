// Keeps the Preview sidebar passively in sync with whatever Downlink-tracked note is active:
// podcast/YouTube episodes load into the player, shows/channels/playlists render a non-playable
// info card. Never forces the sidebar open — if it's closed, this no-ops, so browsing unrelated
// notes never pops a panel open uninvited.

import { CachedMetadata, TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, PodcastChapter } from '../types';
import { parseChaptersTable } from '../feeds/chapters';
import { httpUrl } from '../utils/urls';
import { CONTENT_KINDS } from './content-kind';
import {
	PreviewCardDisplay,
	PreviewActionLink,
	PreviewMetaRow,
	PreviewMiniCard,
	PreviewView,
	PREVIEW_VIEW_TYPE,
} from './preview-view';
import { formatDuration } from '../utils/duration';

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
			const showFm = feed ? getChannelFrontmatter(plugin, feed) : undefined;
			view.loadEpisode(
				{
					title: String(fm.title ?? file.basename),
					guid: (fm.guid as string | undefined) ?? '',
					enclosureUrl: fm['enclosure-url'] as string | undefined,
					enclosureType: fm['enclosure-type'] as string | undefined,
					imageUrl: fm['image-url'] as string | undefined,
					alternateEnclosures: parseAlternateEnclosures(fm),
					transcripts: [],
				},
				{
					channelImageUrl: text(showFm?.['image-url']),
					kind,
					rows: episodeRows(fm, file.path),
					// The show's support links, on the episode the listener is actually playing. An
					// episode is where a podcast asks for support — it's what they came for, and the
					// show note is a note most listeners never open — so a funding target that only
					// reached the show's card reached almost nobody.
					actions: fundingActions(showFm),
					notes: {
						markdown: readBodySection(plugin, file, cache, SHOW_NOTES_HEADING),
						sourcePath: file.path,
						label: 'Show notes',
					},
					// Out of the note's own `# Chapters` table, not out of the chapters file the feed
					// points at: the panel previews the note in front of the user, and a chapter title
					// they corrected or a row they deleted should read as what the note actually says.
					// It also means browsing between episodes costs no network at all.
					chapters: readChapters(plugin, file, cache),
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
						markdown: readBodySection(plugin, file, cache, DESCRIPTION_HEADING),
						sourcePath: file.path,
						label: 'Description',
					},
				},
			);
			break;
		}
		case 'podcast-show': {
			view.showInfoCard({
				title: String(fm.title ?? file.basename),
				kind,
				artwork: [{ url: fm['image-url'] as string | undefined, label: 'Cover' }],
				rows: podcastShowRows(fm),
				actions: fundingActions(fm),
				// Off the body, not the `description` property: a show's <description> is publisher HTML,
				// so the property holds a flattened blurb for Bases while the body holds the real thing —
				// which means the links in it stay clickable here, the way an episode's show notes are.
				notes: {
					markdown: readBodySection(plugin, file, cache, DESCRIPTION_HEADING),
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
					// A playlist's cover is one of its videos' thumbnails, so it's 16:9 — cropped square
					// like a podcast cover it would lose the sides of the frame.
					{ url: fm['image-url'] as string | undefined, label: 'Cover', shape: 'wide' },
				],
				rows: playlistRows(fm, file.path),
				actions: playlistActions(fm),
				notes: {
					markdown: readBodySection(plugin, file, cache, DESCRIPTION_HEADING),
					sourcePath: file.path,
					label: 'Description',
				},
			});
			break;
		}
	}
}

/**
 * The card for a YouTube channel note's own frontmatter — avatar, @handle, description and counts.
 *
 * Takes the frontmatter rather than reading it, because the playlists hub renders this same card
 * from a *different* note's frontmatter: the channel's. `file` is only the fallback for a title, so
 * it's the active note either way.
 */
function youTubeChannelCard(fm: Record<string, unknown>, file: TFile): PreviewCardDisplay {
	return {
		title: text(fm.title) ?? file.basename,
		artwork: [
			// The banner is reachable in the fullscreen viewer but never drawn in the panel. It's a
			// wide header image — a strip in a sidebar, where the avatar is what identifies the
			// channel — and full width is what it was always waiting for.
			{ url: fm['banner-url'] as string | undefined, label: 'Banner', viewerOnly: true },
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

/**
 * A single playlist's detail rows, ranked as YouTube's own playlist page ranks them: whose it is,
 * how long it is, when it started.
 *
 * `item-count` is the playlist's true length, while `videos` holds only the entries that exist as
 * notes in the vault — a playlist spans a channel's whole history while the feed exposes ~15 videos,
 * so the two routinely differ. The second row appears only when they do: it's there to make the gap
 * visible rather than to state twice over that a fully-tracked playlist is fully tracked.
 */
function playlistRows(fm: Record<string, unknown>, sourcePath: string): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];

	const channel = wikilinkRow('Channel', fm.channel, sourcePath);
	if (channel) rows.push(channel);

	// Only when it is one. "Type: Playlist" on a playlist card is a row that never varies, and the
	// absence of the row is already the answer.
	if (fm['is-podcast'] === true) pushRow(rows, 'Type', 'Podcast');

	pushRow(rows, 'Videos', formatCount(fm['item-count']));

	const tracked = Array.isArray(fm.videos) ? fm.videos.length : undefined;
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
function episodeRows(fm: Record<string, unknown>, sourcePath: string): PreviewMetaRow[] {
	const rows: PreviewMetaRow[] = [];

	// refresh-feed.ts writes `podcast` as a wikilink to the show note, so this row can be a real
	// link back to the channel rather than a repeat of its name.
	const podcast = wikilinkRow('Podcast', fm.podcast, sourcePath);
	if (podcast) rows.push(podcast);

	pushRow(rows, 'Published', formatDate(fm.published));
	pushRow(rows, 'Length', durationText(fm));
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

/** The H1s whose sections hold the source description, written by refresh-feed.ts at note creation.
 *  Each medium names it in its own vocabulary, so the reader is told which one to look for. */
const SHOW_NOTES_HEADING = 'show notes';
const DESCRIPTION_HEADING = 'description';
/** The H1 whose section holds an episode's chapters table — see src/feeds/chapters.ts. */
const CHAPTERS_HEADING = 'chapters';

/**
 * An episode's chapters, read back out of its note's `# Chapters` table.
 *
 * Returns an empty list for a note that has no such section — an episode whose feed carried no
 * `<podcast:chapters>` element, one ingested before the section existed and not yet refreshed, or
 * one whose table the user removed. The panel draws no chapters tab in every one of those cases,
 * which is the same answer for all of them.
 */
async function readChapters(
	plugin: DownlinkPlugin,
	file: TFile,
	cache: CachedMetadata | null,
): Promise<PodcastChapter[]> {
	const markdown = await readBodySection(plugin, file, cache, CHAPTERS_HEADING);
	return markdown ? parseChaptersTable(markdown) : [];
}

/**
 * Reads just the `# Show Notes` section out of an episode note's body.
 *
 * The body is not Downlink's to interpret wholesale: refresh-feed.ts gives chapters and transcripts
 * their own H1 sections, and anything else in there is the user's own writing. So the slice runs
 * from the end of the Show Notes heading to the start of the next H1 (or the end of the file),
 * leaving every other section — Downlink's and the user's alike — out of the panel.
 *
 * Heading offsets come from the metadata cache rather than a hand-rolled scan for lines starting
 * with `# `, because the cache's parse already knows what isn't a heading: a `#` inside frontmatter,
 * inside a fenced code block, or inside the raw HTML a description arrives as.
 *
 * Returns undefined when there's no such section: an episode whose feed carried no description never
 * got one, and a user is free to rename or delete the heading afterwards.
 */
async function readBodySection(
	plugin: DownlinkPlugin,
	file: TFile,
	cache: CachedMetadata | null,
	headingName: string,
): Promise<string | undefined> {
	const headings = cache?.headings;
	if (!headings) return undefined;

	const section = headings.find(
		(heading) => heading.level === 1 && heading.heading.trim().toLowerCase() === headingName,
	);
	if (!section) return undefined;

	const start = section.position.end.offset;
	// The first H1 after it closes the section — chapters and transcripts get their own, and a
	// heading the user added is just as much a boundary.
	const end = headings.find(
		(heading) => heading.level <= 1 && heading.position.start.offset > start,
	)?.position.start.offset;

	const content = await plugin.app.vault.cachedRead(file);
	// The offsets come from a cache that could in principle predate an edit to the file. slice()
	// clamps out-of-range indices itself, and the trim turns a bad slice into an empty section —
	// which reads as "no section" — rather than a mangled render.
	const body = content.slice(start, end).trim();
	return body.length > 0 ? body : undefined;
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

function text(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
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

/**
 * Expands the stored ISO 3166-1 alpha-2 code ("US") to a country name ("United States"). The code
 * is what's kept in frontmatter — it's stable and filterable in Bases — while the panel is where a
 * human is reading, so it gets the readable form. Falls back to the raw code if the runtime can't
 * resolve it (Intl.DisplayNames returns the input verbatim for codes it doesn't recognize).
 */
function formatCountry(value: unknown): string | undefined {
	const code = text(value);
	if (!code) return undefined;
	try {
		return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) ?? code;
	} catch {
		return code;
	}
}

/**
 * Renders the date out of a stored `YYYY-MM-DDTHH:mm` timestamp in the reader's locale
 * ("Oct 30, 2022"). The time component is deliberately dropped: frontmatter keeps the full value
 * (it's Obsidian's sortable "Date & time" property shape — see parsePubDate in xpath-utils.ts), but
 * the minute an episode dropped is noise next to the day it did, in a panel that exists to be
 * skimmed.
 *
 * The components are pulled out of the string and fed to the Date constructor individually rather
 * than letting it parse the string: a bare `YYYY-MM-DD` is parsed as UTC midnight while a
 * `YYYY-MM-DDTHH:mm` is parsed as local, so the same feed date could otherwise render as two
 * different days depending on which shape the note happens to hold. Falls back to the raw value for
 * anything that doesn't match, since it's the user's frontmatter and may have been hand-edited to
 * any shape.
 */
function formatDate(value: unknown): string | undefined {
	// Normally a plain string: YAML's timestamp type requires seconds, so the `YYYY-MM-DDTHH:mm`
	// shape Downlink writes never parses into a Date. A note hand-edited down to a bare `YYYY-MM-DD`
	// does though — YAML reads that as a date at UTC midnight, which toISOString renders back to the
	// same calendar day.
	const raw = value instanceof Date ? value.toISOString() : text(value);
	if (!raw) return undefined;

	const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
	if (!parts) return raw;

	const [, year, month, day] = parts;
	const date = new Date(Number(year), Number(month) - 1, Number(day));
	if (Number.isNaN(date.getTime())) return raw;

	return date.toLocaleDateString(undefined, { dateStyle: 'medium' });
}

/** Title-cases a single lowercase feed token ("full" → "Full") for display. */
function capitalize(value: string | undefined): string | undefined {
	if (!value) return undefined;
	return value.charAt(0).toUpperCase() + value.slice(1);
}

/** The feed's channel/show note's frontmatter — what an item note borrows from the note that owns it
 *  (a show's cover, a channel's avatar), and what the playlists hub builds its whole card out of. */
function getChannelFrontmatter(plugin: DownlinkPlugin, feed: DownlinkFeed): Record<string, unknown> | undefined {
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const channelFile = channelEntry ? plugin.app.vault.getAbstractFileByPath(channelEntry.path) : undefined;
	if (!(channelFile instanceof TFile)) return undefined;

	return plugin.app.metadataCache.getFileCache(channelFile)?.frontmatter;
}

function getChannelFrontmatterField(plugin: DownlinkPlugin, feed: DownlinkFeed, key: string): string | undefined {
	return text(getChannelFrontmatter(plugin, feed)?.[key]);
}

/** Reads the index-aligned alternate-enclosure-type/-url Lists back into structured pairs
 *  (mirrors the flattening refresh-feed.ts does when writing them). */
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
