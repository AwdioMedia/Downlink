import { App, Modal, Notice, Setting, setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { refreshFeed } from '../feeds/refresh-feed';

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
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
