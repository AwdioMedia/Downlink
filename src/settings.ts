import { App, Notice, PluginSettingTab, SecretComponent, Setting } from 'obsidian';
import DownlinkPlugin from './main';
import { REFRESH_INTERVAL_OPTIONS } from './feeds/refresh-scheduler';

export interface DownlinkSettings {
	preferStandardVideoOverHls: boolean;
	/** Shared folder holding every channel/show-level note, keeping them out of episode folders. */
	channelNotesFolder: string;
	/** Default minutes between automatic feed refreshes; individual feeds can override this. */
	refreshIntervalMinutes: number;
	/**
	 * ID of the Obsidian keychain secret holding the user's YouTube Data API v3 key — a reference,
	 * never the key itself. The key lives in Obsidian's own encrypted secret storage (Settings →
	 * Keychain), so it stays out of this plugin's data.json and out of vault sync. Required for all
	 * YouTube ingestion; see src/feeds/youtube-api.ts.
	 */
	youtubeApiKeySecretId: string;
}

export const DEFAULT_SETTINGS: DownlinkSettings = {
	preferStandardVideoOverHls: false,
	channelNotesFolder: 'Downlink',
	refreshIntervalMinutes: 1440,
	youtubeApiKeySecretId: '',
};

export class DownlinkSettingTab extends PluginSettingTab {
	plugin: DownlinkPlugin;

	constructor(app: App, plugin: DownlinkPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();

		new Setting(containerEl).setName('Feeds').setHeading();

		new Setting(containerEl)
			.setName('Refresh interval')
			.setDesc(
				'How often Downlink automatically checks feeds for new episodes/videos, in addition to ' +
					'checking on startup. Individual feeds can override this from their own settings.',
			)
			.addDropdown((dropdown) => {
				for (const option of REFRESH_INTERVAL_OPTIONS) {
					dropdown.addOption(String(option.value), option.label);
				}
				dropdown.setValue(String(this.plugin.settings.refreshIntervalMinutes)).onChange(async (value) => {
					this.plugin.settings.refreshIntervalMinutes = Number(value);
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl).setName('YouTube').setHeading();

		const linkedSecretId = this.plugin.settings.youtubeApiKeySecretId;
		const hasSecrets = (this.app.secretStorage?.listSecrets() ?? []).length > 0;

		const apiKeySetting = new Setting(containerEl).setName('Data API key').setDesc(
			createFragment((desc) => {
				desc.appendText(
					'Required to add or refresh YouTube channels. Downlink uses it to read channel ' +
						'metadata (avatar, handle, description, subscriber and video counts) that ' +
						"YouTube's public RSS feed doesn't carry. Create a key in the Google Cloud " +
						'console with the YouTube Data API v3 enabled, then store it under ' +
						'Settings → Keychain and link it here.',
				);
				if (!hasSecrets) {
					desc.createEl('br');
					desc.createSpan({
						cls: 'downlink-setting-warning',
						text: 'No API keys found in your keychain. Add your key under Settings → Keychain, then return here to link it.',
					});
				} else if (linkedSecretId) {
					// Named explicitly because the control only shows the masked value — without this
					// there's no way to tell which keychain entry a vault is pointed at, which matters
					// as soon as a user keeps more than one key (personal vs. work project).
					desc.createEl('br');
					desc.appendText('Linked to keychain secret ');
					desc.createEl('code', { text: linkedSecretId });
					desc.appendText('.');
				}
			}),
		);

		if (!hasSecrets) {
			// Deliberately not a SecretComponent. Its button jumps straight to Obsidian's "Add
			// secret" dialog when the keychain is empty, which drops the user into a create form
			// they didn't ask for; linking is meant to be a choice among keys they already hold.
			// Send them to the keychain instead, where creating a secret is the obvious action.
			apiKeySetting.addButton((button) =>
				button.setButtonText('Open keychain').onClick(() => this.openKeychainSettings()),
			);
		} else {
			// Obsidian's own keychain control: it renders the masked value with a reveal toggle, an
			// unlink button, and a picker over the vault's existing secrets. Attached via
			// addComponent since Setting has no addSecret() builder.
			apiKeySetting.addComponent((el) => {
				const secret = new SecretComponent(this.app, el)
					.setValue(linkedSecretId)
					// The declared callback type is (value: string), but the component passes null
					// when the user unlinks via the X — hence the wider parameter type here.
					.onChange((secretId: string | null) => {
						this.plugin.settings.youtubeApiKeySecretId = secretId ?? '';
						// Re-render so the description above tracks the change; the component itself
						// has already repainted its own masked value by this point.
						void this.plugin.saveSettings().then(() => this.display());
					});

				// Obsidian labels the button "Link..." — the ellipsis is its convention for "opens a
				// dialog", but the button is relabelled by touching its DOM because SecretComponent
				// exposes no way to set it. Matched on the trailing ellipsis rather than the whole
				// label, so the "Change" state (no ellipsis) and other locales pass through untouched.
				const buttonEl = el.querySelector('button');
				if (buttonEl?.textContent) buttonEl.textContent = buttonEl.textContent.replace(/(\.\.\.|…)$/, '');

				return secret;
			});
		}

		new Setting(containerEl).setName('Advanced').setHeading();

		new Setting(containerEl)
			.setName('Prefer standard video over HLS')
			.setDesc(
				'Play standard MP4 video even when an HLS stream is available from the feed. ' +
					'By default, Downlink prefers HLS for smoother streaming.',
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.preferStandardVideoOverHls)
					.onChange(async (value) => {
						this.plugin.settings.preferStandardVideoOverHls = value;
						await this.plugin.saveSettings();
					}),
			);

		// TODO(download-to-disc): a future "Download content locally" toggle belongs here,
		// under this same Advanced settings section, with a warning that it will consume
		// disc space. Not implemented yet — see CLAUDE.md's Media Playback section.
	}

	/**
	 * Switches the already-open settings modal to its Keychain tab.
	 *
	 * `app.setting` and `openTabById` are undocumented internals (not in obsidian.d.ts), so this
	 * degrades to telling the user where to go rather than throwing if either ever disappears.
	 * The tab's id is the literal 'keychain' — verified against obsidian-1.13.6.asar.
	 */
	private openKeychainSettings(): void {
		const settingModal = (this.app as App & { setting?: { openTabById?(id: string): unknown } }).setting;
		if (settingModal?.openTabById) {
			settingModal.openTabById('keychain');
			return;
		}
		new Notice('Downlink: open Settings → Keychain to add your YouTube API key.');
	}
}
