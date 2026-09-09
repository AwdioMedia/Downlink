// Joining a YouTube playlist marked as a podcast to the RSS podcast it mirrors.
//
// A playlist is where YouTube keeps a podcast — the Studio checkbox that puts a show in YouTube Music
// is per-playlist, and `is-podcast` records it. A channel can hold several (see @PushkinPods/podcasts),
// which is why the link lives on the **playlist** note and never on the channel's.
//
// **The note is the record.** The link is a `podcast` wikilink in the playlist note's own frontmatter,
// with nothing on the feed registry duplicating it — the principle the chapters table and season
// detection already follow, and what stops a second store disagreeing with the vault. Downlink writes
// it when the user asks and never re-derives it on a refresh, so a value they changed or cleared by hand
// stays changed or cleared.
//
// No reciprocal key on the show note: it's a wikilink, so Obsidian's backlinks already give the reverse
// direction — the same argument playlist membership makes for not writing a `playlists` key per video.

import { Notice, TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed } from '../types';
import { getFolderNote } from './folder-note';
import { aliasedWikilink } from '../utils/wikilinks';
import { PodcastPlaylistSuggestion, suggestPodcastForVideos } from './podcast-playlist-match';

/** The frontmatter key holding a playlist note's link to its podcast. */
export const PODCAST_LINK_KEY = 'podcast';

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
export function readPodcastLinks(plugin: DownlinkPlugin, feed: DownlinkFeed): PodcastLinkChoices {
	const links: PodcastLinkChoices = new Map();

	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'youtube-playlist') continue;
		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;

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
export function trackedPodcastPlaylists(plugin: DownlinkPlugin, feed: DownlinkFeed): PodcastPlaylistRow[] {
	const links = readPodcastLinks(plugin, feed);
	const rows: PodcastPlaylistRow[] = [];

	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'youtube-playlist') continue;
		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;

		const fm = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
		// `=== true` specifically: undefined means YouTube didn't say, which is not a yes.
		if (fm?.['is-podcast'] !== true) continue;

		rows.push({
			playlistId: entry.sourceId,
			title: typeof fm.title === 'string' ? fm.title : file.basename,
			itemCount: typeof fm['item-count'] === 'number' ? fm['item-count'] : undefined,
			currentFeedUrl: links.get(entry.sourceId),
		});
	}

	return rows.sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * Fills in a suggested podcast for the rows that aren't linked yet.
 *
 * Split from `trackedPodcastPlaylists` because matching is async — it may read episode bodies — and the
 * caller wants the row count before it can await anything. Only unlinked rows are matched: a link the
 * note already carries is the answer, and spending a scan to second-guess it would be work done to
 * produce something that gets ignored.
 *
 * The video ids come from the playlist note's own `videos` list, resolved back through the manifest, so
 * this costs no API call at all. It only sees videos the vault tracks — which after a library walk is
 * essentially the whole playlist.
 */
export async function withSuggestions(
	plugin: DownlinkPlugin,
	rows: PodcastPlaylistRow[],
	feed: DownlinkFeed,
): Promise<PodcastPlaylistRow[]> {
	const filled: PodcastPlaylistRow[] = [];

	for (const row of rows) {
		if (row.currentFeedUrl) {
			filled.push(row);
			continue;
		}
		const videoIds = trackedVideoIds(plugin, feed, row.playlistId);
		filled.push({ ...row, suggestion: await suggestPodcastForVideos(plugin, videoIds) });
	}

	return filled;
}

/** The video ids a playlist note's `videos` list names, resolved through the manifest. */
function trackedVideoIds(plugin: DownlinkPlugin, feed: DownlinkFeed, playlistId: string): Set<string> {
	const ids = new Set<string>();

	const playlistEntry = plugin.manifestStore
		.getByFeedUrl(feed.feedUrl)
		.find((entry) => entry.contentType === 'youtube-playlist' && entry.sourceId === playlistId);
	const file = playlistEntry ? plugin.app.vault.getAbstractFileByPath(playlistEntry.path) : undefined;
	if (!(file instanceof TFile)) return ids;

	const videos: unknown = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.videos;
	if (!Array.isArray(videos)) return ids;

	for (const raw of videos) {
		if (typeof raw !== 'string') continue;
		const target = resolveLink(plugin, raw, file.path);
		const entry = target ? plugin.manifestStore.getByPath(target.path) : undefined;
		if (entry?.contentType === 'youtube-video') ids.add(entry.sourceId);
	}

	return ids;
}

/**
 * Writes the user's choices onto the playlist notes that already exist.
 *
 * The counterpart to handing the same choices to `syncPlaylists` at add time, when the notes don't. One
 * frontmatter pass per changed playlist, and nothing is written for a row whose answer didn't move — a
 * refresh that rewrote every playlist note to change nothing is churn a synced vault pays for.
 */
export async function applyPodcastLinkChoices(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	choices: PodcastLinkChoices,
): Promise<void> {
	if (choices.size === 0) return;

	const current = readPodcastLinks(plugin, feed);
	let changed = 0;

	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'youtube-playlist') continue;
		const chosen = choices.get(entry.sourceId);
		if (chosen === undefined || chosen === (current.get(entry.sourceId) ?? '')) continue;

		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;

		await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
			applyPodcastLink(plugin, fm, file.path, chosen);
		});
		changed++;
	}

	new Notice(
		changed === 0
			? 'Downlink: no podcast links changed.'
			: `Downlink: updated ${changed} podcast link${changed === 1 ? '' : 's'}.`,
	);
}

/** The file a `[[…|alias]]` in frontmatter points at, if it resolves. */
function resolveLink(plugin: DownlinkPlugin, wikilink: string, sourcePath: string): TFile | undefined {
	const inner = /^\[\[([^\]]+)\]\]$/.exec(wikilink.trim())?.[1];
	if (!inner) return undefined;
	// The alias is display only; the path before the pipe is what resolves.
	const linktext = inner.split('|')[0];
	if (!linktext) return undefined;
	return plugin.app.metadataCache.getFirstLinkpathDest(linktext, sourcePath) ?? undefined;
}
