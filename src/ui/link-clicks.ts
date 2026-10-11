// Clicking and right-clicking the links Downlink draws itself.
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
//
// The right button is the same story one step further along. Obsidian has no global handler for it
// either, so a link in plugin view DOM had no context menu at all — right-clicking one did nothing,
// while the identical link in the properties panel offers "Open in new tab", "Copy path", "Reveal
// file in navigation" and the rest. Core builds those two menus itself and exposes the builders, so
// nothing here reimplements them: the menus below *are* Obsidian's, item for item, including whatever
// other plugins have added to them.

import { App, Keymap, Menu, Notice, PaneType, Workspace } from 'obsidian';
import { ProseSegment } from '../utils/html-text';
import { httpUrl } from '../utils/urls';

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

/**
 * The section order core declares before it fills a link menu, copied verbatim from the properties
 * panel's own contextmenu handler.
 *
 * A menu with no declared sections appends each one as its first item arrives, so the groups would
 * otherwise come out in whatever order the `file-menu` listeners happen to fire in — the file
 * explorer's "Move file to" landing above core's "Open in new tab", say. Declaring the order up front
 * is what makes these menus read as the ones everywhere else in the app.
 */
const LINK_MENU_SECTIONS = [
	'title',
	'correction',
	'spellcheck',
	'open',
	'selection',
	'clipboard',
	'action',
	'view',
	'info',
	'',
	'danger',
];

/**
 * `Menu.addSections` is an undocumented internal — it isn't in `obsidian.d.ts`, though it's what core
 * itself calls here. It only orders groups that are being added anyway, so a build without it loses
 * the ordering and nothing else, which is why this no-ops rather than throwing.
 */
function addMenuSections(menu: Menu): void {
	(menu as Menu & { addSections?: (sections: string[]) => unknown }).addSections?.(LINK_MENU_SECTIONS);
}

/**
 * Opens Obsidian's own context menu for an internal link — the note-level one: open in a new
 * tab/split/window, rename, move, copy path, reveal in navigation.
 *
 * `Workspace.handleLinkContextMenu` is public API and does all of it, including triggering the
 * `file-menu` event that the file explorer and any other plugin hang their items off. A link whose
 * target doesn't resolve yet gets core's "Create file" item instead, which is deliberate: that's what
 * the same link does in a note, and this menu's whole job is to be the same menu.
 *
 * `Menu.forEvent` rather than `new Menu()`: it prevents the event's default, memoizes one menu per
 * event, and shows it at the pointer on the next tick. The memoizing is what lets a right-click land
 * on nested targets — a linked row inside a linked card — and produce one menu rather than two.
 */
export function showInternalLinkMenu(app: App, evt: MouseEvent, target: string, sourcePath: string): void {
	// handleLinkContextMenu would return false and leave forEvent to show an empty menu at the
	// pointer, so the guard has to come first.
	if (!target) return;

	const menu = Menu.forEvent(evt);
	addMenuSections(menu);
	app.workspace.handleLinkContextMenu(menu, target, sourcePath);
}

/**
 * The same, for a link that leaves the vault: "Open link in default browser", "Copy URL", and "Open
 * link in Web Viewer" when that core plugin is enabled.
 *
 * Core's builder for this one — `handleExternalLinkContextMenu` — is an undocumented internal, so it's
 * called through a soft check with a hand-built menu behind it. The fallback is worth the duplication
 * where a silent no-op wouldn't be: this is the menu on a show's funding button, and a right-click
 * that does nothing is exactly the state this file exists to fix. It triggers `url-menu` itself so
 * other plugins' items survive the fallback too.
 */
export function showExternalLinkMenu(app: App, evt: MouseEvent, url: string): void {
	if (!isExternalMenuUrl(url)) return;

	const menu = Menu.forEvent(evt);
	addMenuSections(menu);

	const workspace = app.workspace as Workspace & {
		handleExternalLinkContextMenu?: (menu: Menu, url: string) => boolean;
	};
	if (workspace.handleExternalLinkContextMenu?.(menu, url)) return;

	menu.addItem((item) =>
		item
			.setSection('open')
			.setTitle('Open link in default browser')
			.setIcon('lucide-globe-2')
			.onClick(() => window.open(url, '_blank')),
	);
	menu.addItem((item) =>
		item
			.setSection('info')
			.setTitle('Copy URL')
			.setIcon('lucide-link')
			.onClick(() =>
				void navigator.clipboard.writeText(url).then(
					() => new Notice('Downlink: URL copied to clipboard.'),
					() => new Notice('Downlink: could not write to the clipboard.'),
				),
			),
	);

	app.workspace.trigger('url-menu', menu, url);
}

/**
 * Which schemes get an external menu. `http(s)` is what Downlink's own buttons carry, and `mailto:`
 * is what a publisher's show notes routinely carry — both of which core's builder handles.
 *
 * Everything else is refused rather than passed along, for the reason `externalUrl` in
 * active-note-sync.ts refuses it: this is a string a stranger published in an XML file, heading for
 * `window.open` in a renderer with Node integration.
 */
function isExternalMenuUrl(url: string): boolean {
	return /^(https?|mailto):/i.test(url);
}

/** Wires an anchor Downlink drew to an internal note so right-clicking it opens the note's menu. */
export function onInternalLinkContextMenu(
	el: HTMLElement,
	app: App,
	link: { target: string; sourcePath: string },
): void {
	el.addEventListener('contextmenu', (evt) => showInternalLinkMenu(app, evt, link.target, link.sourcePath));
}

/** Wires an anchor Downlink drew to somewhere outside the vault so right-clicking it opens the URL menu. */
export function onExternalLinkContextMenu(el: HTMLElement, app: App, url: string): void {
	el.addEventListener('contextmenu', (evt) => showExternalLinkMenu(app, evt, url));
}

/**
 * A run of `http(s)://` in plain text. Deliberately greedy to the next whitespace: a YouTube
 * description's links carry query strings ("?utm_campaign=show_yt&utm_medium=multimedia"), and a
 * pattern that stopped at the first `&` or `=` would hand back a link to the wrong page.
 */
const URL_PATTERN = /https?:\/\/\S+/g;

/**
 * Characters trimmed off the end of a match before it's treated as a URL. A link at the end of a
 * sentence is followed by that sentence's punctuation, not by part of its path, and `\S+` has no way
 * to tell them apart. Whatever comes off goes back as text, so the description reads as written.
 */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>"']+$/;

/**
 * Writes plain text into an element, turning the `http(s)` URLs in it into working links.
 *
 * This is the case where Downlink has to draw the anchor as well as wire it: the text is a channel
 * description published as plain text, so there is no markup to render and no anchors to annotate —
 * but it is mostly links, and they are exactly what someone reading it wants to follow.
 *
 * Appended as text nodes rather than as markup, and never through `innerHTML`: it's a string a
 * stranger typed into their own channel. That also keeps `white-space: pre-wrap` working, so the
 * author's own line breaks survive.
 *
 * Only URLs are linked — not `#hashtags`, not `@mentions`, not timestamps. There is no destination
 * Downlink could point those at without inventing one.
 */
export function renderTextWithLinks(el: HTMLElement, text: string, app: App): void {
	let cursor = 0;

	// Module-level and global, so lastIndex has to be reset before each walk.
	URL_PATTERN.lastIndex = 0;
	for (let match = URL_PATTERN.exec(text); match !== null; match = URL_PATTERN.exec(text)) {
		const trimmed = match[0].replace(TRAILING_PUNCTUATION, '');
		// The same guard every publisher-supplied URL passes: a `javascript:` scheme in a renderer
		// with Node integration is a real hazard. A match that fails it falls through to the text
		// below rather than being dropped — the description has to still read as its author wrote it.
		const url = httpUrl(trimmed);
		if (!url) continue;

		if (match.index > cursor) el.appendText(text.slice(cursor, match.index));

		// A real href with target="_blank", so the left and middle buttons work natively and are
		// deliberately left unwired; only the right button needs help. The title carries the
		// destination like every other external link Downlink draws.
		const linkEl = el.createEl('a', {
			text: url,
			href: url,
			attr: { target: '_blank', rel: 'noopener noreferrer', title: url },
		});
		onExternalLinkContextMenu(linkEl, app, url);

		cursor = match.index + trimmed.length;
	}

	if (cursor < text.length) el.appendText(text.slice(cursor));
}

/**
 * Writes flattened HTML prose into an element: the text as text, each segment that was an anchor
 * as an anchor, and the bare URLs in the rest linked the way renderTextWithLinks links them.
 *
 * The listing's show notes come through htmlToProse rather than as HTML, so nothing a publisher
 * wrote is rendered as markup — but their anchors are the one part of the markup that carried
 * something the words don't, and this is where the destination gets put back. The same gate and
 * the same anchor shape as every other external link Downlink draws; a segment whose href fails the
 * gate is drawn as its words, so the notes still read as written.
 */
export function renderProse(el: HTMLElement, segments: ProseSegment[], app: App): void {
	for (const segment of segments) {
		const url = segment.href === undefined ? undefined : httpUrl(segment.href);
		if (!url) {
			renderTextWithLinks(el, segment.text, app);
			continue;
		}
		const linkEl = el.createEl('a', {
			text: segment.text,
			href: url,
			attr: { target: '_blank', rel: 'noopener noreferrer', title: url },
		});
		onExternalLinkContextMenu(linkEl, app, url);
	}
}
