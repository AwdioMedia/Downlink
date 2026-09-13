// The "how should this feed's item notes be filed?" control, shared by both places a feed can be added
// (the dashboard's inline form and the Add feed modal) so the two can't drift apart — the same
// arrangement, and for the same reason, as network-picker.ts beside it.
//
// Drawn for both mediums. A podcast is offered Season, Year and None; a channel Year and None, because
// a video carries no season — and it is offered at all because the moment it matters most is here: the
// refresh that follows an add reads the channel's whole library, so a channel added with Year lands
// already filed rather than landing flat and needing a Reorganize a minute later.
//
// Entries follow the vault setting for this medium: the one matching it names itself "(default)", and
// picking it writes **nothing** to the feed, which is what keeps it following that setting when it
// changes later. A separate "Use default" row above it only duplicated the option it pointed at — see
// `subfolderStructureChoices`.
//
// State belongs to the caller. The dashboard re-renders its whole view whenever plugin data changes —
// including from a background refresh landing mid-typing — so the picker has to be able to come back
// exactly as the user left it.

import DownlinkPlugin from '../main';
import { DownlinkFeedType, DownlinkSubfolderStructure } from '../types';
import {
	storedSubfolderStructure,
	subfolderStructureChoices,
	subfolderStructureOptions,
	vaultSubfolderDefault,
} from '../feeds/subfolders';

export interface SubfolderPickerState {
	/** undefined means inherit the vault default. */
	structure?: DownlinkSubfolderStructure;
}

export function createSubfolderPickerState(): SubfolderPickerState {
	return {};
}

/**
 * What addFeed needs: an explicit structure, or undefined to inherit.
 *
 * Filtered by medium, because one state object serves a form whose feed type the user can flip: a
 * Season picked for a podcast is still in there when they switch to YouTube, and must not be sent as a
 * channel's structure. It is kept rather than cleared, so flipping back restores the choice they made.
 */
export function subfolderChoice(
	state: SubfolderPickerState,
	type: DownlinkFeedType,
): DownlinkSubfolderStructure | undefined {
	const picked = state.structure;
	if (picked === undefined) return undefined;
	return subfolderStructureOptions(type).some((option) => option.value === picked) ? picked : undefined;
}

export function resetSubfolderPickerState(state: SubfolderPickerState): void {
	state.structure = undefined;
}

/** Renders into `container`, which it takes over. */
export function renderSubfolderPicker(
	plugin: DownlinkPlugin,
	container: HTMLElement,
	state: SubfolderPickerState,
	options: { type: DownlinkFeedType; compact?: boolean; showLabel?: boolean },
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
	// and before anything is created — see src/ui/seasonless-feed-modal.ts. A channel needs no such
	// question, since Season isn't in its list at all and Year always files something.
	const vaultDefault = vaultSubfolderDefault(plugin.settings, options.type);
	for (const option of subfolderStructureChoices(options.type, vaultDefault)) {
		select.createEl('option', { text: option.label, attr: { value: option.value } });
	}
	// The structure this feed would be added with, marked default or not — a picker left alone still
	// reports undefined below, so the new feed inherits. Through `subfolderChoice` rather than off the
	// state directly, or a Season held over from a podcast would select nothing at all here.
	select.value = subfolderChoice(state, options.type) ?? vaultDefault;

	select.addEventListener('change', () => {
		state.structure = storedSubfolderStructure(select.value as DownlinkSubfolderStructure, vaultDefault);
	});
}
