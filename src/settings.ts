import { App, PluginSettingTab, Setting } from 'obsidian';
import DownlinkPlugin from './main';
import { REFRESH_INTERVAL_OPTIONS } from './feeds/refresh-scheduler';

export interface DownlinkSettings {
	preferStandardVideoOverHls: boolean;
	/** Shared folder holding every channel/show-level note, keeping them out of episode folders. */
	channelNotesFolder: string;
	/** Default minutes between automatic feed refreshes; individual feeds can override this. */
	refreshIntervalMinutes: number;
}

export const DEFAULT_SETTINGS: DownlinkSettings = {
	preferStandardVideoOverHls: false,
	channelNotesFolder: 'Downlink',
	refreshIntervalMinutes: 1440,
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
}
