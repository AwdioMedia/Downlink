import { App, ButtonComponent, Modal, Notice, Setting, TFile, setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { refreshFeed } from '../feeds/refresh-feed';
import {
	getEffectiveRefreshIntervalMinutes,
	getNextRefreshDueAt,
	refreshIntervalChoices,
} from '../feeds/refresh-scheduler';
import { embedsTranscripts } from '../feeds/transcript-sync';
import { embedsSourceXml } from '../feeds/xml-section';
import {
	storedSubfolderStructure,
	subfolderStructureChoices,
	subfolderStructureFor,
	vaultSubfolderDefault,
} from '../feeds/subfolders';
import { reorganizeSubfolders } from '../feeds/reorganize-subfolders';
import {
	applyPlaylistLinksForShow,
	applyPodcastLinkChoices,
	relinkEpisodeVideos,
	suggestPlaylistsForShow,
	trackedPodcastPlaylists,
	trackedPodcastPlaylistsInVault,
	withSuggestions,
} from '../feeds/podcast-playlist-link';
import { needsLibraryWalk } from '../feeds/youtube-library';
import { CAPTIONS_PER_REFRESH, CaptionsGate, captionStatusLine, captionsGate } from '../feeds/caption-sync';
import { accountLabel, youtubeReconnectDue } from '../feeds/youtube-oauth';
import { promptPlaylistLinks, promptPodcastLinks } from './link-podcast-modal';
import { renderTabs, stickToScrollerTop } from './tabs';
import { moment } from '../utils/moment';
import { confirmEnableDownloads, DownloadKind } from './enable-downloads-modal';
import { UPDATE_KINDS, storedUpdateMode, updateModeChoices, updateModeFor } from '../feeds/update-mode';
import {
	backCatalogue,
	describeEstimate,
	downloadBackCatalogue,
	downloadsArtwork,
	downloadsEpisodes,
	mediaStatusLine,
} from '../feeds/media-downloads';
import { DownlinkFeed, DownlinkSubfolderStructure, DownlinkUpdateMode } from '../types';

// Every override below is a dropdown of the real options, with the one matching the vault default
// naming itself "(default)" — and picking that one stores *nothing* on the feed, which is what keeps
// it following the default when the default later changes. There's no "Use default" row and no
// sentinel value: a separate row for inherit duplicated the option it pointed at, and the difference
// between the two was invisible in a dropdown. See `subfolderStructureChoices`.

/** Why captions can't be switched on for a feed, in the words the warning line uses. */
function captionsRefusal(gate: CaptionsGate): string {
	if (gate.ok) return '';
	switch (gate.reason) {
		case 'client-missing':
			return 'Enter an OAuth client ID and link its secret in Downlink’s settings, then connect the account that manages this channel.';
		case 'no-account':
			return 'Connect the YouTube account that manages this channel in Downlink’s settings.';
		case 'secret-missing':
			return `This device's keychain has no entry for ${gate.account ? accountLabel(gate.account) : 'the connected account'} — reconnect in Downlink's settings.`;
		case 'other-channel':
			return `Connected as ${gate.account ? accountLabel(gate.account) : 'another account'}, which doesn't manage this channel. YouTube serves a video's captions only to the account that manages it.`;
		case 'off':
			return '';
	}
}

/**
 * The tabs a feed's settings are split into. Named after the vault-wide tab each one overrides where
 * there is one — Downloads and Updates here hold the overrides of Downloads and Updates there, and Feed
 * those of Feeds — so a default found on one surface says where its override is on the other.
 *
 * YouTube and Podcasts are the same tab seen from either end: a show's links to the playlists that
 * carry its video version, and a channel's links from its podcast playlists to the shows they are.
 */
type FeedSettingsTabId = 'feed' | 'downloads' | 'youtube' | 'podcasts' | 'updates';

interface FeedSettingsPane {
	value: FeedSettingsTabId;
	label: string;
	el: HTMLElement;
}

export class FeedSettingsModal extends Modal {
	/**
	 * `scrollTo: 'pause'` opens the modal scrolled to the Pause feed toggle at the foot of its Feed tab
	 * — what the dashboard's "Feed paused" button does, so the control that explains the row's state is
	 * the one on screen when it opens. The Feed tab is the one the modal opens on, so there's no tab to
	 * switch to first.
	 */
	constructor(
		app: App,
		private readonly plugin: DownlinkPlugin,
		private readonly feedId: string,
		private readonly options: { scrollTo?: 'pause' } = {},
	) {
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
		if (feed.paused) {
			status.createSpan({ text: ' · Paused' });
		} else {
			status.createSpan({
				text: !nextDueAt || nextDueAt.getTime() <= Date.now() ? ' · Next refresh due now' : ` · Next refresh ${moment(nextDueAt).fromNow()}`,
			});
		}
		if (feed.lastRefreshError) {
			status.createSpan({ cls: 'downlink-feed-row-error', text: ` · Error: ${feed.lastRefreshError}` });
		}

		// The title and the status line stay above the tabs: they're about the feed whichever tab is open.
		const tabsEl = contentEl.createDiv({ cls: 'downlink-settings-tabs' });
		stickToScrollerTop(tabsEl);
		// Every pane is drawn now and a tab switch only shows one, the way Preview's section tabs work:
		// the rows here already keep themselves current in place (Reorganize, the back-catalogue button),
		// and there's no redraw path to reuse. The panes share one grid cell, so the dialog is as tall as
		// its tallest tab whichever is showing — Obsidian centres a modal, and one that changed height on
		// every switch would move the tab bar out from under the pointer.
		const panesEl = contentEl.createDiv({ cls: 'downlink-modal-panes' });
		const panes: FeedSettingsPane[] = [];
		const addPane = (value: FeedSettingsTabId, label: string): HTMLElement => {
			const el = panesEl.createDiv({ cls: 'downlink-modal-pane', attr: { role: 'tabpanel' } });
			panes.push({ value, label, el });
			return el;
		};

		const feedPane = addPane('feed', 'Feed');

		new Setting(feedPane)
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

		const defaultInterval = this.plugin.settings.refreshIntervalMinutes;
		new Setting(feedPane)
			.setName('Refresh interval')
			.setDesc('How often Downlink automatically checks this feed for new items. Overrides the global default.')
			.addDropdown((dropdown) => {
				for (const option of refreshIntervalChoices(defaultInterval)) {
					dropdown.addOption(String(option.value), option.label);
				}
				// The interval in force, whether it's this feed's own or the one it inherits.
				dropdown
					.setValue(String(getEffectiveRefreshIntervalMinutes(feed, defaultInterval)))
					.onChange(async (value) => {
						const minutes = Number(value);
						feed.refreshIntervalMinutes = minutes === defaultInterval ? undefined : minutes;
						await this.plugin.feedRegistry.update(feed);
					});
			});

		// Both mediums draw this row: a channel has a Year structure of its own now, so "where do this
		// feed's item notes go" is a question both answer. What differs is inside the control — see
		// addSubfolderStructureSetting.
		this.addSubfolderStructureSetting(feedPane, feed);

		// What goes into the notes. A show's XML and transcript switches are podcasts only, so a YouTube
		// feed doesn't get controls that can't do anything: a video note is built from the Data API rather
		// than from feed XML, and pendingXmlUpdates refuses YouTube feeds outright. A channel's captions
		// are the counterpart of a show's transcripts, which is why they take the same place.
		if (feed.type === 'podcast') {
			this.addEmbedSourceXmlSetting(feedPane, feed);
			this.addEmbedTranscriptsSetting(feedPane, feed);
		} else {
			this.addRereadLibrarySetting(feedPane, feed);
			this.addCaptionsSetting(feedPane, feed);
		}

		// Last on the Feed tab, always: it's the one control here about whether the feed runs at all, and
		// the one the dashboard's "Feed paused" button scrolls to.
		const pauseSetting = this.addPauseSetting(feedPane, feed);

		if (feed.type === 'podcast') {
			this.addDownloadSettings(addPane('downloads', 'Downloads'), feed);

			const youtubePane = addPane('youtube', 'YouTube');
			this.addPlaylistLinkSetting(youtubePane, feed);
			this.addRelinkSetting(youtubePane, feed);
		} else {
			this.addPodcastLinkSetting(addPane('podcasts', 'Podcasts'), feed);
		}

		this.addUpdateModeSettings(addPane('updates', 'Updates'), feed);

		const select = (active: FeedSettingsTabId, focus: boolean): void => {
			tabsEl.empty();
			renderTabs(
				tabsEl,
				panes.map(({ value, label }) => ({ value, label })),
				active,
				(value) => select(value, true),
			);
			for (const pane of panes) pane.el.toggleClass('is-active', pane.value === active);
			// The redraw took the clicked button with it; give focus to its replacement so a keyboard user
			// isn't dropped back to the start of the dialog.
			if (focus) tabsEl.querySelector<HTMLElement>('.downlink-tab.is-active')?.focus();
		};
		select('feed', false);

		if (this.options.scrollTo === 'pause') {
			// After layout, or the modal hasn't a scroll height to scroll yet.
			window.requestAnimationFrame(() => pauseSetting.settingEl.scrollIntoView({ block: 'end' }));
		}
	}

	/**
	 * Suspends automatic refreshes for this feed, and nothing else.
	 *
	 * This is how a feed is stopped. Downlink never offers to delete one — a feed's notes are the
	 * user's archive, and the only thing that removes them is the user deleting them in Obsidian — so
	 * the question "I don't want this polled any more" needs an answer that isn't deletion. A paused
	 * feed is skipped by the scheduler and by "Refresh all"; the row's own refresh button still works,
	 * since pressing it is a direct request. The dashboard row swaps its next-refresh time for a "Feed
	 * paused" button that leads back here; anything already pending review stays on the row.
	 */
	private addPauseSetting(contentEl: HTMLElement, feed: DownlinkFeed): Setting {
		return new Setting(contentEl)
			.setName('Pause feed')
			.setDesc(
				'Stop checking this feed for new items automatically. Nothing is removed: the feed stays in ' +
					'your dashboard and its notes stay where they are. The refresh button on its row still works ' +
					'while it’s paused, and turning this off resumes the schedule.',
			)
			.addToggle((toggle) =>
				toggle.setValue(feed.paused === true).onChange(async (value) => {
					if (value) feed.paused = true;
					else delete feed.paused;
					await this.plugin.feedRegistry.update(feed);
				}),
			);
	}

	/**
	 * Links this channel's podcast playlists to the podcasts they mirror — the same question the add-feed
	 * flow asks, offered again because a link is a thing people change their minds about, and because the
	 * podcast may not have been in the vault when the channel was added.
	 *
	 * Read off the notes rather than from a stored record, so what the picker shows is what the vault
	 * actually says. Only the playlists **already tracked** as podcasts are offered: that's the vault's own
	 * answer, needs no API call, and a modal that had to fetch before it could draw would open empty.
	 */
	private addPodcastLinkSetting(contentEl: HTMLElement, feed: DownlinkFeed): void {
		const rows = trackedPodcastPlaylists(this.plugin, feed);

		const setting = new Setting(contentEl)
			.setName('Podcast playlists')
			.setDesc(
				'Playlists this channel has marked as podcasts on YouTube, and which podcast in your vault ' +
					'each one belongs to.',
			)
			.addButton((button) =>
				button
					.setButtonText('Link')
					.setCta()
					.setDisabled(rows.length === 0)
					.onClick(async () => {
						this.close();
						// Matched only now: the row count decided this button's state a moment ago, and matching
						// may read episode bodies, which is not work to do while drawing a dialog nobody clicked.
						const withGuesses = await withSuggestions(this.plugin, rows);
						const choices = await promptPodcastLinks(this.app, this.plugin, feed.title, withGuesses);
						await applyPodcastLinkChoices(this.plugin, feed, choices);
					}),
			);

		if (rows.length === 0) {
			// The explanation lives here rather than on the button, because a disabled element fires no
			// hover in Chromium and so can never show a tooltip.
			setting.descEl.createDiv({
				cls: 'downlink-setting-warning',
				text: 'None of this channel’s playlists are marked as a podcast on YouTube.',
			});
		}
	}

	/**
	 * The other end of `addPodcastLinkSetting`: links this show to the YouTube playlists that carry its
	 * video version, from the show's own settings rather than the channel's — because the channel may
	 * have been added first, and a user standing here shouldn't have to go and find it.
	 *
	 * Lists every podcast playlist in the vault, across channels, as a checklist — a channel that splits
	 * a show by season has one playlist per season. The record is still the playlist notes' `podcast`
	 * key; the show note's `youtube-playlists` mirrors it and follows every change made here. The
	 * "Linked to" line is read off the same rows, so it and the note agree. Rows are read synchronously,
	 * so the button knows whether it's worth enabling before anything is awaited.
	 */
	private addPlaylistLinkSetting(contentEl: HTMLElement, feed: DownlinkFeed): void {
		const rows = trackedPodcastPlaylistsInVault(this.plugin);
		const linked = rows.filter((row) => row.currentFeedUrl === feed.feedUrl);

		const setting = new Setting(contentEl)
			.setName('YouTube playlists')
			.setDesc(
				'The playlists on YouTube that carry this show’s video version — ones a channel in your ' +
					'vault has marked as a podcast. A channel that splits a show by season may have several.',
			)
			.addButton((button) =>
				button
					.setButtonText('Link')
					.setCta()
					.setDisabled(rows.length === 0)
					.onClick(async () => {
						this.close();
						// Matched only now, for the reason the channel's picker matches only on its click.
						const suggestions = await suggestPlaylistsForShow(this.plugin, feed, rows);
						const checked = await promptPlaylistLinks(this.app, this.plugin, feed, rows, suggestions);
						if (checked) await applyPlaylistLinksForShow(this.plugin, feed, checked);
					}),
			);

		if (linked.length > 0) {
			setting.descEl.createDiv({
				text: `Linked to ${linked.map((row) => `${row.title} · ${row.channelTitle}`).join(', ')}.`,
			});
		}

		if (rows.length === 0) {
			// Here rather than on the button: a disabled element fires no hover in Chromium, so it could
			// never show a tooltip.
			setting.descEl.createDiv({
				cls: 'downlink-setting-warning',
				text: 'No YouTube channel in your vault has a playlist marked as a podcast.',
			});
		}
	}

	/**
	 * Re-opens the item-level question for this show: which video is which episode.
	 *
	 * A linked video is never re-scored — that's what protects a hand edit — so a link a since-fixed
	 * rule got wrong stands until asked about, and removing it by hand reads as "the user removed it",
	 * which stands too. This is the asking. It clears the links Downlink derived for every playlist
	 * linked to this show and runs the pass again under whatever the show's link mode is now. Per feed,
	 * like Reorganize, and for the same reason: it moves things for the show the user is looking at.
	 */
	private addRelinkSetting(contentEl: HTMLElement, feed: DownlinkFeed): void {
		const linked = trackedPodcastPlaylistsInVault(this.plugin).some((row) => row.currentFeedUrl === feed.feedUrl);

		const setting = new Setting(contentEl)
			.setName('Video links')
			.setDesc(
				'Clears the episode links Downlink made for this show’s linked playlists and scores every video ' +
					'again. Links you wrote yourself are kept.',
			)
			.addButton((button) =>
				button
					.setButtonText('Relink')
					.setDisabled(!linked)
					.onClick(async () => {
						this.close();
						await relinkEpisodeVideos(this.plugin, feed);
					}),
			);

		if (!linked) {
			// The explanation lives here rather than on the button, for the reason the rows above give.
			setting.descEl.createDiv({
				cls: 'downlink-setting-warning',
				text: 'No YouTube playlist is linked to this show.',
			});
		}
	}

	/**
	 * Reads this channel's uploads again, for the holes the polling signal can't catch.
	 *
	 * A refresh already walks the library again on its own when the Atom window's oldest entry is
	 * untracked — see windowSlipped — and that covers the ordinary overrun, which is a vault left closed
	 * while a channel published more videos than its feed still lists. What that test structurally
	 * cannot see is a hole with *tracked* videos above it: an outage page that itself overran, notes
	 * lost to a sync conflict, a video that was private for the whole of a walk. This is the asking.
	 *
	 * Per feed and no command-palette equivalent, the Reorganize and Relink precedent — it spends
	 * ceil(N/50) units on the channel the user is looking at, and a vault-wide version could not be
	 * aimed at the one they meant. Nothing existing is rewritten: `untracked` drops every tracked video
	 * before the item loop sees it, so the pass creates the missing notes and re-touches none of the
	 * ones that are already there.
	 */
	private addRereadLibrarySetting(contentEl: HTMLElement, feed: DownlinkFeed): void {
		const walked = !needsLibraryWalk(feed);

		const setting = new Setting(contentEl)
			.setName('Library')
			.setDesc(
				'Reads this channel’s uploads again and creates notes for any video your vault is missing. ' +
					'Notes you already have are left exactly as they are. Costs about one request per 50 videos ' +
					'in the channel.',
			)
			.addButton((button) =>
				button
					.setButtonText('Re-read')
					.setDisabled(!walked)
					.onClick(async () => {
						this.close();
						await refreshFeed(this.plugin, feed.feedId, { rereadLibrary: true });
					}),
			);

		if (!walked) {
			// The explanation lives here rather than on the button, for the reason the rows above give.
			setting.descEl.createDiv({
				cls: 'downlink-setting-warning',
				text: 'This channel’s library hasn’t been read yet — the next refresh will read it.',
			});
		}
	}

	/**
	 * Whether this channel's caption tracks are ingested as transcripts — see src/feeds/caption-sync.ts.
	 *
	 * Offered only where it can work: the connected account has to manage this channel, since YouTube
	 * serves a video's captions to nobody else. Why it can't is said in a warning line rather than a
	 * tooltip, for the reason the rows above give, and the status line under the description is read
	 * off the manifest, so drawing it costs nothing.
	 */
	private addCaptionsSetting(contentEl: HTMLElement, feed: DownlinkFeed): void {
		const gate = captionsGate(this.plugin, feed, { ignoreSwitch: true });

		new Setting(contentEl)
			.setName('Captions')
			.setDesc(
				createFragment((desc) => {
					desc.appendText(
						`Ingest each video's caption track as a transcript, newest first, ${CAPTIONS_PER_REFRESH} videos per ` +
							'refresh — refresh again to continue. Costs 250 units of YouTube quota per video: 50 to list its ' +
							'tracks and 200 to download one. A track the creator uploaded is preferred; auto-generated tracks ' +
							'follow the vault-wide setting.',
					);
					desc.createEl('br');
					desc.appendText(captionStatusLine(this.plugin, feed));
					if (!gate.ok) {
						desc.createEl('br');
						desc.createSpan({ cls: 'downlink-setting-warning', text: captionsRefusal(gate) });
					} else if (youtubeReconnectDue(gate.account)) {
						// The gate ignores this deliberately (see captionsGate), so it has to be asked separately —
						// and asked through youtubeReconnectDue rather than captionReconnectDue, because this row is
						// drawn with ignoreSwitch and someone about to turn captions *on* still needs telling. The
						// toggle stays enabled: the connection is remakeable, and disabling it would say otherwise.
						desc.createEl('br');
						desc.createSpan({
							cls: 'downlink-setting-warning',
							text:
								`The connection to ${accountLabel(gate.account)} needs remaking before more captions can be ` +
								'ingested — reconnect from this feed’s row on the dashboard, or in Downlink settings.',
						});
					}
				}),
			)
			.addToggle((toggle) =>
				toggle
					.setValue(feed.ingestCaptions === true)
					.setDisabled(!gate.ok)
					.onChange(async (value) => {
						if (value) feed.ingestCaptions = true;
						else delete feed.ingestCaptions;
						await this.plugin.feedRegistry.update(feed);
					}),
			);
	}

	/**
	 * What a refresh does when this feed's source rewrites a section — per kind, overriding the vault
	 * default. See src/feeds/update-mode.ts.
	 *
	 * Built from UPDATE_KINDS rather than written out four times, so this and the settings tab can't
	 * offer different things. Four of the six are podcast-only for the reason the embed switches are;
	 * the description and Bases ones aren't, because a YouTube video's description is body copy tracked
	 * the same way and a channel's folder notes carry a Bases block too.
	 *
	 * The XML and transcript rows are skipped for a feed that isn't embedding those at all: there is no
	 * section for a mode to be about, and a control that can't do anything is worse than an absent one.
	 * Each reappears the next time this modal is opened after switching its embedding back on — the
	 * dropdowns on the Feed tab don't redraw this one.
	 */
	private addUpdateModeSettings(contentEl: HTMLElement, feed: DownlinkFeed): void {
		const embedsXml = embedsSourceXml(feed, this.plugin.settings.embedSourceXml);
		const embedsTranscript = embedsTranscripts(feed, this.plugin.settings.embedTranscripts);

		for (const { kind, key, name, desc, podcastOnly } of UPDATE_KINDS) {
			if (podcastOnly && feed.type !== 'podcast') continue;
			if (kind === 'xml' && !embedsXml) continue;
			if (kind === 'transcript' && !embedsTranscript) continue;

			const vaultDefault = this.plugin.settings[key];
			new Setting(contentEl)
				.setName(name)
				.setDesc(`${desc} Overrides the global default.`)
				.addDropdown((dropdown) => {
					for (const option of updateModeChoices(vaultDefault)) dropdown.addOption(option.value, option.label);
					// The mode in force, whether it's this feed's own or the one it inherits — seeded through
					// the helper every reader uses, so the control can't disagree with the behaviour.
					dropdown.setValue(updateModeFor(feed, kind, this.plugin.settings)).onChange(async (value) => {
						feed[key] = storedUpdateMode(value as DownlinkUpdateMode, vaultDefault);
						await this.plugin.feedRegistry.update(feed);
					});
				});
		}
	}

	/**
	 * The per-feed half of the vault's subfolder structure, and the one control that can refuse an
	 * option.
	 *
	 * Drawn for both mediums off one method, because it is one question — only the vocabulary and the
	 * refusal differ. A channel's list is Year and None, with Season **absent** rather than greyed out:
	 * for a show, a disabled Season answers the question ("this feed publishes none"), where for a
	 * channel it would answer a question nobody asked about a medium that has no seasons at all.
	 *
	 * Season is disabled for a *show* whose notes carry no season number, because there's no fetch here
	 * to hang the add-feed flow's modal off — so this refuses before the click rather than after it.
	 * Read off the notes rather than a stored flag, which is the same stance the chapters table takes:
	 * the note is the record, and metadataCache is already in memory so it costs nothing. There's one
	 * Season entry to disable now: the "Use default (Season)" row that used to sit above it walked
	 * straight past this refusal.
	 *
	 * Changing this files new notes only. The button beside it is what moves the ones already here.
	 */
	private addSubfolderStructureSetting(contentEl: HTMLElement, feed: DownlinkFeed): void {
		const isPodcast = feed.type === 'podcast';
		// Only a show can be seasonless in the sense this refuses on — a channel is never offered Season,
		// so there is nothing there to disable and nothing to warn about.
		const hasSeasons = isPodcast ? this.feedNotesCarrySeasons(feed) : true;
		const vaultDefault = vaultSubfolderDefault(this.plugin.settings, feed.type);
		let reorganize: ButtonComponent | undefined;

		// Nothing to move where the structure in force is Season and this show publishes none: every
		// episode already sits in the show's own folder, so the pass could only report that back. A
		// disabled button beside the warning below beats one whose only answer is "already in the right
		// folder" under a line saying these episodes can't be filed by season at all. Never reached for a
		// channel, whose Reorganize is always live.
		const syncReorganizeState = (): void => {
			reorganize?.setDisabled(!hasSeasons && subfolderStructureFor(feed, vaultDefault) === 'seasons');
		};

		const setting = new Setting(contentEl)
			.setName('Subfolder structure')
			.setDesc(
				isPodcast
					? 'How this show’s episode notes are filed inside its folder. Overrides the global default. ' +
							'Applies to episodes added from now on — use “Reorganize” to move the ones you already ' +
							'have.'
					: 'How this channel’s video notes are filed inside its folder. Overrides the global default. ' +
							'Applies to videos added from now on — use “Reorganize” to move the ones you already have. ' +
							'Shorts are unaffected either way: they stay in this channel’s “Shorts” folder.',
			)
			.addDropdown((dropdown) => {
				for (const option of subfolderStructureChoices(feed.type, vaultDefault)) {
					dropdown.addOption(option.value, option.label);
				}

				if (!hasSeasons) {
					// DropdownComponent exposes no way to disable one option, so the <option> element is
					// reached for directly. Left visible rather than removed: "this show has no seasons"
					// is the answer to the question, and an option that simply isn't there doesn't give it.
					// It can still be the *selected* one, for a show inheriting a Season default — that is
					// honestly what the feed is set to, and the button beside it goes dead to match.
					const seasons = dropdown.selectEl.querySelector<HTMLOptionElement>('option[value="seasons"]');
					if (seasons) seasons.disabled = true;
				}

				// The structure in force, whether it's this feed's own or the one it inherits.
				dropdown.setValue(subfolderStructureFor(feed, vaultDefault)).onChange(async (value) => {
					feed.subfolderStructure = storedSubfolderStructure(value as DownlinkSubfolderStructure, vaultDefault);
					await this.plugin.feedRegistry.update(feed);
					// In place rather than on reopen: the structure was just changed, and a button still
					// dead after the change that revived it reads as broken.
					syncReorganizeState();
				});
			})
			.addButton((button) => {
				reorganize = button;
				button
					.setButtonText('Reorganize')
					.setCta()
					// The only way to run the pass, and the right place for it: this is where the structure was
					// just changed, and "what about the ones I already have?" is asked at exactly this point,
					// about this feed. The tooltip carries what the label no longer spells out.
					.setTooltip(
						isPodcast
							? 'Move this show’s existing episode notes into the folders above'
							: 'Move this channel’s existing video notes into the folders above',
					)
					.onClick(async () => {
						this.close();
						await reorganizeSubfolders(this.plugin, [feed]);
					});
				syncReorganizeState();
			});

		if (!hasSeasons) {
			// Shown whatever the structure is — it's the reason Season is greyed out — and it doubles as
			// the explanation for a disabled Reorganize, which is why that button carries no tooltip of
			// its own: a disabled element fires no hover in Chromium, so it could never show one.
			setting.descEl.createDiv({
				cls: 'downlink-setting-warning',
				text: 'This podcast publishes no season metadata, so its episodes cannot be filed by season.',
			});
		}
	}

	/**
	 * Whether any of this show's episode notes records a season number.
	 *
	 * Stops at the first one that does, so a show with seasons costs a single lookup and only a show
	 * without them walks its whole catalogue — the cheap case is the common one either way, since this
	 * reads the metadata cache rather than the disk.
	 */
	private feedNotesCarrySeasons(feed: DownlinkFeed): boolean {
		return this.plugin.manifestStore.getByFeedUrl(feed.feedUrl).some((entry) => {
			if (entry.contentType !== 'podcast-episode') return false;
			const file = this.app.vault.getAbstractFileByPath(entry.path);
			if (!(file instanceof TFile)) return false;
			return this.app.metadataCache.getFileCache(file)?.frontmatter?.['season-number'] !== undefined;
		});
	}

	/**
	 * The per-feed half of DownlinkSettings.embedSourceXml.
	 *
	 * A dropdown rather than a toggle, for the reason the two above are: "inherit" has to stay
	 * reachable. A toggle would write an explicit value the first time it was touched and silently
	 * detach the feed from the global default forever, with no way back. Inherit is the entry marked
	 * "(default)" — picking it stores nothing.
	 *
	 * Off here means exactly what off means globally — no new sections, nothing counted, and nothing
	 * removed from a note that already has one. See src/feeds/xml-section.ts.
	 */
	private addEmbedSourceXmlSetting(contentEl: HTMLElement, feed: DownlinkFeed): void {
		new Setting(contentEl)
			.setName('Embed source XML')
			.setDesc(
				'Keep a copy of the publisher’s own RSS markup in this show’s notes. Overrides the global ' +
					'default. Turning it off leaves sections already written in place; it only stops new ones.',
			)
			.addDropdown((dropdown) => {
				const inherited = this.plugin.settings.embedSourceXml ? 'on' : 'off';
				dropdown.addOption('on', inherited === 'on' ? 'On (default)' : 'On');
				dropdown.addOption('off', inherited === 'off' ? 'Off (default)' : 'Off');
				// Seeded through the helper the rest of the plugin reads this with, which is also what
				// keeps a stored `false` out of a truthiness test — it would otherwise read back as
				// "inherit" and make the off state unselectable.
				dropdown
					.setValue(embedsSourceXml(feed, this.plugin.settings.embedSourceXml) ? 'on' : 'off')
					.onChange(async (value) => {
						feed.embedSourceXml = value === inherited ? undefined : value === 'on';
						await this.plugin.feedRegistry.update(feed);
					});
			});
	}

	/**
	 * Whether this show's episode notes carry the publisher's transcript. The `embedSourceXml` control
	 * next door, for the section that costs a request rather than a doubling.
	 *
	 * A dropdown rather than a toggle for the reason spelled out at the top of this file: a toggle
	 * writes an explicit value the first time it's touched and silently detaches the feed from the
	 * vault default with no way back. Picking the entry marked `(default)` stores nothing.
	 */
	private addEmbedTranscriptsSetting(contentEl: HTMLElement, feed: DownlinkFeed): void {
		new Setting(contentEl)
			.setName('Embed transcripts')
			.setDesc(
				'Keep the publisher’s transcript in this show’s episode notes, and follow it along with ' +
					'playback in Preview. Overrides the global default. Turning it off leaves sections already ' +
					'written in place; it only stops new ones, and stops the requests they cost.',
			)
			.addDropdown((dropdown) => {
				const inherited = this.plugin.settings.embedTranscripts ? 'on' : 'off';
				dropdown.addOption('on', inherited === 'on' ? 'On (default)' : 'On');
				dropdown.addOption('off', inherited === 'off' ? 'Off (default)' : 'Off');
				// Seeded through the helper the rest of the plugin reads this with, which is also what
				// keeps a stored `false` out of a truthiness test — it would otherwise read back as
				// "inherit" and make the off state unselectable.
				dropdown
					.setValue(embedsTranscripts(feed, this.plugin.settings.embedTranscripts) ? 'on' : 'off')
					.onChange(async (value) => {
						feed.embedTranscripts = value === inherited ? undefined : value === 'on';
						await this.plugin.feedRegistry.update(feed);
					});
			});
	}

	/**
	 * The per-feed half of the two download switches, and the only door to the back catalogue.
	 *
	 * Two inherit dropdowns in the mould above — each confirming on the way from off to on exactly as the
	 * vault switch does, since it is the other door to the same disk — a status line read off the notes
	 * and the manifest, and a "Download back catalogue" button in the Reorganize mould: per feed, no
	 * command-palette equivalent,
	 * asked where the switch was just changed. The button confirms first with a count and an estimate,
	 * because this is the one gesture in Downlink that can write gigabytes. It is dead while neither
	 * switch is on for the feed — there is nothing it could fetch — with the reason in a warning line,
	 * since a disabled element shows no tooltip. See src/feeds/media-downloads.ts.
	 */
	private addDownloadSettings(contentEl: HTMLElement, feed: DownlinkFeed): void {
		const inheritDropdown = (
			setting: Setting,
			key: 'downloadEpisodes' | 'downloadArtwork',
			kind: DownloadKind,
			inForce: () => boolean,
			onChange: () => void,
		) =>
			setting.addDropdown((dropdown) => {
				const inherited = this.plugin.settings[key] ? 'on' : 'off';
				dropdown.addOption('on', inherited === 'on' ? 'On (default)' : 'On');
				dropdown.addOption('off', inherited === 'off' ? 'Off (default)' : 'Off');
				let reverting = false;
				dropdown.setValue(inForce() ? 'on' : 'off').onChange(async (value) => {
					if (reverting) return;
					// Asked only on the way from off to on, and only here is "On" in force whatever the vault
					// default says. Cancelling puts the dropdown back and writes nothing.
					if (value === 'on' && !inForce() && !(await confirmEnableDownloads(this.app, kind))) {
						reverting = true;
						dropdown.setValue('off');
						reverting = false;
						return;
					}
					feed[key] = value === inherited ? undefined : value === 'on';
					await this.plugin.feedRegistry.update(feed);
					onChange();
				});
			});

		let backCatalogueButton: ButtonComponent | undefined;
		let warning: HTMLElement | undefined;
		const syncButton = () => {
			const anyOn =
				downloadsEpisodes(feed, this.plugin.settings.downloadEpisodes) ||
				downloadsArtwork(feed, this.plugin.settings.downloadArtwork);
			backCatalogueButton?.setDisabled(!anyOn);
			warning?.toggle(!anyOn);
		};

		inheritDropdown(
			new Setting(contentEl)
				.setName('Download episode files')
				.setDesc(
					'Save this show’s new episodes into your vault as they are ingested. Overrides the global ' +
						'default. Turning it off stops new downloads and removes nothing.',
				),
			'downloadEpisodes',
			'episodes',
			() => downloadsEpisodes(feed, this.plugin.settings.downloadEpisodes),
			syncButton,
		);
		inheritDropdown(
			new Setting(contentEl)
				.setName('Download artwork')
				.setDesc('Save this show’s cover and its new episodes’ own art into your vault. Overrides the global default.'),
			'downloadArtwork',
			'artwork',
			() => downloadsArtwork(feed, this.plugin.settings.downloadArtwork),
			syncButton,
		);

		const status = new Setting(contentEl)
			.setName('Download back catalogue')
			.setDesc(mediaStatusLine(this.plugin, feed))
			.addButton((button) => {
				backCatalogueButton = button;
				button
					.setButtonText('Download')
					.setCta()
					.setTooltip('Fetch every file the switches above cover that isn’t in your vault yet, including any that were deleted')
					.onClick(async () => {
						const catalogue = backCatalogue(this.plugin, feed);
						if (catalogue.episodes + catalogue.images === 0) {
							new Notice(`Downlink: every file "${feed.title}" covers is already in your vault.`);
							return;
						}
						const parts: string[] = [];
						if (catalogue.episodes > 0) {
							parts.push(
								`${catalogue.episodes} episode file${catalogue.episodes === 1 ? '' : 's'} (${describeEstimate(catalogue.estimatedBytes)})`,
							);
						}
						if (catalogue.images > 0) parts.push(`${catalogue.images} image${catalogue.images === 1 ? '' : 's'}`);
						const confirmed = await confirmBackCatalogue(this.app, feed.title, parts.join(' and '));
						if (!confirmed) return;
						this.close();
						await downloadBackCatalogue(this.plugin, feed);
					});
			});
		warning = status.descEl.createDiv({
			cls: 'downlink-setting-warning',
			text: 'Switch on episode files or artwork above to download this show’s back catalogue.',
		});
		syncButton();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** The back-catalogue confirm: what it will fetch and roughly what it weighs, then one warning button. */
function confirmBackCatalogue(app: App, title: string, what: string): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const modal = new (class extends Modal {
			onOpen(): void {
				this.contentEl.createEl('h2', { text: `Download ${title}’s back catalogue?` });
				this.contentEl.createEl('p', {
					text: `This fetches ${what}, one file at a time, into your vault. It runs until it is done and reports when it finishes; refreshes of other feeds carry on meanwhile. Nothing is ever removed.`,
				});
				new Setting(this.contentEl)
					.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
					.addButton((button) =>
						button
							.setButtonText('Download')
							.setDestructive()
							.setCta()
							.onClick(() => {
								settled = true;
								resolve(true);
								this.close();
							}),
					);
			}
			onClose(): void {
				this.contentEl.empty();
				if (!settled) resolve(false);
			}
		})(app);
		modal.open();
	});
}
