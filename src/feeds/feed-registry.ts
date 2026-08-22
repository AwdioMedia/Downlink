// Tracks subscribed feeds, keyed by feedId, with a folder->feed index so a right-click on
// a feed's episode folder can resolve back to the feed (see src/ui/feed-folder-menu.ts).
// Mirrors the shape of DownlinkManifestStore (src/manifest.ts) for consistency.

import { DownlinkFeed, DownlinkFeedRegistryData } from '../types';

export class DownlinkFeedRegistry {
	private readonly feeds: DownlinkFeedRegistryData;
	private readonly folderIndex = new Map<string, string>();

	constructor(feeds: DownlinkFeedRegistryData, private readonly onChange: () => Promise<void>) {
		this.feeds = feeds;
		for (const feed of Object.values(this.feeds)) {
			this.folderIndex.set(feed.episodeFolderPath, feed.feedId);
		}
	}

	toJSON(): DownlinkFeedRegistryData {
		return this.feeds;
	}

	/**
	 * Feeds deduped by feedUrl, first-registered wins. addFeed() rejects new duplicate
	 * subscriptions at the source, but this guards against any that were already created before
	 * that fix (or any future data drift) — it doesn't remove the underlying duplicate registry
	 * entries/notes/folders, only what callers see.
	 *
	 * Anything that walks the whole registry to *act* on each feed (the refresh passes) or to
	 * count them for the user wants this rather than toJSON(), or it refreshes the same source
	 * twice and reports a feed count the user can't see in their vault.
	 */
	unique(): DownlinkFeed[] {
		const seen = new Set<string>();
		return Object.values(this.feeds).filter((feed) => {
			if (seen.has(feed.feedUrl)) return false;
			seen.add(feed.feedUrl);
			return true;
		});
	}

	get(feedId: string): DownlinkFeed | undefined {
		return this.feeds[feedId];
	}

	getByFolderPath(path: string): DownlinkFeed | undefined {
		const feedId = this.folderIndex.get(path);
		return feedId ? this.feeds[feedId] : undefined;
	}

	/** Used to reject duplicate subscriptions in addFeed() before any vault writes happen. Not
	 *  reliable for identifying *which* feed owns a specific channel note when duplicates share
	 *  a feedUrl — use getByChannelNoteDownlinkId for that. */
	getByFeedUrl(feedUrl: string): DownlinkFeed | undefined {
		return Object.values(this.feeds).find((feed) => feed.feedUrl === feedUrl);
	}

	/** The feed whose folder holds `path`, at any depth — the feed folder itself, a playlist folder
	 *  under it, or an item note inside either. Unlike getByFeedUrl this can't be confused by
	 *  duplicate registrations sharing a URL, since folders are unique per feed. */
	getFeedContaining(path: string): DownlinkFeed | undefined {
		return Object.values(this.feeds).find(
			(feed) => path === feed.episodeFolderPath || path.startsWith(`${feed.episodeFolderPath}/`),
		);
	}

	/** The one feed a given channel note actually belongs to — unlike getByFeedUrl, this stays
	 *  correct even when duplicate feeds share the same feedUrl, since channelNoteDownlinkId is
	 *  a 1:1 link to a specific note, not a shared URL string. */
	getByChannelNoteDownlinkId(downlinkId: string): DownlinkFeed | undefined {
		return Object.values(this.feeds).find((feed) => feed.channelNoteDownlinkId === downlinkId);
	}

	/** Stops monitoring a feed — e.g. once the user confirms Downlink should give up on a feed
	 *  whose channel note they deleted. Doesn't touch the vault or the feed's episode notes. */
	async unregister(feedId: string): Promise<void> {
		const feed = this.feeds[feedId];
		if (!feed) return;
		delete this.feeds[feedId];
		this.folderIndex.delete(feed.episodeFolderPath);
		await this.onChange();
	}

	async register(feed: DownlinkFeed): Promise<void> {
		this.feeds[feed.feedId] = feed;
		this.folderIndex.set(feed.episodeFolderPath, feed.feedId);
		await this.onChange();
	}

	/** Persists changes to an already-registered feed (e.g. after refresh, settings edits). */
	async update(feed: DownlinkFeed): Promise<void> {
		const previous = this.feeds[feed.feedId];
		if (previous && previous.episodeFolderPath !== feed.episodeFolderPath) {
			this.folderIndex.delete(previous.episodeFolderPath);
			this.folderIndex.set(feed.episodeFolderPath, feed.feedId);
		}
		this.feeds[feed.feedId] = feed;
		await this.onChange();
	}

	/** Call from a `vault.on('rename', ...)` handler when the renamed file is a TFolder. */
	async handleFolderRename(newPath: string, oldPath: string): Promise<void> {
		const feedId = this.folderIndex.get(oldPath);
		if (!feedId) return;

		const feed = this.feeds[feedId];
		if (!feed) return;

		feed.episodeFolderPath = newPath;
		this.folderIndex.delete(oldPath);
		this.folderIndex.set(newPath, feedId);
		await this.onChange();
	}
}
