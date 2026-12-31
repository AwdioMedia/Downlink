// The confirmation shown when either download switch is turned **on** in Settings → Downloads —
// the stop-monitoring modal's shape: a sentence or four, an "I understand" toggle, and a warning
// button that stays dead until the toggle is on.
//
// Every other toggle in that section saves on the click. This one asks first because it is the one
// setting whose cost lands on the disk and on the sync client rather than in a note: an hour of audio
// is 50–100 MB, a video episode a gigabyte, and Obsidian Sync, iCloud and Dropbox will replicate every
// one of them to every device. The statements are the four things a user has to know before saying
// yes, and nothing else — the fine print lives in the README and PRIVACY.md.
//
// Resolves true on confirm and false on cancel or close, so the settings tab can leave the toggle
// exactly where the user left it when they changed their mind.

import { App, ButtonComponent, Modal, Setting } from 'obsidian';

export type DownloadKind = 'episodes' | 'artwork';

export class EnableDownloadsModal extends Modal {
	private acknowledged = false;
	private resolved = false;

	constructor(
		app: App,
		private readonly kind: DownloadKind,
		private readonly resolve: (confirmed: boolean) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		const what = this.kind === 'episodes' ? 'episode files' : 'artwork';
		contentEl.createEl('h2', { text: `Download ${what} into your vault?` });

		const points = contentEl.createEl('ul');
		points.createEl('li', {
			text:
				this.kind === 'episodes'
					? 'New episodes are downloaded as they are ingested, one at a time, a few per refresh. Episodes already in your vault are not, and nor is the catalogue of a show you add later — each show has a “Download back catalogue” button in its own settings for those.'
					: 'New episode art is downloaded as episodes are ingested, and each show you follow gets its cover once, on its next refresh. Art for episodes already in your vault is not — each show has a “Download back catalogue” button in its own settings for that.',
		});
		points.createEl('li', {
			text:
				this.kind === 'episodes'
					? 'This uses disk space: an hour of audio is around 50–100 MB, and a video episode can be a gigabyte or more. If your vault syncs, every file syncs with it. The dashboard’s “On disk” tile keeps count.'
					: 'This uses disk space — a little, a few hundred kilobytes per image. If your vault syncs, every file syncs with it.',
		});
		points.createEl('li', {
			text: 'Each download is a request to the publisher’s server, which counts it the way any podcast app’s download is counted.',
		});
		points.createEl('li', {
			text: 'Turning this off later stops new downloads and removes nothing. Downlink never deletes a file it downloaded.',
		});

		let confirmButton: ButtonComponent | undefined;

		new Setting(contentEl)
			.setName('I understand, and want Downlink to download these files.')
			.addToggle((toggle) =>
				toggle.setValue(this.acknowledged).onChange((value) => {
					this.acknowledged = value;
					confirmButton?.setDisabled(!value);
				}),
			);

		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((button) => {
				confirmButton = button;
				button
					.setButtonText('Turn on')
					.setDestructive()
					.setCta()
					.setDisabled(!this.acknowledged)
					.onClick(() => {
						this.settle(true);
						this.close();
					});
			});
	}

	onClose(): void {
		this.contentEl.empty();
		// Closing by any other route — Escape, the X, a click outside — is a no.
		this.settle(false);
	}

	private settle(confirmed: boolean): void {
		if (this.resolved) return;
		this.resolved = true;
		this.resolve(confirmed);
	}
}

/** Opens the modal and answers whether the user said yes. */
export function confirmEnableDownloads(app: App, kind: DownloadKind): Promise<boolean> {
	return new Promise((resolve) => new EnableDownloadsModal(app, kind, resolve).open());
}
