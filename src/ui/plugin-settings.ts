// Opening Downlink's own tab in the Settings window, shared by the dashboard's settings button
// and the "Open settings" command so the two can't drift.

import { App, Notice } from 'obsidian';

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

/** Opens the Settings window and switches it to Downlink's tab. */
export function openPluginSettings(app: App, pluginId: string): void {
	const settingModal = (app as AppWithSettings).setting;
	if (!settingModal?.open || !settingModal.openTabById) {
		new Notice('Downlink: open Settings → Community plugins → Downlink.');
		return;
	}
	settingModal.open();
	settingModal.openTabById(pluginId);
}
