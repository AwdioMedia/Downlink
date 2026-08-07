// Badges Downlink-managed items in the file explorer, sitting to the right of the name:
//  - the shared channel-notes folder (e.g. "Downlink/") gets satellite-dish
//  - a feed's episode folder gets its feed type's icon (rss / tv-minimal-play)
//  - a channel-level note file (e.g. "Content Piggies.md") gets its feed type's icon
// Item-level (episode/video) note files are intentionally left unbadged in the explorer —
// see src/ui/channel-note-tab-icon.ts for their tab-only icon.
//
// The file explorer has no public API for per-item decorations, so this follows the same
// approach other community plugins (e.g. Iconize) use: find `.nav-folder-title[data-path]`/
// `.nav-file-title[data-path]` elements in each open file-explorer leaf and inject a badge
// span. A MutationObserver on each leaf's container re-applies badges whenever the explorer
// re-renders (expand/collapse, vault changes, a newly created feed folder, etc.), since
// Obsidian recreates that DOM freely.

import { debounce, setIcon, WorkspaceLeaf } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkContentType, DownlinkFeedType } from '../types';

export const FEED_ICONS: Record<DownlinkFeedType, string> = {
	podcast: 'rss',
	youtube: 'tv-minimal-play',
};

const CHANNEL_NOTE_ICONS: Partial<Record<DownlinkContentType, string>> = {
	'podcast-show': FEED_ICONS.podcast,
	'youtube-channel': FEED_ICONS.youtube,
};

const DOWNLINK_ROOT_ICON = 'satellite-dish';
const BADGE_CLASS = 'downlink-folder-badge';

export function registerFolderBadges(plugin: DownlinkPlugin): void {
	const observedContainers = new WeakSet<HTMLElement>();
	const scheduleApply = debounce(() => applyBadges(plugin), 100, true);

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
}

function getContainerEl(leaf: WorkspaceLeaf): HTMLElement | undefined {
	return (leaf.view as { containerEl?: HTMLElement }).containerEl;
}

function applyBadges(plugin: DownlinkPlugin): void {
	for (const leaf of plugin.app.workspace.getLeavesOfType('file-explorer')) {
		const container = getContainerEl(leaf);
		if (!container) continue;

		container.querySelectorAll<HTMLElement>('.nav-folder-title[data-path]').forEach((titleEl) => {
			applyBadge(titleEl, folderIcon(plugin, titleEl.dataset.path));
		});

		container.querySelectorAll<HTMLElement>('.nav-file-title[data-path]').forEach((titleEl) => {
			applyBadge(titleEl, fileIcon(plugin, titleEl.dataset.path));
		});
	}
}

function folderIcon(plugin: DownlinkPlugin, path: string | undefined): string | undefined {
	if (!path) return undefined;
	if (path === plugin.settings.channelNotesFolder) return DOWNLINK_ROOT_ICON;

	const feed = plugin.feedRegistry.getByFolderPath(path);
	return feed ? FEED_ICONS[feed.type] : undefined;
}

function fileIcon(plugin: DownlinkPlugin, path: string | undefined): string | undefined {
	if (!path) return undefined;
	const entry = plugin.manifestStore.getByPath(path);
	return entry ? CHANNEL_NOTE_ICONS[entry.contentType] : undefined;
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
