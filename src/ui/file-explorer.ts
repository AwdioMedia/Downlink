// Everything Downlink does to the file explorer. Three behaviors, sharing one pass over the
// explorer's DOM:
//
//  - **Badges**, sitting to the right of the name: every folder Downlink owns is badged with what
//    it is, taken from its folder note — a feed's folder gets its feed type's icon (rss /
//    tv-minimal-play), a playlist folder gets list-video — as is a container note that's been moved
//    out of its folder. Item-level (episode/video) notes are intentionally left unbadged here — see
//    src/ui/channel-note-tab-icon.ts for their tab-only icon. The one badge that isn't a content
//    type is the podcast mark on an individual playlist note — see `podcastPlaylistIcon`.
//  - **Hiding the folder note**: a channel or playlist note lives inside the folder it describes as
//    `index.md`, and the folder is what opens it, so listing the file as well would be the same
//    thing twice — and "index" reads as an item alongside the notes it describes.
//  - **Opening the folder note on click**: clicking such a folder's name opens its note rather than
//    merely toggling the folder. The collapse arrow still collapses.
//
// The file explorer has no public API for any of this, so the first two follow the same approach
// other community plugins (e.g. Iconize) use: find `.nav-folder-title[data-path]`/
// `.nav-file-title[data-path]` elements in each open file-explorer leaf and decorate them. A
// MutationObserver on each leaf's container re-applies them whenever the explorer re-renders
// (expand/collapse, vault changes, a newly created feed folder, etc.), since Obsidian recreates
// that DOM freely.

import { debounce, Keymap, setIcon, setTooltip, TFile, WorkspaceLeaf } from 'obsidian';
import DownlinkPlugin from '../main';
import { folderNoteEntry, folderNoteFile, isFolderNote } from '../feeds/folder-note';
import { AddNetworkModal } from './add-network-modal';
import { isLinkClickButton } from './link-clicks';
import { DownlinkContentType, DownlinkFeedType } from '../types';

export const FEED_ICONS: Record<DownlinkFeedType, string> = {
	podcast: 'audio-lines',
	youtube: 'tv-minimal-play',
};

/**
 * What a folder is, drawn from the note that stands for it: a feed's folder shows its feed type, a
 * channel's `Playlists` folder gets `list-video` and its `Shorts` folder a phone. Individual playlist
 * notes are deliberately absent — they're ordinary notes in that folder, and badging each one would
 * repeat what the folder they're in already says. Video notes inside `Shorts` are absent for the same
 * reason, which is also why there is no singular shorts type to leave out. The one thing a playlist
 * note can say that its folder doesn't is whether it's a podcast, and that's a frontmatter read rather
 * than a content type, so it lives in `podcastPlaylistIcon` instead.
 */
const CONTAINER_ICONS: Partial<Record<DownlinkContentType, string>> = {
	'podcast-show': FEED_ICONS.podcast,
	// A network is a publisher of shows rather than a feed of its own, so it gets the node-tree mark
	// instead of the rss one its shows carry.
	'podcast-network': 'network',
	'youtube-channel': FEED_ICONS.youtube,
	'youtube-playlists': 'list-video',
	// A phone held upright is what a short *is* — vertical video — and it reads at badge size where
	// anything trying to say "short" in the abstract would not. Checked against the bundled Lucide set
	// before use, with the usual care: a single-word icon id is an unquoted key in obsidian.asar's
	// minified icon map, so grepping for `"smartphone":[` finds nothing and reads as missing.
	'youtube-shorts': 'smartphone',
};

const BADGE_CLASS = 'downlink-folder-badge';
const HIDDEN_CLASS = 'downlink-folder-note-hidden';
const NAV_BUTTON_CLASS = 'downlink-add-network-button';

export function registerFileExplorerBehaviors(plugin: DownlinkPlugin): void {
	const observedContainers = new WeakSet<HTMLElement>();
	const scheduleApply = debounce(() => applyDecorations(plugin), 100, true);

	const observeOpenFileExplorers = () => {
		for (const leaf of plugin.app.workspace.getLeavesOfType('file-explorer')) {
			const container = getContainerEl(leaf);
			if (!container || observedContainers.has(container)) continue;
			observedContainers.add(container);

			const observer = new MutationObserver(scheduleApply);
			observer.observe(container, { childList: true, subtree: true });
			plugin.register(() => observer.disconnect());
		}
	};

	plugin.app.workspace.onLayoutReady(() => {
		observeOpenFileExplorers();
		scheduleApply();
	});

	plugin.registerEvent(
		plugin.app.workspace.on('layout-change', () => {
			observeOpenFileExplorers();
			scheduleApply();
		}),
	);

	// A feed's folder note appearing, moving, or being deleted changes what's hidden and what's
	// badged, and none of those necessarily redraw the explorer subtree the observer is watching.
	plugin.registerEvent(plugin.events.on('data-changed', () => scheduleApply()));

	// The podcast mark is the one badge read off a note's frontmatter rather than off the manifest, so
	// it's the one that can land with no vault event behind it: `is-podcast` reaches the metadata cache
	// some time after the refresh that wrote it, because the cache catches up asynchronously (the
	// `is-short` lesson). Guarded to tracked playlist notes — `getByPath` is a Map lookup — so an
	// ordinary edit anywhere else in the vault costs that and nothing more.
	plugin.registerEvent(
		plugin.app.metadataCache.on('changed', (file) => {
			if (plugin.manifestStore.getByPath(file.path)?.contentType !== 'youtube-playlist') return;
			scheduleApply();
		}),
	);

	registerFolderNoteClick(plugin);

	// The toolbar button is the one thing here that outlives a re-render, so it's the one thing that
	// has to be taken back out — the rest is drawn onto elements Obsidian owns and rebuilds itself.
	plugin.register(() => {
		document.querySelectorAll(`.${NAV_BUTTON_CLASS}`).forEach((button) => button.remove());
	});
}

/**
 * Turns a click on a feed folder's name into "open this feed's channel note".
 *
 * Capture phase, on the document, so this runs before the explorer's own click handling — which,
 * verified against the installed Obsidian build, is a delegated `click` on
 * `.nav-file-title, .nav-folder-title` plus a direct one on the row itself. Both bail on
 * `defaultPrevented`, so preventDefault is what actually suppresses the collapse; stopPropagation
 * keeps the delegated handler from running at all.
 *
 * Primary and middle clicks on the name only. The collapse arrow keeps its normal meaning — it's the
 * one control whose whole job is expand/collapse, and it carries its own listener, so letting the
 * event through untouched is all it needs. Right clicks (the context menu) and drags are likewise
 * untouched.
 *
 * Registered for `auxclick` as well as `click`, because that's the only event a middle click fires —
 * this folder behaves as a link, so it should open in a new tab on the middle button like one. The
 * same reasoning and mechanism as src/ui/link-clicks.ts, done by hand here because this is a
 * delegated document listener rather than a wired anchor.
 */
function registerFolderNoteClick(plugin: DownlinkPlugin): void {
	const handler = (evt: MouseEvent) => {
		if (!isLinkClickButton(evt)) return;

		const target = evt.target;
			if (!(target instanceof HTMLElement)) return;
		// Renaming a folder happens inline, in a contenteditable title. Swallowing clicks there
		// would stop the user placing a cursor in the name they're editing.
		if (target.isContentEditable) return;
		// `closest`, not a class check: a click lands on the arrow's svg (or one of its paths),
		// never on the `.collapse-icon` div itself.
		if (target.closest('.collapse-icon')) return;

		const titleEl = target.closest<HTMLElement>('.nav-folder-title[data-path]');
		const path = titleEl?.dataset.path;
		if (!path) return;

		// No note (an ordinary folder, or one whose note was deleted or moved out) means there's
		// nothing to open — leave the folder behaving like any other rather than swallowing the click.
		const file = folderNoteFile(plugin, path);
		if (!file) return;

		evt.preventDefault();
		evt.stopPropagation();

		// Mod-click or middle-click opens in a new tab, matching what they do everywhere else in
		// Obsidian — isModEvent already reads the middle button as 'tab'.
		void plugin.app.workspace.getLeaf(Keymap.isModEvent(evt)).openFile(file);
	};

	plugin.registerDomEvent(document, 'click', handler, { capture: true });
	plugin.registerDomEvent(document, 'auxclick', handler, { capture: true });
}

function getContainerEl(leaf: WorkspaceLeaf): HTMLElement | undefined {
	return (leaf.view as { containerEl?: HTMLElement }).containerEl;
}

/**
 * Adds "Add podcast network" to the file explorer's own toolbar, beside Obsidian's new-note and
 * new-folder buttons — where someone organizing their vault is already looking.
 *
 * Built by hand rather than through the explorer's internal `addNavButton`, using the same markup it
 * produces (`clickable-icon nav-action-button` in `.nav-buttons-container`), so this needs nothing
 * from Obsidian beyond a container that has been in the DOM for years. Re-applied by the same pass
 * that draws badges, and guarded on its own class so repeated runs don't stack copies.
 */
function applyNavButton(plugin: DownlinkPlugin, container: HTMLElement): void {
	const buttons = container.querySelector('.nav-buttons-container');
	if (!buttons || buttons.querySelector(`:scope > .${NAV_BUTTON_CLASS}`)) return;

	const button = buttons.createDiv({ cls: `clickable-icon nav-action-button ${NAV_BUTTON_CLASS}` });
	setIcon(button, 'folder-git-2');
	setTooltip(button, 'Add podcast network');
	button.addEventListener('click', () => new AddNetworkModal(plugin.app, plugin).open());
}

function applyDecorations(plugin: DownlinkPlugin): void {
	for (const leaf of plugin.app.workspace.getLeavesOfType('file-explorer')) {
		const container = getContainerEl(leaf);
		if (!container) continue;

		applyNavButton(plugin, container);

		container.querySelectorAll<HTMLElement>('.nav-folder-title[data-path]').forEach((titleEl) => {
			applyBadge(titleEl, folderIcon(plugin, titleEl.dataset.path));
		});

		container.querySelectorAll<HTMLElement>('.nav-file-title[data-path]').forEach((titleEl) => {
			const hidden = titleEl.dataset.path ? isFolderNote(plugin, titleEl.dataset.path) : false;

			// The whole `.nav-file` row, not just its title: hiding the title alone would leave its
			// wrapper behind as a sliver of empty space in the listing.
			titleEl.closest('.nav-file')?.toggleClass(HIDDEN_CLASS, hidden);
			// A hidden row needs no badge; a container note the user moved out of its folder is an
			// ordinary note in the tree and still gets one.
			applyBadge(titleEl, hidden ? undefined : fileIcon(plugin, titleEl.dataset.path));
		});
	}
}

function folderIcon(plugin: DownlinkPlugin, path: string | undefined): string | undefined {
	if (!path) return undefined;

	// The folder's own note says what the folder is — a channel, a show, a playlist.
	const entry = folderNoteEntry(plugin, path);
	if (entry) return CONTAINER_ICONS[entry.contentType];

	// A feed folder whose channel note is missing or has been moved out still reads as that feed.
	const feed = plugin.feedRegistry.getByFolderPath(path);
	return feed ? FEED_ICONS[feed.type] : undefined;
}

function fileIcon(plugin: DownlinkPlugin, path: string | undefined): string | undefined {
	if (!path) return undefined;
	const entry = plugin.manifestStore.getByPath(path);
	if (!entry) return undefined;
	if (entry.contentType === 'youtube-playlist') return podcastPlaylistIcon(plugin, path);
	return CONTAINER_ICONS[entry.contentType];
}

/**
 * A playlist the channel has marked as a podcast in YouTube Studio, and nothing else about it.
 *
 * The one exception to leaving individual playlists unbadged, and it survives that rule rather than
 * breaking it: the folder already says these are playlists, so a badge repeating that would be the
 * same thing twice — but nothing in the explorer says which of them the creator publishes as a
 * podcast, which is exactly what someone opening a channel's `Playlists` folder is scanning for. It
 * takes `FEED_ICONS.podcast` rather than a mark of its own, because it is the same fact a podcast
 * feed's own folder carries, one medium over; reading it from there is what keeps the two from
 * drifting apart.
 *
 * `=== true` specifically, the rule the key is written under: undefined means YouTube didn't say,
 * which is not a yes.
 *
 * The metadata cache only — this is a synchronous DOM pass, so there is no fallback read to make (the
 * `noteFrontmatter` shape needs an await). A note the cache hasn't indexed yet simply goes unbadged
 * until it has, which is what the `changed` subscription above is for.
 */
function podcastPlaylistIcon(plugin: DownlinkPlugin, path: string): string | undefined {
	const file = plugin.app.vault.getAbstractFileByPath(path);
	if (!(file instanceof TFile)) return undefined;

	const fm = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
	return fm?.['is-podcast'] === true ? FEED_ICONS.podcast : undefined;
}

function applyBadge(titleEl: HTMLElement, icon: string | undefined): void {
	const existingBadge = titleEl.querySelector<HTMLElement>(`:scope > .${BADGE_CLASS}`);

	if (!icon) {
		existingBadge?.remove();
		return;
	}

	if (existingBadge) {
		if (existingBadge.dataset.icon !== icon) {
			existingBadge.empty();
			setIcon(existingBadge, icon);
			existingBadge.dataset.icon = icon;
		}
		return;
	}

	const badge = titleEl.createSpan({ cls: BADGE_CLASS });
	badge.dataset.icon = icon;
	setIcon(badge, icon);
}

/**
 * Asks every open file explorer to re-sort its listing.
 *
 * Needed after a batch of creation times move under it: the explorer sorts once and keeps the
 * resulting order until something asks it to sort again, so notes that just changed position stay
 * where they were — which reads as the repair having silently failed. Obsidian calls this itself
 * from `setSortOrder`, so it's the same path picking a sort order from the menu takes.
 *
 * `sort()` is an undocumented internal, so it's called through a soft check and does nothing at all
 * if a future Obsidian drops or renames it. The cost of that is a listing that catches up on the
 * next restart rather than immediately — not a wrong result.
 */
export function resortFileExplorers(plugin: DownlinkPlugin): void {
	for (const leaf of plugin.app.workspace.getLeavesOfType('file-explorer')) {
		const view = leaf.view as Partial<{ sort: () => void }>;
		if (typeof view.sort !== 'function') continue;
		try {
			view.sort();
		} catch (error) {
			console.error('Downlink: could not re-sort the file explorer', error);
		}
	}
}
