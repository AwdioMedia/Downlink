import { App, Modal, Setting } from 'obsidian';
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
		contentEl.createEl('h2', { text: feed.title });

		new Setting(contentEl).setName('Feed URL').setDesc(feed.feedUrl);

		new Setting(contentEl)
			.setName('Prefer standard video over HLS')
			.setDesc('Override the global default for this feed only.')
			.addDropdown((dropdown) =>
				dropdown
					.addOption('inherit', 'Inherit global default')
					.addOption('on', 'On')
					.addOption('off', 'Off')
					.setValue(
						feed.settings.preferStandardVideoOverHls === undefined
							? 'inherit'
							: feed.settings.preferStandardVideoOverHls
								? 'on'
								: 'off',
					)
					.onChange(async (value) => {
						feed.settings.preferStandardVideoOverHls = value === 'inherit' ? undefined : value === 'on';
						await this.plugin.feedRegistry.update(feed);
					}),
			);

		new Setting(contentEl).addButton((button) =>
			button
				.setButtonText('Refresh now')
				.setCta()
				.onClick(() => {
					this.close();
					void refreshFeed(this.plugin, feed.feedId);
				}),
		);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
