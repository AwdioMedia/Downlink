// Downlink depends on one core plugin, Bases: every folder note's view is a `base` code block (see
// src/feeds/folder-note-base.ts), and with Bases off each one shows as a block of YAML. This module
// says so, at the two moments Bases can be found off: the user switching it off in a session
// Downlink is running in, and Obsidian starting with it already off (switched off while Downlink
// wasn't loaded, on another device whose settings synced over, or by hand in core-plugins.json).
// File explorer, Graph view and Page preview are the other core plugins Downlink touches, and only
// to decorate what's already there; nothing breaks without them, so nothing here watches them.
//
// **Why the dialog says to quit and reopen, not only to turn Bases back on.** Verified against
// obsidian-1.14.4.asar: Bases registers its `base` code-block renderer in `init`, which runs once, at
// app start, whether or not the plugin is enabled, and hands the teardown to the wrapper's
// `register`. Switching Bases off unloads the wrapper, which runs that teardown; switching it back on
// calls `load()`, which never runs `init` again. So after a switch-off, every `base` block stays YAML
// until Obsidian restarts, whatever the toggle says. A vault that started with Bases off still has
// the renderer, and a note opened after Bases goes on renders; a restart is right for both cases, so
// the dialog gives one instruction.
//
// `app.internalPlugins` is undocumented. It's only read here, never written: Downlink never toggles
// a core plugin itself, and the blocks are written whatever state Bases is in. Its `change` event is
// what core's own Core plugins tab redraws on, fired after every enable and disable with the
// plugin's wrapper. Everything is optional-chained, so a future Obsidian that renames it costs the
// warning and nothing else.

import { App, EventRef, Modal, Notice, Setting } from 'obsidian';
import type DownlinkPlugin from '../main';
import { openCorePluginSettings } from './plugin-settings';

const BASES_ID = 'bases';

/** A core plugin's wrapper: `enabled` is the toggle, `instance.id` the plugin's id. */
interface CorePlugin {
	enabled?: boolean;
	instance?: { id?: string };
}

type AppWithCorePlugins = App & {
	internalPlugins?: {
		getPluginById?: (id: string) => CorePlugin | null;
		on?: (name: 'change', callback: (plugin: CorePlugin) => void) => EventRef;
	};
};

export function registerBasesWatch(plugin: DownlinkPlugin): void {
	const corePlugins = (plugin.app as AppWithCorePlugins).internalPlugins;
	let modal: BasesRequiredModal | null = null;
	// Whether the dialog has been shown this session, which is what makes Bases coming back on worth
	// a word: the user has just done the first of the dialog's two steps.
	let warned = false;

	const warn = () => {
		warned = true;
		if (modal) return;
		modal = new BasesRequiredModal(plugin.app, () => {
			modal = null;
		});
		modal.open();
	};

	plugin.app.workspace.onLayoutReady(() => {
		// `=== false`, so an Obsidian without the wrapper says nothing rather than warning.
		if (corePlugins?.getPluginById?.(BASES_ID)?.enabled === false) warn();
	});

	const ref = corePlugins?.on?.('change', (changed) => {
		if (changed?.instance?.id !== BASES_ID) return;
		if (!changed.enabled) {
			warn();
			return;
		}
		modal?.close();
		if (warned) {
			new Notice('Downlink: Bases is back on. Quit Obsidian and open it again so your folder notes show their views.', 10000);
		}
	});
	if (ref) plugin.registerEvent(ref);
}

class BasesRequiredModal extends Modal {
	constructor(
		app: App,
		private readonly onDone: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: 'Downlink needs Bases' });
		contentEl.createEl('p', {
			text:
				'Bases, the Obsidian core plugin, is turned off. Downlink uses it to draw the views in its folder ' +
				'notes — a show’s episodes, a channel’s videos, its playlists and shorts. Without it, those notes ' +
				'show a block of code instead.',
		});

		const steps = contentEl.createEl('ol');
		steps.createEl('li', { text: 'Turn Bases back on in Settings → Core plugins.' });
		steps.createEl('li', {
			text: 'Quit Obsidian and open it again. Your folder notes pick Bases back up when Obsidian restarts.',
		});

		contentEl.createEl('p', {
			text: 'Nothing in your notes has changed. Downlink writes these views whether Bases is on or off.',
		});

		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Not now').onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText('Open core plugins')
					.setCta()
					.onClick(() => {
						this.close();
						openCorePluginSettings(this.app, BASES_ID);
					}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
		this.onDone();
	}
}
