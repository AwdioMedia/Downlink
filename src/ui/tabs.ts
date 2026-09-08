// The tab bar Downlink draws over a list of things it could be showing: the dashboard's feeds
// filter, and the source tabs over both add-feed fields.
//
// One builder rather than one per surface, for the reason renderSwitch is one builder: they are the
// same gesture in three places, and two tab bars in one plugin that don't look alike read as two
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
