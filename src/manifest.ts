import { App, FileManager, MetadataCache, TFile, Vault } from 'obsidian';
import { DownlinkContentType, DownlinkManifest, DownlinkManifestEntry } from './types';

export const DOWNLINK_ID_FRONTMATTER_KEY = 'downlink-id';

export interface ManifestReconcileResult {
	/** downlinkIds whose path was found to have moved and was repaired in place. */
	repaired: string[];
	/** downlinkIds whose file could not be found anywhere in the vault. */
	missing: string[];
	/** downlinkIds whose path held a note that isn't theirs — dropped, the note left alone. See `fileOf`. */
	disowned: string[];
}

/**
 * What the file at a record's path is to that record. The verdict every write-side lookup is built
 * on; `fileOf` and `reconcile` are the two readers.
 */
type Ownership =
	/** The note the record describes. */
	| { kind: 'ours'; file: TFile }
	/** The record's note with its `downlink-id` removed — the source key still names the record's source. */
	| { kind: 'unstamped'; file: TFile }
	/** Nothing at the path. */
	| { kind: 'absent' }
	/** A note that is not the record's: a different id, or no id and nothing naming the source. */
	| { kind: 'foreign'; file: TFile };

/**
 * Tracks which notes Downlink created, keyed by the `downlink-id` written into each note's
 * frontmatter rather than by path, so a manual move/rename doesn't sever the link.
 *
 * The record is a claim; the note's own `downlink-id` is the proof. A path is only where the note
 * was last seen, and the file there now may be anything — the user's own `index.md` made after
 * theirs was deleted, a note of theirs that happens to share the name, a copy of a Downlink note
 * carrying the original's id. So no writer resolves a tracked note by path alone: `fileOf` is the
 * one way from a record to a file, and it answers only with a file that can prove it's the
 * record's. That proof lives in frontmatter and nowhere else, deliberately — it's the only per-note
 * metadata Obsidian indexes, which is what makes finding a note by id cheap and what travels with
 * the note through a move or a sync.
 */
export class DownlinkManifestStore {
	private readonly manifest: DownlinkManifest;
	private readonly pathIndex = new Map<string, string>();
	/**
	 * Ids stamped by this plugin instance, trusted without consulting the cache. The metadata cache
	 * lags a `vault.create` + `processFrontMatter` by a tick, and the passes deferred past the item
	 * loop — playlist links, captions, episode links — write to notes created seconds earlier.
	 * Without this they'd read a stale cache with no id in it and refuse their own notes.
	 */
	private readonly assignedThisSession = new Set<string>();
	/** Records dropped by `fileOf` since the count was last taken — see `takeDisownedCount`. */
	private disownedCount = 0;
	/**
	 * How many suspendSaves calls are in flight.
	 *
	 * A depth counter rather than a flag because passes nest: `syncShorts` and the episode-link pass each
	 * suspend inside a refresh that already has. A boolean would let the inner one's resume write out on
	 * the outer one's behalf and un-suspend a loop that is still running. (Two refreshes of one *feed*
	 * used to overlap too, and were the original reason for the counter — refreshFeed's per-feed guard
	 * now prevents that, since tolerating it at this layer never stopped the two item loops making twins.)
	 */
	private suspendDepth = 0;
	private dirtyWhileSuspended = false;

	constructor(
		manifest: DownlinkManifest,
		private readonly vault: Vault,
		private readonly metadataCache: MetadataCache,
		private readonly fileManager: FileManager,
		private readonly onChange: () => Promise<void>,
	) {
		this.manifest = manifest;
		for (const entry of Object.values(this.manifest)) {
			this.pathIndex.set(entry.path, entry.downlinkId);
		}
	}

	toJSON(): DownlinkManifest {
		return this.manifest;
	}

	get(downlinkId: string): DownlinkManifestEntry | undefined {
		return this.manifest[downlinkId];
	}

	getByPath(path: string): DownlinkManifestEntry | undefined {
		const downlinkId = this.pathIndex.get(path);
		return downlinkId ? this.manifest[downlinkId] : undefined;
	}

	/** All entries ingested from a given feed (episodes/videos and the channel/show note itself). */
	getByFeedUrl(feedUrl: string): DownlinkManifestEntry[] {
		return Object.values(this.manifest).filter((entry) => entry.feedUrl === feedUrl);
	}

	/**
	 * The note this record describes — or undefined when nothing at `entry.path`, or something that
	 * isn't it, is there. **The only way a writer may turn a record into a file.**
	 *
	 * A note proves itself with the `downlink-id` the record was keyed on. Two leniencies, both
	 * bounded: an id stamped this session is trusted without the cache (`assignedThisSession`), and a
	 * file the cache hasn't indexed at all is trusted the way every path lookup was until now — the
	 * project already leans on the cache being warm by `onLayoutReady`.
	 *
	 * A note with **no** id but a source key naming the record's source (`guid`, the id in
	 * `video-url`, `feed-url`, `playlist-id`) is the record's note with the property deleted by hand —
	 * not a note of the user's, which would carry neither. It gets the id back: frontmatter is
	 * Downlink's to keep, and a note that can't be found by id is one a sync-time move turns into a
	 * twin. A note with a **different** id, or with no id and nothing naming the source, is the
	 * user's. It is left exactly as it is, and the record is dropped — a claim that can't be proven
	 * is withdrawn, and the next refresh recreates Downlink's note beside it. The count is surfaced
	 * by "Repair note tracking" through `takeDisownedCount`.
	 *
	 * Synchronous on purpose — the callers it replaced were — so the re-stamp and the drop's write are
	 * fired and not awaited. Both are safe to leave running: `processFrontMatter` goes through the
	 * vault's per-file queue, so a frontmatter write the caller makes next is ordered after it, and
	 * the manifest mutation itself is done before this returns.
	 */
	fileOf(entry: DownlinkManifestEntry): TFile | undefined {
		const ownership = this.ownershipOf(entry);
		switch (ownership.kind) {
			case 'ours':
				return ownership.file;
			case 'unstamped':
				void this.restamp(entry, ownership.file);
				return ownership.file;
			case 'absent':
				return undefined;
			case 'foreign':
				this.disown(entry, ownership.file);
				return undefined;
		}
	}

	/** How many records `fileOf` has dropped since this was last called; resets the count. */
	takeDisownedCount(): number {
		const count = this.disownedCount;
		this.disownedCount = 0;
		return count;
	}

	private ownershipOf(entry: DownlinkManifestEntry): Ownership {
		const file = this.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) return { kind: 'absent' };
		if (this.assignedThisSession.has(entry.downlinkId)) return { kind: 'ours', file };

		const cache = this.metadataCache.getFileCache(file);
		if (!cache) return { kind: 'ours', file };

		const frontmatter: Record<string, unknown> = cache.frontmatter ?? {};
		const claimed = frontmatter[DOWNLINK_ID_FRONTMATTER_KEY];
		if (claimed === entry.downlinkId) return { kind: 'ours', file };
		// `null` is what an emptied `downlink-id:` line reads as; '' what the properties editor leaves.
		const unstamped = claimed === undefined || claimed === null || claimed === '';
		if (unstamped && carriesSource(entry, frontmatter)) return { kind: 'unstamped', file };
		return { kind: 'foreign', file };
	}

	/** Puts a deleted `downlink-id` back. Trusted from here on, so a stale cache can't ask twice. */
	private async restamp(entry: DownlinkManifestEntry, file: TFile): Promise<void> {
		this.assignedThisSession.add(entry.downlinkId);
		console.debug(`[Downlink] "${entry.path}" had lost its downlink-id; restored it.`);
		try {
			await this.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
				frontmatter[DOWNLINK_ID_FRONTMATTER_KEY] = entry.downlinkId;
			});
		} catch (error) {
			this.assignedThisSession.delete(entry.downlinkId);
			console.error(`[Downlink] Couldn't restore the downlink-id on "${entry.path}".`, error);
		}
	}

	/** Drops a record whose path holds someone else's note. The manifest is changed before this returns. */
	private disown(entry: DownlinkManifestEntry, file: TFile): void {
		console.warn(
			`[Downlink] "${file.path}" isn't the note Downlink made (its downlink-id doesn't match); leaving it alone and dropping the record.`,
		);
		delete this.manifest[entry.downlinkId];
		if (this.pathIndex.get(entry.path) === entry.downlinkId) this.pathIndex.delete(entry.path);
		this.disownedCount++;
		void this.touch();
	}

	/** Stops tracking a single note — e.g. the channel note's own entry, once the user confirms
	 *  Downlink should stop monitoring a feed whose channel note they deleted. Vault-agnostic:
	 *  doesn't touch any file, just removes the manifest record. */
	async unregister(downlinkId: string): Promise<void> {
		const entry = this.manifest[downlinkId];
		if (!entry) return;
		delete this.manifest[downlinkId];
		// Only while the index still names this record: a record shadowed by a newer one at the same
		// path (see dropShadowedEntries) must not take the live record's index down with it.
		if (this.pathIndex.get(entry.path) === downlinkId) this.pathIndex.delete(entry.path);
		await this.touch();
	}

	/**
	 * The tracked note matching `match` whose file still exists — dropping every match whose file
	 * doesn't, first.
	 *
	 * The rule the item loop already follows (refresh-feed.ts's missing-note branch), offered to the
	 * container notes that had been skipping it: a creation site that finds its record's note gone
	 * and makes the note again without dropping the record ends up with two records for one file — or,
	 * when the note's name has changed meanwhile, with the stale record found first on every refresh
	 * and a `Title 2.md` made each time. Every stale match goes, not just the first, because that loop
	 * can have left several.
	 */
	async claimLive(
		feedUrl: string,
		match: (entry: DownlinkManifestEntry) => boolean,
	): Promise<DownlinkManifestEntry | undefined> {
		const candidates = this.getByFeedUrl(feedUrl).filter(match);
		// fileOf once per candidate: a foreign note's record is dropped by the call itself, and the
		// unregister below is then a no-op for it.
		const alive = new Set(candidates.filter((entry) => this.fileOf(entry) !== undefined));
		const live = candidates.find((entry) => alive.has(entry));
		for (const entry of candidates) {
			if (entry !== live && !alive.has(entry)) await this.unregister(entry.downlinkId);
		}
		return live;
	}

	/**
	 * Persists changes made in place to entries handed out by get/getByFeedUrl, which are live
	 * references into the manifest rather than copies.
	 *
	 * Exists so a caller mutating many entries in one pass (description drift across a whole feed's
	 * items, say) writes data.json once at the end instead of once per entry. `suspendSaves` below is
	 * the same idea taken one step further, for the case that made it necessary.
	 */
	async save(): Promise<void> {
		await this.touch();
	}

	/**
	 * Holds every write back until `resumeSaves`, collapsing a whole pass into one.
	 *
	 * `save()` above exists because mutating many entries shouldn't cost many writes. This exists
	 * because *creating* many notes does: each one costs two full writes — one from
	 * `assignDownlinkId`'s `register`, one from the seeding `save()` that follows it in
	 * `createItemNote` — and every write serializes the settings, the whole manifest, the feed
	 * registry, the activity log and the API health record together. So the cost is quadratic in the
	 * notes being created, and a channel's back catalogue is a few thousand of them in one pass: 2,000
	 * videos is 4,000 serializations of a manifest on its way to 2,000 entries, with a synced vault
	 * replicating a megabyte-plus file every time. It bounds the ordinary 15-item refresh too, from 30
	 * writes to one.
	 *
	 * **Always paired with `resumeSaves` in a `finally`.** A throw between the two would leave the
	 * store never writing again for the rest of the session, which loses everything the pass recorded.
	 */
	suspendSaves(): void {
		this.suspendDepth++;
	}

	/** Ends one suspension and writes, if anything asked to be written while it was held. */
	async resumeSaves(): Promise<void> {
		if (this.suspendDepth > 0) this.suspendDepth--;
		if (this.suspendDepth > 0 || !this.dirtyWhileSuspended) return;
		this.dirtyWhileSuspended = false;
		try {
			await this.onChange();
		} catch (error) {
			// Logged rather than raised: this runs from a `finally`, so throwing here would replace the
			// error the caller was already handling — a refresh failure the user needs to see — with a
			// less useful one.
			console.error('[Downlink] Failed to persist the manifest after a suspended pass.', error);
		}
	}

	/**
	 * Writes now without ending the suspension, so a long pass isn't one all-or-nothing write.
	 *
	 * Notes created but never recorded are picked back up by the next refresh, which reads them out of
	 * the feed's folder by `downlink-id` and source (see src/feeds/recover-notes.ts) — but what the record
	 * alone held about them is gone, so a crash should cost as few of them as this can manage. Probing
	 * the vault for the *path* is deliberately not the answer: a refresh decides a note exists by its
	 * source and never by re-deriving its path, and this is not the place to break that.
	 */
	async checkpoint(): Promise<void> {
		if (this.suspendDepth === 0 || !this.dirtyWhileSuspended) return;
		this.dirtyWhileSuspended = false;
		try {
			await this.onChange();
		} catch (error) {
			// Put the flag back: the pass is still running, and a checkpoint that failed must not convince
			// the resume at the end that there was nothing left to write.
			this.dirtyWhileSuspended = true;
			throw error;
		}
	}

	/** Every write goes through here, so suspension is total and can't be bypassed by a new caller. */
	private async touch(): Promise<void> {
		if (this.suspendDepth > 0) {
			this.dirtyWhileSuspended = true;
			return;
		}
		await this.onChange();
	}

	async register(entry: DownlinkManifestEntry): Promise<void> {
		this.assignedThisSession.add(entry.downlinkId);
		await this.track(entry);
	}

	/**
	 * Records a note under a `downlink-id` it already carries — see src/feeds/recover-notes.ts.
	 *
	 * Not `register`, because this instance read the id rather than stamping it: the note goes on having
	 * to prove itself through the cache, where a freshly stamped one is trusted for the session.
	 */
	async track(entry: DownlinkManifestEntry): Promise<void> {
		this.manifest[entry.downlinkId] = entry;
		this.pathIndex.set(entry.path, entry.downlinkId);
		await this.touch();
	}

	/** Points a record at the file its note turned up in. */
	private relocate(entry: DownlinkManifestEntry, file: TFile): void {
		this.pathIndex.delete(entry.path);
		entry.path = file.path;
		this.pathIndex.set(file.path, entry.downlinkId);
	}

	/** Call from a `vault.on('rename', ...)` handler to keep the manifest in sync live. */
	async handleRename(newPath: string, oldPath: string): Promise<void> {
		const downlinkId = this.pathIndex.get(oldPath);
		if (!downlinkId) return;

		const entry = this.manifest[downlinkId];
		if (!entry) return;

		entry.path = newPath;
		this.pathIndex.delete(oldPath);
		this.pathIndex.set(newPath, downlinkId);
		await this.touch();
	}

	/**
	 * Rewrites every tracked path under a folder that was just renamed or moved.
	 *
	 * Obsidian fires one 'rename' event for the **folder**, never one per descendant file, so without
	 * this every note inside it keeps a path that no longer resolves. That is not a cosmetic drift:
	 * refreshFeed decides a note is missing by testing `entry.path` against the vault, and unregisters
	 * and re-creates anything that fails — so a renamed subfolder would come back as a duplicate of
	 * every note in it, at the feed root, on the very next refresh.
	 *
	 * Matters as soon as item notes live in subfolders (see src/feeds/subfolders.ts), and covers the
	 * `Playlists` folder that already did.
	 */
	async handleFolderRename(newPath: string, oldPath: string): Promise<void> {
		const prefix = `${oldPath}/`;
		let moved = 0;

		for (const entry of Object.values(this.manifest)) {
			if (!entry.path.startsWith(prefix)) continue;

			this.pathIndex.delete(entry.path);
			entry.path = `${newPath}/${entry.path.slice(prefix.length)}`;
			this.pathIndex.set(entry.path, entry.downlinkId);
			moved++;
		}

		if (moved > 0) await this.touch();
	}

	/**
	 * Repairs entries whose expected path no longer holds their note — moved while Obsidian was
	 * closed, by a sync client (which Obsidian sees as a delete and a create, never a rename), or
	 * shadowed by a note of the user's at the old path — by finding the note by its `downlink-id`.
	 *
	 * Only `entries` (every record, by default) are looked at, and the vault is scanned once, and
	 * only when at least one of them needs it, so the common case of nothing having moved is free.
	 * A record whose note is found nowhere is reported as `missing` when its path was empty — the
	 * caller decides what that means (the item loop recreates, the repair command prompts) — and is
	 * dropped on the spot as `disowned` when its path holds someone else's note, which is the one
	 * verdict `fileOf` would reach on its own. A note that merely lost its id gets it back here too.
	 */
	async reconcile(entries: DownlinkManifestEntry[] = Object.values(this.manifest)): Promise<ManifestReconcileResult> {
		const repaired: string[] = [];
		const missing: string[] = [];
		const disowned: string[] = [];

		const unresolved: { entry: DownlinkManifestEntry; ownership: Ownership }[] = [];
		for (const entry of entries) {
			const ownership = this.ownershipOf(entry);
			if (ownership.kind === 'ours') continue;
			if (ownership.kind === 'unstamped') {
				await this.restamp(entry, ownership.file);
				continue;
			}
			unresolved.push({ entry, ownership });
		}
		if (unresolved.length === 0) return { repaired, missing, disowned };

		const found = this.findFilesByDownlinkIds(new Set(unresolved.map(({ entry }) => entry.downlinkId)));
		for (const { entry, ownership } of unresolved) {
			const match = found.get(entry.downlinkId);
			if (match) {
				this.relocate(entry, match);
				repaired.push(entry.downlinkId);
			} else if (ownership.kind === 'foreign') {
				this.disown(entry, ownership.file);
				disowned.push(entry.downlinkId);
			} else {
				missing.push(entry.downlinkId);
			}
		}

		if (repaired.length > 0) await this.touch();
		return { repaired, missing, disowned };
	}

	/**
	 * Drops every record that shares its path with another — two records can't own one file.
	 *
	 * How a vault gets here: a feed is stop-monitored (which removes only the feed and its channel
	 * note's record), its folder deleted, and the channel added again. The old records outlive their
	 * notes on purpose — a folder restored from trash comes back to the same paths, and they are what
	 * makes that seamless — but a creation site that then made the note again without dropping the old
	 * record (fixed; see claimLive) left the two side by side, and every picker that walks the manifest
	 * listed the playlist twice.
	 *
	 * Which one to keep, in order: a record in `pinned` — a feed's `channelNoteDownlinkId` is a durable
	 * reference, and dropping it would orphan the feed; the record whose id the file's own `downlink-id`
	 * names, since the note is the record; the path index's answer, which is the last registrant and so
	 * the newer of the two. Records whose file is simply missing are deliberately not touched here — see
	 * above.
	 */
	async dropShadowedEntries(pinned: ReadonlySet<string>): Promise<string[]> {
		const byPath = new Map<string, DownlinkManifestEntry[]>();
		for (const entry of Object.values(this.manifest)) {
			const group = byPath.get(entry.path);
			if (group) {
				group.push(entry);
			} else {
				byPath.set(entry.path, [entry]);
			}
		}

		const dropped: string[] = [];
		for (const [path, group] of byPath) {
			if (group.length < 2) continue;

			const file = this.vault.getAbstractFileByPath(path);
			const claimed: unknown =
				file instanceof TFile ? this.metadataCache.getFileCache(file)?.frontmatter?.[DOWNLINK_ID_FRONTMATTER_KEY] : undefined;
			const keeper =
				group.find((entry) => pinned.has(entry.downlinkId)) ??
				group.find((entry) => entry.downlinkId === claimed) ??
				group.find((entry) => entry.downlinkId === this.pathIndex.get(path)) ??
				group[group.length - 1];
			if (!keeper) continue;

			for (const entry of group) {
				if (entry === keeper) continue;
				// Directly rather than through unregister, so the index ends up naming the keeper.
				delete this.manifest[entry.downlinkId];
				dropped.push(entry.downlinkId);
			}
			this.pathIndex.set(path, keeper.downlinkId);
		}

		if (dropped.length > 0) await this.touch();
		return dropped;
	}

	/**
	 * Trashes every item note that duplicates another of the same feed and source, and drops its record.
	 *
	 * How a vault gets here: two refreshes of one feed ran at once — before refreshFeed's per-feed guard, a
	 * scheduler tick could land inside an add-time library walk — and the second pass's snapshot of tracked
	 * ids was taken part-way through the first's item loop, so it made a `Title 2.md` twin of everything the
	 * first pass created after that point. Nothing but Downlink creates a note by `sourceId`, so two records
	 * for one source under one feed can only be Downlink's own doing, never a note the user made.
	 *
	 * Which one to keep: the shortest path — the ` 2` a taken name earns always lengthens it, and a title that
	 * genuinely ends in a number is no exception — with a tie going to the first registered. The other goes
	 * through `fileManager.trashFile`, so a mistake is a trip to Obsidian's trash rather than a loss. A group
	 * whose files aren't all present is left alone: a record whose file is merely missing is right until
	 * proven stale (see dropShadowedEntries), and the item loop's own missing-note branch already owns it.
	 *
	 * Returns the feed URLs that lost a twin, because a YouTube feed's playlist notes link whichever twin the
	 * manifest answered with last — the one this removes — and the caller has to ask the next refresh to
	 * rebuild them (DownlinkFeed.rebuildPlaylistMembership). Episode links heal on their own: the keeper
	 * carries no `episodeLinkedAt` stamp, so the next pass scores it.
	 */
	async dropDuplicateItems(fileManager: FileManager): Promise<{ trashed: number; feedUrls: Set<string> }> {
		const groups = new Map<string, DownlinkManifestEntry[]>();
		for (const entry of Object.values(this.manifest)) {
			if (entry.contentType !== 'podcast-episode' && entry.contentType !== 'youtube-video') continue;
			const key = `${entry.feedUrl}\n${entry.sourceId}`;
			const group = groups.get(key);
			if (group) {
				group.push(entry);
			} else {
				groups.set(key, [entry]);
			}
		}

		let trashed = 0;
		const feedUrls = new Set<string>();
		// Each unregister is a write, and a doubled walk leaves hundreds — the item loop's reason exactly.
		this.suspendSaves();
		try {
			for (const group of groups.values()) {
				if (group.length < 2) continue;
				// fileOf, not a path probe: the one file-trash in Downlink must never reach a note that
				// can't prove it's the record's.
				const files = group.map((entry) => this.fileOf(entry));
				if (!files.every((file): file is TFile => file !== undefined)) continue;

				const keeper = group.reduce((best, entry) => (entry.path.length < best.path.length ? entry : best));
				for (const [index, entry] of group.entries()) {
					if (entry === keeper) continue;
					const file = files[index];
					if (!file) continue;
					await fileManager.trashFile(file);
					await this.unregister(entry.downlinkId);
					trashed++;
					feedUrls.add(entry.feedUrl);
				}
			}
		} finally {
			await this.resumeSaves();
		}

		return { trashed, feedUrls };
	}

	/**
	 * One pass over the vault for every id asked about at once — `reconcile` used to scan per missing
	 * record, which a deleted folder of five hundred notes turned into five hundred scans. First file
	 * wins an id, so a copy the user made beside the original doesn't displace it.
	 */
	private findFilesByDownlinkIds(ids: ReadonlySet<string>): Map<string, TFile> {
		const found = new Map<string, TFile>();
		for (const file of this.vault.getMarkdownFiles()) {
			const claimed: unknown = this.metadataCache.getFileCache(file)?.frontmatter?.[DOWNLINK_ID_FRONTMATTER_KEY];
			if (typeof claimed !== 'string' || !ids.has(claimed) || found.has(claimed)) continue;
			found.set(claimed, file);
			if (found.size === ids.size) break;
		}
		return found;
	}
}

/**
 * Whether a note's frontmatter names the record's source — the second proof, for a note whose
 * `downlink-id` was deleted. A note of the user's carries none of these keys with these values.
 * The hub notes (`youtube-playlists`, `youtube-shorts`) and a network's note have no source key to
 * check, so for them a missing id is a mismatch; they're created empty and their creation sites
 * skip an existing file, so the cost is only that Downlink stops maintaining the note.
 */
function carriesSource(entry: DownlinkManifestEntry, frontmatter: Record<string, unknown>): boolean {
	return sourceIdIn(entry.contentType, frontmatter) === entry.sourceId;
}

/** The `v=` or path-segment form of a YouTube video id, which is always eleven characters. */
const VIDEO_ID_IN_URL = /(?:[?&]v=|\/)([\w-]{11})(?:[?&#/]|$)/;

/**
 * The source a note of this kind says it was made from, or undefined when it names none.
 *
 * One function for both directions: `carriesSource` asks whether a note names a known source, and
 * src/feeds/recover-notes.ts asks a note nothing is known about which source it names.
 */
export function sourceIdIn(contentType: DownlinkContentType, frontmatter: Record<string, unknown>): string | undefined {
	switch (contentType) {
		case 'podcast-episode':
			return nonEmptyString(frontmatter.guid);
		case 'youtube-video':
			// A video note has no `video-id` key; the id rides in `video-url` (watch or /shorts/ form).
			return VIDEO_ID_IN_URL.exec(nonEmptyString(frontmatter['video-url']) ?? '')?.[1];
		case 'podcast-show':
		case 'youtube-channel':
			return nonEmptyString(frontmatter['feed-url']);
		case 'youtube-playlist':
			return nonEmptyString(frontmatter['playlist-id']);
		default:
			return undefined;
	}
}

/** The `downlink-id` a note carries, or undefined when it has none — the line between Downlink's notes and the user's. */
export function downlinkIdIn(frontmatter: Record<string, unknown>): string | undefined {
	return nonEmptyString(frontmatter[DOWNLINK_ID_FRONTMATTER_KEY]);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Stamps a freshly created note with a new `downlink-id` and records it in the manifest.
 * Call this right after creating a note (from a template or otherwise) during ingestion.
 */
export async function assignDownlinkId(
	app: App,
	store: DownlinkManifestStore,
	file: TFile,
	entry: Omit<DownlinkManifestEntry, 'downlinkId' | 'path'>,
): Promise<string> {
	const downlinkId = crypto.randomUUID();

	await app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
		frontmatter[DOWNLINK_ID_FRONTMATTER_KEY] = downlinkId;
	});

	await store.register({ downlinkId, path: file.path, ...entry });
	return downlinkId;
}
