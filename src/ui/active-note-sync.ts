// Keeps the sidebar player passively in sync with whatever Downlink-tracked note is active:
// podcast/YouTube episodes load into the player, podcast-show/youtube-channel notes render a
// non-playable info card. Never forces the sidebar open — if it's closed, this no-ops, so
// browsing unrelated notes never pops a panel open uninvited.

import { CachedMetadata, TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed } from '../types';
import { MediaPlayerView, MEDIA_PLAYER_VIEW_TYPE, PlayerMetaRow } from './media-player-view';
import { formatDuration } from '../utils/duration';

export function registerActiveNoteSync(plugin: DownlinkPlugin): void {
	plugin.registerEvent(
		plugin.app.workspace.on('file-open', (file) => {
			if (file) syncNoteToPlayer(plugin, file);
		}),
	);
}

/**
 * Syncs the sidebar player to a specific note. Exported so callers that reveal/create the
 * player leaf outside of a 'file-open' event (e.g. the "Open media player" command, run while
 * a Downlink note is already active) can sync it to whatever's already open — revealing a leaf
 * doesn't itself fire 'file-open', so without this the freshly-opened view just sits empty
 * until the next navigation.
 */
export function syncNoteToPlayer(plugin: DownlinkPlugin, file: TFile): void {
	const entry = plugin.manifestStore.getByPath(file.path);
	if (!entry) return;

	const [leaf] = plugin.app.workspace.getLeavesOfType(MEDIA_PLAYER_VIEW_TYPE);
	const view = leaf?.view;
	if (!(view instanceof MediaPlayerView)) return;

	const cache = plugin.app.metadataCache.getFileCache(file);
	const fm = cache?.frontmatter;
	if (!fm) return;

	switch (entry.contentType) {
		case 'podcast-episode': {
			const feed = plugin.feedRegistry.getByFeedUrl(entry.feedUrl);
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
					channelImageUrl: feed ? getChannelFrontmatterField(plugin, feed, 'image-url') : undefined,
					rows: episodeRows(fm, file.path),
					notes: {
						markdown: readBodySection(plugin, file, cache, SHOW_NOTES_HEADING),
						sourcePath: file.path,
						label: 'Show notes',
					},
				},
			);
			break;
		}
		case 'youtube-video': {
			view.loadYouTubeVideo(
				{
					videoId: entry.sourceId,
					title: String(fm.title ?? file.basename),
				},
				{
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
			view.showChannelInfo({
				title: String(fm.title ?? file.basename),
				imageUrl: fm['image-url'] as string | undefined,
				description: fm.description as string | undefined,
				rows: podcastShowRows(fm),
			});
			break;
		}
		case 'youtube-channel': {
			view.showChannelInfo({
				title: String(fm.title ?? file.basename),
				imageUrl: fm['image-url'] as string | undefined,
				avatar: true,
				subtitle: fm.handle as string | undefined,
				subtitleUrl: fm['channel-url'] as string | undefined,
				description: fm.description as string | undefined,
				rows: youTubeChannelRows(fm),
			});
			break;
		}
	}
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
function episodeRows(fm: Record<string, unknown>, sourcePath: string): PlayerMetaRow[] {
	const rows: PlayerMetaRow[] = [];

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
function youTubeVideoRows(fm: Record<string, unknown>, sourcePath: string): PlayerMetaRow[] {
	const rows: PlayerMetaRow[] = [];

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
function wikilinkRow(label: string, value: unknown, sourcePath: string): PlayerMetaRow | undefined {
	const raw = text(value)?.trim();
	if (!raw) return undefined;

	const linktext = /^\[\[(.+)\]\]$/.exec(raw)?.[1];
	if (!linktext) return { label, value: raw };

	// Split on the first pipe only — an alias may itself contain pipes, and everything before the
	// first one is the part openLinkText resolves.
	const pipeIndex = linktext.indexOf('|');
	const target = pipeIndex === -1 ? linktext : linktext.slice(0, pipeIndex);
	const alias = pipeIndex === -1 ? undefined : linktext.slice(pipeIndex + 1);

	return { label, value: alias?.trim() || target, link: { target, sourcePath } };
}

function podcastShowRows(fm: Record<string, unknown>): PlayerMetaRow[] {
	const rows: PlayerMetaRow[] = [];
	pushRow(rows, 'Author', text(fm.author));
	pushRow(rows, 'Categories', Array.isArray(fm.categories) ? fm.categories.join(', ') : undefined);
	if (typeof fm.explicit === 'boolean') pushRow(rows, 'Rating', fm.explicit ? 'Explicit' : 'Clean');
	pushRow(rows, 'Type', text(fm.type));
	return rows;
}

/**
 * The YouTube channel card's detail rows, in the order they're displayed. Everything above these
 * rows (avatar, title, handle, description) is rendered structurally by the view; this covers the
 * rest: country, created, subscribers, videos, views, channel ID.
 *
 * Any row whose frontmatter key is absent is simply skipped — a channel note ingested before the
 * Data API became mandatory has none of these keys until its next refresh writes them.
 */
function youTubeChannelRows(fm: Record<string, unknown>): PlayerMetaRow[] {
	const rows: PlayerMetaRow[] = [];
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
	pushRow(rows, 'Channel ID', text(fm['channel-id']));
	return rows;
}

function pushRow(rows: PlayerMetaRow[], label: string, value: string | undefined): void {
	if (value) rows.push({ label, value });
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

function getChannelFrontmatterField(plugin: DownlinkPlugin, feed: DownlinkFeed, key: string): string | undefined {
	const channelEntry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const channelFile = channelEntry ? plugin.app.vault.getAbstractFileByPath(channelEntry.path) : undefined;
	if (!(channelFile instanceof TFile)) return undefined;

	const value = plugin.app.metadataCache.getFileCache(channelFile)?.frontmatter?.[key] as unknown;
	return typeof value === 'string' ? value : undefined;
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
