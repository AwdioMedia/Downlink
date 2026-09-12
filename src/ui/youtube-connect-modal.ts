// The dialog that stands in for the browser while a YouTube connection is being made — see
// src/feeds/youtube-oauth.ts for the sequence it waits on.
//
// The whole exchange happens in the user's browser and on a loopback port; the dialog exists so the
// wait has somewhere to be cancelled from, and so a browser that didn't open (a kiosk, a broken default
// handler) leaves the user a link to copy rather than a settings tab that appears to have done nothing.
// The link carries only public values: the client id, the redirect port, a random state and a PKCE
// challenge. Closing the dialog is cancelling — core's own Escape-to-close is left alone for that
// reason, which also keeps this clear of the modal-scope gotcha CLAUDE.md records.

import { App, Modal, Notice, Setting } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkYouTubeAccount } from '../types';
import { YouTubeOAuthError, accountLabel, startYouTubeConnection } from '../feeds/youtube-oauth';

/**
 * Connects a YouTube account, with the dialog up while the browser does its part. Resolves with the
 * account, or undefined when the attempt was cancelled or failed — every failure has already been
 * reported in a Notice, so the caller only needs to redraw.
 */
export async function connectYouTubeAccount(plugin: DownlinkPlugin): Promise<DownlinkYouTubeAccount | undefined> {
	const controller = new AbortController();
	const modal = new YouTubeConnectModal(plugin.app, () => controller.abort());
	modal.open();

	try {
		const account = await startYouTubeConnection(plugin, {
			signal: controller.signal,
			onBrowserOpened: (url) => modal.showLink(url),
		});
		new Notice(`Downlink: connected to YouTube as ${accountLabel(account)}.`);
		return account;
	} catch (error) {
		if (error instanceof YouTubeOAuthError) {
			if (error.code !== 'cancelled') new Notice(`Downlink: ${error.message}`, 10000);
		} else {
			new Notice(`Downlink: couldn't connect to YouTube — ${error instanceof Error ? error.message : String(error)}`, 10000);
		}
		return undefined;
	} finally {
		modal.finish();
	}
}

class YouTubeConnectModal extends Modal {
	private finished = false;
	private linkSetting?: Setting;

	constructor(
		app: App,
		private readonly onCancel: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: 'Connect to YouTube' });
		contentEl.createEl('p', {
			text:
				'Finish signing in with Google in your browser. Choose the account — or brand account — that manages ' +
				'the channel whose captions you want, and leave the YouTube permission ticked.',
		});

		// Drawn hidden until the URL exists. `hide()`/`show()` set an inline display, which is what a
		// `.setting-item`'s own flex display needs — the `hidden` attribute alone wouldn't take.
		this.linkSetting = new Setting(contentEl)
			.setName('Sign-in link')
			.setDesc("If your browser didn't open, copy the link and open it yourself.");
		this.linkSetting.settingEl.hide();

		new Setting(contentEl).addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()));
	}

	showLink(url: string): void {
		const setting = this.linkSetting;
		if (!setting) return;
		setting.addButton((button) =>
			button.setButtonText('Copy link').onClick(async () => {
				await navigator.clipboard.writeText(url);
				new Notice('Downlink: sign-in link copied.');
			}),
		);
		setting.settingEl.show();
	}

	/** Closes without cancelling — the attempt has already ended, one way or the other. */
	finish(): void {
		this.finished = true;
		this.close();
	}

	onClose(): void {
		if (!this.finished) this.onCancel();
		this.contentEl.empty();
	}
}
