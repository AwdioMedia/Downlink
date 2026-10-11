// Opening Downlink's own tab in the Settings window, shared by the dashboard's settings button, its
// YouTube tile and the "Open settings" command so the three can't drift.

import { App, Notice } from 'obsidian';
import type DownlinkPlugin from '../main';
import type { SettingsTabId } from '../settings';

// `app.setting` (the Settings window controller) is an undocumented internal — not in
// obsidian.d.ts — so it's typed loosely here and every call is optional-chained. If a future
// Obsidian version renames/removes it, this tells the user where to go by hand rather than
// throwing; see CLAUDE.md's "Obsidian internals gotchas" for the same pattern elsewhere.
type AppWithSettings = App & {
	setting?: {
		open?: () => void;
		openTabById?: (id: string) => void;
	};
};

/**
 * Opens the Settings window and switches it to Downlink's tab — on `tab` where one is given, and
 * otherwise wherever the user last left it.
 *
 * The tab is chosen before `openTabById`, which is what calls `display()`, so it opens drawn on the
 * right tab rather than redrawing onto it.
 */
export function openPluginSettings(plugin: DownlinkPlugin, tab?: SettingsTabId): void {
	const settingModal = (plugin.app as AppWithSettings).setting;
	if (!settingModal?.open || !settingModal.openTabById) {
		new Notice('Downlink: open Settings → Community plugins → Downlink.');
		return;
	}
	if (tab) plugin.settingTab.showTab(tab);
	settingModal.open();
	settingModal.openTabById(plugin.manifest.id);
}
