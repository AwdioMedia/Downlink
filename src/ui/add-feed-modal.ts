import { App, Modal, Notice, Setting } from 'obsidian';
import DownlinkPlugin from '../main';
import { addFeed } from '../feeds/add-feed';
import { DownlinkFeedType } from '../types';

const FEED_URL_PLACEHOLDERS: Record<DownlinkFeedType, string> = {
	podcast: 'https://example.com/feed.xml',
	youtube: 'Channel ID',
};

export class AddFeedModal extends Modal {
	private feedUrl = '';
	private type: DownlinkFeedType = 'podcast';
	private urlSetting?: Setting;

	constructor(app: App, private readonly plugin: DownlinkPlugin) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: 'Add new feed' });

		this.urlSetting = new Setting(contentEl)
			.setName('Feed URL')
			.addText((text) =>
				text.setPlaceholder(FEED_URL_PLACEHOLDERS[this.type]).onChange((value) => {
					this.feedUrl = value;
				}),
			);

		new Setting(contentEl)
			.setName('Feed type')
			.addDropdown((dropdown) =>
				dropdown
					.addOption('podcast', 'Podcast (RSS)')
					.addOption('youtube', 'YouTube')
					.setValue(this.type)
					.onChange((value) => {
						this.type = value as DownlinkFeedType;
						this.urlSetting?.controlEl.querySelector('input')?.setAttribute('placeholder', FEED_URL_PLACEHOLDERS[this.type]);
					}),
			);

		new Setting(contentEl).addButton((button) =>
			button
				.setButtonText('Add feed')
				.setCta()
				.onClick(() => void this.submit()),
		);
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private async submit(): Promise<void> {
		const feedUrl = this.feedUrl.trim();
		if (!feedUrl) {
			new Notice('Downlink: enter a feed URL.');
			return;
		}

		this.close();
		new Notice('Downlink: adding feed…');
		try {
			await addFeed(this.plugin, feedUrl, this.type);
		} catch (error) {
			new Notice(`Downlink: failed to add feed — ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
