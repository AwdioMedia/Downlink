// Names and creates a podcast network — a folder with a network note in it, ready for shows to be
// added to later. Reachable from the file explorer's toolbar and the command palette.
//
// Networks can also come into being from the add-feed form ("New network…"), which is the path a
// user takes when they already have a show to file. This is the other order: set the network up
// first, then point feeds at it.

import { App, Modal, Notice, Setting } from 'obsidian';
import DownlinkPlugin from '../main';
import { ClearButtonHandle, addClearButton, clearBeforeClose } from './clear-button';
import { createPodcastNetwork } from '../feeds/podcast-network';

export class AddNetworkModal extends Modal {
	private name = '';
	/** The name field's clear button, for the Escape key wired up in the constructor. */
	private nameField?: ClearButtonHandle;

	constructor(app: App, private readonly plugin: DownlinkPlugin) {
		super(app);
		// Escape empties the name before it closes the dialog, as it does in the Add feed one.
		clearBeforeClose(this, () => this.nameField?.clear() ?? false);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: 'Add podcast network' });
		contentEl.createEl('p', {
			cls: 'downlink-modal-status',
			text: "Create a new folder for the podcast network. File newly added podcast feeds under the network's folder.",
		});

		const nameSetting = new Setting(contentEl).setName('Network name').addText((text) =>
			text.setPlaceholder('My podcast network').onChange((value) => {
				this.name = value;
			}),
		);

		// Enter submits, the way it does in Obsidian's own single-field dialogs.
		const input = nameSetting.controlEl.querySelector('input');
		input?.addEventListener('keydown', (evt: KeyboardEvent) => {
			if (evt.key === 'Enter') void this.submit();
		});
		// The same clear button the podcast search carries. TextComponent's onChange doesn't fire for
		// a value set in code, so the name it's tracking has to be emptied here too.
		if (input) {
			this.nameField = addClearButton(input, {
				label: 'Clear name',
				onClear: () => {
					this.name = '';
				},
			});
		}
		input?.focus();

		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText('Create')
					.setCta()
					.onClick(() => void this.submit()),
			);
	}

	onClose(): void {
		// The handle points at a field that's about to be emptied out of the DOM.
		this.nameField = undefined;
		this.contentEl.empty();
	}

	private async submit(): Promise<void> {
		if (!this.name.trim()) {
			new Notice('Downlink: enter a name for the network.');
			return;
		}

		try {
			const note = await createPodcastNetwork(this.plugin, this.name);
			this.close();
			new Notice(`Downlink: created the "${this.name.trim()}" network.`);
			await this.app.workspace.getLeaf(false).openFile(note);
		} catch (error) {
			new Notice(`Downlink: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
