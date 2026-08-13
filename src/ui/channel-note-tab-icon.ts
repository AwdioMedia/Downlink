// Gives every Downlink-tracked note (channel-level and item-level) a feed-type tab icon —
// rss for podcast notes, tv-minimal-play for YouTube notes — regardless of what the file
// explorer shows for it (channel notes are badged there too, see file-explorer.ts; item-level
// notes are deliberately left unbadged in the explorer, tab-only). The tab's *title* is handled
// separately, in src/ui/folder-note-title.ts — a folder note is named `index.md`, so its label
// comes from getDisplayText() rather than its filename.
//
// Getting the icon *content* right wasn't the hard part — Obsidian ships a global rule that
// hides the icon element outright for every plain note tab:
//   .mod-root .workspace-tab-header[data-type="markdown"] .workspace-tab-header-inner-icon
//   { display: none; }
// so no amount of writing into that element matters until something overrides that rule for
// this specific tab. We mark the tab header with a `downlink-note-tab` class (see styles.css
// for the matching `display: flex !important` override) and set the icon, both from a wrap
// around WorkspaceLeaf.prototype.updateHeader — Obsidian re-derives and redraws the tab icon
// from `leaf.view.getIcon()` on every header refresh (title/focus/reorder changes), so
// patching anything *before* that redraw loses the race; running after it, by wrapping the
// function that performs it, doesn't.
//
// `updateHeader`/`tabHeaderEl`/`tabHeaderInnerIconEl` are undocumented internals (confirmed
// against the installed Obsidian build) — if a future version restructures them, this
// silently no-ops rather than throwing, and Downlink notes just keep the default file icon.

import { MarkdownView, WorkspaceLeaf, setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkContentType } from '../types';
import { FEED_ICONS } from './file-explorer';

const CONTENT_TYPE_ICONS: Record<DownlinkContentType, string> = {
	'podcast-show': FEED_ICONS.podcast,
	'podcast-episode': FEED_ICONS.podcast,
	// A publisher of shows, not a feed — matching the explorer badge in src/ui/file-explorer.ts.
	'podcast-network': 'network',
	'youtube-channel': FEED_ICONS.youtube,
	'youtube-video': FEED_ICONS.youtube,
	// Distinct from the plain YouTube mark: these are collections, not videos, and the tab strip is
	// where that difference is least obvious from the title alone. Both a single playlist and the
	// channel's playlists hub carry it — the tab title tells them apart.
	'youtube-playlist': 'list-video',
	'youtube-playlists': 'list-video',
};

const NOTE_TAB_CLASS = 'downlink-note-tab';

type LeafInternals = WorkspaceLeaf & {
	updateHeader?: () => void;
	tabHeaderEl?: HTMLElement;
	tabHeaderInnerIconEl?: HTMLElement;
};

export function registerChannelNoteTabIcons(plugin: DownlinkPlugin): void {
	const proto = WorkspaceLeaf.prototype as LeafInternals;
	const originalUpdateHeader = proto.updateHeader;
	if (!originalUpdateHeader) return;

	proto.updateHeader = function (this: LeafInternals) {
		originalUpdateHeader.call(this);

		const file = this.view instanceof MarkdownView ? this.view.file : undefined;
		const entry = file ? plugin.manifestStore.getByPath(file.path) : undefined;
		const icon = entry ? CONTENT_TYPE_ICONS[entry.contentType] : undefined;

		this.tabHeaderEl?.toggleClass(NOTE_TAB_CLASS, icon !== undefined);
		if (!icon || !this.tabHeaderInnerIconEl) return;

		this.tabHeaderInnerIconEl.empty();
		setIcon(this.tabHeaderInnerIconEl, icon);
	};

	plugin.register(() => {
		proto.updateHeader = originalUpdateHeader;
	});

	// Refresh any tabs already open at load time; new/changed tabs get it via updateHeader itself.
	plugin.app.workspace.onLayoutReady(() => {
		plugin.app.workspace.iterateAllLeaves((leaf) => (leaf as LeafInternals).updateHeader?.());
	});
}
