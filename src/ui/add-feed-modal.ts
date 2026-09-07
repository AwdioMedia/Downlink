import { App, ButtonComponent, Modal, Notice, Setting } from 'obsidian';
import DownlinkPlugin from '../main';
import { addFeed } from '../feeds/add-feed';
import { createNetworkPickerState, networkChoice, networkChoiceError, renderNetworkPicker } from './network-picker';
import { createSubfolderPickerState, renderSubfolderPicker, subfolderChoice } from './subfolder-picker';
import { promptSeasonlessStructure } from './seasonless-feed-modal';
import {
	FeedSearchSource,
	FeedSearchState,
	clearFeedSearch,
	createFeedSearchState,
	feedSearchError,
	feedSearchValue,
	renderFeedSearch,
	suspendFeedSearch,
} from './feed-search';
import { activeFeedSearchSource } from './feed-search-sources';
import { clearBeforeClose } from './clear-button';
import { DownlinkFeedType } from '../types';

/** The plain field, for a feed type whose search is off — or, for YouTube, has no key to search
 *  with. "Channel ID" stays the truth there, since searching isn't on offer to explain. */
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
	/** One per feed type, not one shared: results from one source aren't results from the other, so
	 *  flipping the type and back has to bring each field's own search back as it was left. */
	private readonly searchStates: Record<DownlinkFeedType, FeedSearchState> = {
		podcast: createFeedSearchState(),
		youtube: createFeedSearchState(),
	};
	private readonly subfolderState = createSubfolderPickerState();

	constructor(app: App, private readonly plugin: DownlinkPlugin) {
		super(app);
		// A dialog whose first field is a search is one where Escape reads as "clear that", and
		// closing on it throws away the network and subfolder choices sitting under it too. Whichever
		// feed type's field is on screen, since that's the one the user is typing in; a plain URL box
		// has no clear button to stand for, so there Escape closes as it always did.
		clearBeforeClose(this, () => clearFeedSearch(this.searchStates[this.type]));
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: 'Add new feed' });

		// Its own container, rebuilt when the feed type changes: each feed type is searched in a
		// different place, and one of them may not be searchable at all.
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
		// longer exists, and repaint elements that have just been emptied. Both, since either could
		// have been the field on screen.
		for (const state of Object.values(this.searchStates)) suspendFeedSearch(state);
		this.contentEl.empty();
	}

	/**
	 * The "what am I adding?" row: a search where this feed type has one, a plain URL/ID field
	 * otherwise — for a user who has turned that search off, or a YouTube feed with no key to
	 * search with.
	 */
	private renderSourceSetting(): void {
		const setting = this.sourceSetting;
		const resultsEl = this.sourceResultsEl;
		if (!setting || !resultsEl) return;

		setting.controlEl.empty();
		resultsEl.empty();

		// Whichever field isn't on screen keeps its term and results, but must not keep a timer.
		for (const state of Object.values(this.searchStates)) suspendFeedSearch(state);

		const source = this.searchSource();
		if (source) {
			// No description: the field's own placeholder already says both of the things one would.
			setting.setName(this.type === 'podcast' ? 'Podcast' : 'YouTube channel').setDesc('');
			renderFeedSearch(
				this.plugin,
				{ inputEl: setting.controlEl, resultsEl },
				this.searchStates[this.type],
				source,
				{ onChange: () => this.syncSubmitState() },
			);
			this.syncSubmitState();
			return;
		}

		setting.setName('Feed URL').setDesc('');
		// A raw input rather than Setting.addText: this row is rebuilt every time the feed type
		// changes, and addText would stack a component per rebuild behind the emptied control.
		const input = setting.controlEl.createEl('input', {
			attr: { type: 'text', placeholder: FEED_URL_PLACEHOLDERS[this.type] },
		});
		input.value = this.feedUrl;
		input.addEventListener('input', () => {
			this.feedUrl = input.value;
			this.syncSubmitState();
		});
		this.syncSubmitState();
	}

	/**
	 * Grays the Add button until there is actually something to add — the dashboard's form does the
	 * same off the same hook, so the two surfaces can't drift.
	 *
	 * The button is the only thing here that does anything, and one that looks live against a list
	 * nobody has chosen from invites a click whose entire answer is a Notice saying to go back and
	 * choose. An empty plain field is the same story with less to look at.
	 */
	private syncSubmitState(): void {
		const source = this.searchSource();
		const addable = source ? feedSearchValue(this.searchStates[this.type], source) : this.feedUrl.trim();
		this.submitButton?.setDisabled(!addable);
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

	private searchSource(): FeedSearchSource | undefined {
		return activeFeedSearchSource(this.plugin, this.type);
	}

	private async submit(): Promise<void> {
		const source = this.searchSource();
		if (source) {
			const searchError = feedSearchError(this.searchStates[this.type], source);
			if (searchError) {
				new Notice(`Downlink: ${searchError}`);
				return;
			}
		}

		const feedUrl = source ? feedSearchValue(this.searchStates[this.type], source) : this.feedUrl.trim();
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
