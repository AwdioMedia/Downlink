// A `circle-x` at the trailing end of a text field, the gesture every search box in Obsidian offers:
// emptying a field by selecting its text and deleting it is work a control shouldn't ask for.
//
// It wraps the input it's given rather than building one, so a caller keeps whatever field it
// already had — the podcast search's own `<input type="search">`, or the input inside a Setting's
// TextComponent, which the caller never builds in the first place.
//
// Escape in the field does the same thing, through the same code: it's the keyboard's name for this
// gesture, and a field offering one and not the other is a control that answers half the hands
// reaching for it.

import { setIcon } from 'obsidian';

export interface ClearButtonOptions {
	/** The button's accessible name, which is its tooltip too. */
	label?: string;
	/** Runs once the input has been emptied, for a control with state of its own to empty with it. */
	onClear?: () => void;
}

/**
 * Puts a clear button at the end of `input`, inside a box the two share.
 *
 * Returns a function that re-reads the field, for a caller that changes the input's value itself —
 * the button is hidden while the field is empty, since a control whose only effect would be to do
 * nothing is a target that shouldn't be there to press.
 */
export function addClearButton(input: HTMLInputElement, options: ClearButtonOptions = {}): () => void {
	const parent = input.parentElement;
	// Nothing to wrap the input in, so there's nowhere to put the button. Degrades to the plain field
	// the caller already has rather than throwing.
	if (!parent) return () => undefined;

	// The button is laid over the end of the field rather than placed beside it, so the pair reads as
	// one box; the input reserves the width it covers in CSS.
	const field = createDiv({ cls: 'downlink-clear-field' });
	parent.insertBefore(field, input);
	field.appendChild(input);
	input.addClass('downlink-clearable-input');

	const button = field.createEl('button', {
		cls: 'downlink-clear-button clickable-icon',
		attr: { type: 'button', 'aria-label': options.label ?? 'Clear' },
	});
	setIcon(button, 'circle-x');

	const sync = () => button.toggleClass('downlink-hidden', input.value === '');

	const clear = () => {
		input.value = '';
		options.onClear?.();
		sync();
		// Back where the user was: clearing a field is the start of typing the next thing into it,
		// not a way of leaving it.
		input.focus();
	};

	input.addEventListener('input', sync);
	button.addEventListener('click', clear);

	// Escape is the same gesture from the keyboard, and it runs the same `clear` so the two can never
	// come to mean different things. Guarded on there being something to clear: an empty field has
	// nothing to answer with, and a key that swallows itself to do nothing is worse than one that
	// falls through.
	input.addEventListener('keydown', (evt: KeyboardEvent) => {
		if (evt.key !== 'Escape' || evt.isComposing || input.value === '') return;
		// Chromium empties an `<input type="search">` on Escape by itself and tells nothing behind it,
		// so the default has to go — otherwise the field is cleared by two routes and only one of them
		// reaches `onClear`.
		evt.preventDefault();
		clear();
	});
	sync();

	return sync;
}
