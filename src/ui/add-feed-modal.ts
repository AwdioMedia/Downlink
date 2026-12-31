import { App, ButtonComponent, Modal, Notice, Setting } from 'obsidian';
import DownlinkPlugin from '../main';
import { addFeed } from '../feeds/add-feed';
import { createNetworkPickerState, networkChoice, networkChoiceError, renderNetworkPicker } from './network-picker';
import { createSubfolderPickerState, renderSubfolderPicker, subfolderChoice } from './subfolder-picker';
import { promptSeasonlessStructure } from './seasonless-feed-modal';
import { promptPodcastLinks } from './link-podcast-modal';
import {
	FeedSearchState,
	clearFeedSearch,
	clearFeedSearchResults,
	createFeedSearchState,
	feedSearchError,
	feedSearchValue,
	renderFeedSearch,
	suspendFeedSearch,
} from './feed-search';
import { FeedSearchTab, activeFeedSearchTab, feedSearchTabs } from './feed-search-sources';
import { renderTabs } from './tabs';
import { clearBeforeClose } from './clear-button';
import { DownlinkFeedType } from '../types';

export class AddFeedModal extends Modal {
	private type: DownlinkFeedType = 'podcast';
	/** Which way in the source field is. Per dialog, as the dashboard's is per view — see there. */
	private searchTabId?: string;
	private sourceSetting?: Setting;
	private sourceResultsEl?: HTMLElement;
	private networkSetting?: Setting;
	private subfolderSetting?: Setting;
	private submitButton?: ButtonComponent;
	private readonly networkState = createNetworkPickerState();
	/** One per feed type, not one per source: the tabs over the field are one question asked of two
	 *  directories, so the term carries across them and only the answers are dropped. Flipping the
	 *  type is the real change of subject, and brings that field's own search back as it was left. */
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

		// Its own container so switching feed type can rebuild just this row. Networks are a podcast
		// idea — a YouTube channel is already the top of its own tree.
		this.networkSetting = new Setting(contentEl)
			.setName('Podcast network')
			.setDesc("File this feed under a podcast network's folder.")
			// Stacks the control under the label instead of squeezing it into the narrow right-hand
			// column, which a dropdown and a text field don't fit in.
			.setClass('downlink-network-setting');
		this.renderNetworkSetting();

		// Both mediums, unlike the network row above it — a channel has a Year structure of its own.
		// Stacked the same way, so the two questions about where this feed's notes land read as a pair.
		// The description is set per medium in renderSubfolderSetting.
		this.subfolderSetting = new Setting(contentEl)
			.setName('Subfolder structure')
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
	 * The "what am I adding?" row: the shared picker where this tab has a source of its own, a plain
	 * ID field otherwise — which today is a YouTube feed with no key to search with, and nothing
	 * else.
	 *
	 * The tabs go in the row's own name line, to the right of the label, which is the dashboard's
	 * arrangement exactly: heading, then which directory it's asking, then the field. There's room
	 * for it because .downlink-source-setting is display:block, so the name sits on a line of its own
	 * above a full-width control.
	 */
	private renderSourceSetting(): void {
		const setting = this.sourceSetting;
		const resultsEl = this.sourceResultsEl;
		if (!setting || !resultsEl) return;

		setting.controlEl.empty();
		resultsEl.empty();

		// Whichever field isn't on screen keeps its term and results, but must not keep a timer.
		for (const state of Object.values(this.searchStates)) suspendFeedSearch(state);

		const tab = this.searchTab();
		const state = this.searchStates[this.type];

		// No description on any of these: the field's own placeholder already says both of the things
		// one would.
		setting.setName(this.type === 'podcast' ? 'Podcast' : 'YouTube channel').setDesc('');
		this.renderSourceTabs(setting);

		if (tab.source) {
			renderFeedSearch(this.plugin, { inputEl: setting.controlEl, resultsEl }, state, tab.source, {
				onChange: () => this.syncSubmitState(),
			});
			this.syncSubmitState();
			return;
		}

		// A raw input rather than Setting.addText: this row is rebuilt every time the feed type or the
		// tab changes, and addText would stack a component per rebuild behind the emptied control.
		//
		// It writes the same `term` the search field does, which is what carries a pasted URL onto a
		// directory tab and a typed name back off one.
		const input = setting.controlEl.createEl('input', {
			attr: { type: 'text', placeholder: tab.placeholder },
		});
		input.value = state.term;
		input.addEventListener('input', () => {
			state.term = input.value;
			this.syncSubmitState();
		});
		this.syncSubmitState();
	}

	/**
	 * The bar over the field, drawn into the row's name line — nothing at all for a feed type with one
	 * way in, which is what keeps it off a YouTube row without this having to know about feed types.
	 *
	 * `setName` rebuilds nameEl's contents, so this runs after it, and it clears its own host first:
	 * the row is rebuilt on every tab click and the infoEl underneath it is not.
	 */
	private renderSourceTabs(setting: Setting): void {
		const host =
			setting.infoEl.querySelector<HTMLElement>('.downlink-section-header-tabs') ??
			setting.infoEl.createDiv({ cls: 'downlink-section-header-tabs' });
		host.empty();

		renderTabs(
			host,
			feedSearchTabs(this.plugin, this.type).map((tab) => ({ value: tab.id, label: tab.label })),
			this.searchTab().id,
			(id) => {
				this.searchTabId = id;
				// The term survives, the answers don't: they belong to the directory that gave them.
				clearFeedSearchResults(this.searchStates[this.type]);
				this.renderSourceSetting();
			},
		);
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
		this.submitButton?.setDisabled(!this.addableFeedUrl());
	}

	/** Shown for podcasts only, and rebuilt whenever the feed type changes. */
	private renderNetworkSetting(): void {
		const setting = this.networkSetting;
		if (!setting) return;

		// Kept in the DOM, so the modal doesn't reflow as the type changes, but taking no space.
		setting.settingEl.toggle(this.type === 'podcast');
		setting.controlEl.empty();
		if (this.type !== 'podcast') return;

		renderNetworkPicker(this.plugin, setting.controlEl, this.networkState);
	}

	/**
	 * Rebuilt whenever the feed type changes — as above, but never hidden: both mediums have an answer
	 * to this. What changes with the type is the option list (a channel is never offered Season) and the
	 * sentence under the name, which has a fact only one of them carries.
	 */
	private renderSubfolderSetting(): void {
		const setting = this.subfolderSetting;
		if (!setting) return;

		// Emptied before it's set, rather than trusting `setDesc` to replace. It is
		// `descEl.setText(...)` (verified in obsidian.asar), and `setText` is the DOM helper — whose own
		// definition isn't findable in the minified bundle, so whether it replaces or appends is unproven.
		// This is called again on every feed-type switch, and an appending `setText` would stack one
		// medium's sentence under the other's.
		setting.descEl.empty();
		setting.setDesc(
			this.type === 'podcast'
				? 'How this show’s episode notes are filed inside its own folder.'
				: 'How this channel’s video notes are filed inside its own folder. Shorts are unaffected: they ' +
						'go in the channel’s “Shorts” folder either way.',
		);
		setting.controlEl.empty();
		renderSubfolderPicker(this.plugin, setting.controlEl, this.subfolderState, {
			type: this.type,
			showLabel: false,
		});
	}

	/** Which way in the source field is showing — the same answer the dashboard's form asks for, so
	 *  the two can't offer different things. */
	private searchTab(): FeedSearchTab {
		return activeFeedSearchTab(this.plugin, this.type, this.searchTabId);
	}

	/** What the dialog would add: the picked row or a pasted identifier on a search tab, whatever is
	 *  typed on the plain one. '' when there's nothing to add yet. */
	private addableFeedUrl(): string {
		const state = this.searchStates[this.type];
		const source = this.searchTab().source;
		return source ? feedSearchValue(state, source) : state.term.trim();
	}

	private async submit(): Promise<void> {
		const source = this.searchTab().source;
		if (source) {
			const searchError = feedSearchError(this.searchStates[this.type], source);
			if (searchError) {
				new Notice(`Downlink: ${searchError}`);
				return;
			}
		}

		const feedUrl = this.addableFeedUrl();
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
				subfolderStructure: subfolderChoice(this.subfolderState, this.type),
				// This modal has already closed by now, which is fine: the re-choice opens as a dialog of
				// its own rather than as part of this one.
				resolveSeasonlessStructure: (title) => promptSeasonlessStructure(this.app, title),
				// Only reachable for a YouTube channel that marks a playlist as a podcast in Studio, which
				// most don't — and skipping it links nothing rather than cancelling the add.
				resolvePodcastLinks: (title, rows) => promptPodcastLinks(this.app, this.plugin, title, rows),
			});
		} catch (error) {
			new Notice(`Downlink: failed to add feed — ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
