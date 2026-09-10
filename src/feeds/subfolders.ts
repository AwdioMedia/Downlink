// Where an item note is filed inside its feed's folder.
//
// A feed owns one folder; until now every episode note in it was a sibling of every other, which
// works until a show has a few hundred of them and the file explorer becomes a wall. The note-dates
// pass (src/feeds/note-dates.ts) already puts that wall in release order — this is the other half,
// breaking it into folders small enough to read. A YouTube channel has had the same wall since the
// uploads-playlist walk started landing whole libraries, and `Shorts` is the first cut through it.
//
// Three structures and no more. Volumes ("Episodes 101-200") was specified and dropped: it needs a
// rank per episode, and the only honest sources for one are `<itunes:episode>`, which a great many
// feeds don't publish, and position within the feed's window, which slides. A folder boundary that
// moves depending on how much of a feed the publisher happens to be serving is worse than no folder.
//
// The two mediums part company on whether there is a question to ask at all. A podcast episode's
// folder is a choice with three defensible answers, so it gets an option list, a vault default and a
// per-feed override; a video's is not, so `videoSubfolder` takes no structure and reads no setting.
//
// This module owns the option list the way refresh-scheduler.ts owns REFRESH_INTERVAL_OPTIONS and
// media-player.ts owns SKIP_INTERVAL_OPTIONS: the settings tab, the add-feed picker and the feed
// settings modal all read it, so none of them can drift from the others.

import { DownlinkFeed, DownlinkSubfolderStructure, PodcastEpisode, YouTubeVideo } from '../types';

export const SUBFOLDER_STRUCTURE_OPTIONS: { value: DownlinkSubfolderStructure; label: string }[] = [
	{ value: 'seasons', label: 'Season' },
	{ value: 'years', label: 'Year' },
	{ value: 'flat', label: 'None' },
];

/**
 * The structures a *feed's* own dropdown offers: the same three, with the one matching the vault
 * default naming itself.
 *
 * Three entries rather than four. A separate "Use default (Season)" row sat directly above a
 * "Season" row that files this show's episodes identically, and the only difference between them —
 * whether the feed follows the vault default when that default later changes — is invisible in a
 * dropdown. Merging them keeps the behaviour (see `storedSubfolderStructure`) and drops the
 * duplicate row. It also closes a hole: the feed settings modal disables `seasons` for a show that
 * publishes none, and the separate "Use default (Season)" row stayed selectable straight past it.
 *
 * The global setting's own dropdown reads SUBFOLDER_STRUCTURE_OPTIONS unmarked — it *is* the default,
 * so there's nothing there to point at.
 */
export function subfolderStructureChoices(
	vaultDefault: DownlinkSubfolderStructure,
): { value: DownlinkSubfolderStructure; label: string }[] {
	return SUBFOLDER_STRUCTURE_OPTIONS.map((option) => ({
		value: option.value,
		label: option.value === vaultDefault ? `${option.label} (default)` : option.label,
	}));
}

/**
 * What to store on the feed for a picked structure — nothing when it's the vault default, so the
 * feed keeps inheriting.
 *
 * One consequence, and it's the trade that buys the duplicate row back: a feed can't be *pinned* to
 * a value equal to the current vault default, because picking that entry means inherit. The two
 * behave identically until the vault default next changes, and a feed already pinned that way (the
 * seasonless re-choice writes one) keeps its pin until the user touches the dropdown.
 */
export function storedSubfolderStructure(
	picked: DownlinkSubfolderStructure,
	vaultDefault: DownlinkSubfolderStructure,
): DownlinkSubfolderStructure | undefined {
	return picked === vaultDefault ? undefined : picked;
}

/**
 * This feed's structure: its own override, or the vault default it inherits.
 *
 * `??`, never `||` — the same trap `embedsSourceXml` documents. There's no falsy member of this union
 * today, but a `||` here is a bug waiting for the first one, and the two helpers should read alike.
 */
export function subfolderStructureFor(
	feed: Pick<DownlinkFeed, 'subfolderStructure'>,
	vaultDefault: DownlinkSubfolderStructure,
): DownlinkSubfolderStructure {
	return feed.subfolderStructure ?? vaultDefault;
}

/**
 * Whether a feed publishes season metadata at all.
 *
 * What the add-feed flow checks before letting a user file a show by season — a show with none would
 * get one folderless folder scheme and no explanation of why. See src/ui/seasonless-feed-modal.ts.
 */
export function feedPublishesSeasons(episodes: PodcastEpisode[]): boolean {
	return episodes.some((episode) => seasonFolderName(episode.seasonNumber) !== '');
}

/**
 * The folder this episode belongs in, relative to its feed's own folder — `'Season 3'`, `'2024'`, or
 * `''` for the feed folder itself.
 *
 * `''` is the answer for every episode the structure can't place, not an error: an episode with no
 * season sits at the feed root beside the season folders. Trailers and bonuses routinely have none,
 * and inventing a "Season 0" or an "Unsorted" for them files them somewhere that reads as a mistake.
 */
export function episodeSubfolder(
	structure: DownlinkSubfolderStructure,
	episode: Pick<PodcastEpisode, 'seasonNumber' | 'pubDate'>,
): string {
	switch (structure) {
		case 'seasons':
			return seasonFolderName(episode.seasonNumber);
		case 'years':
			return yearFolderName(episode.pubDate);
		case 'flat':
			return '';
	}
}

/**
 * The same question asked of a note rather than of a feed item — what the reorganize pass reads.
 *
 * Off the note's own frontmatter, deliberately: a feed's window doesn't reach a back catalogue, and a
 * season number or date the user corrected by hand is the one that should decide where the note goes.
 * The same argument syncNoteDates makes for reading `published` off the note.
 */
export function noteSubfolder(
	structure: DownlinkSubfolderStructure,
	frontmatter: Record<string, unknown> | undefined,
): string {
	if (!frontmatter) return '';
	switch (structure) {
		case 'seasons':
			return seasonFolderName(frontmatter['season-number']);
		case 'years':
			return yearFolderName(frontmatter.published);
		case 'flat':
			return '';
	}
}

/**
 * The folder inside a channel's own folder that holds its Shorts.
 *
 * A name rather than a structure, because there is nothing to choose: a short is a short. Podcast
 * episodes get a picker because "by season" and "by year" are two defensible answers to one question;
 * here there is one answer, so no setting on the feed, no vault default and no dropdown.
 */
export const SHORTS_FOLDER_NAME = 'Shorts';

/**
 * The folder this video belongs in, relative to its channel's own folder — `'Shorts'` or `''`.
 *
 * YouTube gives shorts a tab of their own beside a channel's videos and playlists, and they are the
 * one part of a library that reads as a different kind of thing; the folder is that tab. Everything
 * else stays at the channel root, which is what `''` means here exactly as it does for an episode with
 * no season.
 *
 * `=== true`, never truthiness. `isShort` is undefined for a back-catalogue video whose shorts lookup
 * couldn't answer (see `fetchShortVideoIds`), and "didn't find out" has to file at the channel root
 * rather than read as "not a short" — the same distinction `applyItemFrontmatter` makes when it
 * declines to write the key at all rather than writing a `false` it can't stand behind.
 */
export function videoSubfolder(video: Pick<YouTubeVideo, 'isShort'>): string {
	return video.isShort === true ? SHORTS_FOLDER_NAME : '';
}

/**
 * The same question asked of a note rather than of a feed item — what the shorts sweep reads.
 *
 * Off the note's own frontmatter for the reason `noteSubfolder` is: the note is the record. It matters
 * more here than it does for a season, because a walked video's `isShort` is only ever seen on the
 * pass that created its note — the Atom window can never re-reach it, so the note is the only place
 * that value still exists.
 */
export function noteVideoSubfolder(frontmatter: Record<string, unknown> | undefined): string {
	return frontmatter?.['is-short'] === true ? SHORTS_FOLDER_NAME : '';
}

/**
 * Every folder name a structure can produce, as a test — what the reorganize pass uses to tell a
 * folder it made from one the user made.
 *
 * Deliberately covers all three structures at once rather than only the active one: switching from
 * Season to Year has to be able to empty the season folders it's leaving behind.
 *
 * `Shorts` is deliberately **not** here, and neither is `Playlists`. This is the test `pruneEmptyFolders`
 * trashes an empty folder on, so every name it accepts is a name Downlink claims the right to delete —
 * and a show whose author happens to keep a `Shorts` folder of their own inside it is not Downlink's to
 * tidy away. The shorts sweep carries its own containment test for the same reason.
 */
export function isStructureFolderName(name: string): boolean {
	return /^Season \d+$/.test(name) || /^\d{4}$/.test(name);
}

/**
 * `value` read as a season number, or undefined when it can't be one.
 *
 * The integer test is not paranoia: `queryNumber` returns whatever `Number()` makes of the tag's
 * text, so a feed publishing `<itunes:season>2.5</itunes:season>` or a negative gets through parsing
 * intact — and a folder called `Season 2.5` would then sit in the explorer forever. Apple specifies
 * a **non-zero integer** for the tag, so this is the spec's own rule rather than an invented one.
 *
 * Takes `unknown` because it reads two different things: a number off a parsed feed, and whatever a
 * note's `season-number` frontmatter holds, which the user is free to have typed a string into.
 *
 * Exported because the parser needs exactly this rule to decide which season tag to believe — see
 * `resolveSeason` in podcast-rss-parser.ts. One definition, so the tag that gets stored and the
 * folder it gets filed into can't disagree about what a season is.
 */
export function seasonNumberOf(value: unknown): number | undefined {
	const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
	return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** `Season 3`, or `''` for anything that isn't a season number. */
function seasonFolderName(season: unknown): string {
	const value = seasonNumberOf(season);
	return value === undefined ? '' : `Season ${value}`;
}

/**
 * `2024`, or `''` when there's no usable date.
 *
 * By regex rather than `slice(0, 4)`, because `parsePubDate` passes an unparseable publisher string
 * through untouched — the value is only date-shaped when it actually parsed, and a folder named after
 * the first four characters of "Coming soon!" is the failure that produces.
 */
function yearFolderName(published: unknown): string {
	const raw = published instanceof Date ? published.toISOString() : typeof published === 'string' ? published : '';
	return /^(\d{4})-\d{2}-\d{2}/.exec(raw)?.[1] ?? '';
}
