// Podcast networks: a folder holding the show folders that belong to one publisher — a network's
// folder over each of its shows' folders. Chosen by the user when a feed is added,
// because there's nothing in the feed to read it from (see the note on <podcast:publisher> below).
//
// A network is **not stored anywhere**. It's derived from where the show's folder sits: the parent
// folder is the network, and a show folder at the vault root is independent. That's the user's own
// mental model — the network is a parent folder — and it means the two can never disagree. Move a
// show into a different network folder and it belongs to that network, with no record left claiming
// otherwise; the next refresh writes the new name to its note.
//
// TODO(publisher-tag): Podcasting 2.0's <podcast:publisher> would let this be read from the feed
// instead of asked for, but adoption is far too thin to rely on today. It's on the README roadmap;
// when it lands it should *suggest* a network here, never override what the user chose.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { assignDownlinkId } from '../manifest';
import { DownlinkFeed } from '../types';
import { ensureAlias, ensureFolderNoteCssClass, FOLDER_NOTE_BASENAME, getFolderNote } from './folder-note';
import { ensureBaseCssClass, syncBaseSection } from './folder-note-base';
import { recoverHubNote } from './recover-notes';
import { aliasedWikilink } from '../utils/wikilinks';
import { ensureFolder, sanitizeFileName } from '../utils/vault-paths';

/** The folder a feed's own folder sits in — '' at the vault root, which is what independent means. */
export function feedNetworkPath(feed: DownlinkFeed): string {
	const index = feed.episodeFolderPath.lastIndexOf('/');
	return index === -1 ? '' : feed.episodeFolderPath.slice(0, index);
}

/** What the network is *called*: the last segment of its folder path, for reading rather than pathing. */
export function networkName(networkPath: string): string {
	const index = networkPath.lastIndexOf('/');
	return index === -1 ? networkPath : networkPath.slice(index + 1);
}

/**
 * Every network the vault knows about, as folder paths, sorted for display.
 *
 * Two sources, because a network can exist before any show is in it: the podcast feeds themselves,
 * and network notes — which is what "Add podcast network" creates on its own. Never by scanning the
 * vault for folders, which would offer the user their entire directory tree as candidate networks.
 */
export function podcastNetworks(plugin: DownlinkPlugin): string[] {
	const networks = new Set<string>();

	for (const feed of Object.values(plugin.feedRegistry.toJSON())) {
		if (feed.type !== 'podcast') continue;
		const network = feedNetworkPath(feed);
		if (network) networks.add(network);
	}

	for (const entry of Object.values(plugin.manifestStore.toJSON())) {
		if (entry.contentType !== 'podcast-network') continue;
		const network = parentPath(entry.path);
		if (network) networks.add(network);
	}

	return [...networks].sort((a, b) => a.localeCompare(b));
}

/**
 * The network note Downlink made in `networkPath`, or undefined — including when the file there is an
 * `index.md` of the user's. A network's record is found by path rather than by feed (it belongs to
 * none), so this is the by-path form of the lookup every other container note makes: the record
 * names the path, and `fileOf` asks the file to prove it's the record's. One that has lost its record
 * is tracked again on the way.
 */
async function networkNote(plugin: DownlinkPlugin, networkPath: string): Promise<TFile | undefined> {
	const notePath = `${networkPath}/${FOLDER_NOTE_BASENAME}.md`;
	const entry = plugin.manifestStore.getByPath(notePath);
	const tracked = entry?.contentType === 'podcast-network' ? plugin.manifestStore.fileOf(entry) : undefined;
	return tracked ?? (await recoverHubNote(plugin, notePath, 'podcast-network', networkSource(networkPath)));
}

/** No feedUrl: a network belongs to no single feed, and it's found by path (as every folder note is)
 *  rather than through the by-feed lookups that key on one. */
function networkSource(networkPath: string): { sourceId: string; feedUrl: string } {
	return { sourceId: networkPath, feedUrl: '' };
}

/**
 * Creates a network folder and its note, for a network a user is setting up before they have a show
 * to put in it. Returns the note.
 *
 * Refuses rather than adopts when the folder already has an `index.md` that Downlink didn't write:
 * that file is the user's, and a network's note is not something to overwrite to make room.
 */
export async function createPodcastNetwork(plugin: DownlinkPlugin, name: string): Promise<TFile> {
	const folderPath = resolveNetworkFolder(name, true);
	if (!folderPath) throw new Error('Enter a name for the network.');

	const { vault } = plugin.app;
	const notePath = `${folderPath}/${FOLDER_NOTE_BASENAME}.md`;
	const existing = vault.getAbstractFileByPath(notePath);

	if (existing && !(await networkNote(plugin, folderPath))) {
		throw new Error(`"${folderPath}" already holds a note called ${FOLDER_NOTE_BASENAME}.`);
	}

	await ensureFolder(vault, folderPath);
	const note = await syncPodcastNetworkNote(plugin, folderPath);
	if (!note) throw new Error(`Could not create the network note in "${folderPath}".`);
	return note;
}

/**
 * The network's own note — `<Network>/index.md`, one per podcast network, listing the shows on it.
 *
 * The list is rebuilt from the feed registry rather than appended to, so a show that moves between
 * network folders drops off the old list on the next refresh of anything still in it. A network
 * whose last show left has nothing to trigger that and keeps its final list — a better outcome than
 * Downlink rewriting notes for feeds it isn't touching.
 *
 * Returns undefined for a network folder where the user keeps an `index.md` of their own: that file
 * is theirs, so it's neither adopted nor overwritten.
 *
 * `feed` is the show whose refresh this is, which decides whether a newer Bases block is applied here
 * without review (its own Accept setting). The command that creates a network passes none: a fresh
 * note is current, and there is no feed whose setting could answer.
 */
export async function syncPodcastNetworkNote(
	plugin: DownlinkPlugin,
	networkPath: string,
	feed?: DownlinkFeed,
): Promise<TFile | undefined> {
	if (!networkPath) return undefined;

	const { vault } = plugin.app;
	const notePath = `${networkPath}/${FOLDER_NOTE_BASENAME}.md`;

	const tracked = await networkNote(plugin, networkPath);

	let file: TFile;
	if (tracked) {
		file = tracked;
	} else {
		// A record left at this path by a note since deleted goes before the note is made again, or the
		// new note's record sits beside it — the rule DownlinkManifestStore.claimLive applies at the
		// by-feed sites. This one is found by path, so it's one line here.
		const stale = plugin.manifestStore.getByPath(notePath);
		if (stale?.contentType === 'podcast-network') await plugin.manifestStore.unregister(stale.downlinkId);

		if (vault.getAbstractFileByPath(notePath)) return undefined;

		file = await vault.create(notePath, '');
		await assignDownlinkId(plugin.app, plugin.manifestStore, file, {
			contentType: 'podcast-network',
			...networkSource(networkPath),
		});
	}

	// The Base listing the shows on this network as cards — see folder-note-base.ts. Found by path,
	// as the note itself is: a network entry has no feedUrl. Also reached from createPodcastNetwork,
	// so a network made before its first show already has its block.
	const entry = plugin.manifestStore.getByPath(file.path);
	if (entry) await syncBaseSection(plugin, file, entry, 'podcast-network', { feed });

	// Every podcast whose folder sits in this network folder. The registry's order is arbitrary, so
	// alphabetical by title.
	const shows = Object.values(plugin.feedRegistry.toJSON())
		.filter((feed) => feed.type === 'podcast' && feedNetworkPath(feed) === networkPath)
		.sort((a, b) => a.title.localeCompare(b.title));

	const name = networkName(networkPath);
	await plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
		ensureFolderNoteCssClass(fm);
		ensureBaseCssClass(fm);
		// Named for the folder it stands for. The alias is what makes it findable at all — the file is
		// called `index`, and so is every other folder note in the vault.
		fm.title = name;
		ensureAlias(fm, name);
		fm['podcast-count'] = shows.length;
		fm.podcasts = shows
			.map((show) => {
				const note = getFolderNote(plugin, show);
				return note ? aliasedWikilink(plugin, note, file.path, show.title) : undefined;
			})
			.filter((link): link is string => link !== undefined);
	});

	return file;
}

function parentPath(path: string): string {
	const index = path.lastIndexOf('/');
	return index === -1 ? '' : path.slice(0, index);
}

/**
 * Turns whatever the user typed or picked into a usable folder path, or '' for independent.
 *
 * Sanitized per segment so an existing nested network ("Networks/My Network") survives being passed
 * back in, while a name typed with a slash in it ("My Network / Archive") becomes one folder
 * rather than silently nesting a level the user didn't ask for.
 */
export function resolveNetworkFolder(network: string | undefined, typedByUser: boolean): string {
	const trimmed = network?.trim();
	if (!trimmed) return '';

	const segments = typedByUser ? [trimmed] : trimmed.split('/');
	return segments
		.map((segment) => sanitizeFileName(segment))
		.filter((segment) => segment.length > 0)
		.join('/');
}
