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

import { Modal, Scope, setIcon } from 'obsidian';

export interface ClearButtonOptions {
	/** The button's accessible name, which is its tooltip too. */
	label?: string;
	/** Runs once the input has been emptied, for a control with state of its own to empty with it. */
	onClear?: () => void;
}

/** What a caller keeps hold of: the two things it may need to do to a field it doesn't own. */
export interface ClearButtonHandle {
	/**
	 * Re-reads the field, for a caller that changes the input's value itself.
	 *
	 * The button is hidden while the field is empty, since a control whose only effect would be to
	 * do nothing is a target that shouldn't be there to press.
	 */
	sync: () => void;
	/** Empties the field exactly as pressing the button does. False when it was already empty —
	 *  which is what tells an Escape handler there's nothing here to answer with. */
	clear: () => boolean;
}

/** Puts a clear button at the end of `input`, inside a box the two share. */
export function addClearButton(input: HTMLInputElement, options: ClearButtonOptions = {}): ClearButtonHandle {
	const parent = input.parentElement;
	// Nothing to wrap the input in, so there's nowhere to put the button. Degrades to the plain field
	// the caller already has rather than throwing.
	if (!parent) return { sync: () => undefined, clear: () => false };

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

	const clear = (): boolean => {
		if (input.value === '') return false;
		input.value = '';
		options.onClear?.();
		sync();
		// Back where the user was: clearing a field is the start of typing the next thing into it,
		// not a way of leaving it.
		input.focus();
		return true;
	};

	input.addEventListener('input', sync);
	button.addEventListener('click', () => clear());

	// Escape is the same gesture from the keyboard, and it runs the same `clear` so the two can never
	// come to mean different things. Guarded on there being something to clear: an empty field has
	// nothing to answer with, and a key that swallows itself to do nothing is worse than one that
	// falls through.
	input.addEventListener('keydown', (evt: KeyboardEvent) => {
		if (evt.key !== 'Escape' || evt.isComposing || !clear()) return;
		// Chromium empties an `<input type="search">` on Escape by itself and tells nothing behind it,
		// so the default has to go — otherwise the field is cleared by two routes and only one of them
		// reaches `onClear`. Not prevented when there was nothing to clear: a key that swallows itself
		// to do nothing is worse than one that falls through.
		evt.preventDefault();
	});
	sync();

	return { sync, clear };
}

/**
 * Makes Escape empty a modal's field before it closes the modal: one press clears, a second closes.
 *
 * A dialog opened to type into is a dialog where Escape has two plausible meanings, and the
 * destructive one shouldn't be first — a mistyped search term costs a press to fix, where a closed
 * dialog costs everything else the user had already chosen in it. Emptied, the field says so, and
 * the next press does what Escape has always done here.
 *
 * `clear` is called at press time rather than handed a control, because the field is built in
 * `onOpen` — and, in the Add feed dialog, rebuilt whenever the feed type changes. It reports whether
 * there was anything to clear; false is what makes this press the closing one.
 *
 * It replaces the modal's scope rather than registering on it. `Scope.handleKey` takes the *first*
 * registration matching a key and stops there, and `Modal`'s own constructor has already claimed
 * Escape for close, so anything added afterwards would never be reached. Standing in for that scope
 * loses nothing: Escape is the only key core puts on it, and it's deliberately parentless — no
 * global hotkey fires while a dialog is open. Verified against obsidian.asar.
 *
 * Call it from the modal's constructor. `open()` pushes whatever `scope` holds at that moment and
 * `close()` pops it by identity, so a swap made any later would leave core's scope active and this
 * one unreachable.
 */
export function clearBeforeClose(modal: Modal, clear: () => boolean): void {
	modal.scope = new Scope();
	modal.scope.register([], 'Escape', (evt) => {
		// Core's own handler stands down for a default that's already been prevented. Nothing in
		// Obsidian runs before this — the keymap listens on `window` in the capture phase — but the
		// deference is core's behavior and there's no reason to drop it here.
		if (evt.defaultPrevented) return true;
		// `false` is what makes the keymap call `stopPropagation()`, which is why the field's own
		// Escape listener doesn't also fire: inside a dialog this is the one route, and it runs
		// wherever the focus happens to be rather than only in the field itself.
		if (clear()) return false;
		modal.close();
		return false;
	});
}
