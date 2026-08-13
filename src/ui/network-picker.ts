// The "does this podcast belong to a network?" control, shared by both places a feed can be added
// (the dashboard's inline form and the Add feed modal) so the two can't drift apart.
//
// Shaped after Gmail's "Nest label under" dialog: a checkbox that's **off by default** — independent
// is the common case and the answer a user shouldn't have to give — revealing a list of networks
// they already have, plus a "New network…" entry that turns into a name field. Nothing here creates
// a folder; it only reports a choice, which addFeed acts on.
//
// State belongs to the caller, not to this module. The dashboard re-renders its whole view whenever
// plugin data changes — including from a background refresh landing mid-typing — so the picker has
// to be able to come back exactly as the user left it, the same way the URL field does.

import DownlinkPlugin from '../main';
import { podcastNetworks } from '../feeds/podcast-network';

/** Dropdown value standing for "not one of these — let me name a new one". */
const NEW_NETWORK = ' new';

export interface NetworkPickerState {
	enabled: boolean;
	/** An existing network's folder path, or NEW_NETWORK. */
	selected: string;
	typedName: string;
}

export interface NetworkChoice {
	/** Folder path of an existing network, or the name typed for a new one. '' means independent. */
	network: string;
	/** True when `network` was typed rather than picked, so it's a name and not yet a path. */
	networkIsNew: boolean;
}

export function createNetworkPickerState(): NetworkPickerState {
	return { enabled: false, selected: '', typedName: '' };
}

/**
 * Why this choice can't be submitted yet, or undefined when it's fine.
 *
 * Only one way to get it wrong: asking for a new network and not naming it. That would otherwise
 * resolve to an empty folder name and quietly file the show as independent — the opposite of what
 * the user just said, and invisible until they went looking for the folder.
 */
export function networkChoiceError(state: NetworkPickerState): string | undefined {
	if (!state.enabled || state.selected !== NEW_NETWORK) return undefined;
	return state.typedName.trim() ? undefined : 'name the new podcast network, or uncheck it.';
}

/** What addFeed needs, read from state the caller has been holding. */
export function networkChoice(state: NetworkPickerState): NetworkChoice {
	if (!state.enabled) return { network: '', networkIsNew: false };
	if (state.selected === NEW_NETWORK) return { network: state.typedName, networkIsNew: true };
	return { network: state.selected, networkIsNew: false };
}

/** Renders into `container`, which it takes over and re-renders in place as the choice changes. */
export function renderNetworkPicker(
	plugin: DownlinkPlugin,
	container: HTMLElement,
	state: NetworkPickerState,
	options: { compact?: boolean } = {},
): void {
	const existing = podcastNetworks(plugin);

	const render = () => {
		container.empty();
		container.toggleClass('downlink-network-picker', true);
		container.toggleClass('is-compact', options.compact === true);

		const toggleLabel = container.createEl('label', { cls: 'downlink-network-toggle' });
		const checkbox = toggleLabel.createEl('input', { attr: { type: 'checkbox' } });
		checkbox.checked = state.enabled;
		toggleLabel.createSpan({ text: 'Part of a podcast network' });
		checkbox.addEventListener('change', () => {
			state.enabled = checkbox.checked;
			// Nothing existing to pick from means the only way forward is naming one, so start there
			// rather than showing a dropdown whose only entry is "New network…".
			if (state.enabled && existing.length === 0) state.selected = NEW_NETWORK;
			render();
		});

		if (!state.enabled) return;

		if (existing.length > 0) {
			const select = container.createEl('select', { cls: 'dropdown downlink-network-select' });
			for (const network of existing) select.createEl('option', { text: network, attr: { value: network } });
			select.createEl('option', { text: 'New network…', attr: { value: NEW_NETWORK } });
			select.value = state.selected || existing[0] || NEW_NETWORK;
			state.selected = select.value;
			select.addEventListener('change', () => {
				state.selected = select.value;
				render();
			});
		}

		if (state.selected !== NEW_NETWORK) return;

		const nameInput = container.createEl('input', {
			cls: 'downlink-network-name',
			attr: { type: 'text', placeholder: 'Network name' },
		});
		nameInput.value = state.typedName;
		nameInput.addEventListener('input', () => {
			state.typedName = nameInput.value;
		});
	};

	render();
}
