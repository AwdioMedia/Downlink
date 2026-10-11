// Joining a YouTube playlist marked as a podcast to the RSS podcast it mirrors.
//
// A playlist is where YouTube keeps a podcast — the Studio checkbox that puts a show in YouTube Music
// is per-playlist, and `is-podcast` records it. A channel can hold several (a network's channel often does),
// which is why the link lives on the **playlist** note and never on the channel's.
//
// **The note is the record.** The link is a `podcast` wikilink in the playlist note's own frontmatter,
// with nothing on the feed registry duplicating it — the principle the chapters table and season
// detection already follow, and what stops a second store disagreeing with the vault. Downlink writes
// it when the user asks and never re-derives it on a refresh, so a value they changed or cleared by hand
// stays changed or cleared.
//
// **Two doors, one writer.** The link is made from the channel's settings (one row per podcast playlist,
// a show picked for each) or from the show's (one toggle per podcast playlist in the vault), and both go
// through `writePodcastLinks`. It's many-to-many: several playlists can point at one show, and one show
// can tick several playlists — Slate keeps *Slow Burn* as one playlist per season.
//
// **The show note carries a mirror, not a second record.** `youtube-playlists` lists the podcast
// playlists whose `podcast` key points at the show. It exists because a property can be read in the
// properties panel and in Bases where a backlink can't, and it's a list because the relationship is. It
// is derived from the playlist notes on every podcast refresh — set-or-delete, the way a show's `network`
// is derived from where its folder sits — so a hand edit of it is overwritten; the place to change a link
// is the playlist note. It's also written the moment a link changes, from an overlay of what was just
// written over what the metadata cache says, because the cache catches up asynchronously and a re-read
// a moment after the write would see the old value. Both paths run one pure function over one ordering,
// so a refresh after a link rewrites nothing.
//
// **The videos follow.** Once a playlist is linked, each video in it is matched to the episode it is
// and linked in turn — see episode-video-link.ts, which both doors call after the mirror, and which a
// moved row hands its derived links to first. That pass is the one place the "never on a refresh"
// rule above reads differently, and it says why.

import { Notice, TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry } from '../types';
import { getFolderNote } from './folder-note';
import { aliasedWikilink, resolveLink, wikilinkTo } from '../utils/wikilinks';
import {
	PodcastPlaylistSuggestion,
	countMatchesForShow,
	suggestPodcastForVideos,
} from './podcast-playlist-match';
import { clearDerivedEpisodeLinks, syncEpisodeLinks } from './episode-video-link';
import { PlaylistMembership, playlistMembershipIndex, playlistVideoEntries } from './playlist-videos';

/** The frontmatter key holding a playlist note's link to its podcast. */
export const PODCAST_LINK_KEY = 'podcast';

/** The frontmatter key on a show note listing the podcast playlists that link to it — the mirror. */
export const LINKED_PLAYLISTS_KEY = 'youtube-playlists';

/**
 * What the user chose for each of a channel's podcast playlists: playlistId → the show's feed URL, or
 * `''` for "not linked", which clears the key rather than leaving a stale one.
 *
 * A playlist absent from the map was not asked about and is left exactly as it is.
 */
export type PodcastLinkChoices = Map<string, string>;

/**
 * One podcast playlist to ask the user about, with whatever is already known about it.
 *
 * Lives here rather than beside the modal that draws it, so `add-feed.ts` can describe the question it
 * wants asked without importing a dialog — the layering `AddFeedOptions.network` keeps.
 */
export interface PodcastPlaylistRow {
	playlistId: string;
	title: string;
	/** How many videos the playlist holds, for telling two similarly named rows apart. */
	itemCount?: number;
	/** What the note already says, so re-opening the picker shows the truth rather than a fresh guess. */
	currentFeedUrl?: string;
	/** Evidence-backed guess, used only where there's no existing link to preserve. */
	suggestion?: PodcastPlaylistSuggestion;
}

/**
 * A podcast playlist read off a tracked note, which knows the channel it belongs to.
 *
 * The base row doesn't, and doesn't need to: `add-feed.ts` builds rows from the API before any note
 * exists and hands the choices straight to `syncPlaylists`, which is already inside the channel. A
 * picker that lists every channel's playlists at once — the one that opens from a show's settings —
 * needs each row to say whose it is, both to label it and to find its note.
 */
export interface TrackedPodcastPlaylist extends PodcastPlaylistRow {
	channelFeedUrl: string;
	channelTitle: string;
	/** Where the note is, so a writer needn't go back through the manifest to find what it just read. */
	notePath: string;
}

/**
 * One playlist note's answer, as the mirror is built from it: where the note is, and which show it
 * points at — `''` for none.
 */
export interface PlaylistLinkState {
	/** The playlist's own id, which is how a caller with fresh membership in hand names it. */
	playlistId: string;
	notePath: string;
	feedUrl: string;
}

/**
 * Writes (or clears) a playlist note's `podcast` link, in place on a frontmatter object.
 *
 * Set-or-delete rather than add-only, because this only ever runs on an explicit choice: re-opening the
 * picker to move a playlist to a different show has to be able to move it, and picking "not linked" has
 * to be able to undo. What protects a hand-edited value is that no refresh calls this without a choice.
 */
export function applyPodcastLink(
	plugin: DownlinkPlugin,
	fm: Record<string, unknown>,
	notePath: string,
	feedUrl: string,
): void {
	const link = feedUrl ? podcastShowLink(plugin, feedUrl, notePath) : undefined;
	if (link) {
		fm[PODCAST_LINK_KEY] = link;
	} else {
		delete fm[PODCAST_LINK_KEY];
	}
}

/**
 * An aliased wikilink to a podcast show's folder note, or undefined if that note is gone.
 *
 * Aliased for the reason every link to a folder note is: the resolvable form ends in `index`, so a bare
 * one renders as the word "index" wherever Obsidian shows it.
 */
export function podcastShowLink(plugin: DownlinkPlugin, feedUrl: string, sourcePath: string): string | undefined {
	const show = plugin.feedRegistry.getByFeedUrl(feedUrl);
	if (!show || show.type !== 'podcast') return undefined;

	const file = getFolderNote(plugin, show);
	return file ? aliasedWikilink(plugin, file, sourcePath, show.title) : undefined;
}

/**
 * Which podcast each of this channel's playlist notes is currently linked to — playlistId → feed URL.
 *
 * Read back off the notes rather than from a store, because the notes are the record. The link is
 * resolved to a *feed* through the folder the target sits in (`getFeedContaining`), which is the same
 * derivation `feedNetworkPath` uses for a show's network: it means a show folder the user moved is still
 * recognized, and a link pointing at something that is no longer a tracked show simply doesn't appear.
 */
function readPodcastLinks(plugin: DownlinkPlugin, feed: DownlinkFeed): PodcastLinkChoices {
	const links: PodcastLinkChoices = new Map();

	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'youtube-playlist') continue;
		const file = plugin.manifestStore.fileOf(entry);
		if (!file) continue;

		const raw: unknown = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.[PODCAST_LINK_KEY];
		if (typeof raw !== 'string') continue;

		const target = resolveLink(plugin, raw, file.path);
		const show = target ? plugin.feedRegistry.getFeedContaining(target.path) : undefined;
		if (show?.type === 'podcast') links.set(entry.sourceId, show.feedUrl);
	}

	return links;
}

/**
 * The channel's playlists that YouTube says are podcasts, as rows to ask about.
 *
 * Read off the tracked notes rather than from the API: it's the vault's own answer, it needs no call, and
 * a picker that had to fetch before it could draw would open empty. Synchronous on purpose, so a caller
 * can use the count to decide whether its button is worth enabling before any await.
 *
 * Suggestions are deliberately not filled in here — see `withSuggestions`.
 */
export function trackedPodcastPlaylists(plugin: DownlinkPlugin, feed: DownlinkFeed): TrackedPodcastPlaylist[] {
	const links = readPodcastLinks(plugin, feed);
	const rows: TrackedPodcastPlaylist[] = [];

	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'youtube-playlist') continue;
		const file = plugin.manifestStore.fileOf(entry);
		if (!file) continue;

		const fm = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
		// `=== true` specifically: undefined means YouTube didn't say, which is not a yes.
		if (fm?.['is-podcast'] !== true) continue;

		rows.push({
			playlistId: entry.sourceId,
			title: typeof fm.title === 'string' ? fm.title : file.basename,
			itemCount: typeof fm['item-count'] === 'number' ? fm['item-count'] : undefined,
			currentFeedUrl: links.get(entry.sourceId),
			channelFeedUrl: feed.feedUrl,
			channelTitle: feed.title,
			notePath: file.path,
		});
	}

	return rows.sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * Every podcast playlist in the vault, across every channel — the list a show's own picker chooses from.
 *
 * Grouped by channel and then by title, so two channels' playlists of the same name sit apart rather
 * than interleaved. Synchronous for the reason `trackedPodcastPlaylists` is: the show's settings modal
 * decides whether its button is worth enabling off this count, before anything is awaited.
 */
export function trackedPodcastPlaylistsInVault(plugin: DownlinkPlugin): TrackedPodcastPlaylist[] {
	return plugin.feedRegistry
		.unique()
		.filter((feed) => feed.type === 'youtube')
		.flatMap((feed) => trackedPodcastPlaylists(plugin, feed))
		.sort((a, b) => a.channelTitle.localeCompare(b.channelTitle) || a.title.localeCompare(b.title));
}

/**
 * Fills in a suggested podcast for the rows that aren't linked yet.
 *
 * Split from `trackedPodcastPlaylists` because matching is async — it may read episode bodies — and the
 * caller wants the row count before it can await anything. Only unlinked rows are matched: a link the
 * note already carries is the answer, and spending a scan to second-guess it would be work done to
 * produce something that gets ignored.
 *
 * The video ids come from the video notes' own `playlists` keys, resolved back through the manifest, so
 * this costs no API call at all. It only sees videos the vault tracks — which after a library walk is
 * essentially the whole playlist.
 */
export async function withSuggestions(
	plugin: DownlinkPlugin,
	rows: TrackedPodcastPlaylist[],
): Promise<TrackedPodcastPlaylist[]> {
	const filled: TrackedPodcastPlaylist[] = [];
	// One scan across every channel in play, rather than one per row: membership is read off the video
	// notes, so asking row by row would walk each channel's library once per playlist it publishes.
	const index = playlistMembershipIndex(plugin, rows.map((row) => row.channelFeedUrl));

	for (const row of rows) {
		if (row.currentFeedUrl) {
			filled.push(row);
			continue;
		}
		const videoIds = trackedVideoIds(plugin, row.channelFeedUrl, row.playlistId, index);
		filled.push({ ...row, suggestion: await suggestPodcastForVideos(plugin, videoIds) });
	}

	return filled;
}

/**
 * Which of the vault's podcast playlists this show's episodes name, and how many episodes name each —
 * playlistId → matches, for the show's own picker to pre-tick.
 *
 * Every *unlinked* row is scored, even for a show that already has links: Season 1 being linked is no
 * reason not to suggest Season 2. "An existing link beats a suggestion" reads as two rules from this
 * end — a row already linked here is ticked because the note says so, not because anything was scored,
 * and a row linked to some *other* show is never proposed, since moving it is the user's call and the
 * dialog says what a move would do.
 */
export async function suggestPlaylistsForShow(
	plugin: DownlinkPlugin,
	show: DownlinkFeed,
	rows: TrackedPodcastPlaylist[],
): Promise<Map<string, number>> {
	const suggestions = new Map<string, number>();
	const index = playlistMembershipIndex(plugin, rows.map((row) => row.channelFeedUrl));

	for (const row of rows) {
		if (row.currentFeedUrl) continue;
		const videoIds = trackedVideoIds(plugin, row.channelFeedUrl, row.playlistId, index);
		const matches = await countMatchesForShow(plugin, show, videoIds);
		if (matches > 0) suggestions.set(row.playlistId, matches);
	}

	return suggestions;
}

/** The manifest entry of one playlist note, found through the channel it belongs to. */
function playlistEntry(
	plugin: DownlinkPlugin,
	channelFeedUrl: string,
	playlistId: string,
): DownlinkManifestEntry | undefined {
	return plugin.manifestStore
		.getByFeedUrl(channelFeedUrl)
		.find((entry) => entry.contentType === 'youtube-playlist' && entry.sourceId === playlistId);
}

/** The video ids a playlist holds, asked of the video notes — see playlist-videos.ts. */
function trackedVideoIds(
	plugin: DownlinkPlugin,
	channelFeedUrl: string,
	playlistId: string,
	index?: PlaylistMembership,
): Set<string> {
	const entry = playlistEntry(plugin, channelFeedUrl, playlistId);
	if (!entry) return new Set();
	return new Set(playlistVideoEntries(plugin, entry.path, index).map((video) => video.sourceId));
}

/**
 * Every podcast playlist's answer, as the mirror is built from it: where its note is and which show it
 * points at.
 *
 * Read off the cache through `trackedPodcastPlaylistsInVault`, so only playlists tracked with
 * `is-podcast: true` count — a `podcast` link hand-written onto some other playlist note shows in
 * backlinks and nowhere else. `overrides` is what a writer has just put on the notes, laid over the cache
 * because the cache catches up asynchronously: a re-read a moment after a write still sees the old value,
 * and a note created in the same pass isn't in it at all.
 */
export function playlistLinkStates(
	plugin: DownlinkPlugin,
	overrides?: Map<string, PlaylistLinkState>,
): PlaylistLinkState[] {
	const states = new Map<string, PlaylistLinkState>();

	for (const row of trackedPodcastPlaylistsInVault(plugin)) {
		states.set(row.playlistId, {
			playlistId: row.playlistId,
			notePath: row.notePath,
			feedUrl: row.currentFeedUrl ?? '',
		});
	}
	for (const [playlistId, state] of overrides ?? []) states.set(playlistId, state);

	return [...states.values()];
}

/**
 * Whether every playlist note's answer can be read yet — false while any tracked playlist note is
 * still unindexed by the metadata cache.
 *
 * Only the refresh-time derivation asks. It reads the cache alone, and a startup refresh can run
 * before the cache has caught up with the vault; reading "not indexed yet" as "not linked" would
 * clear every show's mirror for one cycle and put it back on the next. Leaving the key alone is the
 * safe direction, and it's the direction this errs in: a playlist note whose cache never resolves
 * holds the derivation still rather than having it write something it can't stand behind. The
 * immediate writers don't ask — a click has a warm cache, and add time covers its new notes with
 * overrides.
 */
export function playlistCacheReady(plugin: DownlinkPlugin): boolean {
	for (const entry of Object.values(plugin.manifestStore.toJSON())) {
		if (entry.contentType !== 'youtube-playlist') continue;
		const file = plugin.manifestStore.fileOf(entry);
		if (file && !plugin.app.metadataCache.getFileCache(file)) return false;
	}
	return true;
}

/**
 * The note paths of the playlists linking to a show, in the order they're written.
 *
 * Pure, and shared by the refresh and the immediate writers so the two produce the same bytes: a mirror
 * the refresh disagreed with would be rewritten on every refresh, which on a synced vault is churn.
 * Sorted with a bare `.sort()` — code-unit order — because `localeCompare` is ICU-dependent, and two
 * machines sharing a vault could otherwise order the same list two ways.
 */
export function linkedPlaylistPaths(states: PlaylistLinkState[], showFeedUrl: string): string[] {
	return states
		.filter((state) => state.feedUrl === showFeedUrl)
		.map((state) => state.notePath)
		.sort();
}

/**
 * Writes (or clears) a show note's mirror, in place on a frontmatter object.
 *
 * Plain wikilinks rather than aliased ones — the call the hub's `playlists` list makes — because a
 * playlist note is named for its playlist, so the bare link already reads. A target that no longer exists
 * is dropped rather than written as a dead link, and an empty list deletes the key rather than writing
 * `[]`: set-or-delete, as `network` is.
 */
export function applyLinkedPlaylists(
	plugin: DownlinkPlugin,
	fm: Record<string, unknown>,
	showNotePath: string,
	playlistPaths: string[],
): void {
	const links = playlistPaths
		.map((path) => wikilinkTo(plugin, path, showNotePath))
		.filter((link): link is string => link !== undefined);
	if (links.length > 0) {
		fm[LINKED_PLAYLISTS_KEY] = links;
	} else {
		delete fm[LINKED_PLAYLISTS_KEY];
	}
}

/**
 * Redoes the mirror on each named show, after its playlist links moved.
 *
 * Reads the vault once, then one frontmatter pass per show. Silent about a URL that names no tracked
 * podcast, or one with no folder note: there's nothing to mirror onto, and the caller has already
 * written the record.
 */
export async function syncLinkedPlaylistsOnShows(
	plugin: DownlinkPlugin,
	showFeedUrls: Iterable<string>,
	overrides: Map<string, PlaylistLinkState>,
): Promise<void> {
	const states = playlistLinkStates(plugin, overrides);

	for (const feedUrl of new Set(showFeedUrls)) {
		if (!feedUrl) continue;
		const show = plugin.feedRegistry.getByFeedUrl(feedUrl);
		if (!show || show.type !== 'podcast') continue;
		const file = getFolderNote(plugin, show);
		if (!file) continue;

		const paths = linkedPlaylistPaths(states, feedUrl);
		await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
			applyLinkedPlaylists(plugin, fm, file.path, paths);
		});
	}
}

/**
 * Writes choices onto the playlist notes that already exist — the one writer both doors go through.
 *
 * The counterpart to handing the same choices to `syncPlaylists` at add time, when the notes don't. One
 * frontmatter pass per changed playlist, and nothing is written for a row whose answer didn't move — a
 * refresh that rewrote every playlist note to change nothing is churn a synced vault pays for. The rows
 * are what was read off the notes a moment ago, so "didn't move" is judged against the note rather than
 * against whatever a dialog was seeded with.
 *
 * Then the mirror: every show a row with a choice pointed at before, or points at now — whether or
 * not the answer moved — gets its `youtube-playlists` redone from what was just written laid over the
 * cache (see `playlistLinkStates` for why the cache alone won't do). Redoing it for the unmoved rows
 * too is what makes Link the repair for a show note whose link predates the mirror. `alsoMirror` is
 * for a show the caller wants redone regardless of rows: the show's own door names itself.
 *
 * Always reports, even when nothing changed: from the show's side, nothing ticked with nothing linked is
 * a click that deserves an answer. The channel's side wants Skip to stay silent, and gets that from its
 * own wrapper rather than from a guard here.
 */
async function writePodcastLinks(
	plugin: DownlinkPlugin,
	rows: TrackedPodcastPlaylist[],
	choices: PodcastLinkChoices,
	alsoMirror: Iterable<string> = [],
): Promise<void> {
	let changed = 0;
	const overrides = new Map<string, PlaylistLinkState>();
	const affected = new Set<string>(alsoMirror);
	/** Rows whose answer moved off a show, with the show they left: their derived item links go too. */
	const moved: { state: PlaylistLinkState; previousFeedUrl: string }[] = [];

	for (const row of rows) {
		const chosen = choices.get(row.playlistId);
		if (chosen === undefined) continue;
		// Before the "didn't move" test, on purpose: the mirror is redone for the unmoved rows' shows
		// too, which is what lets Link repair a show note that has none.
		if (row.currentFeedUrl) affected.add(row.currentFeedUrl);
		if (chosen) affected.add(chosen);
		if (chosen === (row.currentFeedUrl ?? '')) continue;

		// Back through the record rather than the path the row remembers: the row was read off a note
		// that proved itself then, and the write asks it to again.
		const entry = plugin.manifestStore.getByPath(row.notePath);
		const file = entry ? plugin.manifestStore.fileOf(entry) : undefined;
		if (!file) continue;

		await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
			applyPodcastLink(plugin, fm, file.path, chosen);
		});
		changed++;

		const state: PlaylistLinkState = { playlistId: row.playlistId, notePath: file.path, feedUrl: chosen };
		overrides.set(row.playlistId, state);
		if (row.currentFeedUrl) moved.push({ state, previousFeedUrl: row.currentFeedUrl });
	}

	await syncLinkedPlaylistsOnShows(plugin, affected, overrides);

	new Notice(
		changed === 0
			? 'Downlink: no podcast links changed.'
			: `Downlink: updated ${changed} podcast link${changed === 1 ? '' : 's'}.`,
	);

	// Then the item level, now rather than on a later refresh — see episode-video-link.ts. A moved
	// row's derived links go first, so its videos are free to be tried against the show they now
	// belong to. Its own catch: the record and its mirror are written by this point.
	try {
		for (const { state, previousFeedUrl } of moved) {
			const previous = plugin.feedRegistry.getByFeedUrl(previousFeedUrl);
			if (previous?.type === 'podcast') await clearDerivedEpisodeLinks(plugin, state, previous);
		}
		const states = playlistLinkStates(plugin, overrides);
		for (const feedUrl of affected) {
			const show = feedUrl ? plugin.feedRegistry.getByFeedUrl(feedUrl) : undefined;
			if (show?.type === 'podcast') await syncEpisodeLinks(plugin, show, { states });
		}
	} catch (error) {
		console.error('[Downlink] Failed to link videos to episodes:', error);
	}
}

/**
 * The channel's door: applies what its picker resolved, onto this channel's own playlist notes.
 *
 * An empty map is Skip, and Skip is silent — it's the same "nothing was asked about" the add-time path
 * hands to `syncPlaylists`. Only the playlists tracked as podcasts are considered, which is every row
 * the picker could have asked about; one that stopped being a podcast between the dialog opening and
 * Link is left alone. Rows are re-read here rather than carried over from the dialog, so a note edited
 * meanwhile is compared against what it says now.
 */
export async function applyPodcastLinkChoices(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	choices: PodcastLinkChoices,
): Promise<void> {
	if (choices.size === 0) return;
	await writePodcastLinks(plugin, trackedPodcastPlaylists(plugin, feed), choices);
}

/**
 * The show's door: links every ticked playlist to this show and clears every unticked one that was
 * linked here.
 *
 * Ticked means linked here, moving the playlist off another show if that's where it was — the dialog
 * warned. Unticked and linked here means cleared: the picker offered it and the user said no. Unticked
 * and anywhere else is left alone, because the show's picker was never asked about a link that isn't its
 * own. An empty set with nothing linked here writes no playlist note, and the Notice says as much —
 * but the show's own mirror is still redone, so the note agrees with the rows either way.
 */
export async function applyPlaylistLinksForShow(
	plugin: DownlinkPlugin,
	show: DownlinkFeed,
	checked: Set<string>,
): Promise<void> {
	const rows = trackedPodcastPlaylistsInVault(plugin);
	const choices: PodcastLinkChoices = new Map();

	for (const row of rows) {
		if (checked.has(row.playlistId)) {
			choices.set(row.playlistId, show.feedUrl);
		} else if (row.currentFeedUrl === show.feedUrl) {
			choices.set(row.playlistId, '');
		}
	}

	await writePodcastLinks(plugin, rows, choices, [show.feedUrl]);
}

/**
 * Clears every link Downlink made for this show's linked playlists and scores every video again — the
 * show's Relink button.
 *
 * A linked video is never re-scored (see episode-video-link.ts), which is what protects a hand edit
 * and what leaves a wrong link standing after the rule that made it is fixed; and removing the key by
 * hand reads as "the user removed it", which is left alone too. So this is the one gesture that
 * re-opens the question: derived links go, the stamps and suggestions with them, and the pass runs as
 * if for the first time under whatever the show's link mode is now. Links the user wrote themselves
 * carry no stamp and are kept. One Notice for the whole of it, which is why the pass is told not to.
 */
export async function relinkEpisodeVideos(plugin: DownlinkPlugin, show: DownlinkFeed): Promise<void> {
	if (show.type !== 'podcast') return;
	try {
		const states = playlistLinkStates(plugin);
		let cleared = 0;
		for (const state of states) {
			if (state.feedUrl !== show.feedUrl) continue;
			cleared += await clearDerivedEpisodeLinks(plugin, state, show);
		}
		const { linked, suggested } = await syncEpisodeLinks(plugin, show, { states }, false);
		new Notice(
			`Downlink: cleared ${cleared} video link${cleared === 1 ? '' : 's'} · linked ${linked} · ` +
				`${suggested} suggested to review.`,
		);
	} catch (error) {
		console.error('[Downlink] Failed to relink videos to episodes:', error);
		new Notice('Downlink: relinking failed — see the developer console.');
	}
}
