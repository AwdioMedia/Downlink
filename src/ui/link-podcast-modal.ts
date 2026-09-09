// Asks which podcast in the vault each of a channel's podcast playlists is the video version of.
//
// A YouTube podcast is a playlist with a checkbox ticked in Studio, and a channel can hold several — so
// this is one row per playlist rather than one question per channel. Where the vault already holds
// evidence of the pairing (a show whose episodes link these very videos), that show is pre-selected and
// the row says why; everything else is a plain dropdown.
//
// Shown twice over a feed's life, and never from a refresh: once while adding the channel, through a
// callback so the feeds layer imports no modal (the separation `AddFeedOptions.network` keeps), and again
// on demand from the feed's own settings modal. Unlike the seasonless dialog this is **not** a gate —
// dismissing it means "don't link anything", not "cancel the add".

import { App, Modal, Setting } from 'obsidian';
import DownlinkPlugin from '../main';
import { PodcastLinkChoices, PodcastPlaylistRow } from '../feeds/podcast-playlist-link';

/** The dropdown value meaning "no podcast" — an empty feed URL, which is what clears the key. */
const NOT_LINKED = '';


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
				const { matches } = row.suggestion;
				setting.descEl.createDiv({
					text: `Suggested — ${matches} episode${matches === 1 ? '' : 's'} of this podcast link to videos in this playlist.`,
				});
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
