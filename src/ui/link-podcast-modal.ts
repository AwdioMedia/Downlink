// Asks which podcast in the vault each of a channel's podcast playlists is the video version of — and,
// from the other end, which of the vault's podcast playlists carry a show's video version.
//
// A YouTube podcast is a playlist with a checkbox ticked in Studio, and a channel can hold several — so
// the channel's dialog is one row per playlist rather than one question per channel. Where the vault
// already holds evidence of the pairing (a show whose episodes link these very videos), that show is
// pre-selected and the row says why; everything else is a plain dropdown. The show's dialog is the same
// question turned around: one toggle per podcast playlist in the vault, several allowed, because a
// channel that splits a show by season has one playlist per season and all of them are the show's.
//
// Each is shown from its feed's own settings modal, and the channel's also while the channel is being
// added — through a callback so the feeds layer imports no modal (the separation `AddFeedOptions.network`
// keeps). Never from a refresh. Unlike the seasonless dialog neither is a gate — dismissing means "don't
// link anything", not "cancel".

import { App, Modal, Setting } from 'obsidian';
import DownlinkPlugin from '../main';
import { PodcastLinkChoices, PodcastPlaylistRow, TrackedPodcastPlaylist } from '../feeds/podcast-playlist-link';
import { DownlinkFeed } from '../types';

/** The dropdown value meaning "no podcast" — an empty feed URL, which is what clears the key. */
const NOT_LINKED = '';

/** The evidence line, worded the same under either dialog so the two read as one feature. */
function suggestedBecause(matches: number): string {
	return `Suggested — ${matches} episode${matches === 1 ? '' : 's'} of this podcast link to videos in this playlist.`;
}

class LinkPodcastModal extends Modal {
	private readonly choices: PodcastLinkChoices = new Map();

	constructor(
		app: App,
		private readonly plugin: DownlinkPlugin,
		private readonly channelTitle: string,
		private readonly rows: PodcastPlaylistRow[],
		private readonly resolve: (choices: PodcastLinkChoices) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: 'Link playlists to podcasts' });
		contentEl.createEl('p', {
			text:
				`${this.channelTitle} publishes ${this.rows.length === 1 ? 'a playlist' : `${this.rows.length} playlists`} ` +
				'marked as a podcast on YouTube. Link each one to the podcast it belongs to, so the two ' +
				'halves of the same show are joined in your vault.',
		});

		const shows = this.plugin.feedRegistry
			.unique()
			.filter((feed) => feed.type === 'podcast')
			.sort((a, b) => a.title.localeCompare(b.title));

		if (shows.length === 0) {
			// Nothing to link to. Said out loud rather than shown as an empty dropdown, which reads as the
			// dialog being broken rather than as the vault having no podcasts in it yet.
			contentEl.createEl('p', {
				cls: 'downlink-setting-warning',
				text: 'This vault has no podcasts yet. Add the RSS feed first, then link it from the channel’s settings.',
			});
			new Setting(contentEl).addButton((button) => button.setButtonText('Close').setCta().onClick(() => this.close()));
			return;
		}

		for (const row of this.rows) {
			// A current link always wins the pre-selection: it's what the note says, and a suggestion
			// overruling it would silently undo a choice the user already made.
			const initial = row.currentFeedUrl ?? row.suggestion?.feedUrl ?? NOT_LINKED;
			this.choices.set(row.playlistId, initial);

			const setting = new Setting(contentEl)
				.setName(row.title)
				.setDesc(row.itemCount === undefined ? '' : `${row.itemCount} video${row.itemCount === 1 ? '' : 's'}`)
				.addDropdown((dropdown) => {
					dropdown.addOption(NOT_LINKED, 'Not linked');
					for (const show of shows) dropdown.addOption(show.feedUrl, show.title);
					dropdown.setValue(initial).onChange((value) => this.choices.set(row.playlistId, value));
				});

			// Only where the pre-selection came from evidence rather than from the note, and only then is
			// there something to explain — a link the user made themselves needs no justification.
			if (!row.currentFeedUrl && row.suggestion) {
				setting.descEl.createDiv({ text: suggestedBecause(row.suggestion.matches) });
			}
		}

		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Skip').onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText('Link')
					.setCta()
					.onClick(() => {
						this.resolve(this.choices);
						// Resolved before closing, because onClose resolves an empty map for every other way
						// out of this dialog and a promise keeps whichever answer lands first.
						this.close();
					}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
		// Skipping links nothing, rather than cancelling whatever the caller was in the middle of. An empty
		// map touches no note's `podcast` key at all — see PodcastLinkChoices.
		this.resolve(new Map());
	}
}

/**
 * Asks about each podcast playlist, resolving what the user chose — an empty map if they skipped.
 *
 * Resolves immediately for a channel with no podcast playlists, so callers can call it unconditionally
 * and most channels never see a dialog.
 */
export function promptPodcastLinks(
	app: App,
	plugin: DownlinkPlugin,
	channelTitle: string,
	rows: PodcastPlaylistRow[],
): Promise<PodcastLinkChoices> {
	if (rows.length === 0) return Promise.resolve<PodcastLinkChoices>(new Map());
	return new Promise((resolve) => {
		new LinkPodcastModal(app, plugin, channelTitle, rows, resolve).open();
	});
}

/** What sits under a playlist's name in the show's checklist: its channel, and its size where known. */
function playlistDetail(row: TrackedPodcastPlaylist): string {
	if (row.itemCount === undefined) return row.channelTitle;
	return `${row.channelTitle} · ${row.itemCount} video${row.itemCount === 1 ? '' : 's'}`;
}

/**
 * The other door: asks which of the vault's podcast playlists carry a show's video version.
 *
 * One toggle per playlist rather than one dropdown, because from this end the answer can be several. A
 * row already linked here starts ticked because the note says so; a row the show's episodes point at
 * starts ticked as a suggestion and says why; a row linked to some other show starts unticked and says
 * what ticking it would do. Unticking a row that was linked here clears it; a row that was never here
 * and stays unticked is left exactly as it is — see `applyPlaylistLinksForShow`.
 */
class LinkPlaylistModal extends Modal {
	private readonly checked = new Set<string>();

	constructor(
		app: App,
		private readonly plugin: DownlinkPlugin,
		private readonly show: DownlinkFeed,
		private readonly rows: TrackedPodcastPlaylist[],
		private readonly suggestions: Map<string, number>,
		private readonly resolve: (checked: Set<string> | undefined) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: 'Link YouTube playlists' });
		contentEl.createEl('p', {
			text:
				`Tick the playlists on YouTube that carry ${this.show.title}’s video version. Only playlists a ` +
				'channel in your vault has marked as a podcast are listed; a channel that splits a show by ' +
				'season may have several.',
		});

		for (const row of this.rows) {
			const linkedHere = row.currentFeedUrl === this.show.feedUrl;
			const suggested = this.suggestions.get(row.playlistId);
			// A current link always wins: it's what the note says. A suggestion only exists where there is
			// no link at all, so the two never compete for one row.
			const initial = linkedHere || suggested !== undefined;
			if (initial) this.checked.add(row.playlistId);

			const setting = new Setting(contentEl)
				.setName(row.title)
				.setDesc(playlistDetail(row))
				.addToggle((toggle) =>
					// setValue before onChange: ToggleComponent.setValue fires the change callback.
					toggle.setValue(initial).onChange((on) => {
						if (on) {
							this.checked.add(row.playlistId);
						} else {
							this.checked.delete(row.playlistId);
						}
					}),
				);

			// One line under the row, never two: a suggested row has no link to move, by construction.
			const elsewhere = row.currentFeedUrl && !linkedHere ? row.currentFeedUrl : undefined;
			if (elsewhere) {
				const other = this.plugin.feedRegistry.getByFeedUrl(elsewhere);
				setting.descEl.createDiv({
					cls: 'downlink-setting-warning',
					text: `Currently linked to ${other?.title ?? 'another podcast'} — ticking it here moves it.`,
				});
			} else if (suggested !== undefined) {
				setting.descEl.createDiv({ text: suggestedBecause(suggested) });
			}
		}

		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Skip').onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText('Link')
					.setCta()
					.onClick(() => {
						this.resolve(new Set(this.checked));
						// Resolved before closing, for the reason the channel's dialog does it.
						this.close();
					}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
		// Skipping writes nothing. Undefined rather than an empty set, because an empty set is an answer —
		// nothing ticked — and clears every playlist linked here.
		this.resolve(undefined);
	}
}

/**
 * Asks which playlists carry `show`'s video version, resolving the set of ticked playlist ids — possibly
 * empty, which clears every link here — or undefined if the user skipped, the one outcome that writes
 * nothing.
 *
 * Resolves undefined immediately when the vault holds no podcast playlists; the settings modal has
 * already disabled its button in that state, so this is only a guard.
 */
export function promptPlaylistLinks(
	app: App,
	plugin: DownlinkPlugin,
	show: DownlinkFeed,
	rows: TrackedPodcastPlaylist[],
	suggestions: Map<string, number> = new Map(),
): Promise<Set<string> | undefined> {
	if (rows.length === 0) return Promise.resolve(undefined);
	return new Promise((resolve) => {
		new LinkPlaylistModal(app, plugin, show, rows, suggestions, resolve).open();
	});
}
