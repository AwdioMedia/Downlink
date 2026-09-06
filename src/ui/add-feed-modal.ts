import { App, ButtonComponent, Modal, Notice, Setting } from 'obsidian';
import DownlinkPlugin from '../main';
import { addFeed } from '../feeds/add-feed';
import { createNetworkPickerState, networkChoice, networkChoiceError, renderNetworkPicker } from './network-picker';
import { createSubfolderPickerState, renderSubfolderPicker, subfolderChoice } from './subfolder-picker';
import { promptSeasonlessStructure } from './seasonless-feed-modal';
import {
	createPodcastSearchState,
	podcastSearchError,
	podcastSearchFeedUrl,
	renderPodcastSearch,
	suspendPodcastSearch,
} from './podcast-search';
import { DownlinkFeedType } from '../types';

const FEED_URL_PLACEHOLDERS: Record<DownlinkFeedType, string> = {
	podcast: 'https://example.com/feed.xml',
	youtube: 'Channel ID',
};

export class AddFeedModal extends Modal {
	private feedUrl = '';
	private type: DownlinkFeedType = 'podcast';
	private sourceSetting?: Setting;
	private sourceResultsEl?: HTMLElement;
	private networkSetting?: Setting;
	private subfolderSetting?: Setting;
	private submitButton?: ButtonComponent;
	private readonly networkState = createNetworkPickerState();
	private readonly searchState = createPodcastSearchState();
	private readonly subfolderState = createSubfolderPickerState();

	constructor(app: App, private readonly plugin: DownlinkPlugin) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: 'Add new feed' });

		// Its own container, rebuilt when the feed type changes: a podcast is found by searching for
		// it, while a YouTube channel is identified by an ID or URL the user already has in hand.
		this.sourceSetting = new Setting(contentEl).setClass('downlink-source-setting');
		// Outside the Setting's control column so results get the dialog's full width — a row of
		// cover art and two lines of text doesn't fit in the narrow right-hand column.
		this.sourceResultsEl = contentEl.createDiv();
		this.renderSourceSetting();
		// A dialog opens on the question it's asking. Only here, not in renderSourceSetting: that
		// runs again on every feed-type change, where pulling focus off the dropdown the user just
		// used would be taking the cursor somewhere they didn't put it.
		this.sourceSetting.controlEl.querySelector('input')?.focus();

		new Setting(contentEl)
			.setName('Feed type')
			.addDropdown((dropdown) =>
				dropdown
					.addOption('podcast', 'Podcast (RSS)')
					.addOption('youtube', 'YouTube')
					.setValue(this.type)
					.onChange((value) => {
						this.type = value as DownlinkFeedType;
						this.renderSourceSetting();
						this.renderNetworkSetting();
						this.renderSubfolderSetting();
					}),
			);

		// Its own container so switching feed type can rebuild just this row. Networks are a podcast
		// idea — a YouTube channel is already the top of its own tree.
		this.networkSetting = new Setting(contentEl)
			.setName('Podcast network')
			.setDesc("File this feed under a podcast network's folder.")
			// Stacks the control under the label instead of squeezing it into the narrow right-hand
			// column, which a dropdown and a text field don't fit in.
			.setClass('downlink-network-setting');
		this.renderNetworkSetting();

		// Podcasts only, for the reason above it: a channel's videos have no structure to file them by
		// yet. Stacked the same way, so the two questions about where this feed's notes land read as a
		// pair.
		this.subfolderSetting = new Setting(contentEl)
			.setName('Subfolder structure')
			.setDesc('How this show’s episode notes are filed inside its own folder.')
			.setClass('downlink-subfolder-setting');
		this.renderSubfolderSetting();

		new Setting(contentEl).addButton((button) => {
			this.submitButton = button
				.setButtonText('Add feed')
				.setCta()
				.onClick(() => void this.submit());
			// The source row is built before this button exists, so its first sync happens here.
			this.syncSubmitState();
		});
	}

	onClose(): void {
		// A debounce still pending when the dialog goes would search on behalf of a form that no
		// longer exists, and repaint elements that have just been emptied.
		suspendPodcastSearch(this.searchState);
		this.contentEl.empty();
	}

	/**
	 * The "what am I adding?" row: an Apple Podcasts search for podcasts, a plain URL/ID field
	 * otherwise — for YouTube, and for a user who has turned searching off.
	 */
	private renderSourceSetting(): void {
		const setting = this.sourceSetting;
		const resultsEl = this.sourceResultsEl;
		if (!setting || !resultsEl) return;

		setting.controlEl.empty();
		resultsEl.empty();

		if (this.isSearching()) {
			// No description: the field's own placeholder already says both of the things one would.
			setting.setName('Podcast').setDesc('');
			renderPodcastSearch(this.plugin, { inputEl: setting.controlEl, resultsEl }, this.searchState, {
				onChange: () => this.syncSubmitState(),
			});
			this.syncSubmitState();
			return;
		}

		// Anything the search had scheduled belongs to a field that's no longer on screen.
		suspendPodcastSearch(this.searchState);
		setting.setName('Feed URL').setDesc('');
		// A raw input rather than Setting.addText: this row is rebuilt every time the feed type
		// changes, and addText would stack a component per rebuild behind the emptied control.
		const input = setting.controlEl.createEl('input', {
			attr: { type: 'text', placeholder: FEED_URL_PLACEHOLDERS[this.type] },
		});
		input.value = this.feedUrl;
		input.addEventListener('input', () => {
			this.feedUrl = input.value;
		});
		this.syncSubmitState();
	}

	/**
	 * Grays the Add button, while searching, until a row has been picked (or a URL pasted) — the
	 * dashboard's form does the same off the same hook, so the two surfaces can't drift.
	 *
	 * The URL field is deliberately left alone: an empty box is visibly empty, where "nothing
	 * selected" among a list of covers is not.
	 */
	private syncSubmitState(): void {
		this.submitButton?.setDisabled(this.isSearching() && !podcastSearchFeedUrl(this.searchState));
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

	/** Shown for podcasts only, and rebuilt whenever the feed type changes — as above. */
	private renderSubfolderSetting(): void {
		const setting = this.subfolderSetting;
		if (!setting) return;

		setting.settingEl.toggleClass('downlink-hidden', this.type !== 'podcast');
		setting.controlEl.empty();
		if (this.type !== 'podcast') return;

		renderSubfolderPicker(this.plugin, setting.controlEl, this.subfolderState, { showLabel: false });
	}

	private isSearching(): boolean {
		return this.type === 'podcast' && this.plugin.settings.searchApplePodcasts;
	}

	private async submit(): Promise<void> {
		const searching = this.isSearching();
		if (searching) {
			const searchError = podcastSearchError(this.searchState);
			if (searchError) {
				new Notice(`Downlink: ${searchError}`);
				return;
			}
		}

		const feedUrl = searching ? podcastSearchFeedUrl(this.searchState) : this.feedUrl.trim();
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
				subfolderStructure: isPodcast ? subfolderChoice(this.subfolderState) : undefined,
				// This modal has already closed by now, which is fine: the re-choice opens as a dialog of
				// its own rather than as part of this one.
				resolveSeasonlessStructure: (title) => promptSeasonlessStructure(this.app, title),
			});
		} catch (error) {
			new Notice(`Downlink: failed to add feed — ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
