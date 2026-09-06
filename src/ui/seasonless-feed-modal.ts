// Shown when a user asks for a show's episodes to be filed by season and the feed turns out to
// publish none — neither `<itunes:season>` nor `<podcast:season>` on any item.
//
// Filing a seasonless show by season isn't destructive: every episode resolves to no folder and lands
// in the show's own folder, which is exactly what Flat does. But it looks like the setting silently
// did nothing, and the user would have no way to tell whether Downlink had failed or the publisher
// had. So the choice is handed back with the reason, before anything is created.
//
// Deliberately no "Use default" here. The default is what just failed for this show; offering it back
// would be offering the answer that doesn't work. Whatever is picked is stored as an explicit
// override on the feed for the same reason.
//
// Promise-returning rather than callback-shaped like stop-monitoring-modal.ts, because addFeed has to
// *wait* on the answer mid-flow. Dismissing it — Escape, the close button, clicking away — resolves
// undefined, which cancels the add rather than filing the show some way nobody chose.

import { App, Modal, Setting } from 'obsidian';
import { DownlinkSubfolderStructure } from '../types';
import { SUBFOLDER_STRUCTURE_OPTIONS } from '../feeds/subfolders';

class SeasonlessFeedModal extends Modal {
	private choice: DownlinkSubfolderStructure | undefined;

	constructor(
		app: App,
		private readonly title: string,
		private readonly resolve: (structure: DownlinkSubfolderStructure | undefined) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: this.title });
		contentEl.createEl('p', {
			text:
				'This podcast does not have season metadata in its feed. ' +
				'Please choose a different subfolder structure.',
		});

		new Setting(contentEl).setName('Organize subfolders by').addDropdown((dropdown) => {
			// Every structure except the one that just failed. Read off the shared list rather than
			// spelled here, so a fourth structure appears in this modal without being remembered.
			for (const option of SUBFOLDER_STRUCTURE_OPTIONS) {
				if (option.value === 'seasons') continue;
				dropdown.addOption(option.value, option.label);
			}
			// Seeded to whatever the dropdown settled on, so confirming without touching it does the
			// visible thing rather than nothing.
			this.choice = dropdown.getValue() as DownlinkSubfolderStructure;
			dropdown.onChange((value) => {
				this.choice = value as DownlinkSubfolderStructure;
			});
		});

		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText('Add podcast')
					.setCta()
					.onClick(() => {
						this.resolve(this.choice);
						// Resolved first, then closed: onClose resolves undefined for every other way
						// out of this dialog, and the promise keeps whichever answer arrives first.
						this.close();
					}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
		// Harmless after a confirmed choice — a promise keeps its first settlement — and the only
		// thing that answers Escape, the close button, and a click outside.
		this.resolve(undefined);
	}
}

/**
 * Asks the user to re-choose, resolving undefined if they'd rather not add the podcast at all.
 *
 * Passed into addFeed as a callback so the feeds layer never imports a modal — the same separation
 * `AddFeedOptions.network` keeps, where the UI reports a choice and addFeed acts on it.
 */
export function promptSeasonlessStructure(app: App, title: string): Promise<DownlinkSubfolderStructure | undefined> {
	return new Promise((resolve) => {
		new SeasonlessFeedModal(app, title, resolve).open();
	});
}
