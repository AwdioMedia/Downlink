// Downlink's landing view: subscribed-feed metrics, an "add new feed" form, the feeds list
// (with per-feed refresh/settings/open-note actions), and a recent-activity stream. Everything
// here is read from the in-memory manifest/feed-registry/activity-log (backed by data.json),
// never by scanning note YAML, so it stays cheap regardless of vault size.

import { App, ItemView, Notice, TFile, WorkspaceLeaf, debounce, moment, setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { addFeed } from '../feeds/add-feed';
import { refreshFeed } from '../feeds/refresh-feed';
import { applyDescriptionUpdates, pendingDescriptionUpdates } from '../feeds/description-sync';
import { getNextRefreshDueAt } from '../feeds/refresh-scheduler';
import { FeedSettingsModal } from './feed-settings-modal';
import { onInternalLinkContextMenu, onLinkClick } from './link-clicks';
import { createNetworkPickerState, networkChoice, networkChoiceError, renderNetworkPicker } from './network-picker';
import { FEED_ICONS } from './file-explorer';
import { DownlinkFeed, DownlinkFeedType } from '../types';
import logoDataUrl from '../../media/logo.png';

export const DOWNLINK_DASHBOARD_VIEW_TYPE = 'downlink-dashboard';

const TRACKED_ITEM_TYPES = new Set(['podcast-episode', 'youtube-video']);

const FEED_URL_PLACEHOLDERS: Record<DownlinkFeedType, string> = {
	podcast: 'https://example.com/feed.xml',
	youtube: 'Channel ID',
};

// `app.setting` (the Settings window controller) is an undocumented internal — not in
// obsidian.d.ts — so it's typed loosely here and every call is optional-chained. If a future
// Obsidian version renames/removes it, this silently no-ops rather than throwing; see
// CLAUDE.md's "Obsidian internals gotchas" for the same pattern used by the tab-icon code.
type AppWithSettings = App & {
	setting?: {
		open?: () => void;
		openTabById?: (id: string) => void;
	};
};

export class DownlinkDashboardView extends ItemView {
	private newFeedUrl = '';
	private newFeedType: DownlinkFeedType = 'podcast';
	/** Survives the re-render a background refresh causes, like newFeedUrl above. */
	private readonly networkState = createNetworkPickerState();
	private isSyncingAll = false;

	constructor(leaf: WorkspaceLeaf, private readonly plugin: DownlinkPlugin) {
		super(leaf);
	}

	getViewType(): string {
		return DOWNLINK_DASHBOARD_VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Downlink Dashboard';
	}

	getIcon(): string {
		return 'satellite-dish';
	}

	async onOpen(): Promise<void> {
		this.contentEl.addClass('downlink-dashboard-view');
		this.render();

		const scheduleRender = debounce(() => this.render(), 150, true);
		this.registerEvent(this.plugin.events.on('data-changed', scheduleRender));
	}

	async onClose(): Promise<void> {}

	private render(): void {
		const container = this.contentEl;
		container.empty();

		const header = container.createDiv({ cls: 'downlink-dashboard-header' });
		header.createEl('img', { cls: 'downlink-dashboard-logo', attr: { src: logoDataUrl, alt: 'Downlink dashboard' } });

		this.renderMetrics(container);
		this.renderAddFeedForm(container);
		this.renderFeedsList(container);
		this.renderActivityStream(container);
	}

	/**
	 * Feeds deduped by feedUrl, first-registered wins. addFeed() now rejects new duplicate
	 * subscriptions at the source, but this guards the dashboard's display against any that
	 * were already created before that fix (or any future data drift) — it doesn't remove the
	 * underlying duplicate registry entries/notes/folders, only what gets rendered here.
	 */
	private getUniqueFeeds(): DownlinkFeed[] {
		const seen = new Set<string>();
		const unique: DownlinkFeed[] = [];
		for (const feed of Object.values(this.plugin.feedRegistry.toJSON())) {
			if (seen.has(feed.feedUrl)) continue;
			seen.add(feed.feedUrl);
			unique.push(feed);
		}
		return unique;
	}

	private renderMetrics(container: HTMLElement): void {
		const feeds = this.getUniqueFeeds();
		const trackedItemCount = Object.values(this.plugin.manifestStore.toJSON()).filter((entry) =>
			TRACKED_ITEM_TYPES.has(entry.contentType),
		).length;
		const errorFeedCount = feeds.filter((feed) => feed.lastRefreshError).length;
		const refreshTimestamps = feeds
			.map((feed) => feed.lastRefreshedAt)
			.filter((value): value is string => value !== undefined)
			.sort();
		const lastRefreshed = refreshTimestamps[refreshTimestamps.length - 1];

		const row = container.createDiv({ cls: 'downlink-dashboard-metrics' });
		this.renderStatTile(row, 'Feeds', String(feeds.length));
		this.renderStatTile(row, 'Tracked items', String(trackedItemCount));
		this.renderStatTile(row, 'Feeds with errors', String(errorFeedCount));
		this.renderStatTile(row, 'Last refreshed', lastRefreshed ? moment(lastRefreshed).fromNow() : '—');
	}

	private renderStatTile(container: HTMLElement, label: string, value: string): void {
		const tile = container.createDiv({ cls: 'downlink-stat-tile' });
		tile.createDiv({ cls: 'downlink-stat-value', text: value });
		tile.createDiv({ cls: 'downlink-stat-label', text: label });
	}

	private renderAddFeedForm(container: HTMLElement): void {
		const section = container.createDiv({ cls: 'downlink-dashboard-section' });
		section.createEl('h3', { text: 'Add new feed' });

		const form = section.createDiv({ cls: 'downlink-add-feed-form' });

		const urlInput = form.createEl('input', { attr: { type: 'text' } });
		urlInput.value = this.newFeedUrl;
		urlInput.placeholder = FEED_URL_PLACEHOLDERS[this.newFeedType];
		urlInput.addEventListener('input', () => {
			this.newFeedUrl = urlInput.value;
		});

		const typeSelect = form.createEl('select');
		typeSelect.createEl('option', { text: 'Podcast (RSS)', attr: { value: 'podcast' } });
		typeSelect.createEl('option', { text: 'YouTube', attr: { value: 'youtube' } });
		typeSelect.value = this.newFeedType;
		typeSelect.addEventListener('change', () => {
			this.newFeedType = typeSelect.value as DownlinkFeedType;
			urlInput.placeholder = FEED_URL_PLACEHOLDERS[this.newFeedType];
			renderNetwork();
		});

		const submitButton = form.createEl('button', { text: 'Add feed', cls: 'mod-cta' });
		submitButton.addEventListener('click', () => void this.submitAddFeed());

		// Below the row rather than in it: the picker grows as it's used, and a control that changes
		// height would otherwise reflow the URL field and the button around it. Networks are a podcast
		// idea, so this is empty for YouTube.
		const networkRow = section.createDiv();
		const renderNetwork = () => {
			networkRow.empty();
			if (this.newFeedType !== 'podcast') return;
			renderNetworkPicker(this.plugin, networkRow, this.networkState, { compact: true });
		};
		renderNetwork();
	}

	private async submitAddFeed(): Promise<void> {
		const feedUrl = this.newFeedUrl.trim();
		if (!feedUrl) {
			new Notice('Downlink: enter a feed URL.');
			return;
		}

		// A network is a podcast idea; a YouTube channel is already the top of its own tree.
		const isPodcast = this.newFeedType === 'podcast';
		const networkError = isPodcast ? networkChoiceError(this.networkState) : undefined;
		if (networkError) {
			new Notice(`Downlink: ${networkError}`);
			return;
		}
		const choice = isPodcast ? networkChoice(this.networkState) : undefined;

		new Notice('Downlink: adding feed…');
		try {
			await addFeed(this.plugin, feedUrl, this.newFeedType, {
				network: choice?.network,
				networkIsNew: choice?.networkIsNew,
			});
			this.newFeedUrl = '';
		} catch (error) {
			new Notice(`Downlink: failed to add feed — ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private renderFeedsList(container: HTMLElement): void {
		const section = container.createDiv({ cls: 'downlink-dashboard-section' });
		const header = section.createDiv({ cls: 'downlink-section-header' });
		header.createEl('h3', { text: 'Feeds' });

		const feeds = this.getUniqueFeeds();
		if (feeds.length > 0) {
			const syncButton = this.renderIconButton(header, 'refresh-cw', 'Refresh all feeds', () =>
				void this.syncAllFeeds(feeds),
			);
			if (this.isSyncingAll) {
				syncButton.disabled = true;
				syncButton.addClass('downlink-syncing');
			}
		}
		this.renderIconButton(header, 'settings', 'Downlink settings', () => this.openPluginSettings());

		if (feeds.length === 0) {
			section.createDiv({ cls: 'downlink-empty-state', text: 'No feeds yet — add one above.' });
			return;
		}

		const list = section.createDiv({ cls: 'downlink-feed-list' });
		for (const feed of feeds) {
			this.renderFeedRow(list, feed);
		}
	}

	/** Sequential, not parallel — spreads load on the source servers and keeps the activity log
	 *  readable, at the cost of taking longer for large feed lists. isSyncingAll (a class field,
	 *  not local state) survives the re-renders each refreshFeed() triggers via 'data-changed',
	 *  so the button stays disabled for the whole pass instead of re-enabling after feed 1. */
	private async syncAllFeeds(feeds: DownlinkFeed[]): Promise<void> {
		if (this.isSyncingAll) return;
		this.isSyncingAll = true;
		this.render();
		try {
			for (const feed of feeds) {
				await refreshFeed(this.plugin, feed.feedId);
			}
		} finally {
			this.isSyncingAll = false;
			this.render();
		}
	}

	private openPluginSettings(): void {
		const appWithSettings = this.app as AppWithSettings;
		appWithSettings.setting?.open?.();
		appWithSettings.setting?.openTabById?.(this.plugin.manifest.id);
	}

	private renderFeedRow(list: HTMLElement, feed: DownlinkFeed): void {
		const row = list.createDiv({ cls: 'downlink-feed-row' });

		const icon = row.createSpan({ cls: 'downlink-feed-row-icon' });
		setIcon(icon, FEED_ICONS[feed.type]);

		const info = row.createDiv({ cls: 'downlink-feed-row-info' });
		this.renderChannelNoteLink(info, feed);

		const itemCount = this.plugin.manifestStore
			.getByFeedUrl(feed.feedUrl)
			.filter((entry) => TRACKED_ITEM_TYPES.has(entry.contentType)).length;

		const meta = info.createDiv({ cls: 'downlink-feed-row-meta' });
		meta.createSpan({ text: `${itemCount} item${itemCount === 1 ? '' : 's'}` });
		meta.createSpan({
			text: feed.lastRefreshedAt ? ` · Refreshed ${moment(feed.lastRefreshedAt).fromNow()}` : ' · Never refreshed',
		});

		const nextDueAt = getNextRefreshDueAt(feed, this.plugin.settings.refreshIntervalMinutes);
		meta.createSpan({
			text: !nextDueAt || nextDueAt.getTime() <= Date.now() ? ' · Next refresh due now' : ` · Next refresh ${moment(nextDueAt).fromNow()}`,
		});

		if (feed.lastRefreshError) {
			meta.createSpan({ cls: 'downlink-feed-row-error', text: ` · Error: ${feed.lastRefreshError}` });
		}

		const actions = row.createDiv({ cls: 'downlink-feed-row-actions' });
		this.renderDescriptionUpdateButton(actions, feed);
		this.renderIconButton(actions, 'refresh-cw', 'Refresh feed', () => void refreshFeed(this.plugin, feed.feedId));
		this.renderIconButton(actions, 'settings', 'Feed settings', () =>
			new FeedSettingsModal(this.app, this.plugin, feed.feedId).open(),
		);
	}

	/**
	 * Offers to pull in descriptions the source has rewritten since these notes were created.
	 *
	 * Rendered only when there's something pending, so it reads as a notification rather than a
	 * permanent control — a refresh detects the drift, and this is what makes that detection
	 * actionable. Rewriting the body is a deliberate click and never a side effect of refreshing:
	 * that section of a note is the user's to keep or replace (see CLAUDE.md's Note Content Safety),
	 * and this is where they say which.
	 */
	private renderDescriptionUpdateButton(container: HTMLElement, feed: DownlinkFeed): void {
		const pending = pendingDescriptionUpdates(this.plugin, feed).length;
		if (pending === 0) return;

		// Each medium's own word for the same section, matching the H1 it will rewrite.
		const noun = feed.type === 'podcast' ? 'show notes' : 'description';
		const label = `Update ${pending === 1 ? noun : `${noun}s`} (${pending})`;

		const button = container.createEl('button', {
			cls: 'downlink-feed-row-update',
			text: label,
			attr: { 'aria-label': `${label} — replaces the ${noun} section from the source` },
		});

		button.addEventListener('click', () => {
			button.disabled = true;
			void applyDescriptionUpdates(this.plugin, feed.feedId).then((updated) => {
				new Notice(
					updated > 0
						? `Downlink: updated ${updated} ${updated === 1 ? noun : `${noun}s`}.`
						: `Downlink: nothing to update — those items may have aged out of the feed.`,
				);
				this.render();
			});
		});
	}

	private renderIconButton(container: HTMLElement, icon: string, label: string, onClick: () => void): HTMLButtonElement {
		const button = container.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': label } });
		setIcon(button, icon);
		button.addEventListener('click', onClick);
		return button;
	}

	private renderChannelNoteLink(info: HTMLElement, feed: DownlinkFeed): void {
		const entry = this.plugin.manifestStore.get(feed.channelNoteDownlinkId);
		const file = entry ? this.app.vault.getAbstractFileByPath(entry.path) : undefined;
		if (!(file instanceof TFile)) {
			info.createDiv({ cls: 'downlink-feed-row-title', text: feed.title });
			return;
		}

		const link = info.createEl('a', {
			cls: 'internal-link downlink-feed-row-title',
			text: feed.title,
			href: file.path,
		});
		// `|| 'tab'` keeps a plain click opening a new tab, which is deliberate here and not the
		// convention elsewhere: the dashboard is a full-tab view, so following a link in place would
		// close the very list the user is working through. The modifiers still get their own panes, and
		// a middle click now lands here at all — before, it fired `auxclick` and nothing was listening.
		onLinkClick(link, (paneType) => {
			void this.app.workspace.getLeaf(paneType || 'tab').openFile(file);
		});
		// Right-click gets core's own link menu — see the right-click bullets in CLAUDE.md's "Links
		// Downlink draws itself". The empty source path is how core's own search results call it: the
		// linktext here is a full vault path, so there's no note for it to be relative to.
		//
		// This is the one place the menu doesn't inherit the `|| 'tab'` default above: its "Open link"
		// item is core's and follows in place. That's the right trade — the menu's value is being the
		// same menu everywhere, "Open in new tab" sits directly below it, and a dashboard replaced by
		// the note is one Ctrl+click away from being back.
		onInternalLinkContextMenu(link, this.app, { target: file.path, sourcePath: '' });

		link.addEventListener('mouseover', (evt) => {
			this.app.workspace.trigger('hover-link', {
				event: evt,
				source: 'downlink-dashboard',
				hoverParent: this,
				targetEl: link,
				linktext: file.path,
			});
		});
	}

	private renderActivityStream(container: HTMLElement): void {
		const section = container.createDiv({ cls: 'downlink-dashboard-section' });
		section.createEl('h3', { text: 'Activity' });

		const events = this.plugin.activityLog.list();
		if (events.length === 0) {
			section.createDiv({ cls: 'downlink-empty-state', text: 'No activity yet.' });
			return;
		}

		const list = section.createDiv({ cls: 'downlink-activity-list' });
		for (const event of events) {
			const row = list.createDiv({ cls: 'downlink-activity-row' });
			row.createSpan({ cls: 'downlink-activity-time', text: moment(event.timestamp).fromNow() });
			row.createSpan({ cls: 'downlink-activity-message', text: `${event.feedTitle}: ${event.message}` });
		}
	}
}
