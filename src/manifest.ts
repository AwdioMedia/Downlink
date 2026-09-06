import { App, MetadataCache, TFile, Vault } from 'obsidian';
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
		this.pathIndex.delete(entry.path);
		await this.onChange();
	}

	/**
	 * Persists changes made in place to entries handed out by get/getByFeedUrl, which are live
	 * references into the manifest rather than copies.
	 *
	 * Exists so a caller mutating many entries in one pass (description drift across a whole feed's
	 * items, say) writes data.json once at the end instead of once per entry.
	 */
	async save(): Promise<void> {
		await this.onChange();
	}

	async register(entry: DownlinkManifestEntry): Promise<void> {
		this.manifest[entry.downlinkId] = entry;
		this.pathIndex.set(entry.path, entry.downlinkId);
		await this.onChange();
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
		await this.onChange();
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

		if (moved > 0) await this.onChange();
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

		if (repaired.length > 0) await this.onChange();
		return { repaired, missing };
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
