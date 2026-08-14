// Middle-click-opens-a-new-tab, for the links Downlink draws itself.
//
// Every internal link in Downlink's own views is a hand-wired anchor rather than rendered markdown:
// core's delegated link handler runs on rendered-markdown containers, not on arbitrary plugin view
// DOM, so an anchor left to itself looks like a link and does nothing. That hand-wiring is where the
// middle button got lost — **Chromium fires `auxclick`, not `click`, for any non-primary button**, so
// a listener registered on `click` alone never sees a middle-click at all.
//
// Obsidian's own answer is `HTMLElement.onClickEvent`, which is public API and does exactly one
// thing: registers the listener on both `click` and `auxclick`. Its own property-panel link handler
// then guards on `button === 0 || button === 1`, which is the guard below — `auxclick` also fires for
// the right button, and following a link on right-click would fight the context menu.
//
// `Keymap.isModEvent` needed no help: it already returns `'tab'` for `button === 1`, alongside the
// modifier combinations. It was only ever being handed events that could not have been middle clicks.

import { Keymap, PaneType } from 'obsidian';

/**
 * The two mouse buttons that mean "follow this": primary and middle. Anything else — right button,
 * browser back/forward — reaches an `auxclick` listener too and must not navigate.
 */
export function isLinkClickButton(evt: MouseEvent): boolean {
	return evt.button === 0 || evt.button === 1;
}

/**
 * Wires `el` as a link: `open` is called for a primary or middle click, with the pane type the
 * event asks for — `false` for a plain click, `'tab'` for middle-click or Mod, `'split'` and
 * `'window'` for the Alt and Alt+Shift combinations.
 *
 * The default is prevented before `open` runs, so callers pass their own navigation and never have to
 * remember to. Callers that open in a new tab regardless (the dashboard, whose links should not
 * replace the dashboard itself) can substitute their own default with `|| 'tab'`.
 */
export function onLinkClick(el: HTMLElement, open: (paneType: PaneType | boolean) => void): void {
	el.onClickEvent((evt) => {
		if (!isLinkClickButton(evt)) return;
		evt.preventDefault();
		open(Keymap.isModEvent(evt));
	});
}
