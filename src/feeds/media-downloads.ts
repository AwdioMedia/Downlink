// Local downloads: a podcast episode's enclosure, and its artwork, saved into the vault — the archive
// half of the product, for a show whose host may one day stop answering. See
// .claude/rules/media-downloads.md for the reasoning behind every rule here.
//
// Three facts shape the module:
//
// **Candidacy is a stamp, never a scan.** An entry is downloaded only once `media.requestedAt` (or
// `image.requestedAt`) is set — by the refresh that created the note, when the policy was on for that
// feed and the feed had been refreshed before, or by the back-catalogue button in the feed's settings.
// So switching downloads on reaches new episodes only, which is what every other switch in Downlink
// does, and the back catalogue is a gesture per show: a show's first ingestion *is* its catalogue, so
// that refresh stamps nothing and the button, with its count and estimate, is the one way those
// episodes are fetched. A "newest first across the manifest" scan, the captions precedent, would have
// downloaded every episode in the vault the moment the toggle moved.
//
// **One download at a time, vault-wide.** `MediaDownloadQueue` is a single lane: the refresh pass
// takes it for a bounded batch and reports in the refresh Notice; the back-catalogue job takes it for
// as long as it needs. A refresh that finds the lane busy says "deferred" and moves on rather than
// waiting hours behind a three-hundred-episode job, since feeds refresh one after another.
//
// **The note binds to the file by link, never by name.** `media-file` and `image-file` are wikilinks
// in the note's frontmatter — the one place Downlink may write after creation — and Obsidian keeps
// them pointed at the file through renames. The manifest records when and from where; whether the
// file is still there is answered by resolving the link. No media file is ever tracked by the
// manifest, since only a note can carry a `downlink-id`.

import { FileSystemAdapter, normalizePath, Notice, requestUrl, TFile } from 'obsidian';
import { existsSync, promises as fsp, statSync } from 'fs';
import { dirname, join } from 'path';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry } from '../types';
import { ProgressNotice } from '../ui/progress-notice';
import { DownloadError, downloadToFile, hostOf } from '../utils/download-to-file';
import { formatBytes } from '../ui/format';
import { extensionFor, IMAGE_EXTENSIONS, isTextContentType, MEDIA_EXTENSIONS } from '../utils/media-extensions';
import { ensureFolder, uniqueFilePath } from '../utils/vault-paths';
import { resolveLink } from '../utils/wikilinks';
import { downlinkUserAgent } from './user-agent';
import { getFolderNote } from './folder-note';
import { noteFrontmatter } from './note-frontmatter';
import { stampModifiedTime } from './note-dates';

/** The frontmatter key holding the wikilink to a downloaded enclosure. */
export const MEDIA_FILE_KEY = 'media-file';
/** The frontmatter key holding the wikilink to a downloaded image — an episode's art or a show's cover. */
export const IMAGE_FILE_KEY = 'image-file';

/**
 * Files one refresh may start, at most. Five, because the unit of cost is bytes and minutes rather
 * than a count — see DOWNLOAD_PASS_BUDGET_MS, which is the bound that actually bites on a video show.
 */
export const DOWNLOADS_PER_REFRESH = 5;
/** Wall-clock a refresh's pass may spend before it stops *starting* downloads. One in flight is never cut short. */
export const DOWNLOAD_PASS_BUDGET_MS = 10 * 60 * 1000;
/** Failed attempts before an item waits for the back-catalogue button rather than the next refresh. */
export const MAX_DOWNLOAD_ATTEMPTS = 3;
/** Where files go unless the user chooses Obsidian's attachment location instead. */
export const DEFAULT_MEDIA_FOLDER = 'Downlink Media';
/** The basename a show's cover takes beside its note's mirror — never `index`, the folder note's own stem. */
const COVER_BASENAME = 'cover';
/** 128 kbps, the ordinary rate for spoken-word audio — what a back-catalogue estimate assumes. */
const ESTIMATED_BYTES_PER_SECOND = 16_000;
/** How long to wait for Obsidian's watcher to index a file written behind its back, before warning. */
const INDEX_WAIT_MS = 10_000;
/** The folder under the plugin's own, where a download lives until it is complete. */
const PARTIALS_FOLDER = 'partials';

export type DownlinkMediaLocation = 'downlink-folder' | 'obsidian-attachments';

/**
 * Whether this feed downloads enclosures — its own setting, or the vault default. `??`, never `||`,
 * for the reason embedsSourceXml gives: a stored `false` must read as off, not as inherit. Podcasts
 * only, whatever either value says.
 */
export function downloadsEpisodes(feed: DownlinkFeed, defaultValue: boolean): boolean {
	return feed.type === 'podcast' && (feed.downloadEpisodes ?? defaultValue);
}

/** The same, for artwork. */
export function downloadsArtwork(feed: DownlinkFeed, defaultValue: boolean): boolean {
	return feed.type === 'podcast' && (feed.downloadArtwork ?? defaultValue);
}

/** The folder files land in under the default location — the setting's value, or the default if blank. */
export function mediaFolderName(plugin: DownlinkPlugin): string {
	const name = plugin.settings.mediaFolder.trim();
	return name ? normalizePath(name) : DEFAULT_MEDIA_FOLDER;
}

/**
 * The single lane every download goes through. A plugin-level singleton, the youtubeApiHealth shape:
 * `abortAll` is registered for unload so a reload mid-file tears the request down and the partial
 * with it, rather than leaving a stream writing into a folder the old plugin instance owned.
 */
export class MediaDownloadQueue {
	private controller: AbortController | undefined;

	isBusy(): boolean {
		return this.controller !== undefined;
	}

	/** Runs `job` with the lane held. Throws if the lane is busy — callers ask `isBusy` first. */
	async run<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
		if (this.controller) throw new Error('A download is already running.');
		this.controller = new AbortController();
		try {
			return await job(this.controller.signal);
		} finally {
			this.controller = undefined;
		}
	}

	abortAll(): void {
		this.controller?.abort();
	}
}

// ---------------------------------------------------------------------------------------------------
// Candidacy

function wantsMedia(entry: DownlinkManifestEntry): boolean {
	const media = entry.media;
	return media !== undefined && media.downloadedAt === undefined && (media.attempts ?? 0) < MAX_DOWNLOAD_ATTEMPTS;
}

function wantsImage(entry: DownlinkManifestEntry): boolean {
	const image = entry.image;
	return (
		image !== undefined &&
		image.downloadedAt === undefined &&
		image.coverShared === undefined &&
		(image.attempts ?? 0) < MAX_DOWNLOAD_ATTEMPTS
	);
}

/**
 * Stamps the notes a refresh just created as wanted, under the feed's policy. Called by the item loop's
 * caller with the ids `createItemNote` returned; the pass itself runs later in the same refresh. Saves
 * only when it stamped something.
 */
export async function requestDownloads(plugin: DownlinkPlugin, feed: DownlinkFeed, ids: string[]): Promise<void> {
	const episodes = downloadsEpisodes(feed, plugin.settings.downloadEpisodes);
	const artwork = downloadsArtwork(feed, plugin.settings.downloadArtwork);
	if (!episodes && !artwork) return;

	const now = new Date().toISOString();
	let stamped = 0;
	for (const id of ids) {
		const entry = plugin.manifestStore.get(id);
		if (!entry || entry.contentType !== 'podcast-episode') continue;
		if (episodes && !entry.media) {
			entry.media = { requestedAt: now };
			stamped++;
		}
		if (artwork && !entry.image) {
			entry.image = { requestedAt: now };
			stamped++;
		}
	}
	if (stamped > 0) await plugin.manifestStore.save();
}

/** Stamps the show's own cover as wanted, once, where artwork is on and the note has a cover and no file yet. */
function requestCover(plugin: DownlinkPlugin, feed: DownlinkFeed): boolean {
	const entry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	if (!entry || entry.image) return false;
	const file = plugin.manifestStore.fileOf(entry);
	if (!file) return false;
	const fm = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
	if (typeof fm?.['image-url'] !== 'string') return false;
	if (linkedFilePresent(plugin, fm, IMAGE_FILE_KEY, file.path)) return false;
	entry.image = { requestedAt: new Date().toISOString() };
	return true;
}

// ---------------------------------------------------------------------------------------------------
// The pass

export interface MediaDownloadSummary {
	/** Enclosures that landed. */
	episodes: number;
	/** Images that landed. */
	images: number;
	/** Items that failed this pass and will be tried again, or have run out of attempts. */
	failed: number;
	/** Items still wanted after this pass. */
	remaining: number;
	/** The lane was busy — a back-catalogue job — so nothing was attempted. */
	deferred?: boolean;
	/** Why the pass ended before its batch did, when it did. */
	stopped?: string;
}

export interface MediaDownloadOptions {
	progress: ProgressNotice;
	/** Items to start, at most. Undefined means every candidate. */
	cap?: number;
	/** Wall-clock after which no further item is started. Undefined means no budget. */
	budgetMs?: number;
}

/**
 * Downloads what this feed's entries are stamped as wanting, newest first, the cover ahead of
 * everything. Undefined when the policy is off for the feed — nothing was attempted, nothing to say.
 *
 * Each landed file is recorded with its own save: a download is slow, and a crash between the file
 * landing and the record would make the next pass land `Episode 12 2.mp3` beside it.
 */
export async function syncMediaDownloads(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	options: MediaDownloadOptions,
): Promise<MediaDownloadSummary | undefined> {
	const episodes = downloadsEpisodes(feed, plugin.settings.downloadEpisodes);
	const artwork = downloadsArtwork(feed, plugin.settings.downloadArtwork);
	if (!episodes && !artwork) return undefined;

	const stampedCover = artwork && requestCover(plugin, feed);
	const { jobs: candidates, settled } = await candidateJobs(plugin, feed, { episodes, artwork });
	if (stampedCover || settled > 0) await plugin.manifestStore.save();
	const summary: MediaDownloadSummary = { episodes: 0, images: 0, failed: 0, remaining: candidates.length };
	if (candidates.length === 0) return summary;

	if (plugin.mediaDownloads.isBusy()) {
		summary.deferred = true;
		return summary;
	}

	const started = Date.now();
	const batch = options.cap === undefined ? candidates : candidates.slice(0, options.cap);
	await plugin.mediaDownloads.run(async (signal) => {
		for (const [index, job] of batch.entries()) {
			if (options.budgetMs !== undefined && Date.now() - started > options.budgetMs) {
				summary.stopped = 'the refresh ran out of time for downloads; the rest wait for the next one';
				break;
			}
			const label = `Downlink: downloading ${job.what} for "${feed.title}" — ${index + 1} of ${batch.length}`;
			options.progress.update(`${label}…`);

			let outcome: ItemOutcome;
			try {
				outcome =
					job.kind === 'media'
						? await downloadEpisodeMedia(plugin, feed, job.entry, job.file, signal, (text) => options.progress.update(`${label} ${text}`))
						: await downloadImage(plugin, feed, job.entry, job.file, job.basename);
			} finally {
				await plugin.manifestStore.save();
			}

			if (outcome.status === 'done') {
				summary.remaining--;
				if (job.kind === 'media') summary.episodes++;
				else summary.images++;
			} else if (outcome.status === 'settled') {
				summary.remaining--;
			} else {
				summary.failed++;
				if (!wants(job)) summary.remaining--;
				if (outcome.stop) {
					summary.stopped = outcome.reason;
					break;
				}
			}
		}
	});

	return summary;
}

interface DownloadJob {
	kind: 'media' | 'image';
	entry: DownlinkManifestEntry;
	file: TFile;
	/** The basename the file takes — the note's, or `cover` for a show's art. */
	basename: string;
	/** For the progress line: "the episode file", "the cover", "the episode art". */
	what: string;
	/** Newest first; the cover sorts above everything. */
	order: number;
}

function wants(job: DownloadJob): boolean {
	return job.kind === 'media' ? wantsMedia(job.entry) : wantsImage(job.entry);
}

/** Which of the two kinds the feed's policy has on — what the pass may start this time. */
interface DownloadPolicy {
	episodes: boolean;
	artwork: boolean;
}

/**
 * Every wanted file for this feed, in the order the pass takes them, under the policy in force. A
 * stamp made while a switch was on is kept but not acted on while that switch is off — that is what
 * "turning it off stops new downloads" means for a kind whose other half stays on, and what lets the
 * switch coming back on resume what was asked. An episode whose art is the show's cover is settled
 * here rather than spending one of the batch's slots on a job that would fetch nothing; `settled`
 * says how many, so the caller can save them.
 */
async function candidateJobs(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	policy: DownloadPolicy,
): Promise<{ jobs: DownloadJob[]; settled: number }> {
	const jobs: DownloadJob[] = [];
	let settled = 0;

	const cover = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const coverFile = cover ? plugin.manifestStore.fileOf(cover) : undefined;
	if (policy.artwork && cover && coverFile && wantsImage(cover)) {
		jobs.push({ kind: 'image', entry: cover, file: coverFile, basename: COVER_BASENAME, what: 'the cover', order: Number.POSITIVE_INFINITY });
	}

	const coverUrl = policy.artwork ? showCoverUrl(plugin, feed) : undefined;
	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'podcast-episode') continue;
		const media = policy.episodes && wantsMedia(entry);
		let image = policy.artwork && wantsImage(entry);
		if (!media && !image) continue;
		const file = plugin.manifestStore.fileOf(entry);
		if (!file) continue;
		const fm = await noteFrontmatter(plugin, file);
		if (image && entry.image && coverUrl !== undefined && fm?.['image-url'] === coverUrl) {
			entry.image.coverShared = true;
			settled++;
			image = false;
		}
		const order = timestamp(fm?.published);
		if (media) jobs.push({ kind: 'media', entry, file, basename: file.basename, what: 'the episode file', order });
		if (image) jobs.push({ kind: 'image', entry, file, basename: file.basename, what: 'the episode art', order });
	}

	return { jobs: jobs.sort((a, b) => b.order - a.order), settled };
}

type ItemOutcome =
	| { status: 'done' }
	/** Nothing to fetch after all — the file was already there, or the art is the cover. */
	| { status: 'settled' }
	| { status: 'failed'; stop: boolean; reason: string };

// ---------------------------------------------------------------------------------------------------
// One enclosure

async function downloadEpisodeMedia(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	entry: DownlinkManifestEntry,
	file: TFile,
	signal: AbortSignal,
	report: (text: string) => void,
): Promise<ItemOutcome> {
	const media = entry.media;
	if (!media) return { status: 'settled' };
	const fm = await noteFrontmatter(plugin, file);
	const now = new Date().toISOString();

	// A manifest that lost its record for a file still on disk: the link is the record, so the file is
	// simply claimed. Never re-fetched.
	if (fm && linkedFilePresent(plugin, fm, MEDIA_FILE_KEY, file.path)) {
		media.downloadedAt = now;
		return { status: 'settled' };
	}

	const url = typeof fm?.['enclosure-url'] === 'string' ? fm['enclosure-url'] : undefined;
	if (!url) {
		media.attempts = MAX_DOWNLOAD_ATTEMPTS;
		media.failedAt = now;
		media.lastError = 'The note has no enclosure URL.';
		return { status: 'failed', stop: false, reason: media.lastError };
	}

	// A note deleted and re-created by the next refresh has no link, but the file its predecessor
	// downloaded is still where this note's own download would land. Bound to it rather than fetched
	// again beside it: the note is new, the file was never gone.
	const existing = existingMediaFile(plugin, feed, file, file.basename, 'media');
	if (existing) {
		await writeFileLink(plugin, file, fm, MEDIA_FILE_KEY, existing.path);
		media.downloadedAt = now;
		media.sourceUrl = url;
		media.bytes = existing.bytes;
		delete media.failedAt;
		delete media.lastError;
		return { status: 'settled' };
	}

	const adapter = fileSystemAdapter(plugin);
	if (!adapter) {
		return { status: 'failed', stop: true, reason: 'This vault is not on a local disk, so nothing can be downloaded into it.' };
	}

	const partial = partialPath(plugin, adapter, entry.downlinkId);
	let lastReport = 0;
	try {
		const result = await downloadToFile(url, partial, {
			userAgent: downlinkUserAgent(),
			signal,
			rejectType: (head) =>
				isTextContentType(head.contentType) ? `${hostOf(head.finalUrl)} answered with a web page rather than a media file.` : undefined,
			onProgress: (received, total) => {
				const tick = Date.now();
				if (tick - lastReport < 1000) return;
				lastReport = tick;
				report(total ? `(${Math.round((received / total) * 100)}%)` : `(${formatBytes(received)})`);
			},
		});

		const declaredType = typeof fm?.['enclosure-type'] === 'string' ? fm['enclosure-type'] : undefined;
		const extension = extensionFor({ contentType: result.contentType, finalUrl: result.finalUrl, declaredType });
		if (!extension) {
			await fsp.unlink(partial).catch(() => undefined);
			throw new DownloadError('type', `Couldn't tell what kind of file ${hostOf(result.finalUrl)} sent.`, url);
		}

		const target = await mediaTargetPath(plugin, file, file.basename, extension);
		await moveIntoVault(partial, adapter.getFullPath(target));

		await writeFileLink(plugin, file, fm, MEDIA_FILE_KEY, target);
		media.downloadedAt = new Date().toISOString();
		media.sourceUrl = url;
		media.bytes = result.bytes;
		delete media.failedAt;
		delete media.lastError;
		void awaitIndexing(plugin, target);
		return { status: 'done' };
	} catch (error) {
		return recordFailure(media, error, url);
	}
}

// ---------------------------------------------------------------------------------------------------
// One image

async function downloadImage(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	entry: DownlinkManifestEntry,
	file: TFile,
	basename: string,
): Promise<ItemOutcome> {
	const image = entry.image;
	if (!image) return { status: 'settled' };
	const fm = await noteFrontmatter(plugin, file);
	const now = new Date().toISOString();

	if (fm && linkedFilePresent(plugin, fm, IMAGE_FILE_KEY, file.path)) {
		image.downloadedAt = now;
		return { status: 'settled' };
	}

	const url = typeof fm?.['image-url'] === 'string' ? fm['image-url'] : undefined;
	if (!url) {
		image.attempts = MAX_DOWNLOAD_ATTEMPTS;
		image.failedAt = now;
		image.lastError = 'The note has no image URL.';
		return { status: 'failed', stop: false, reason: image.lastError };
	}

	// An episode whose art *is* the show's cover gets no file of its own — most feeds set every
	// <itunes:image> to the cover, and the Preview already falls back to it.
	if (entry.contentType === 'podcast-episode' && url === showCoverUrl(plugin, feed)) {
		image.coverShared = true;
		return { status: 'settled' };
	}

	// The claim an enclosure makes, one file over: a re-created note finds the art its predecessor downloaded.
	const existing = existingMediaFile(plugin, feed, file, basename, 'image');
	if (existing) {
		await writeFileLink(plugin, file, fm, IMAGE_FILE_KEY, existing.path);
		image.downloadedAt = now;
		image.sourceUrl = url;
		image.bytes = existing.bytes;
		delete image.failedAt;
		delete image.lastError;
		return { status: 'settled' };
	}

	try {
		const response = await requestUrl({ url, throw: false, headers: { 'User-Agent': downlinkUserAgent() } });
		if (response.status >= 400) {
			throw new DownloadError('http', `${hostOf(url)} answered HTTP ${response.status}.`, url, response.status);
		}
		const contentType = response.headers['content-type'] ?? response.headers['Content-Type'];
		if (isTextContentType(contentType)) {
			throw new DownloadError('type', `${hostOf(url)} answered with a web page rather than an image.`, url);
		}
		const extension = extensionFor({ contentType, finalUrl: url });
		if (!extension) throw new DownloadError('type', `Couldn't tell what kind of image ${hostOf(url)} sent.`, url);

		const target = await mediaTargetPath(plugin, file, basename, extension);
		await plugin.app.vault.createBinary(target, response.arrayBuffer);

		await writeFileLink(plugin, file, fm, IMAGE_FILE_KEY, target);
		image.downloadedAt = new Date().toISOString();
		image.sourceUrl = url;
		image.bytes = response.arrayBuffer.byteLength;
		delete image.failedAt;
		delete image.lastError;
		return { status: 'done' };
	} catch (error) {
		return recordFailure(image, error, url);
	}
}

function showCoverUrl(plugin: DownlinkPlugin, feed: DownlinkFeed): string | undefined {
	const note = getFolderNote(plugin, feed);
	const url: unknown = note ? plugin.app.metadataCache.getFileCache(note)?.frontmatter?.['image-url'] : undefined;
	return typeof url === 'string' ? url : undefined;
}

// ---------------------------------------------------------------------------------------------------
// Shared mechanics

/**
 * Records a failure on the entry and says whether the pass should stop. A cancelled download counts
 * for nothing and stops everything; a full disk and a host that won't answer stop the pass because
 * every item after would meet the same wall; anything else is this item's own problem.
 */
function recordFailure(record: { attempts?: number; failedAt?: string; lastError?: string }, error: unknown, url: string): ItemOutcome {
	if (error instanceof DownloadError && error.kind === 'aborted') {
		return { status: 'failed', stop: true, reason: 'the download was cancelled' };
	}
	const message = error instanceof Error ? error.message : String(error);
	record.attempts = (record.attempts ?? 0) + 1;
	record.failedAt = new Date().toISOString();
	record.lastError = message;
	console.warn(`[Downlink] Download from ${hostOf(url)} failed: ${message}`);
	const stop = error instanceof DownloadError && (error.kind === 'disk' || error.kind === 'network');
	return { status: 'failed', stop, reason: message };
}

/**
 * Where a file for `note` goes, as a vault path that is free to take. Under the Downlink folder it
 * mirrors the note's own path — `Downlink Media/Relay FM/Connected/Season 3/Episode 12.mp3` — so one
 * folder per show falls out and two shows' "Episode 1" can't collide. Under Obsidian's attachment
 * location it is whatever Files & Links says, through the API that already dedupes and creates the
 * folder.
 */
async function mediaTargetPath(plugin: DownlinkPlugin, note: TFile, basename: string, extension: string): Promise<string> {
	const { vault, fileManager } = plugin.app;
	if (plugin.settings.mediaLocation === 'obsidian-attachments') {
		return normalizePath(await fileManager.getAvailablePathForAttachment(`${basename}.${extension}`, note.path));
	}
	const folder = mediaFolderFor(plugin, note);
	// createFolder makes intermediate folders, so one call covers the whole mirror path.
	await ensureFolder(vault, folder);
	// The index alone can't say a path is free: a file under an extension Obsidian doesn't index
	// (`.aac`) has no TFile, and a rename over it would be the one way Downlink ever lost a download.
	return uniqueFilePath(vault, `${folder}/${basename}`, extension, undefined, (path) => existsOnDisk(plugin, path));
}

/** The folder a note's files mirror into under the Downlink location: `Downlink Media/<the note's own folder>`. */
function mediaFolderFor(plugin: DownlinkPlugin, note: TFile): string {
	const noteFolder = note.parent?.path ?? '';
	return noteFolder && noteFolder !== '/' ? `${mediaFolderName(plugin)}/${noteFolder}` : mediaFolderName(plugin);
}

/** Whether a vault path has a file on disk, whatever the index says — a `.aac` is invisible to Obsidian and there all the same. */
function existsOnDisk(plugin: DownlinkPlugin, path: string): boolean {
	const adapter = fileSystemAdapter(plugin);
	return adapter !== undefined && existsSync(adapter.getFullPath(path));
}

/**
 * A file already sitting where this note's download would land, with nothing else of the feed's
 * linking to it — what a note deleted and re-created by the next refresh finds, since the mirror
 * path is the note's own. Only under the Downlink folder: the attachment location names its paths as
 * it goes, so there is nothing to look for. The extensions are the kind's, so an episode's art is
 * never claimed as its enclosure.
 */
function existingMediaFile(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	note: TFile,
	basename: string,
	kind: 'media' | 'image',
): { path: string; bytes: number } | undefined {
	if (plugin.settings.mediaLocation !== 'downlink-folder') return undefined;
	const folder = mediaFolderFor(plugin, note);
	const key = kind === 'media' ? MEDIA_FILE_KEY : IMAGE_FILE_KEY;
	for (const extension of kind === 'media' ? MEDIA_EXTENSIONS : IMAGE_EXTENSIONS) {
		const path = `${folder}/${basename}.${extension}`;
		const bytes = fileBytes(plugin, path);
		if (bytes === undefined) continue;
		if (linkedElsewhere(plugin, feed, key, path)) continue;
		return { path, bytes };
	}
	return undefined;
}

/** The size of the file at a vault path, from the index or the disk; undefined when there is none. */
function fileBytes(plugin: DownlinkPlugin, path: string): number | undefined {
	const file = plugin.app.vault.getAbstractFileByPath(path);
	if (file instanceof TFile) return file.stat.size;
	const adapter = fileSystemAdapter(plugin);
	if (!adapter) return undefined;
	try {
		return statSync(adapter.getFullPath(path)).size;
	} catch {
		return undefined;
	}
}

/** Whether some note of this feed already links `path` under `key` — a file that is a sibling's, not this note's. */
function linkedElsewhere(plugin: DownlinkPlugin, feed: DownlinkFeed, key: string, path: string): boolean {
	for (const other of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		const file = plugin.manifestStore.fileOf(other);
		const fm = file ? plugin.app.metadataCache.getFileCache(file)?.frontmatter : undefined;
		if (!file || !fm) continue;
		if (linkedPath(fm, key) === path || linkedFile(plugin, fm, key, file.path)?.path === path) return true;
	}
	return false;
}

/** Writes the link, as a full vault path so it resolves whatever the vault's link format setting is. */
async function writeFileLink(
	plugin: DownlinkPlugin,
	note: TFile,
	fm: Record<string, unknown> | undefined,
	key: string,
	target: string,
): Promise<void> {
	await plugin.app.fileManager.processFrontMatter(note, (frontmatter: Record<string, unknown>) => {
		frontmatter[key] = `[[${target}]]`;
	});
	// A frontmatter write floats the mtime to now; the note-dates rule puts it back.
	await stampModifiedTime(plugin, note, fm?.published);
}

/** The file a note's `media-file` / `image-file` link points at, if it resolves. */
export function linkedFile(
	plugin: DownlinkPlugin,
	fm: Record<string, unknown>,
	key: string,
	sourcePath: string,
): TFile | undefined {
	const value = fm[key];
	return typeof value === 'string' ? resolveLink(plugin, value, sourcePath) : undefined;
}

/** The vault path a `media-file` / `image-file` link names — the full path writeFileLink wrote — whether or not anything is there. */
function linkedPath(fm: Record<string, unknown>, key: string): string | undefined {
	const value = fm[key];
	const inner = typeof value === 'string' ? /^\[\[([^\]]+)\]\]$/.exec(value.trim())?.[1] : undefined;
	const path = inner?.split('|')[0];
	return path ? normalizePath(path) : undefined;
}

/**
 * Whether the linked file is there: resolved through the index, or found on disk for an extension
 * Obsidian doesn't index (`.aac`), which has a file and no TFile. Everything that decides whether to
 * fetch asks this; `linkedFile` is for a caller that needs the TFile itself, such as playback.
 */
export function linkedFilePresent(plugin: DownlinkPlugin, fm: Record<string, unknown>, key: string, sourcePath: string): boolean {
	if (linkedFile(plugin, fm, key, sourcePath)) return true;
	const path = linkedPath(fm, key);
	return path !== undefined && existsOnDisk(plugin, path);
}

function fileSystemAdapter(plugin: DownlinkPlugin): FileSystemAdapter | undefined {
	const adapter = plugin.app.vault.adapter;
	return adapter instanceof FileSystemAdapter ? adapter : undefined;
}

/** Vault-relative folder the partials live in — dot-prefixed through the config dir, so Obsidian ignores it. */
function partialsFolder(plugin: DownlinkPlugin): string {
	const dir = plugin.manifest.dir ?? `${plugin.app.vault.configDir}/plugins/${plugin.manifest.id}`;
	return `${dir}/${PARTIALS_FOLDER}`;
}

function partialPath(plugin: DownlinkPlugin, adapter: FileSystemAdapter, downlinkId: string): string {
	return join(adapter.getFullPath(partialsFolder(plugin)), `${downlinkId}.part`);
}

/** A rename inside the vault's filesystem; a symlinked config dir can cross one, hence the copy fallback. */
async function moveIntoVault(from: string, to: string): Promise<void> {
	// mediaTargetPath has already found a free path; this is the backstop that keeps a download from
	// ever landing on top of another file, whatever changed in between.
	if (existsSync(to)) throw new Error('Another file already occupies the path this download would take.');
	await fsp.mkdir(dirname(to), { recursive: true });
	try {
		await fsp.rename(from, to);
	} catch (error) {
		if ((error as { code?: string }).code !== 'EXDEV') throw error;
		await fsp.copyFile(from, to);
		await fsp.unlink(from);
	}
}

/**
 * Waits for the vault to notice a file written behind its back, and only warns if it doesn't:
 * nothing downstream needs the TFile now, because the link is resolved lazily on the next note open.
 */
async function awaitIndexing(plugin: DownlinkPlugin, path: string): Promise<void> {
	const until = Date.now() + INDEX_WAIT_MS;
	while (Date.now() < until) {
		if (plugin.app.vault.getAbstractFileByPath(path)) return;
		await new Promise((resolve) => window.setTimeout(resolve, 250));
	}
	console.warn(`[Downlink] Obsidian hasn't indexed ${path} yet; it will appear once the vault catches up.`);
}

/** Removes every partial left by an earlier run. Nothing resumes, so any `.part` on disk is dead. */
export async function sweepPartials(plugin: DownlinkPlugin): Promise<void> {
	const adapter = fileSystemAdapter(plugin);
	if (!adapter) return;
	const folder = adapter.getFullPath(partialsFolder(plugin));
	let names: string[];
	try {
		names = await fsp.readdir(folder);
	} catch {
		return;
	}
	for (const name of names) {
		if (name.endsWith('.part')) await fsp.unlink(join(folder, name)).catch(() => undefined);
	}
}

function timestamp(value: unknown): number {
	const parsed = Date.parse(typeof value === 'string' ? value : '');
	return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

// ---------------------------------------------------------------------------------------------------
// The back catalogue, and the feed settings row

export interface BackCatalogue {
	/** Episodes without a downloaded file, under the feed's policy. */
	episodes: number;
	/** Images without a downloaded file — episode art plus the cover — under the feed's policy. */
	images: number;
	/** What the episodes would take, from their durations at ESTIMATED_BYTES_PER_SECOND. */
	estimatedBytes: number;
}

/** What the button would fetch: everything the policy covers that has no file in the vault. */
export function backCatalogue(plugin: DownlinkPlugin, feed: DownlinkFeed): BackCatalogue {
	const episodes = downloadsEpisodes(feed, plugin.settings.downloadEpisodes);
	const artwork = downloadsArtwork(feed, plugin.settings.downloadArtwork);
	const result: BackCatalogue = { episodes: 0, images: 0, estimatedBytes: 0 };
	const cover = showCoverUrl(plugin, feed);

	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'podcast-episode') continue;
		const file = plugin.manifestStore.fileOf(entry);
		const fm = file ? plugin.app.metadataCache.getFileCache(file)?.frontmatter : undefined;
		if (!file || !fm) continue;
		if (episodes && !linkedFilePresent(plugin, fm, MEDIA_FILE_KEY, file.path) && typeof fm['enclosure-url'] === 'string') {
			result.episodes++;
			const seconds: unknown = fm['duration-seconds'];
			result.estimatedBytes += typeof seconds === 'number' && seconds > 0 ? seconds * ESTIMATED_BYTES_PER_SECOND : 0;
		}
		if (artwork && typeof fm['image-url'] === 'string' && fm['image-url'] !== cover && !linkedFilePresent(plugin, fm, IMAGE_FILE_KEY, file.path)) {
			result.images++;
		}
	}

	if (artwork) {
		const note = getFolderNote(plugin, feed);
		const fm = note ? plugin.app.metadataCache.getFileCache(note)?.frontmatter : undefined;
		if (note && fm && typeof fm['image-url'] === 'string' && !linkedFilePresent(plugin, fm, IMAGE_FILE_KEY, note.path)) result.images++;
	}
	return result;
}

/** `about 4.2 GB` — the estimate the confirm step shows, and the assumption it rests on. */
export function describeEstimate(bytes: number): string {
	return `about ${formatBytes(bytes)}, assuming 128 kbps audio`;
}

/**
 * Stamps every file the policy covers and the vault hasn't got as wanted — a deleted file included,
 * which is the one way one is ever fetched again — resets the attempts on the ones that failed, and
 * runs the pass with no cap under its own progress notice. The feed settings modal's button.
 */
export async function downloadBackCatalogue(plugin: DownlinkPlugin, feed: DownlinkFeed): Promise<void> {
	if (plugin.mediaDownloads.isBusy()) {
		new Notice('Downlink: a download is already running. Try again once it finishes.');
		return;
	}
	const episodes = downloadsEpisodes(feed, plugin.settings.downloadEpisodes);
	const artwork = downloadsArtwork(feed, plugin.settings.downloadArtwork);
	const now = new Date().toISOString();
	const cover = showCoverUrl(plugin, feed);

	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'podcast-episode') continue;
		const file = plugin.manifestStore.fileOf(entry);
		const fm = file ? plugin.app.metadataCache.getFileCache(file)?.frontmatter : undefined;
		if (!file || !fm) continue;
		if (episodes && !linkedFilePresent(plugin, fm, MEDIA_FILE_KEY, file.path)) {
			entry.media = { requestedAt: entry.media?.requestedAt ?? now };
		}
		if (artwork && typeof fm['image-url'] === 'string' && fm['image-url'] !== cover && !linkedFilePresent(plugin, fm, IMAGE_FILE_KEY, file.path)) {
			entry.image = { requestedAt: entry.image?.requestedAt ?? now };
		}
	}
	if (artwork) {
		const entry = plugin.manifestStore.get(feed.channelNoteDownlinkId);
		const note = entry ? plugin.manifestStore.fileOf(entry) : undefined;
		const fm = note ? plugin.app.metadataCache.getFileCache(note)?.frontmatter : undefined;
		if (entry && note && fm && typeof fm['image-url'] === 'string' && !linkedFilePresent(plugin, fm, IMAGE_FILE_KEY, note.path)) {
			entry.image = { requestedAt: entry.image?.requestedAt ?? now };
		}
	}
	await plugin.manifestStore.save();

	const progress = new ProgressNotice();
	let summary: MediaDownloadSummary | undefined;
	try {
		summary = await syncMediaDownloads(plugin, feed, { progress });
	} finally {
		progress.done();
	}

	if (summary && summary.episodes + summary.images > 0) {
		await plugin.activityLog.record({
			feedId: feed.feedId,
			feedTitle: feed.title,
			type: 'media-downloaded',
			message: `Downloaded the back catalogue — ${downloadedPhrase(summary)}`,
		});
	}
	new Notice(`Downlink: "${feed.title}" back catalogue —${downloadsSentence(summary) || ' nothing to download.'}`);
}

/** `1 episode file and 2 images` — what landed, for the activity log and the back-catalogue Notice. */
export function downloadedPhrase(summary: MediaDownloadSummary): string {
	const parts: string[] = [];
	if (summary.episodes > 0) parts.push(`${summary.episodes} episode file${summary.episodes === 1 ? '' : 's'}`);
	if (summary.images > 0) parts.push(`${summary.images} image${summary.images === 1 ? '' : 's'}`);
	return parts.join(' and ');
}

/** The clause the refresh's Notice adds, or nothing when there was nothing to say. The captionsSentence shape. */
export function downloadsSentence(summary: MediaDownloadSummary | undefined): string {
	if (!summary) return '';
	if (summary.deferred) return ` Downloads: ${summary.remaining} waiting behind a download already running.`;
	const parts: string[] = [];
	const landed = downloadedPhrase(summary);
	if (landed) parts.push(`${landed} downloaded`);
	if (summary.failed > 0) parts.push(`${summary.failed} failed`);
	if (summary.remaining > 0) parts.push(`${summary.remaining} still to fetch`);
	if (parts.length === 0 && !summary.stopped) return '';
	let sentence = parts.length > 0 ? ` Downloads: ${parts.join(', ')}.` : '';
	if (summary.stopped) sentence += ` Downloads stopped early: ${summary.stopped.replace(/\.$/, '')}.`;
	return sentence;
}

/** The feed settings modal's readout: what the vault holds for this show, read off the notes and the manifest. */
export function mediaStatusLine(plugin: DownlinkPlugin, feed: DownlinkFeed): string {
	const episodes = downloadsEpisodes(feed, plugin.settings.downloadEpisodes);
	let total = 0;
	let downloaded = 0;
	let unindexed = 0;
	let missing = 0;
	let failed = 0;
	let queued = 0;
	let bytes = 0;

	for (const entry of plugin.manifestStore.getByFeedUrl(feed.feedUrl)) {
		if (entry.contentType !== 'podcast-episode') continue;
		total++;
		const file = plugin.manifestStore.fileOf(entry);
		const fm = file ? plugin.app.metadataCache.getFileCache(file)?.frontmatter : undefined;
		const indexed = file && fm ? linkedFile(plugin, fm, MEDIA_FILE_KEY, file.path) !== undefined : false;
		const present = indexed || (file && fm ? linkedFilePresent(plugin, fm, MEDIA_FILE_KEY, file.path) : false);
		if (present) {
			downloaded++;
			bytes += entry.media?.bytes ?? 0;
			if (!indexed) unindexed++;
		} else if (entry.media?.downloadedAt) {
			missing++;
		} else if (episodes && wantsMedia(entry)) {
			// Only while the switch is on: a stamp the pass won't act on isn't a queue.
			queued++;
		} else if (entry.media && (entry.media.attempts ?? 0) >= MAX_DOWNLOAD_ATTEMPTS) {
			failed++;
		}
	}

	const parts = [`${downloaded} of ${total} episode${total === 1 ? '' : 's'} downloaded${bytes > 0 ? ` (${formatBytes(bytes)})` : ''}`];
	if (queued > 0) parts.push(`${queued} queued`);
	if (unindexed > 0) {
		parts.push(`${unindexed} downloaded but not indexed by Obsidian — turn on “Detect all file extensions” under Files and links`);
	}
	if (missing > 0) parts.push(`${missing} downloaded but no longer in the vault`);
	if (failed > 0) parts.push(`${failed} failed — the back catalogue button retries them`);
	return parts.join(' · ');
}
