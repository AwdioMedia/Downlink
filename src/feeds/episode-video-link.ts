// Linking a video note to the episode note it is — the item-level half of joining a podcast to its
// YouTube playlist, written once the playlist-level link exists.
//
// **The video note holds the record, the episode note a mirror.** `episode` on the video is a plain
// wikilink to the episode note (an episode note is named for its episode, so the bare link reads);
// `youtube-videos` on the episode is a list derived from every tracked video note whose `episode`
// resolves to it, sorted with a bare `.sort()` and set-or-delete — the arrangement `podcast` and
// `youtube-playlists` have one level up, for the same reasons. Either wikilink puts the pair on one
// edge in the graph; the mirror is for the properties panel and Bases, which read neither backlinks.
//
// **The playlist-level link is the ask, and item links are what it means, one video at a time.** So
// unlike `podcast`, the item key *is* written on a refresh — that refresh is how a new episode's
// video lands, and a simulcast re-linked by hand every week would be busywork. What protects a hand
// edit is that a video is linked **once and never re-scored**: one carrying `episode` is left alone
// whatever it points at, and `DownlinkManifestEntry.episodeLinkedAt` — Downlink's record of its own
// action, the class `addedAt` and `chaptersHash` are in — is what lets a link the user *removed* stay
// removed rather than being found again next cycle. A moved playlist takes the links Downlink
// derived with it (`clearDerivedEpisodeLinks`) and leaves hand-made ones, which is what makes the
// stamp load-bearing rather than bookkeeping.
//
// **Bounded reads.** Frontmatter comes off the metadata cache, with a file read only for a note the
// cache hasn't indexed yet (see note-frontmatter.ts) and only for the candidates. Bodies are read for
// the video being tried and for episodes inside its published window — a handful — never for a
// show's whole back catalogue. Once a playlist's videos are linked, a pass is cache lookups and no
// writes; what recurs is the body read for a video that still has an episode inside its window and
// matched nothing, which after convergence is the odd bonus clip, served from Obsidian's read cache.
//
// **It holds still until the metadata cache has resolved once.** A startup refresh can run before
// initial indexing, and the fallback read over an unindexed vault would be thousands of disk reads to
// decide nothing safely. `plugin.metadataCacheResolved` is that gate; `playlistCacheReady` is
// deliberately not, because it's false whenever any playlist note is unindexed — which at add time is
// exactly the moment the user pressed Link.

import { Notice, TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry } from '../types';
import { publicationTimestamp } from '../utils/file-times';
import { flattenHtmlToText } from '../utils/html-text';
import { resolveLink, wikilinkTo } from '../utils/wikilinks';
import { DESCRIPTION_HEADING, SHOW_NOTES_HEADING } from './description-sync';
import { EpisodeCandidate, VideoCandidate, matchVideos, withinWindow } from './episode-video-match';
import { stampModifiedTime } from './note-dates';
import { noteFrontmatter } from './note-frontmatter';
import { readSection } from './note-sections';
import { playlistVideoEntries } from './playlist-videos';
import { type PlaylistLinkState } from './podcast-playlist-link';
import { videoIdsIn } from './resolve-youtube-feed-url';

/** The frontmatter key holding a video note's link to the episode it is — the record. */
export const EPISODE_LINK_KEY = 'episode';

/** The frontmatter key on an episode note listing the videos that link to it — the mirror. */
export const LINKED_VIDEOS_KEY = 'youtube-videos';

/** Matches the item loop's, and for the same reason — see DownlinkManifestStore.suspendSaves. */
const MANIFEST_CHECKPOINT = 250;

/** Episode bodies sampled for a video id that recurs — a "subscribe on YouTube" footer, which would
 *  otherwise read as every episode naming the same video. Newest first, as countByBody samples. */
const FOOTER_SAMPLE = 10;

/** A bare video id, which a feed generated from a channel may use as an episode's guid. */
const BARE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export interface EpisodeLinkInputs {
	/** Every podcast playlist's answer — `playlistLinkStates`, with whatever the caller just wrote
	 *  laid over the cache. */
	states: PlaylistLinkState[];
	/** playlistId → the video entries a playlist's `videos` list was just rewritten with, for a note
	 *  whose cache row is stale or absent. A playlist not in the map is read off its note. */
	membership?: Map<string, DownlinkManifestEntry[]>;
}

/** A tracked note with what this pass read off it. */
interface TrackedNote {
	entry: DownlinkManifestEntry;
	file: TFile;
	fm: Record<string, unknown>;
}

/**
 * Links the videos of every playlist linked to `show` to the episodes they are, then redoes the
 * show's mirrors. Returns how many links were written.
 *
 * Called at the end of a podcast refresh, at the end of a channel's playlist sync, and from both
 * doors the moment a playlist link changes — each in its own try/catch, because a failure here must
 * not report a refresh that ingested every episode correctly as failed.
 */
export async function syncEpisodeLinks(
	plugin: DownlinkPlugin,
	show: DownlinkFeed,
	inputs: EpisodeLinkInputs,
): Promise<number> {
	if (show.type !== 'podcast' || !plugin.metadataCacheResolved) return 0;

	const episodes = await trackedEpisodes(plugin, show);
	if (episodes.length === 0) return 0;

	const linked = inputs.states.filter((state) => state.feedUrl === show.feedUrl);
	const bodies = new BodyReader(plugin);
	/** Video id → the episode path just linked, laid over the cache when the mirrors are derived. */
	const overlay = new Map<string, string>();
	let written = 0;

	plugin.manifestStore.suspendSaves();
	try {
		const candidates = new Map<string, TrackedNote>();
		const linkedEpisodeIds = new Set<string>();
		const episodeByPath = new Map(episodes.map((episode) => [episode.file.path, episode]));

		for (const playlist of linked) {
			const entries =
				inputs.membership?.get(playlist.playlistId) ?? playlistVideoEntries(plugin, playlist.notePath);
			for (const entry of entries) {
				if (candidates.has(entry.downlinkId)) continue;
				const file = plugin.app.vault.getAbstractFileByPath(entry.path);
				if (!(file instanceof TFile)) continue;
				const fm = await noteFrontmatter(plugin, file);
				if (!fm) continue;

				const current: unknown = fm[EPISODE_LINK_KEY];
				if (typeof current === 'string' && current.length > 0) {
					// Linked already — by this pass once, or by hand — and left alone either way. Its
					// episode is spoken for at the heuristic strengths.
					const target = resolveLink(plugin, current, file.path);
					const episode = target ? episodeByPath.get(target.path) : undefined;
					if (episode) linkedEpisodeIds.add(episode.entry.downlinkId);
					continue;
				}
				// Stamped and keyless: Downlink linked it once and the user removed the link.
				if (entry.episodeLinkedAt) continue;
				candidates.set(entry.downlinkId, { entry, file, fm });
			}
		}

		if (candidates.size > 0) {
			const videos: VideoCandidate[] = [];
			for (const { entry, file, fm } of candidates.values()) {
				videos.push({
					id: entry.downlinkId,
					videoId: entry.sourceId,
					title: stringOf(fm.title) ?? file.basename,
					publishedAt: publicationTimestamp(fm.published),
					durationSeconds: numberOf(fm['duration-seconds']),
					isShort: fm['is-short'] === true,
					description: await bodies.section(file, DESCRIPTION_HEADING),
				});
			}

			const facts = new Map(episodes.map((episode) => [episode.entry.downlinkId, episodeCandidate(episode)]));
			// Bodies only for the pairs inside a window — the bounded part of the definitive and prose
			// strengths. An episode's body is read once however many videos it's near.
			let readAny = false;
			for (const video of videos) {
				for (const episode of episodes) {
					const fact = facts.get(episode.entry.downlinkId);
					if (!fact || fact.bodyVideoIds || !withinWindow(video.publishedAt, fact.publishedAt)) continue;
					const whole = await bodies.whole(episode.file);
					if (whole === undefined) continue;
					fact.bodyVideoIds = new Set(videoIdsIn(whole));
					const notes = await bodies.section(episode.file, SHOW_NOTES_HEADING);
					if (notes !== undefined) fact.description = flattenHtmlToText(notes);
					readAny = true;
				}
			}
			const footerVideoIds = readAny ? await recurringVideoIds(bodies, episodes) : new Set<string>();

			const matches = matchVideos(videos, [...facts.values()], { linkedEpisodeIds, footerVideoIds });
			const episodeById = new Map(episodes.map((episode) => [episode.entry.downlinkId, episode]));
			for (const match of matches) {
				const video = candidates.get(match.video);
				const episode = episodeById.get(match.episode);
				if (!video || !episode) continue;

				await plugin.app.fileManager.processFrontMatter(video.file, (fm: Record<string, unknown>) => {
					applyEpisodeLink(plugin, fm, video.file.path, episode.file.path);
				});
				video.entry.episodeLinkedAt = new Date().toISOString();
				// Mutated in place, which flags nothing on its own — see DownlinkManifestStore.save.
				await plugin.manifestStore.save();
				await stampModifiedTime(plugin, video.file, video.fm.published);
				overlay.set(video.entry.downlinkId, episode.file.path);
				written++;
				if (written % MANIFEST_CHECKPOINT === 0) await plugin.manifestStore.checkpoint();
			}
		}

		await syncLinkedVideosOnEpisodes(plugin, episodes, overlay);
	} finally {
		await plugin.manifestStore.resumeSaves();
	}

	if (written > 0) {
		new Notice(
			`Downlink: linked ${written} video${written === 1 ? '' : 's'} to ${written === 1 ? 'its episode' : 'their episodes'}.`,
		);
	}
	return written;
}

/**
 * Takes a moved playlist's derived links away from the show it left, and redoes that show's mirrors.
 *
 * Only a video carrying the stamp is touched, and only when its link still resolves into the previous
 * show: a link the user wrote, or redirected, is theirs whatever the playlist does. The stamp goes
 * either way — a video the user unlinked under the old pairing is one the new pairing may try again.
 * Returns how many links were cleared.
 */
export async function clearDerivedEpisodeLinks(
	plugin: DownlinkPlugin,
	playlist: PlaylistLinkState,
	previousShow: DownlinkFeed,
): Promise<number> {
	const episodes = await trackedEpisodes(plugin, previousShow);
	const episodePaths = new Set(episodes.map((episode) => episode.file.path));
	const overlay = new Map<string, string>();
	let cleared = 0;

	plugin.manifestStore.suspendSaves();
	try {
		for (const entry of playlistVideoEntries(plugin, playlist.notePath)) {
			if (!entry.episodeLinkedAt) continue;
			const file = plugin.app.vault.getAbstractFileByPath(entry.path);
			if (!(file instanceof TFile)) continue;

			const fm = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
			const raw: unknown = fm?.[EPISODE_LINK_KEY];
			if (typeof raw === 'string' && raw.length > 0) {
				const target = resolveLink(plugin, raw, file.path);
				if (!target || !episodePaths.has(target.path)) continue;
				await plugin.app.fileManager.processFrontMatter(file, (current: Record<string, unknown>) => {
					applyEpisodeLink(plugin, current, file.path, '');
				});
				await stampModifiedTime(plugin, file, fm?.published);
				overlay.set(entry.downlinkId, '');
				cleared++;
				if (cleared % MANIFEST_CHECKPOINT === 0) await plugin.manifestStore.checkpoint();
			}
			delete entry.episodeLinkedAt;
			await plugin.manifestStore.save();
		}

		await syncLinkedVideosOnEpisodes(plugin, episodes, overlay);
	} finally {
		await plugin.manifestStore.resumeSaves();
	}

	return cleared;
}

/**
 * Writes (or clears) a video note's `episode` link, in place on a frontmatter object. An empty
 * `episodePath` clears; a target that no longer exists clears too rather than writing a dead link.
 */
export function applyEpisodeLink(
	plugin: DownlinkPlugin,
	fm: Record<string, unknown>,
	videoNotePath: string,
	episodePath: string,
): void {
	const link = episodePath ? wikilinkTo(plugin, episodePath, videoNotePath) : undefined;
	if (link) {
		fm[EPISODE_LINK_KEY] = link;
	} else {
		delete fm[EPISODE_LINK_KEY];
	}
}

/** Writes (or clears) an episode note's mirror, in place on a frontmatter object: set-or-delete. */
export function applyLinkedVideos(fm: Record<string, unknown>, links: string[]): void {
	if (links.length > 0) {
		fm[LINKED_VIDEOS_KEY] = links;
	} else {
		delete fm[LINKED_VIDEOS_KEY];
	}
}

/**
 * The links an episode's mirror is written with, from the video note paths in the order they're
 * written — sorted by path with a bare `.sort()`, the reason `linkedPlaylistPaths` gives.
 */
export function linkedVideoLinks(plugin: DownlinkPlugin, episodePath: string, videoPaths: string[]): string[] {
	return [...videoPaths]
		.sort()
		.map((path) => wikilinkTo(plugin, path, episodePath))
		.filter((link): link is string => link !== undefined);
}

/**
 * Redoes `youtube-videos` on each of these episodes from every tracked video note whose `episode`
 * resolves to it — vault-wide, not just the linked playlists, because a mirror mirrors the record.
 *
 * Cache only for the scan: a video note the cache hasn't indexed was written moments ago by the item
 * loop, which never sets the key, and the only other writer is this module, whose writes arrive in
 * `overlay` (`''` for a link just cleared). Written only where the list differs from what the note
 * holds, so a pass that linked nothing writes nothing.
 */
async function syncLinkedVideosOnEpisodes(
	plugin: DownlinkPlugin,
	episodes: TrackedNote[],
	overlay: Map<string, string>,
): Promise<void> {
	const episodePaths = new Set(episodes.map((episode) => episode.file.path));
	const videoPaths = new Map<string, string[]>();

	for (const entry of Object.values(plugin.manifestStore.toJSON())) {
		if (entry.contentType !== 'youtube-video') continue;
		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;

		let target: string | undefined;
		if (overlay.has(entry.downlinkId)) {
			target = overlay.get(entry.downlinkId) || undefined;
		} else {
			const raw: unknown = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.[EPISODE_LINK_KEY];
			if (typeof raw !== 'string' || raw.length === 0) continue;
			target = resolveLink(plugin, raw, file.path)?.path;
		}
		if (target === undefined || !episodePaths.has(target)) continue;

		const paths = videoPaths.get(target) ?? [];
		paths.push(file.path);
		videoPaths.set(target, paths);
	}

	for (const episode of episodes) {
		const links = linkedVideoLinks(plugin, episode.file.path, videoPaths.get(episode.file.path) ?? []);
		if (sameLinks(episode.fm[LINKED_VIDEOS_KEY], links)) continue;
		await plugin.app.fileManager.processFrontMatter(episode.file, (fm: Record<string, unknown>) => {
			applyLinkedVideos(fm, links);
		});
		await stampModifiedTime(plugin, episode.file, episode.fm.published);
	}
}

function sameLinks(current: unknown, links: string[]): boolean {
	if (!Array.isArray(current)) return current === undefined && links.length === 0;
	return current.length === links.length && current.every((value, index) => value === links[index]);
}

/** The show's tracked episode notes that exist and could be read; one that couldn't is left out of
 *  everything — not a candidate, and its mirror held still. */
async function trackedEpisodes(plugin: DownlinkPlugin, show: DownlinkFeed): Promise<TrackedNote[]> {
	const episodes: TrackedNote[] = [];
	for (const entry of plugin.manifestStore.getByFeedUrl(show.feedUrl)) {
		if (entry.contentType !== 'podcast-episode') continue;
		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;
		const fm = await noteFrontmatter(plugin, file);
		if (!fm) continue;
		episodes.push({ entry, file, fm });
	}
	return episodes;
}

/** What the matcher is told about an episode, off its frontmatter alone; bodies are added per window. */
function episodeCandidate({ entry, file, fm }: TrackedNote): EpisodeCandidate {
	const link = stringOf(fm.link);
	const guid = stringOf(fm.guid);
	const ids = new Set<string>();
	for (const text of [link, guid, ...stringsOf(fm['alternate-enclosure-url'])]) {
		if (!text) continue;
		for (const id of videoIdsIn(text)) ids.add(id);
	}
	if (guid && BARE_VIDEO_ID.test(guid)) ids.add(guid);

	return {
		id: entry.downlinkId,
		title: stringOf(fm.title) ?? file.basename,
		publishedAt: publicationTimestamp(fm.published),
		durationSeconds: numberOf(fm['duration-seconds']),
		link,
		enclosureUrl: stringOf(fm['enclosure-url']),
		frontmatterVideoIds: ids,
	};
}

/** Video ids that appear in two or more of the newest episode bodies — a footer, not evidence. */
async function recurringVideoIds(bodies: BodyReader, episodes: TrackedNote[]): Promise<Set<string>> {
	// ctime is the episode's own publication date here — see the note-dates pass.
	const sample = [...episodes].sort((a, b) => b.file.stat.ctime - a.file.stat.ctime).slice(0, FOOTER_SAMPLE);
	const counts = new Map<string, number>();
	for (const episode of sample) {
		const whole = await bodies.whole(episode.file);
		if (whole === undefined) continue;
		for (const id of new Set(videoIdsIn(whole))) counts.set(id, (counts.get(id) ?? 0) + 1);
	}
	return new Set([...counts].filter(([, count]) => count > 1).map(([id]) => id));
}

/** Bodies and sections read at most once per pass, whatever asks. A note that won't open reads as
 *  undefined and is skipped rather than raised. */
class BodyReader {
	private readonly wholes = new Map<string, string | undefined>();
	private readonly sections = new Map<string, string | undefined>();

	constructor(private readonly plugin: DownlinkPlugin) {}

	async whole(file: TFile): Promise<string | undefined> {
		if (!this.wholes.has(file.path)) {
			let text: string | undefined;
			try {
				text = await this.plugin.app.vault.cachedRead(file);
			} catch {
				text = undefined;
			}
			this.wholes.set(file.path, text);
		}
		return this.wholes.get(file.path);
	}

	async section(file: TFile, heading: string): Promise<string | undefined> {
		const key = `${file.path}#${heading}`;
		if (!this.sections.has(key)) {
			let text: string | undefined;
			try {
				text = await readSection(this.plugin, file, heading);
			} catch {
				text = undefined;
			}
			this.sections.set(key, text);
		}
		return this.sections.get(key);
	}
}

function stringOf(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringsOf(value: unknown): string[] {
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
	return typeof value === 'string' ? [value] : [];
}
