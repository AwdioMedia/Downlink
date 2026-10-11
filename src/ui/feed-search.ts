// The "which feed?" control, shared by both places a feed can be added (the dashboard's inline form
// and the Add feed modal) so the two can't drift apart — the same arrangement, and for the same
// reason, as the network picker beside it.
//
// Searching is the default way a feed is added: a feed URL is a thing a user has to go and find on a
// website, and a YouTube channel ID is worse, while the show's or channel's name is what they
// already know. The field still takes an identifier though — pasting a feed URL, a channel ID, a
// channel URL or an @handle skips the search entirely and adds it directly, which is both the escape
// hatch for a feed the directory doesn't list (private feeds, a client's unlisted show) and what
// every existing habit expects to work. Users who'd rather not query an outside service at all turn
// searching off in Settings → Downlink → Advanced, and the field goes back to being a URL box.
//
// It is shared across *sources* as well as surfaces: a FeedSearchSource says where results come from
// and how the field behaves, and everything else here — the debounce, the stale-response guard, the
// repaint indirection, the "already in your vault" row, the page a row opens to — is written once.
// Apple Podcasts, the Podcast Index, YouTube and a plain feed URL are the four descriptors.
//
// A row opens to a page rather than selecting on click: the cover full size, what the source knows,
// the feed's own episodes, and the button that picks it. The row is where a show is found; the page
// is where it's judged and chosen. See renderResult.
//
// State belongs to the caller, not to this module, exactly as the network picker's does: the
// dashboard re-renders its whole view whenever plugin data changes — including from a background
// refresh landing mid-search — so a term, its results and the row the user picked all have to be
// able to come back as they were. One state per source, since results from one aren't results from
// the other.

import { setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { addClearButton } from './clear-button';
import { ImageLightbox, LightboxCaption, LightboxImage } from './image-lightbox';

/**
 * Idle time before a typed term is searched, for a `debounce` source.
 *
 * Long enough that an ordinary show name costs one request rather than one per keystroke — Apple
 * rate-limits this endpoint per IP — and short enough that results feel like they answer the typing
 * rather than a submit button. Enter searches immediately for anyone who'd rather not wait.
 */
const SEARCH_DEBOUNCE_MS = 500;

/**
 * Idle time before a pasted identifier is previewed.
 *
 * Longer than a search's, because a preview is a whole feed download where a directory query is a
 * few kilobytes — a long-running show's feed runs to megabytes. A URL is pasted whole far more
 * often than it's typed, so the extra beat costs a paste nothing and buys silence for the rare
 * person entering one by hand, whose half-finished URL would otherwise be fetched and 404.
 */
const PREVIEW_DEBOUNCE_MS = 1200;

/** Below this a term matches most of the directory, so it's not yet a search worth sending. */
const MIN_TERM_LENGTH = 2;

/**
 * A row’s image, and what the fullscreen viewer opens when it’s clicked.
 *
 * Two sizes rather than one because they are two different jobs: a 48px square in a list of 25, and
 * a picture filling the screen. Where a source publishes only one image big enough for both — a
 * YouTube avatar arrives at 800px — `largeUrl` stays absent and the row’s own URL is what opens.
 */
export interface FeedSearchArtwork {
	/** Row-sized — 48px on screen. */
	url: string;
	/** What the viewer opens, where the source publishes something larger than a row needs. */
	largeUrl?: string;
	/** What this image is: 'Cover', 'Avatar'. Names the zoom control, and is the viewer's alt text. */
	label: string;
	/** Channel avatars are round; podcast cover art is square. */
	round?: boolean;
	/**
	 * A wide image the viewer draws above this one in the same pane — a YouTube channel's banner.
	 *
	 * Not a second entry in the viewer, which would make one result cost two arrow presses where its
	 * neighbour costs one. Absent for a source that publishes no such image, which is both of them
	 * for a podcast.
	 */
	bannerUrl?: string;
}

/** One row, flattened out of whatever the source's own result type is. Only `feedUrl` goes any
 *  further than the picker; the rest is what the user reads to tell one row from another. */
export interface FeedSearchResult {
	/** Identity: stored on selection, tested against the feed registry, and handed to addFeed. */
	feedUrl: string;
	title: string;
	/** The publisher, or the channel's @handle. Empty when the source has none. */
	subtitle: string;
	artwork?: FeedSearchArtwork;
	/** The `·`-joined line under the title. "Already in your vault" is appended by the renderer. */
	details: string[];
	/**
	 * What the fullscreen viewer says under this row's artwork — everything the source knows that a
	 * 48px row has no room for.
	 *
	 * It exists because enlarging a cover was answering a question it didn't ask. A search for
	 * a daily news show's name returns the show's own feed and a re-upload of it back to back, with the
	 * same title, the same publisher-ish name and the same artwork; at full size they are still
	 * identical. The fields that separate them — when each last published, where the feed is hosted —
	 * were already in the payload and shown nowhere.
	 *
	 * Built by the source, like every other field here, so each stays the one place that knows its own
	 * vocabulary. None of it goes any further than the picker.
	 */
	caption?: LightboxCaption;
}

/** Where results come from, and how the field asking for them behaves. */
export interface FeedSearchSource {
	/**
	 * Which source this is, for the state guard in renderFeedSearch.
	 *
	 * Deliberately not `name`: that's a display string, and rewording "Apple Podcasts" to "Apple"
	 * would silently disarm the guard rather than fail loudly.
	 */
	id: string;
	/** Named in the status line: "Searching YouTube…". */
	name: string;
	/** What a row *is*, plural: "No channels found for …". */
	itemPlural: string;
	placeholder: string;
	/**
	 * When a search fires. `debounce` searches on its own an idle moment after typing; `submit` only
	 * on Enter or the search button.
	 *
	 * `submit` exists for a source where a search is expensive enough that spending one has to be the
	 * user's decision: YouTube's search.list costs 100 quota units against a daily grant of 10,000,
	 * where Apple's costs nothing but politeness.
	 */
	trigger: 'debounce' | 'submit';
	/** Shown by a `submit` source while a typed term sits unsearched — the affordance, and the price. */
	submitPrompt?: string;
	minTermLength?: number;
	/**
	 * A term that's already an answer — a pasted feed URL, a channel ID, an @handle. Returns what
	 * addFeed should be given as its rawFeedUrl, so no search is run at all.
	 */
	direct(term: string): string | undefined;
	/** What the field says when `direct` matched, so a paste that stopped showing results doesn't
	 *  read as a search that broke. */
	directNotice: string;
	/** Why this can't be submitted yet: nothing typed, and something typed but nothing picked. */
	emptyError: string;
	unselectedError: string;
	/**
	 * Looks the term up. Absent for a source that doesn't search at all — the RSS tab, which takes a
	 * feed URL and resolves it, and whose `preview` is the whole of what it does. Without this being
	 * optional a half-typed URL there would be sent off as a search term and come back as an error
	 * about a phrase nobody asked to look up.
	 */
	search?: (term: string) => Promise<FeedSearchResult[]>;
	/**
	 * A row for a term that is already an answer: what `direct` matched, read from the source itself.
	 *
	 * A directory can only answer a *name*, so nothing indexes an arbitrary feed URL — the only way to
	 * know what one points at is to fetch it and read the publisher's own channel. That's what this is
	 * for, and why it's separate from `search`: it resolves an identifier rather than looking a phrase
	 * up, and the two can't be the same call.
	 *
	 * Drawn under `directNotice` and **not selectable**: `direct` has already answered, so the row is
	 * a confirmation of what's about to be added rather than a choice between rows. A source without
	 * one shows the notice alone, exactly as before.
	 */
	preview?: (term: string) => Promise<FeedSearchResult>;
	/**
	 * An extra line under the status, for a source that has something to say about results it just
	 * returned — today, only that it answered from a fallback directory rather than itself.
	 *
	 * Consulted after each paint rather than returned from `search`, so a source can report it
	 * without every other source's signature changing to carry a field it never sets.
	 */
	notice?(): string | undefined;
	/**
	 * The label on a row's page for the button that picks it: "Select this show", "Select this
	 * channel". The page is where a row is chosen — see renderResult — and the word for what's being
	 * chosen is the source's, like `itemPlural`.
	 */
	pickLabel: string;
}

export interface FeedSearchState {
	/** Exactly what the user typed: a search term, or an identifier they pasted. */
	term: string;
	results: FeedSearchResult[];
	/** The term `results` answers, so a re-render repaints them instead of re-running the search. */
	resultsTerm: string;
	status: 'idle' | 'searching' | 'done' | 'error';
	error: string;
	/** Feed URL of the picked row, or '' — the row itself is looked up in `results` when painting. */
	selectedFeedUrl: string;
	/**
	 * Incremented per search so a slow response can be recognized as stale and dropped. Two searches
	 * are in flight whenever a user keeps typing through the first one, and they can land in either
	 * order.
	 */
	queryId: number;
	/**
	 * Which source the results above came from, or undefined before the first render.
	 *
	 * State is keyed by feed *type* rather than by source, so one podcast state is shared by Apple
	 * and the Podcast Index. Without this, switching sources with the dashboard open would repaint
	 * one directory's rows under the other's name — see the guard in renderFeedSearch.
	 */
	sourceId?: string;
	/** Pending debounce timer, cleared whenever the term changes or the control is rebuilt. */
	timer?: number;
	/**
	 * Repaints whatever is on screen *now*, set by the live render.
	 *
	 * A search started before a re-render finishes after it, holding element references that have
	 * since been detached. Going through the state to find the current painter is what lets that
	 * response still show up, instead of leaving the visible control stuck on "Searching…".
	 */
	paint?: () => void;
	/**
	 * Empties whatever field is on screen *now*, set by the live render beside `paint` and for the
	 * same reason: it's this control's own clear button, reachable by a caller that has no handle on
	 * a control it didn't build. Returns false when there was nothing to clear.
	 */
	clear?: () => boolean;
}

/** Where the two halves of the control are drawn. They're separate because the dashboard puts the
 *  field in a row beside the feed-type dropdown and the Add button, and the results underneath at
 *  full width; the modal passes one element for both and gets them stacked. */
export interface FeedSearchHosts {
	inputEl: HTMLElement;
	resultsEl: HTMLElement;
}

export function createFeedSearchState(): FeedSearchState {
	return { term: '', results: [], resultsTerm: '', status: 'idle', error: '', selectedFeedUrl: '', queryId: 0 };
}

/**
 * Takes the control off screen without forgetting anything, for a caller switching to a field that
 * isn't this one — the feed type flipping from podcast to YouTube, say.
 *
 * The pending debounce goes, so a term the user has already navigated away from doesn't cost a
 * request, and the painter goes with it, since what it paints has just been detached. The term and
 * its results stay, so flipping the feed type back brings that search back as it was.
 */
export function suspendFeedSearch(state: FeedSearchState): void {
	window.clearTimeout(state.timer);
	state.timer = undefined;
	state.paint = undefined;
	state.clear = undefined;
}

/**
 * Empties the control back to where it started: for a caller whose form has just been submitted, and
 * for the field's own clear button.
 *
 * Reset in place rather than replaced so the caller's field keeps pointing at the state its render
 * is painting, and the pending debounce goes with it — a timer left running would search for a show
 * that has already been added.
 *
 * It clears the *state*, not the DOM. The input's value is set from the term when the field is built,
 * so a caller resetting after a submit has to re-render to see it — which is what the dashboard does
 * rather than waiting for the re-render a data change happens to bring.
 */
export function resetFeedSearch(state: FeedSearchState): void {
	window.clearTimeout(state.timer);
	// Bumped rather than reset: a request already in flight has to still recognize itself as stale.
	Object.assign(state, createFeedSearchState(), {
		queryId: state.queryId + 1,
		paint: state.paint,
		clear: state.clear,
	});
}

/**
 * Drops the answers but keeps the question: the results, the picked row and the status go, the term
 * the user typed stays.
 *
 * This is what switching source tabs does. The term is the one thing a user is asking to carry —
 * "not on Apple, try the Index" is the whole reason the tabs exist — where the rows underneath it
 * belong to the directory that answered and can't be shown under another one's name. Nothing else is
 * needed to re-run it: renderFeedSearch's catch-up at the end of the function sees a term its
 * `resultsTerm` doesn't answer and schedules the search, and a `submit` source is gated out of that
 * catch-up, so a tab switch can never spend 100 units of YouTube quota.
 *
 * The timer goes and the query id is bumped for the reason resetFeedSearch does both: a request in
 * flight for the source just left has to recognize itself as stale rather than land in the new one's
 * list.
 */
export function clearFeedSearchResults(state: FeedSearchState): void {
	window.clearTimeout(state.timer);
	Object.assign(state, createFeedSearchState(), {
		term: state.term,
		queryId: state.queryId + 1,
		paint: state.paint,
		clear: state.clear,
	});
}

/**
 * Empties the field and the search behind it, exactly as its clear button does — for a caller that
 * has a reason to reach the control without holding it, which today is a dialog deciding what its
 * Escape key means. False when there was nothing to clear, or when no field is on screen.
 */
export function clearFeedSearch(state: FeedSearchState): boolean {
	return state.clear?.() ?? false;
}

/** What to hand addFeed: a pasted identifier wins, otherwise whichever result was picked. '' when
 *  there's nothing to add yet — see feedSearchError for what to tell the user about that. */
export function feedSearchValue(state: FeedSearchState, source: FeedSearchSource): string {
	return source.direct(state.term) ?? state.selectedFeedUrl;
}

/** Why this can't be submitted yet, or undefined when it's fine. */
export function feedSearchError(state: FeedSearchState, source: FeedSearchSource): string | undefined {
	if (feedSearchValue(state, source)) return undefined;
	if (!state.term.trim()) return source.emptyError;
	return source.unselectedError;
}

export interface FeedSearchOptions {
	/**
	 * Called whenever what's addable may have changed: a term typed, a search landing, a row picked
	 * or unpicked, the field cleared.
	 *
	 * All of those already go through the repaint, so this is the one place a caller can hang off
	 * rather than re-deriving when a selection happens. It's what both add-feed surfaces gray their
	 * Add button from — nothing is passed, because the state is the caller's to read back.
	 */
	onChange?: () => void;
}

/** Renders into `hosts`, which it takes over. Results and status repaint in place as searches land;
 *  the field itself is built once per call, so a search finishing never interrupts typing. */
export function renderFeedSearch(
	plugin: DownlinkPlugin,
	hosts: FeedSearchHosts,
	state: FeedSearchState,
	source: FeedSearchSource,
	options: FeedSearchOptions = {},
): void {
	// State is per feed type, not per source, so a podcast field that switched directories is still
	// holding the previous one's rows. The surfaces clear those themselves when a tab is clicked;
	// this catches the switch nobody clicked for — a search toggled off in settings, which fires
	// 'data-changed' and re-renders the dashboard under the user. Without it the previous directory's
	// rows would sit there under the new source's name until the term was typed again, since the
	// catch-up at the end of this function is gated on the term being *unanswered*.
	//
	// Results only: the term survives a source switch, which is what makes the tabs one question
	// asked of two directories rather than two questions. See clearFeedSearchResults.
	if (state.sourceId !== undefined && state.sourceId !== source.id) clearFeedSearchResults(state);
	state.sourceId = source.id;

	// A timer from a previous render would fire holding detached elements. The term it was going to
	// search is still in state, so it gets rescheduled below if it's still unanswered.
	window.clearTimeout(state.timer);
	state.timer = undefined;

	hosts.inputEl.empty();
	hosts.resultsEl.empty();

	// A row rather than the bare input, because a submit-trigger source puts its search button beside
	// the field. Built either way so the two sources lay out identically.
	const fieldEl = hosts.inputEl.createDiv({ cls: 'downlink-feed-search-field' });

	const input = fieldEl.createEl('input', {
		cls: 'downlink-feed-search-input',
		attr: {
			type: 'search',
			placeholder: source.placeholder,
			// The field is the whole search UI; a browser's own history dropdown over the results
			// list is one suggestion popup too many.
			autocomplete: 'off',
			spellcheck: 'false',
		},
	});
	input.value = state.term;

	// Drawn only where a search has to be asked for. An affordance nobody can see is one nobody
	// finds, and "press Enter" alone leaves a field that looks like it simply stopped searching.
	let searchButton: HTMLButtonElement | undefined;
	if (source.trigger === 'submit') {
		searchButton = fieldEl.createEl('button', {
			cls: 'clickable-icon downlink-feed-search-button',
			attr: { type: 'button', 'aria-label': `Search ${source.name}` },
		});
		setIcon(searchButton, 'search');
		searchButton.addEventListener('click', () => scheduleSearch(0));
	}

	const statusEl = hosts.resultsEl.createDiv({ cls: 'downlink-feed-search-status' });
	const listEl = hosts.resultsEl.createDiv({ cls: 'downlink-feed-results' });

	// A source that answered from somewhere other than itself says so here. Silence would be the
	// real failure: a search that quietly returns another directory's rows under this one's name is
	// worse than one that admits it couldn't answer.
	const appendNotice = () => {
		const notice = source.notice?.();
		if (!notice) return;
		statusEl.createEl('br');
		statusEl.createSpan({ cls: 'downlink-feed-search-fallback', text: notice });
	};

	/**
	 * The rows, and the pages behind them.
	 *
	 * The viewer is built once for the whole list rather than per row: opening one row's page opens
	 * every result's, so its arrow keys walk the results the way the eye does. Each pane is a
	 * different show, which is why the titlebar carries the title rather than the level's name — the
	 * opposite of the Preview panel, where every level is one thing at a different scale. One pane
	 * per result, at the row's own index, artwork or no: a result Apple has no cover for still has
	 * to open to its own page rather than to its neighbour's.
	 *
	 * The pick button is attached here rather than by the source, because it's the one part of a
	 * page that's about the picker rather than about the show: it needs the state to write and the
	 * registry to ask. It repaints through `state.paint`, never the painter this render captured — a
	 * background refresh can rebuild the control while the page is open, and the pick has to land on
	 * whatever is on screen when it's pressed.
	 *
	 * `selectable` is false for a previewed row: there's one of it, and `direct` has already
	 * answered, so its page is a confirmation of what the Add button will add rather than a choice —
	 * and gets no pick button, there being nothing to pick.
	 */
	const renderRows = (results: FeedSearchResult[], selectable: boolean) => {
		const images: LightboxImage[] = results.map((result) => {
			const artwork = result.artwork;
			const subscribed = plugin.feedRegistry.getByFeedUrl(result.feedUrl) !== undefined;
			const pick = !selectable
				? undefined
				: subscribed
					? { label: 'Already in your vault' }
					: {
							label: source.pickLabel,
							onPick: () => {
								state.selectedFeedUrl = result.feedUrl;
								state.paint?.();
							},
						};
			const caption: LightboxCaption = {
				...(result.caption ?? { title: result.title, subtitle: result.subtitle, details: [], layout: 'beside' }),
				...(pick ? { pick } : {}),
			};
			return {
				url: artwork ? (artwork.largeUrl ?? artwork.url) : undefined,
				label: result.title,
				alt: `${artwork?.label ?? 'Artwork'}: ${result.title}`,
				bannerUrl: artwork?.bannerUrl,
				caption,
			};
		});

		results.forEach((result, index) => {
			renderResult(plugin, listEl, state, result, images, index, selectable);
		});
	};

	/** A second line under the status, for a status that already has a first one. */
	const appendLine = (text: string, cls?: string) => {
		statusEl.createEl('br');
		statusEl.createSpan({ ...(cls ? { cls } : {}), text });
	};

	const paintResults = () => {
		statusEl.empty();
		statusEl.removeClass('downlink-feed-search-error');
		listEl.empty();

		if (searchButton) {
			searchButton.disabled =
				state.status === 'searching' || !searchable(state.term, source) || alreadyAnswered(state, source);
		}

		if (source.direct(state.term)) {
			// Nothing to search: the user has already answered the question the search asks. Said out
			// loud so a paste that stopped showing results doesn't read as a search that broke.
			statusEl.setText(source.directNotice);

			// A source that can go and read the identifier says what's at the end of it, under that
			// notice — the cover, the title and the publisher, so a pasted URL is recognizable as the
			// show the user meant before they add it. One that can't shows the notice alone, as before.
			if (!source.preview) return;
			if (state.status === 'searching') {
				appendLine('Reading the feed…');
				return;
			}
			if (state.status === 'error') {
				// On a span rather than the whole status: the first line is a neutral notice, and the
				// class is a bare colour rule, so it reads the same either way.
				appendLine(state.error, 'downlink-feed-search-error');
				return;
			}
			// Only rows that answer *this* identifier. Typing leaves the previous term's results in
			// place on purpose — they beat flashing the list empty between keystrokes — but under a
			// notice naming the URL just pasted, a directory's leftover rows would read as what's at
			// the end of it. The debounce fills the gap a moment later.
			if (state.resultsTerm === state.term.trim()) renderRows(state.results, false);
			return;
		}

		if (state.status === 'searching') {
			statusEl.setText(`Searching ${source.name}…`);
			return;
		}

		if (state.status === 'error') {
			statusEl.addClass('downlink-feed-search-error');
			statusEl.setText(state.error);
			return;
		}

		if (state.status === 'done' && state.results.length === 0) {
			statusEl.setText(`No ${source.itemPlural} found for "${state.resultsTerm}".`);
			appendNotice();
			return;
		}

		if (state.results.length === 0) {
			// A submit source never searches on its own, so a typed term sits here until it's asked
			// for. Saying so — and saying what it costs — is the whole of the affordance.
			if (source.submitPrompt && searchable(state.term, source)) statusEl.setText(source.submitPrompt);
			return;
		}

		const count = state.results.length;
		statusEl.setText(`${count} result${count === 1 ? '' : 's'} — open one for details and to select it.`);
		appendNotice();

		renderRows(state.results, true);
	};

	// Repainting and telling the caller are one step, so there's no way for what's on screen to change
	// without the Add button above it hearing about it.
	const paint = () => {
		paintResults();
		options.onChange?.();
	};

	state.paint = paint;

	function scheduleSearch(delay: number): void {
		window.clearTimeout(state.timer);
		state.timer = window.setTimeout(() => void runSearch(state, source), delay);
	}

	input.addEventListener('input', () => {
		state.term = input.value;
		// The picked row answered a term that's no longer on screen; keeping it would let the Add
		// button quietly add a feed the results no longer show.
		state.selectedFeedUrl = '';
		state.status = 'idle';
		paint();
		// A submit source waits to be asked. Typing is not asking, and at 100 units a keystroke it
		// had better not be.
		if (source.trigger === 'debounce') scheduleSearch(idleDelay(state.term, source));
	});

	// Emptying the field empties the search behind it, which is the same emptying the caller does once
	// a feed has been added: the pending debounce dropped and the query id bumped, so a search already
	// in flight recognizes itself as stale instead of landing in a field that was just cleared.
	const clearButton = addClearButton(input, {
		label: 'Clear search',
		onClear: () => {
			resetFeedSearch(state);
			paint();
		},
	});
	state.clear = clearButton.clear;

	input.addEventListener('keydown', (event) => {
		if (event.key !== 'Enter') return;
		// Enter in a search box means "search now", not "submit the form" — the form's own action
		// (adding the feed) needs a result picked first, and there may not be one yet.
		event.preventDefault();
		scheduleSearch(0);
	});

	paint();

	// Catches up a control rebuilt mid-search, or one whose debounce was cleared above: state says
	// the term hasn't been answered yet, so it still needs to be.
	//
	// Never for a submit source. The dashboard rebuilds this control on every plugin data change,
	// including from a background refresh landing while the user is still typing — re-arming there
	// would spend a search the user never asked for, once per re-render, for as long as an unanswered
	// term sat in the field.
	if (
		source.trigger === 'debounce' &&
		(searchable(state.term, source) || previewable(state.term, source)) &&
		state.resultsTerm !== state.term.trim()
	) {
		scheduleSearch(idleDelay(state.term, source));
	}
}

function searchable(term: string, source: FeedSearchSource): boolean {
	const trimmed = term.trim();
	return (
		source.search !== undefined &&
		trimmed.length >= (source.minTermLength ?? MIN_TERM_LENGTH) &&
		source.direct(trimmed) === undefined
	);
}

/** Whether this term is one the source can show a row for without searching: an identifier it
 *  recognizes, and a source that knows how to go and read it. */
function previewable(term: string, source: FeedSearchSource): boolean {
	return source.preview !== undefined && source.direct(term.trim()) !== undefined;
}

/**
 * What this term needs — a preview of a pasted identifier, a search of a typed one, or nothing.
 *
 * Returned as the call to make rather than as a flag, so runSearch's guard and its await stay one
 * decision and everything around them — the queryId stale guard, the status, the repaint — is
 * written once for both.
 */
function resolver(term: string, source: FeedSearchSource): (() => Promise<FeedSearchResult[]>) | undefined {
	const { preview, search } = source;
	if (preview && previewable(term, source)) return async () => [await preview(term)];
	if (search && searchable(term, source)) return () => search(term);
	return undefined;
}

/** How long a term waits before it's acted on. A preview waits longer than a search — see
 *  PREVIEW_DEBOUNCE_MS. */
function idleDelay(term: string, source: FeedSearchSource): number {
	return previewable(term, source) ? PREVIEW_DEBOUNCE_MS : SEARCH_DEBOUNCE_MS;
}

/**
 * Whether this term has already been answered, so asking again would buy nothing.
 *
 * Only a `submit` source cares: at 100 quota units a search, a double-tapped Enter must not cost
 * 200, and a search button left live over results that already answer the term in the field is an
 * invitation to spend that. A search that *failed* is always retryable — that's the one case where
 * asking the same question again is the whole point — and typing anything resets the status to
 * `idle`, which releases this on its own.
 */
function alreadyAnswered(state: FeedSearchState, source: FeedSearchSource): boolean {
	return source.trigger === 'submit' && state.status === 'done' && state.resultsTerm === state.term.trim();
}

async function runSearch(state: FeedSearchState, source: FeedSearchSource): Promise<void> {
	const term = state.term.trim();
	const resolve = resolver(term, source);
	if (!resolve) {
		state.status = 'idle';
		state.results = [];
		state.resultsTerm = '';
		state.paint?.();
		return;
	}

	// Enter reaches here past a disabled button, so the guard has to live on this side of it too.
	if (alreadyAnswered(state, source)) return;

	const queryId = ++state.queryId;
	state.status = 'searching';
	state.paint?.();

	try {
		const results = await resolve();
		if (queryId !== state.queryId) return;
		state.results = results;
		state.resultsTerm = term;
		state.status = 'done';
		// A picked row survives a re-search only if it's still one of the answers.
		if (!results.some((result) => result.feedUrl === state.selectedFeedUrl)) state.selectedFeedUrl = '';
	} catch (error) {
		if (queryId !== state.queryId) return;
		state.results = [];
		state.resultsTerm = term;
		state.status = 'error';
		state.error = error instanceof Error ? error.message : String(error);
	}

	state.paint?.();
}

/**
 * One result row: artwork, title, publisher or handle, and a line of what the source knows about it.
 *
 * Clicking it opens the row's page — the cover at full size, everything the source knows, the
 * feed's own episodes under that, and the button that picks it. It used to select on click, with
 * the artwork as a separate control that opened the viewer, and the trade that made was wrong way
 * round: a 48px row was never enough to judge a show by (which is what the caption was added to
 * fix), so the click that committed was the one made with the least to go on. Now the page is
 * where a show is judged and chosen in one place, and the row's own state — `is-selected`,
 * `aria-pressed` — reflects what was picked there.
 *
 * A feed already in the vault opens like any other; its page says "Already in your vault" where
 * the pick button would be. It's still listed rather than filtered out, because "you already have
 * this" is the actual answer to someone searching for a show they subscribed to months ago, and
 * their next question — is it the right one? — is what the page answers.
 *
 * A div with a button role rather than a real <button>, the call renderChapter makes in the Preview
 * panel, and the same keyboard handling to pay for it. The row holds an <img> and a run of text,
 * nothing interactive, so a <button> would be valid again — it stays a div because nothing about
 * the row's styling or focus handling has a reason to change, and a `disabled` button would still
 * be the wrong way to say "already in your vault" (see above: that row opens).
 *
 * A row that isn't `selectable` — a previewed identifier, where `direct` has already answered —
 * opens its page too, with no pick button on it: there's one of it and nothing to choose between,
 * but what's at the end of a pasted URL is exactly what someone pasting one wants to look at.
 */
function renderResult(
	plugin: DownlinkPlugin,
	listEl: HTMLElement,
	state: FeedSearchState,
	result: FeedSearchResult,
	images: LightboxImage[],
	index: number,
	selectable = true,
): void {
	const subscribed = plugin.feedRegistry.getByFeedUrl(result.feedUrl) !== undefined;
	const selected = selectable && state.selectedFeedUrl === result.feedUrl;

	const row = listEl.createDiv({
		cls: 'downlink-feed-result',
		attr: {
			role: 'button',
			tabindex: '0',
			...(selectable ? { 'aria-pressed': String(selected) } : {}),
		},
	});
	row.toggleClass('is-selected', selected);
	row.toggleClass('is-subscribed', subscribed);
	row.toggleClass('is-preview', !selectable);

	renderResultArtwork(row, result);

	const info = row.createDiv({ cls: 'downlink-feed-result-info' });
	info.createDiv({ cls: 'downlink-feed-result-title', text: result.title });
	if (result.subtitle) info.createDiv({ cls: 'downlink-feed-result-subtitle', text: result.subtitle });

	const details = [...result.details];
	if (subscribed) details.push('Already in your vault');
	if (details.length > 0) info.createDiv({ cls: 'downlink-feed-result-meta', text: details.join(' · ') });

	// The row is the viewer's source element for its document alone, so a popped-out dashboard opens
	// the page in the window the row is in rather than always in the main one.
	const open = (): void => new ImageLightbox(plugin.app, images, index, row).open();
	row.addEventListener('click', open);
	// The keyboard half of the button role it claims. Space has to be prevented — left alone it
	// scrolls the results list out from under the row that was just activated.
	row.addEventListener('keydown', (evt) => {
		if (evt.target !== row || (evt.key !== 'Enter' && evt.key !== ' ')) return;
		evt.preventDefault();
		open();
	});
}

/**
 * The row's image. A plain block, not a control: the row itself opens the page now, and a button
 * inside it doing the identical thing would be a second tab stop per row for nothing.
 *
 * A result with no artwork still gets the empty block: it holds the row's shape, so a listing Apple
 * has no image for doesn't sit a step to the left of every row around it.
 */
function renderResultArtwork(row: HTMLElement, result: FeedSearchResult): void {
	const artEl = row.createDiv({ cls: 'downlink-feed-result-art' });
	const artwork = result.artwork;
	if (!artwork) return;
	artEl.toggleClass('is-round', artwork.round === true);
	artEl.createEl('img', { attr: { src: artwork.url, alt: '', loading: 'lazy' } });
}
