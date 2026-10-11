// The tab bar Downlink draws over a list of things it could be showing: the dashboard's feeds
// filter, the source tabs over both add-feed fields, and the tabs Downlink's settings and a feed's
// settings modal are split into.
//
// One builder rather than one per surface, for the reason renderSwitch is one builder: they are the
// same gesture in five places, and two tab bars in one plugin that don't look alike read as two
// different plugins. It's deliberately *not* the Preview panel's section tabs — those carry sticky
// positioning and the rule dividing that panel's fixed half from its scrolling prose, which are
// facts about that panel rather than about tabs. They share the look and nothing else.
//
// The caller owns which tab is active and what selecting one does; this draws the row and reports
// clicks.

/** One tab. `T` is whatever the caller keys its own state by — a feed filter, a search source id. */
export interface TabSpec<T> {
	value: T;
	label: string;
	/** Drawn faintly after the label, where the tab is counting what it would show. */
	count?: number;
}

/**
 * Draws `tabs` into a tablist of its own inside `host`, marking `active` and calling `onSelect` for
 * any other tab that's clicked.
 *
 * **Nothing is drawn for a single tab**, and that rule is doing real work at two call sites: the
 * feeds list has no bar until there's a feed to filter, and the add-feed field has none for a feed
 * type with one way in — a tab bar offering one choice is a control that can't be used. Preview's
 * chapters tabs already follow it.
 */
export function renderTabs<T>(
	host: HTMLElement,
	tabs: TabSpec<T>[],
	active: T,
	onSelect: (value: T) => void,
): void {
	if (tabs.length < 2) return;

	const tabsEl = host.createDiv({ cls: 'downlink-tabs', attr: { role: 'tablist' } });

	for (const tab of tabs) {
		const isActive = tab.value === active;
		const tabEl = tabsEl.createEl('button', {
			cls: 'downlink-tab',
			text: tab.label,
			attr: {
				type: 'button',
				role: 'tab',
				'aria-selected': String(isActive),
				// The count is a span of its own, so without this a screen reader announces a bare
				// "PODCASTS" and drops the number.
				'aria-label': tab.count === undefined ? tab.label : `${tab.label} (${tab.count})`,
			},
		});
		if (tab.count !== undefined) tabEl.createSpan({ cls: 'downlink-tab-count', text: ` (${tab.count})` });
		tabEl.toggleClass('is-active', isActive);
		tabEl.addEventListener('click', () => {
			if (tab.value === active) return;
			onSelect(tab.value);
		});
	}
}

/**
 * Lets a sticky bar stick to the top edge of whatever it scrolls in, not to a line below it.
 *
 * Sticky `top: 0` holds an element at its scroll container's edge *inset by that container's own
 * padding*, so a scroller with top padding leaves a strip above the stuck bar that rows scroll up
 * through and show in — Obsidian pads the Settings content area by about 32px. The bar is told the
 * padding (`--downlink-scroller-padding-top`) and its `top` is that much negative, so it rides up
 * through the strip and sticks flush with the edge. Measured rather than written into the
 * stylesheet, because which element scrolls and how much padding it has are Obsidian's and a
 * theme's to change.
 */
export function stickToScrollerTop(el: HTMLElement): void {
	const measure = (): void => {
		if (!el.isConnected) return;
		for (let node = el.parentElement; node; node = node.parentElement) {
			const style = window.getComputedStyle(node);
			// What sticky itself counts as the container: the nearest overflow but visible or clip.
			if (style.overflowY === 'visible' || style.overflowY === 'clip') continue;
			el.style.setProperty('--downlink-scroller-padding-top', style.paddingTop);
			return;
		}
	};
	// A tab can be drawn before Obsidian has put it on screen, and nothing has a computed style yet.
	if (el.isConnected) measure();
	else window.requestAnimationFrame(measure);
}
