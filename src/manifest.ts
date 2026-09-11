import { App, FileManager, MetadataCache, TFile, Vault } from 'obsidian';
import { DownlinkManifest, DownlinkManifestEntry } from './types';

export const DOWNLINK_ID_FRONTMATTER_KEY = 'downlink-id';

export interface ManifestReconcileResult {
	/** downlinkIds whose path was found to have moved and was repaired in place. */
	repaired: string[];
	/** downlinkIds whose file could not be found anywhere in the vault. */
	missing: string[];
}

/**
 * Tracks which notes Downlink created, keyed by the `downlink-id` written into each note's
 * frontmatter rather than by path, so a manual move/rename doesn't sever the link.
 */
export class DownlinkManifestStore {
	private readonly manifest: DownlinkManifest;
	private readonly pathIndex = new Map<string, string>();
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
		const live = candidates.find((entry) => this.vault.getAbstractFileByPath(entry.path) instanceof TFile);
		for (const entry of candidates) {
			if (entry !== live && !(this.vault.getAbstractFileByPath(entry.path) instanceof TFile)) {
				await this.unregister(entry.downlinkId);
			}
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
	 * What a crash mid-pass costs is worse than a lost record: a note that was created but never
	 * recorded isn't found by `sourceId` on the next refresh, so it gets created a *second* time as
	 * `Title 2.md` — the same duplication `handleFolderRename` exists to prevent. Probing the vault for
	 * the path instead is deliberately not the answer; a refresh decides a note exists by `sourceId`
	 * off the manifest and never by re-deriving its path, and this is not the place to break that.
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
		this.manifest[entry.downlinkId] = entry;
		this.pathIndex.set(entry.path, entry.downlinkId);
		await this.touch();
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
	 * Repairs entries whose expected path no longer holds a file (e.g. moves made while Obsidian
	 * was closed, or by an external sync client). Only scans the vault for entries that are
	 * actually missing, so this stays cheap on the common case of nothing having moved.
	 */
	async reconcile(): Promise<ManifestReconcileResult> {
		const repaired: string[] = [];
		const missing: string[] = [];

		for (const entry of Object.values(this.manifest)) {
			if (this.vault.getAbstractFileByPath(entry.path) instanceof TFile) continue;

			const match = this.findFileByDownlinkId(entry.downlinkId);
			if (match) {
				this.pathIndex.delete(entry.path);
				entry.path = match.path;
				this.pathIndex.set(match.path, entry.downlinkId);
				repaired.push(entry.downlinkId);
			} else {
				missing.push(entry.downlinkId);
			}
		}

		if (repaired.length > 0) await this.touch();
		return { repaired, missing };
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
				const files = group.map((entry) => this.vault.getAbstractFileByPath(entry.path));
				if (!files.every((file): file is TFile => file instanceof TFile)) continue;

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

	private findFileByDownlinkId(downlinkId: string): TFile | undefined {
		return this.vault
			.getMarkdownFiles()
			.find((file) => this.metadataCache.getFileCache(file)?.frontmatter?.[DOWNLINK_ID_FRONTMATTER_KEY] === downlinkId);
	}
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
