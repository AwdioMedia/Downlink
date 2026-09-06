// The "how should this show's episodes be filed?" control, shared by both places a feed can be added
// (the dashboard's inline form and the Add feed modal) so the two can't drift apart — the same
// arrangement, and for the same reason, as network-picker.ts beside it.
//
// A tri-state, like the refresh interval and Embed source XML in the feed settings modal: the first
// entry is "Use default", which writes **nothing** to the feed and is what keeps it following the
// vault setting when that changes later. The three literal structures follow it.
//
// State belongs to the caller. The dashboard re-renders its whole view whenever plugin data changes —
// including from a background refresh landing mid-typing — so the picker has to be able to come back
// exactly as the user left it.

import DownlinkPlugin from '../main';
import { DownlinkSubfolderStructure } from '../types';
import { isSubfolderStructure, SUBFOLDER_STRUCTURE_OPTIONS, subfolderStructureLabel } from '../feeds/subfolders';

/** Dropdown value standing for "whatever the vault setting says" — stored as no value at all. */
const USE_DEFAULT = 'default';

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
	// The default is named rather than left as a bare "Use default", so the row says what will
	// actually happen without the user opening the settings tab to find out.
	select.createEl('option', {
		text: `Use default (${subfolderStructureLabel(plugin.settings.subfolderStructure)})`,
		attr: { value: USE_DEFAULT },
	});
	for (const option of SUBFOLDER_STRUCTURE_OPTIONS) {
		select.createEl('option', { text: option.label, attr: { value: option.value } });
	}
	select.value = state.structure ?? USE_DEFAULT;

	select.addEventListener('change', () => {
		state.structure = isSubfolderStructure(select.value) ? select.value : undefined;
	});
}
