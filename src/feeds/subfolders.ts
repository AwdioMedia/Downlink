// Where an item note is filed inside its feed's folder.
//
// A feed owns one folder; until now every episode note in it was a sibling of every other, which
// works until a show has a few hundred of them and the file explorer becomes a wall. The note-dates
// pass (src/feeds/note-dates.ts) already puts that wall in release order — this is the other half,
// breaking it into folders small enough to read. A YouTube channel has had the same wall since the
// uploads-playlist walk started landing whole libraries.
//
// Three structures and no more. Volumes ("Episodes 101-200") was specified and dropped: it needs a
// rank per episode, and the only honest sources for one are `<itunes:episode>`, which a great many
// feeds don't publish, and position within the feed's window, which slides. A folder boundary that
// moves depending on how much of a feed the publisher happens to be serving is worse than no folder.
//
// **The two mediums share the question and differ in the vocabulary.** Both get an option list, a
// vault default and a per-feed override; a channel's list is Year and None, because a video carries
// no season and `Season` there would be an option that could never do anything (see ROADMAP.md,
// YouTube Shows — it is absent rather than disabled, the way the network picker is absent for a
// channel). A channel also has an axis a podcast doesn't: `Shorts`, which is not a structure and
// has no picker, because a short is a short. It wins over whatever the structure says, so
// `videoSubfolder` answers both in one place and creation and the reorganize pass can't disagree.
//
// This module owns the option lists the way refresh-scheduler.ts owns REFRESH_INTERVAL_OPTIONS and
// media-player.ts owns SKIP_INTERVAL_OPTIONS: the settings tab, the add-feed picker and the feed
// settings modal all read them, so none of them can drift from the others.

import {
	DownlinkFeed,
	DownlinkFeedType,
	DownlinkSubfolderStructure,
	DownlinkYouTubeSubfolderStructure,
	PodcastEpisode,
	YouTubeVideo,
} from '../types';

export const SUBFOLDER_STRUCTURE_OPTIONS: { value: DownlinkSubfolderStructure; label: string }[] = [
	{ value: 'seasons', label: 'Season' },
	{ value: 'years', label: 'Year' },
	{ value: 'flat', label: 'None' },
];

/**
 * What a channel can be filed by — the same list without Season.
 *
 * Absent rather than present-and-disabled, which is the opposite of what the feed settings modal does
 * to a podcast that publishes no seasons. The difference is what the greyed-out row would be *saying*:
 * for that show it answers the question ("this feed has none"), where for a channel it would answer a
 * question nobody asked about a medium that has no such concept at all. Derived from the list above
 * rather than spelled again, so a label edited there can't leave the two disagreeing.
 */
export const YOUTUBE_SUBFOLDER_STRUCTURE_OPTIONS: { value: DownlinkSubfolderStructure; label: string }[] =
	SUBFOLDER_STRUCTURE_OPTIONS.filter((option) => option.value !== 'seasons');

/**
 * The vault-wide defaults, one per medium.
 *
 * Structural rather than `DownlinkSettings`, so this module needn't import settings.ts — which
 * imports this one for the option lists above.
 */
export interface SubfolderDefaults {
	subfolderStructure: DownlinkSubfolderStructure;
	youtubeSubfolderStructure: DownlinkYouTubeSubfolderStructure;
}

/** The structures this medium offers at all. */
export function subfolderStructureOptions(
	type: DownlinkFeedType,
): { value: DownlinkSubfolderStructure; label: string }[] {
	return type === 'youtube' ? YOUTUBE_SUBFOLDER_STRUCTURE_OPTIONS : SUBFOLDER_STRUCTURE_OPTIONS;
}

/**
 * The vault default in force for this medium.
 *
 * Two settings rather than one, because one of them has a member the other medium can't express: a
 * shared default of `seasons` would leave every channel inheriting a structure that files nothing,
 * and a feed dropdown marking "(default)" against a row that isn't in its own list. Paired with
 * `subfolderStructureFor` at every call site, and the two are always read together.
 */
export function vaultSubfolderDefault(
	defaults: SubfolderDefaults,
	type: DownlinkFeedType,
): DownlinkSubfolderStructure {
	return type === 'youtube' ? defaults.youtubeSubfolderStructure : defaults.subfolderStructure;
}

/**
 * The structures a *feed's* own dropdown offers: this medium's own list, with the one matching the
 * vault default naming itself.
 *
 * Three entries rather than four (two rather than three for a channel). A separate "Use default
 * (Season)" row sat directly above a "Season" row that files this show's episodes identically, and the
 * only difference between them — whether the feed follows the vault default when that default later
 * changes — is invisible in a dropdown. Merging them keeps the behaviour (see
 * `storedSubfolderStructure`) and drops the duplicate row. It also closes a hole: the feed settings
 * modal disables `seasons` for a show that publishes none, and the separate "Use default (Season)" row
 * stayed selectable straight past it.
 *
 * The global settings' own dropdowns read the option lists unmarked — they *are* the defaults, so
 * there's nothing there to point at.
 */
export function subfolderStructureChoices(
	type: DownlinkFeedType,
	vaultDefault: DownlinkSubfolderStructure,
): { value: DownlinkSubfolderStructure; label: string }[] {
	return subfolderStructureOptions(type).map((option) => ({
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
 *
 * The default is the medium's own — pair this with `vaultSubfolderDefault(settings, feed.type)`.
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
 *
 * Podcasts only, and it has no channel counterpart because it needs none: `years` always does
 * something for a channel that has published anything, so there is nothing for an add to refuse.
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
 * A name rather than a structure, because there is nothing to choose: a short is a short. The year
 * structure beside it is a choice with two defensible answers; this is one answer, so no setting on
 * the feed, no vault default and no dropdown.
 */
export const SHORTS_FOLDER_NAME = 'Shorts';

/**
 * The folder this video belongs in, relative to its channel's own folder — `'Shorts'`, `'2024'`, or
 * `''` for the channel folder itself.
 *
 * **The shorts axis wins, and `Shorts/` is one flat folder.** The two are different questions — one is
 * "what kind", the other is "when" — and the three ways to compose them were `Shorts/`,
 * `Shorts/2024/` and `2024/Shorts/`. `Shorts/` stands for YouTube's own Shorts tab, and a tab is one
 * list; giving it years would put a channel's shorts two levels down and make it a folder of folders,
 * which is a different thing from what it stands for. The accepted cost is that a channel with eight
 * hundred shorts still has one long list in there — see ROADMAP.md, which keeps that as the residue.
 *
 * Because a short never lands in a year folder, the shorts sweep's containment test did **not** have
 * to widen for this: nothing creates one there and the reorganize pass never moves one there.
 *
 * `=== true`, never truthiness. `isShort` is undefined for a back-catalogue video whose shorts lookup
 * couldn't answer (see `fetchShortVideoIds`), and "didn't find out" has to file by the structure like
 * any other video rather than read as "not a short" — the same distinction `applyItemFrontmatter`
 * makes when it declines to write the key at all rather than writing a `false` it can't stand behind.
 */
export function videoSubfolder(
	structure: DownlinkSubfolderStructure,
	video: Pick<YouTubeVideo, 'isShort' | 'publishedAt'>,
): string {
	if (video.isShort === true) return SHORTS_FOLDER_NAME;

	switch (structure) {
		case 'years':
			return yearFolderName(video.publishedAt);
		// No control can set `seasons` for a channel — it isn't in YOUTUBE_SUBFOLDER_STRUCTURE_OPTIONS
		// and the type on the setting excludes it — so this is only ever reached through a hand-edited
		// data.json. Filing at the channel root is what `seasons` amounts to for a video today, and it
		// becomes real rather than `''` if YouTube Shows ever ship (ROADMAP.md). A `switch` rather than
		// an `=== 'years'` so a fourth structure is a compile error here.
		case 'seasons':
		case 'flat':
			return '';
	}
}

/**
 * Whether this note is a short — what the sweep asks, independent of any structure.
 *
 * Off the note's own frontmatter for the reason `noteSubfolder` is: the note is the record. It matters
 * more here than it does for a season, because a walked video's `isShort` is only ever seen on the
 * pass that created its note — the Atom window can never re-reach it, so the note is the only place
 * that value still exists.
 */
export function noteIsShort(frontmatter: Record<string, unknown> | undefined): boolean {
	return frontmatter?.['is-short'] === true;
}

/**
 * `videoSubfolder` asked of a note rather than of a feed item — what the reorganize pass reads for a
 * channel. Same precedence: the shorts axis first, then the structure.
 */
export function noteVideoSubfolder(
	structure: DownlinkSubfolderStructure,
	frontmatter: Record<string, unknown> | undefined,
): string {
	if (noteIsShort(frontmatter)) return SHORTS_FOLDER_NAME;

	switch (structure) {
		case 'years':
			return yearFolderName(frontmatter?.published);
		case 'seasons':
		case 'flat':
			return '';
	}
}

/**
 * Every folder name a structure can produce, as a test — what the reorganize pass uses to tell a
 * folder it made from one the user made.
 *
 * Deliberately covers all three structures at once rather than only the active one, and both mediums
 * at once rather than the one being reorganized: switching from Season to Year has to be able to empty
 * the season folders it's leaving behind, and `Season N` simply never matches a channel's folder.
 *
 * `Shorts` is deliberately **not** here, and neither is `Playlists`. This is the test `pruneEmptyFolders`
 * trashes an empty folder on, so every name it accepts is a name Downlink claims the right to delete —
 * and a show whose author happens to keep a `Shorts` folder of their own inside it is not Downlink's to
 * tidy away. Keeping `Shorts` out is also what stops a reorganize dragging a note out of it: it isn't a
 * managed location, so the sweep stays the only thing that files shorts, and only ever inward.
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
