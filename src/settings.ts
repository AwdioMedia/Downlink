import { App, PluginSettingTab, Setting } from 'obsidian';
import DownlinkPlugin from './main';

export interface DownlinkSettings {
	preferStandardVideoOverHls: boolean;
	/** Shared folder holding every channel/show-level note, keeping them out of episode folders. */
	channelNotesFolder: string;
}

export const DEFAULT_SETTINGS: DownlinkSettings = {
	preferStandardVideoOverHls: false,
	channelNotesFolder: 'Downlink',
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
