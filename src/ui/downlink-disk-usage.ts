// What Downlink's folders cost on disk, for the dashboard's "On disk" tile.
//
// Measured over the **folders** — every feed's own folder and every network folder — rather than by
// summing the notes in the manifest. Today those two answers are nearly the same, since every tracked
// file is a markdown note Downlink wrote. They stop being the same the moment an episode is
// downloaded into the vault or a PDF is ingested beside its note, and the question the tile answers
// is what these folders take up, not what Downlink's own bookkeeping accounts for.
//
// The trade that comes with that: a note the user dragged *out* of a feed folder is still tracked and
// no longer counted, and a file they dropped *in* is counted without being Downlink's. Both are the
// honest reading of a folder-level measure, and the manifest is not the record of what is on disk —
// it holds a path per note and no size at all.
//
// Everything here is synchronous and touches no adapter: Obsidian holds the whole file tree in
// memory, and `TFile.stat` is cached metadata — the same field note-dates.ts and file-times.ts
// already read for times. So this is safe to run on every dashboard render.

import { TFile, TFolder } from 'obsidian';
import DownlinkPlugin from '../main';
import { feedNetworkPath, podcastNetworks } from '../feeds/podcast-network';

export interface DownlinkDiskUsage {
	bytes: number;
	files: number;
}

export function downlinkDiskUsage(plugin: DownlinkPlugin): DownlinkDiskUsage {
	const usage: DownlinkDiskUsage = { bytes: 0, files: 0 };

	for (const path of diskUsageRoots(plugin)) {
		const folder = plugin.app.vault.getAbstractFileByPath(path);
		if (folder instanceof TFolder) measureFolder(folder, usage);
	}

	return usage;
}

/**
 * The folders to walk: every network, plus every feed folder that isn't already inside one.
 *
 * Networks come from `podcastNetworks`, which already answers this from both sources a network can
 * exist in — the feeds themselves and a `podcast-network` note standing alone — so nothing here
 * re-derives them. A feed sitting in a network folder needs no root of its own, because walking the
 * network reaches it.
 *
 * Two guards, both of which would otherwise be silent:
 *
 * - **The vault root is never a root.** `feedNetworkPath` returns '' for a feed folder at the top
 *   level and `podcastNetworks` skips empties, so it can't get in — but the failure mode is
 *   measuring the user's entire vault and reporting it as Downlink's, so it's tested for anyway.
 * - **A root inside another root is dropped**, or its files are counted twice. The trailing slash is
 *   load-bearing, the same care `DownlinkManifestStore.handleFolderRename` documents: without it
 *   `Relay FM` also matches `Relay FM Archive`.
 */
function diskUsageRoots(plugin: DownlinkPlugin): string[] {
	const networks = new Set(podcastNetworks(plugin));
	const roots = new Set(networks);

	for (const feed of plugin.feedRegistry.unique()) {
		if (networks.has(feedNetworkPath(feed))) continue;
		roots.add(feed.episodeFolderPath);
	}

	return [...roots].filter((path) => path !== '' && !isUnder(path, roots));
}

function isUnder(path: string, roots: Set<string>): boolean {
	for (const root of roots) {
		if (root !== '' && root !== path && path.startsWith(`${root}/`)) return true;
	}
	return false;
}

function measureFolder(folder: TFolder, usage: DownlinkDiskUsage): void {
	for (const child of folder.children) {
		if (child instanceof TFolder) measureFolder(child, usage);
		else if (child instanceof TFile) {
			usage.bytes += child.stat.size;
			usage.files += 1;
		}
	}
}
