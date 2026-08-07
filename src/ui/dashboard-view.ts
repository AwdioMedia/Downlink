// Downlink's landing view: subscribed-feed metrics, an "add new feed" form, the feeds list
// (with per-feed refresh/settings/open-note actions), and a recent-activity stream. Everything
// here is read from the in-memory manifest/feed-registry/activity-log (backed by data.json),
// never by scanning note YAML, so it stays cheap regardless of vault size.

import { ItemView, Notice, TFile, WorkspaceLeaf, debounce, moment, setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { addFeed } from '../feeds/add-feed';
import { refreshFeed } from '../feeds/refresh-feed';
import { FeedSettingsModal } from './feed-settings-modal';
import { FEED_ICONS } from './folder-badges';
import { DownlinkFeed, DownlinkFeedType } from '../types';
import logoDataUrl from '../../media/logo.png';

export const DOWNLINK_DASHBOARD_VIEW_TYPE = 'downlink-dashboard';

const TRACKED_ITEM_TYPES = new Set(['podcast-episode', 'youtube-video']);

const FEED_URL_PLACEHOLDERS: Record<DownlinkFeedType, string> = {
	podcast: 'https://example.com/feed.xml',
	youtube: 'Channel ID',
};

export class DownlinkDashboardView extends ItemView {
	private newFeedUrl = '';
	private newFeedType: DownlinkFeedType = 'podcast';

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

	private renderMetrics(container: HTMLElement): void {
		const feeds = Object.values(this.plugin.feedRegistry.toJSON());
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
		});

		const submitButton = form.createEl('button', { text: 'Add feed', cls: 'mod-cta' });
		submitButton.addEventListener('click', () => void this.submitAddFeed());
	}

	private async submitAddFeed(): Promise<void> {
		const feedUrl = this.newFeedUrl.trim();
		if (!feedUrl) {
			new Notice('Downlink: enter a feed URL.');
			return;
		}

		new Notice('Downlink: adding feed…');
		try {
			await addFeed(this.plugin, feedUrl, this.newFeedType);
			this.newFeedUrl = '';
		} catch (error) {
			new Notice(`Downlink: failed to add feed — ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private renderFeedsList(container: HTMLElement): void {
		const section = container.createDiv({ cls: 'downlink-dashboard-section' });
		section.createEl('h3', { text: 'Feeds' });

		const feeds = Object.values(this.plugin.feedRegistry.toJSON());
		if (feeds.length === 0) {
			section.createDiv({ cls: 'downlink-empty-state', text: 'No feeds yet — add one above.' });
			return;
		}

		const list = section.createDiv({ cls: 'downlink-feed-list' });
		for (const feed of feeds) {
			this.renderFeedRow(list, feed);
		}
	}

	private renderFeedRow(list: HTMLElement, feed: DownlinkFeed): void {
		const row = list.createDiv({ cls: 'downlink-feed-row' });

		const icon = row.createSpan({ cls: 'downlink-feed-row-icon' });
		setIcon(icon, FEED_ICONS[feed.type]);

		const info = row.createDiv({ cls: 'downlink-feed-row-info' });
		info.createDiv({ cls: 'downlink-feed-row-title', text: feed.title });

		const itemCount = this.plugin.manifestStore
			.getByFeedUrl(feed.feedUrl)
			.filter((entry) => TRACKED_ITEM_TYPES.has(entry.contentType)).length;

		const meta = info.createDiv({ cls: 'downlink-feed-row-meta' });
		meta.createSpan({ text: `${itemCount} item${itemCount === 1 ? '' : 's'}` });
		meta.createSpan({
			text: feed.lastRefreshedAt ? ` · Refreshed ${moment(feed.lastRefreshedAt).fromNow()}` : ' · Never refreshed',
		});
		if (feed.lastRefreshError) {
			meta.createSpan({ cls: 'downlink-feed-row-error', text: ` · Error: ${feed.lastRefreshError}` });
		}

		const actions = row.createDiv({ cls: 'downlink-feed-row-actions' });
		this.renderIconButton(actions, 'refresh-cw', 'Refresh feed', () => void refreshFeed(this.plugin, feed.feedId));
		this.renderIconButton(actions, 'settings', 'Feed settings', () =>
			new FeedSettingsModal(this.app, this.plugin, feed.feedId).open(),
		);
		this.renderIconButton(actions, 'file-text', 'Open channel note', () => void this.openChannelNote(feed));
	}

	private renderIconButton(container: HTMLElement, icon: string, label: string, onClick: () => void): void {
		const button = container.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': label } });
		setIcon(button, icon);
		button.addEventListener('click', onClick);
	}

	private async openChannelNote(feed: DownlinkFeed): Promise<void> {
		const entry = this.plugin.manifestStore.get(feed.channelNoteDownlinkId);
		const file = entry ? this.app.vault.getAbstractFileByPath(entry.path) : undefined;
		if (!(file instanceof TFile)) {
			new Notice('Downlink: channel note not found.');
			return;
		}
		await this.app.workspace.getLeaf('tab').openFile(file);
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
