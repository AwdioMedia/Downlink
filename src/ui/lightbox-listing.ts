// The list under a show page's header in the artwork viewer: a podcast's episodes, a channel's
// recent videos. Two columns — the rows on the left (a leader such as "S2 E1", "BONUS" or "SHORT",
// the title, an explicit badge, the facts a row has room for) and, on the right, the selected row
// drawn in full: its artwork, its title, every fact, its description and a link out to it. Clicking
// a row selects it; the first row is selected as the list arrives, so the page never opens onto an
// empty column.
//
// It lives beside ImageLightbox rather than inside it so the viewer stays what it is: a pane per
// thing, arrows between them, Escape out. A pane that carries a listing hands this module a host and
// gets back one function, `ensure`, which the viewer calls once the pane has been looked at for a
// moment — the list is fetched on dwell, never on build, because building happens for every result
// at once and a feed download per result would be the picker fetching the whole directory's worth
// of feeds on the first click.
//
// Nothing here reaches a note. Every field is something the source published, drawn so a user can
// judge a show before adding it, and the feed is fetched again from scratch by addFeed a moment
// later. See CLAUDE.md, "A feed is found by name, not by URL".

import { App } from 'obsidian';
import { onExternalLinkContextMenu, renderProse } from './link-clicks';
import { ProseSegment } from '../utils/html-text';
import { httpUrl } from '../utils/urls';

/** One row. The source builds these out of its own item type, so the viewer never learns what an
 *  episode or a video is. */
export interface ListingItem {
	/** A short uppercase tag in the row's first column: "E12", "S2 E1", "BONUS", "TRAILER", "SHORT". */
	leader?: string;
	title: string;
	/** What the row has room for after the title — a date, a runtime — joined with `·`. */
	facts: string[];
	/** Draws the "E" badge a podcast app draws. */
	explicit?: boolean;
	/** The rest of the facts, shown with `facts` once the row is selected: season, number, type. */
	details: string[];
	/**
	 * The item's own artwork — or the show's, where the item published none, which is what a podcast
	 * app shows in that case too. Drawn only in the detail column: one image per selected row, never
	 * one per row, because a thousand-episode feed would otherwise be a thousand image requests for a
	 * list the user scrolls past. Already gated to http(s) by the source.
	 */
	imageUrl?: string;
	/**
	 * The item's own description as prose — text with its line breaks kept, and the publisher's
	 * links as segments that still know where they go. A function rather than a value because
	 * producing it costs a DOM parse per item (a podcast's is HTML), and a long-running show's feed
	 * carries thousands of items — parsed up front, the list would take seconds to appear for the
	 * sake of descriptions almost none of which get looked at. Called on each selection.
	 */
	description?: () => ProseSegment[] | undefined;
	/** One link out: the episode's page, the video on YouTube. A non-http(s) URL is dropped. */
	link?: { url: string; label: string };
}

export interface LightboxListing {
	/** The line over the list, given the count: "6 episodes", "15 most recent videos". */
	heading: (count: number) => string;
	/**
	 * Fetches the rows. Memoized by whoever built it, so arrowing back to a pane or reopening the
	 * viewer from the same results costs nothing — and a rejected load is *not* memoized there, so
	 * coming back to a feed whose host was having a bad day asks again.
	 */
	load: () => Promise<ListingItem[]>;
}

/** The viewer's handle on a pane's listing: one call, idempotent until it fails. */
export interface ListingHandle {
	ensure(): void;
}

/**
 * Rows drawn per page. A feed is parsed whole, so the rows are all known; what's bounded is the DOM.
 * Two hundred is more than a screen can scroll through before the "Show more" row arrives, and a
 * fraction of what a decade-old daily show would otherwise put on the page at once.
 */
const LISTING_PAGE = 200;

/** Draws the listing's shell into `hostEl` and returns the handle the viewer loads it through. */
export function renderListing(hostEl: HTMLElement, listing: LightboxListing, app: App): ListingHandle {
	const rootEl = hostEl.createDiv('downlink-lightbox-listing');

	let requested = false;

	const ensure = (): void => {
		if (requested) return;
		requested = true;
		rootEl.empty();
		rootEl.createDiv({ cls: 'downlink-lightbox-listing-status', text: 'Loading…' });

		listing.load().then(
			(items) => renderItems(rootEl, listing, items, app),
			(error: unknown) => {
				// Not memoized as failed: the next dwell on this pane asks again, which is the right
				// answer to a host that was down a moment ago.
				requested = false;
				rootEl.empty();
				rootEl.createDiv({
					cls: 'downlink-lightbox-listing-status is-error',
					text: error instanceof Error ? error.message : String(error),
				});
			},
		);
	};

	return { ensure };
}

function renderItems(rootEl: HTMLElement, listing: LightboxListing, items: ListingItem[], app: App): void {
	rootEl.empty();
	if (items.length === 0) {
		rootEl.createDiv({ cls: 'downlink-lightbox-listing-status', text: listing.heading(0) });
		return;
	}
	rootEl.addClass('has-rows');

	const paneEl = rootEl.createDiv('downlink-lightbox-listing-pane');
	paneEl.createDiv({ cls: 'downlink-lightbox-listing-heading', text: listing.heading(items.length) });
	const listEl = paneEl.createDiv({ cls: 'downlink-lightbox-listing-rows', attr: { role: 'list' } });
	// Every leader column gets the width of the longest one, so the titles start on one line down the
	// whole list whether a row reads "E7" or "S12 E100". Counted off the strings rather than measured,
	// the way the chapters list sizes its time column: the viewer may be built before it's on screen,
	// where a measured width comes back zero.
	listEl.style.setProperty('--downlink-listing-leader-width', `${leaderWidth(items)}ch`);

	const detailEl = rootEl.createDiv('downlink-lightbox-listing-detail');

	let selectedEl: HTMLElement | undefined;
	const select = (rowEl: HTMLElement, item: ListingItem): void => {
		if (rowEl === selectedEl) return;
		selectedEl?.removeClass('is-selected');
		selectedEl?.setAttribute('aria-pressed', 'false');
		selectedEl = rowEl;
		rowEl.addClass('is-selected');
		rowEl.setAttribute('aria-pressed', 'true');
		renderDetail(detailEl, item, app);
		detailEl.scrollTop = 0;
	};

	let drawn = 0;
	const drawPage = (): void => {
		const end = Math.min(items.length, drawn + LISTING_PAGE);
		for (; drawn < end; drawn++) {
			const item = items[drawn];
			if (!item) continue;
			const rowEl = renderRow(listEl, item, select);
			// The newest item fills the detail column as the list arrives, the way a podcast app's
			// show page opens onto its latest episode rather than onto an empty pane.
			if (drawn === 0) select(rowEl, item);
		}
		if (drawn >= items.length) return;

		const remaining = items.length - drawn;
		const moreEl = listEl.createEl('button', {
			cls: 'downlink-lightbox-listing-more',
			text: `Show ${Math.min(remaining, LISTING_PAGE)} more`,
			attr: { type: 'button' },
		});
		moreEl.addEventListener('click', () => {
			moreEl.remove();
			drawPage();
		});
	};
	drawPage();
}

/** Characters in the longest leader, with a floor so a list with none still indents its titles
 *  past where a short leader would sit — the column is part of the row's shape either way. */
function leaderWidth(items: ListingItem[]): number {
	return items.reduce((width, item) => Math.max(width, item.leader?.length ?? 0), 3);
}

/**
 * One row: the line the list shows, which selects the item into the detail column.
 *
 * A div with a button role rather than a <button>, the call every row in Downlink makes, so the
 * explicit badge and the facts inside it stay ordinary spans. Enter and Space select it and are
 * stopped there, so nothing above the row reads them as its own.
 */
function renderRow(
	listEl: HTMLElement,
	item: ListingItem,
	select: (rowEl: HTMLElement, item: ListingItem) => void,
): HTMLElement {
	const rowEl = listEl.createDiv({
		cls: 'downlink-lightbox-listing-row',
		attr: { role: 'button', tabindex: '0', 'aria-pressed': 'false' },
	});

	rowEl.createSpan({ cls: 'downlink-lightbox-listing-leader', text: item.leader ?? '' });

	const titleEl = rowEl.createSpan({ cls: 'downlink-lightbox-listing-title' });
	titleEl.createSpan({ text: item.title });
	if (item.explicit) renderExplicitBadge(titleEl);

	rowEl.createSpan({ cls: 'downlink-lightbox-listing-facts', text: item.facts.join(' · ') });

	rowEl.addEventListener('click', () => select(rowEl, item));
	rowEl.addEventListener('keydown', (evt) => {
		if (evt.target !== rowEl || (evt.key !== 'Enter' && evt.key !== ' ')) return;
		evt.preventDefault();
		evt.stopPropagation();
		select(rowEl, item);
	});
	return rowEl;
}

/**
 * The detail column: the selected item in full. Artwork beside the title and its facts at the top,
 * the description under them, the link out at the foot — the shape of a podcast app's episode page,
 * drawn in the column the list left for it.
 */
function renderDetail(detailEl: HTMLElement, item: ListingItem, app: App): void {
	detailEl.empty();

	const headerEl = detailEl.createDiv('downlink-lightbox-listing-detail-header');
	if (item.imageUrl) {
		// Empty alt: the title beside it is the image's name, and a screen reader saying it twice
		// helps no one. Lazy, so a selection that scrolls on before the image lands costs nothing.
		headerEl.createEl('img', {
			cls: 'downlink-lightbox-listing-detail-art',
			attr: { src: item.imageUrl, alt: '', draggable: 'false', decoding: 'async', loading: 'lazy' },
		});
	}
	const textEl = headerEl.createDiv('downlink-lightbox-listing-detail-text');
	const titleEl = textEl.createDiv({ cls: 'downlink-lightbox-listing-detail-title' });
	titleEl.createSpan({ text: item.title });
	if (item.explicit) renderExplicitBadge(titleEl);
	// One fact per line, not a `·`-joined run: the column beside the artwork is narrow, and a run
	// that wraps mid-fact ("Episode / 40") reads worse than four short lines in the room the artwork's
	// height leaves anyway.
	const metaEl = textEl.createDiv('downlink-lightbox-listing-details');
	for (const fact of [...item.details, ...item.facts]) {
		metaEl.createDiv({ text: fact });
	}

	// Text nodes and anchors, never markup: show notes are HTML a stranger published, flattened to
	// prose by the source with the paragraphs and the links' destinations kept, and drawn here as
	// text with those links live — and any bare URL in the text linked too.
	const description = item.description?.();
	if (description && description.length > 0) {
		renderProse(detailEl.createDiv('downlink-lightbox-listing-description'), description, app);
	}

	const url = item.link ? httpUrl(item.link.url) : undefined;
	if (item.link && url) {
		// The same anchor shape as the caption's "View on …" button: a real href with target="_blank",
		// so the left and middle buttons work natively, and only the right button wired by hand.
		const linkEl = detailEl.createEl('a', {
			cls: 'downlink-lightbox-listing-link',
			text: item.link.label,
			href: url,
			attr: { target: '_blank', rel: 'noopener noreferrer', title: url },
		});
		onExternalLinkContextMenu(linkEl, app, url);
	}

	if (!description && !url) {
		detailEl.createDiv({ cls: 'downlink-lightbox-listing-details', text: 'No details published.' });
	}
}

/** The "E" a podcast app draws beside an explicit title, inside the title's own line. */
function renderExplicitBadge(titleEl: HTMLElement): void {
	titleEl.createSpan({
		cls: 'downlink-lightbox-listing-explicit',
		text: 'E',
		attr: { 'aria-label': 'Explicit', title: 'Explicit' },
	});
}
