import { App, Modal, Notice, Setting, moment, setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { refreshFeed } from '../feeds/refresh-feed';
import { getNextRefreshDueAt, REFRESH_INTERVAL_OPTIONS } from '../feeds/refresh-scheduler';

const USE_DEFAULT_INTERVAL = 'default';

export class FeedSettingsModal extends Modal {
	constructor(app: App, private readonly plugin: DownlinkPlugin, private readonly feedId: string) {
		super(app);
	}

	onOpen(): void {
		const feed = this.plugin.feedRegistry.get(this.feedId);
		if (!feed) {
			this.close();
			return;
		}

		const { contentEl } = this;
		const header = contentEl.createDiv({ cls: 'downlink-modal-header' });
		header.createEl('h2', { text: feed.title });

		const refreshButton = header.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Refresh now' } });
		setIcon(refreshButton, 'refresh-cw');
		refreshButton.addEventListener('click', () => {
			this.close();
			void refreshFeed(this.plugin, feed.feedId);
		});

		const status = contentEl.createDiv({ cls: 'downlink-modal-status' });
		const nextDueAt = getNextRefreshDueAt(feed, this.plugin.settings.refreshIntervalMinutes);
		status.createSpan({
			text: feed.lastRefreshedAt ? `Refreshed ${moment(feed.lastRefreshedAt).fromNow()}` : 'Never refreshed',
		});
		status.createSpan({
			text: !nextDueAt || nextDueAt.getTime() <= Date.now() ? ' · Next refresh due now' : ` · Next refresh ${moment(nextDueAt).fromNow()}`,
		});
		if (feed.lastRefreshError) {
			status.createSpan({ cls: 'downlink-feed-row-error', text: ` · Error: ${feed.lastRefreshError}` });
		}

		new Setting(contentEl)
			.setName('Feed URL')
			.setDesc(feed.feedUrl)
			.addExtraButton((button) =>
				button
					.setIcon('copy')
					.setTooltip('Copy feed URL')
					.onClick(async () => {
						await navigator.clipboard.writeText(feed.feedUrl);
						new Notice('Downlink: feed URL copied to clipboard.');
					}),
			);

		const defaultOption = REFRESH_INTERVAL_OPTIONS.find(
			(option) => option.value === this.plugin.settings.refreshIntervalMinutes,
		);
		new Setting(contentEl)
			.setName('Refresh interval')
			.setDesc('How often Downlink automatically checks this feed for new items. Overrides the global default.')
			.addDropdown((dropdown) => {
				dropdown.addOption(USE_DEFAULT_INTERVAL, `Use default (${defaultOption?.label.toLowerCase() ?? 'unset'})`);
				for (const option of REFRESH_INTERVAL_OPTIONS) {
					dropdown.addOption(String(option.value), option.label);
				}
				dropdown
					.setValue(feed.refreshIntervalMinutes ? String(feed.refreshIntervalMinutes) : USE_DEFAULT_INTERVAL)
					.onChange(async (value) => {
						feed.refreshIntervalMinutes = value === USE_DEFAULT_INTERVAL ? undefined : Number(value);
						await this.plugin.feedRegistry.update(feed);
					});
			});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
