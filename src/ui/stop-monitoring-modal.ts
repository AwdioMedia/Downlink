// Confirmation modal shown when a channel note is deleted (see channel-note-delete-guard.ts) or
// discovered already-orphaned (see main.ts's "Repair note tracking" command). Obsidian's vault
// 'delete' event fires after the file is already gone, so this can't block the deletion itself —
// it only decides whether Downlink also gives up tracking the feed in data.json, or leaves it
// registered pointing at a now-missing note (already safely tolerated: refresh-feed.ts's
// updateChannelNote/updateYouTubeChannelNote both no-op when the channel file can't be found).

import { App, ButtonComponent, Modal, Notice, Setting } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry } from '../types';

export class StopMonitoringModal extends Modal {
	private acknowledged = false;

	/** channelEntry is undefined for a feed discovered already-orphaned with no manifest record
	 *  left to remove (e.g. left behind by a since-fixed bug) — nothing to unregister there but
	 *  the feed itself. */
	constructor(
		app: App,
		private readonly plugin: DownlinkPlugin,
		private readonly feed: DownlinkFeed,
		private readonly channelEntry: DownlinkManifestEntry | undefined,
		private readonly onDone: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: this.feed.title });
		contentEl.createEl('p', {
			text:
				'The channel note for this feed was deleted. Unless it’s restored, Downlink will stop pulling ' +
				'in new episodes for it on refresh. Episode notes already in your vault will not be affected.',
		});

		let confirmButtonRef: ButtonComponent | undefined;

		new Setting(contentEl)
			.setName('I understand, and want Downlink to stop monitoring this feed.')
			.addToggle((toggle) =>
				toggle.setValue(this.acknowledged).onChange((value) => {
					this.acknowledged = value;
					confirmButtonRef?.setDisabled(!value);
				}),
			);

		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((button) => {
				confirmButtonRef = button;
				button
					.setButtonText('Stop monitoring')
					.setDestructive()
					.setCta()
					.setDisabled(!this.acknowledged)
					.onClick(() => void this.confirm());
			});
	}

	onClose(): void {
		this.contentEl.empty();
		this.onDone();
	}

	private async confirm(): Promise<void> {
		const { feedId, title } = this.feed;

		await this.plugin.feedRegistry.unregister(feedId);
		if (this.channelEntry) await this.plugin.manifestStore.unregister(this.channelEntry.downlinkId);
		await this.plugin.activityLog.record({
			feedId,
			feedTitle: title,
			type: 'feed-removed',
			message: `Stopped monitoring "${title}" — channel note was deleted`,
		});

		new Notice(`Downlink: stopped monitoring "${title}".`);
		this.close();
	}
}
