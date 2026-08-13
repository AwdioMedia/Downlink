import { App, Modal, Notice, Setting } from 'obsidian';
import DownlinkPlugin from '../main';
import { addFeed } from '../feeds/add-feed';
import { createNetworkPickerState, networkChoice, networkChoiceError, renderNetworkPicker } from './network-picker';
import { DownlinkFeedType } from '../types';

const FEED_URL_PLACEHOLDERS: Record<DownlinkFeedType, string> = {
	podcast: 'https://example.com/feed.xml',
	youtube: 'Channel ID',
};

export class AddFeedModal extends Modal {
	private feedUrl = '';
	private type: DownlinkFeedType = 'podcast';
	private urlSetting?: Setting;
	private networkSetting?: Setting;
	private readonly networkState = createNetworkPickerState();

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
						this.renderNetworkSetting();
					}),
			);

		// Its own container so switching feed type can rebuild just this row. Networks are a podcast
		// idea — a YouTube channel is already the top of its own tree.
		this.networkSetting = new Setting(contentEl)
			.setName('Podcast network')
			.setDesc('Groups this show under a network folder, alongside the other shows on it.')
			// Stacks the control under the label instead of squeezing it into the narrow right-hand
			// column, which a dropdown and a text field don't fit in.
			.setClass('downlink-network-setting');
		this.renderNetworkSetting();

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

	/** Shown for podcasts only, and rebuilt whenever the feed type changes. */
	private renderNetworkSetting(): void {
		const setting = this.networkSetting;
		if (!setting) return;

		setting.settingEl.toggleClass('downlink-hidden', this.type !== 'podcast');
		setting.controlEl.empty();
		if (this.type !== 'podcast') return;

		renderNetworkPicker(this.plugin, setting.controlEl, this.networkState);
	}

	private async submit(): Promise<void> {
		const feedUrl = this.feedUrl.trim();
		if (!feedUrl) {
			new Notice('Downlink: enter a feed URL.');
			return;
		}

		const isPodcast = this.type === 'podcast';
		const networkError = isPodcast ? networkChoiceError(this.networkState) : undefined;
		if (networkError) {
			new Notice(`Downlink: ${networkError}`);
			return;
		}
		const choice = isPodcast ? networkChoice(this.networkState) : undefined;

		this.close();
		new Notice('Downlink: adding feed…');
		try {
			await addFeed(this.plugin, feedUrl, this.type, {
				network: choice?.network,
				networkIsNew: choice?.networkIsNew,
			});
		} catch (error) {
			new Notice(`Downlink: failed to add feed — ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
