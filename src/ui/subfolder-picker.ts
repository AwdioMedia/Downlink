// The "how should this show's episodes be filed?" control, shared by both places a feed can be added
// (the dashboard's inline form and the Add feed modal) so the two can't drift apart — the same
// arrangement, and for the same reason, as network-picker.ts beside it.
//
// Three entries, like the refresh interval and Embed source XML in the feed settings modal: the one
// matching the vault setting names itself "(default)", and picking it writes **nothing** to the feed,
// which is what keeps it following that setting when it changes later. A separate "Use default"
// row above it only duplicated the option it pointed at — see `subfolderStructureChoices`.
//
// State belongs to the caller. The dashboard re-renders its whole view whenever plugin data changes —
// including from a background refresh landing mid-typing — so the picker has to be able to come back
// exactly as the user left it.

import DownlinkPlugin from '../main';
import { DownlinkSubfolderStructure } from '../types';
import { storedSubfolderStructure, subfolderStructureChoices } from '../feeds/subfolders';

export interface SubfolderPickerState {
	/** undefined means inherit the vault default. */
	structure?: DownlinkSubfolderStructure;
}

export function createSubfolderPickerState(): SubfolderPickerState {
	return {};
}

/** What addFeed needs: an explicit structure, or undefined to inherit. */
export function subfolderChoice(state: SubfolderPickerState): DownlinkSubfolderStructure | undefined {
	return state.structure;
}

export function resetSubfolderPickerState(state: SubfolderPickerState): void {
	state.structure = undefined;
}

/** Renders into `container`, which it takes over. */
export function renderSubfolderPicker(
	plugin: DownlinkPlugin,
	container: HTMLElement,
	state: SubfolderPickerState,
	options: { compact?: boolean; showLabel?: boolean } = {},
): void {
	container.empty();
	container.toggleClass('downlink-subfolder-picker', true);
	container.toggleClass('is-compact', options.compact === true);

	// Wrapped in the label rather than paired with it by `for`/`id`: an id would have to be unique
	// across two surfaces that can both be open, and containment makes the text a hit target anyway —
	// the same trick the network picker's checkbox label uses.
	//
	// Dropped in the Add feed modal, where the Setting around this is already titled "Subfolder
	// structure" and a second heading under it would only say the same thing twice.
	const label = container.createEl('label', { cls: 'downlink-subfolder-label' });
	if (options.showLabel !== false) label.createSpan({ text: 'Organize subfolders by:' });

	const select = label.createEl('select', { cls: 'dropdown downlink-subfolder-select' });
	// No option is disabled here the way the feed settings modal disables Season: nothing has been
	// fetched yet, so whether this show publishes seasons isn't knowable. addFeed asks after the fetch
	// and before anything is created — see src/ui/seasonless-feed-modal.ts.
	const vaultDefault = plugin.settings.subfolderStructure;
	for (const option of subfolderStructureChoices(vaultDefault)) {
		select.createEl('option', { text: option.label, attr: { value: option.value } });
	}
	// The structure this feed would be added with, marked default or not — a picker left alone still
	// reports undefined below, so the new feed inherits.
	select.value = state.structure ?? vaultDefault;

	select.addEventListener('change', () => {
		state.structure = storedSubfolderStructure(select.value as DownlinkSubfolderStructure, vaultDefault);
	});
}
