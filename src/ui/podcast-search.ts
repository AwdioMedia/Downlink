// The "which podcast?" control, shared by both places a feed can be added (the dashboard's inline
// form and the Add feed modal) so the two can't drift apart — the same arrangement, and for the same
// reason, as the network picker beside it.
//
// Searching is the default way a podcast is added: a feed URL is a thing a user has to go and find
// on a website, while the show's name is what they already know. The field still takes a URL though
// — pasting one skips the search entirely and adds it directly, which is both the escape hatch for a
// show Apple doesn't list (private feeds, a client's unlisted show) and what every existing habit
// expects to work. Users who'd rather not query an outside service at all turn searching off in
// Settings → Downlink → Advanced, and the field goes back to being a URL box.
//
// State belongs to the caller, not to this module, exactly as the network picker's does: the
// dashboard re-renders its whole view whenever plugin data changes — including from a background
// refresh landing mid-search — so a term, its results and the row the user picked all have to be
// able to come back as they were.

import DownlinkPlugin from '../main';
import { addClearButton } from './clear-button';
import { ApplePodcastResult, searchApplePodcasts } from '../feeds/apple-podcasts';
import { httpUrl } from '../utils/urls';

/**
 * Idle time before a typed term is searched.
 *
 * Long enough that an ordinary show name costs one request rather than one per keystroke — Apple
 * rate-limits this endpoint per IP — and short enough that results feel like they answer the typing
 * rather than a submit button. Enter searches immediately for anyone who'd rather not wait.
 */
const SEARCH_DEBOUNCE_MS = 500;

/** Below this a term matches most of the directory, so it's not yet a search worth sending. */
const MIN_TERM_LENGTH = 2;

export interface PodcastSearchState {
	/** Exactly what the user typed: a search term, or a feed URL they pasted. */
	term: string;
	results: ApplePodcastResult[];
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
}

/** Where the two halves of the control are drawn. They're separate because the dashboard puts the
 *  field in a row beside the feed-type dropdown and the Add button, and the results underneath at
 *  full width; the modal passes one element for both and gets them stacked. */
export interface PodcastSearchHosts {
	inputEl: HTMLElement;
	resultsEl: HTMLElement;
}

export function createPodcastSearchState(): PodcastSearchState {
	return { term: '', results: [], resultsTerm: '', status: 'idle', error: '', selectedFeedUrl: '', queryId: 0 };
}

/**
 * Takes the control off screen without forgetting anything, for a caller switching to a field that
 * isn't this one — the feed type flipping to YouTube, say.
 *
 * The pending debounce goes, so a term the user has already navigated away from doesn't cost a
 * request, and the painter goes with it, since what it paints has just been detached. The term and
 * its results stay, so flipping the feed type back brings the search back as it was.
 */
export function suspendPodcastSearch(state: PodcastSearchState): void {
	window.clearTimeout(state.timer);
	state.timer = undefined;
	state.paint = undefined;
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
export function resetPodcastSearch(state: PodcastSearchState): void {
	window.clearTimeout(state.timer);
	// Bumped rather than reset: a request already in flight has to still recognize itself as stale.
	Object.assign(state, createPodcastSearchState(), { queryId: state.queryId + 1, paint: state.paint });
}

/** The feed URL to add: a pasted URL wins, otherwise whichever search result was picked. '' when
 *  there's nothing to add yet — see podcastSearchError for what to tell the user about that. */
export function podcastSearchFeedUrl(state: PodcastSearchState): string {
	return httpUrl(state.term) ?? state.selectedFeedUrl;
}

/** Why this can't be submitted yet, or undefined when it's fine. */
export function podcastSearchError(state: PodcastSearchState): string | undefined {
	if (podcastSearchFeedUrl(state)) return undefined;
	if (!state.term.trim()) return 'search for a podcast, or paste its feed URL.';
	return 'select a podcast from the search results.';
}

export interface PodcastSearchOptions {
	placeholder?: string;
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
export function renderPodcastSearch(
	plugin: DownlinkPlugin,
	hosts: PodcastSearchHosts,
	state: PodcastSearchState,
	options: PodcastSearchOptions = {},
): void {
	// A timer from a previous render would fire holding detached elements. The term it was going to
	// search is still in state, so it gets rescheduled below if it's still unanswered.
	window.clearTimeout(state.timer);
	state.timer = undefined;

	hosts.inputEl.empty();
	hosts.resultsEl.empty();

	const input = hosts.inputEl.createEl('input', {
		cls: 'downlink-podcast-search-input',
		attr: {
			type: 'search',
			placeholder: options.placeholder ?? 'Search Apple Podcasts or paste feed URL',
			// The field is the whole search UI; a browser's own history dropdown over the results
			// list is one suggestion popup too many.
			autocomplete: 'off',
			spellcheck: 'false',
		},
	});
	input.value = state.term;

	const statusEl = hosts.resultsEl.createDiv({ cls: 'downlink-podcast-search-status' });
	const listEl = hosts.resultsEl.createDiv({ cls: 'downlink-podcast-results' });

	const paintResults = () => {
		statusEl.empty();
		statusEl.removeClass('downlink-podcast-search-error');
		listEl.empty();

		if (httpUrl(state.term)) {
			// Nothing to search: the user has already answered the question the search asks. Said out
			// loud so a paste that stopped showing results doesn't read as a search that broke.
			statusEl.setText('Feed URL — Downlink will add this feed directly.');
			return;
		}

		if (state.status === 'searching') {
			statusEl.setText('Searching Apple Podcasts…');
			return;
		}

		if (state.status === 'error') {
			statusEl.addClass('downlink-podcast-search-error');
			statusEl.setText(state.error);
			return;
		}

		if (state.status === 'done' && state.results.length === 0) {
			statusEl.setText(`No podcasts found for "${state.resultsTerm}".`);
			return;
		}

		if (state.results.length === 0) return;

		const count = state.results.length;
		statusEl.setText(`${count} result${count === 1 ? '' : 's'} — select one to add.`);
		for (const result of state.results) renderResult(plugin, listEl, state, result, paint);
	};

	// Repainting and telling the caller are one step, so there's no way for what's on screen to change
	// without the Add button above it hearing about it.
	const paint = () => {
		paintResults();
		options.onChange?.();
	};

	state.paint = paint;

	const scheduleSearch = (delay: number) => {
		window.clearTimeout(state.timer);
		state.timer = window.setTimeout(() => void runSearch(state), delay);
	};

	input.addEventListener('input', () => {
		state.term = input.value;
		// The picked show answered a term that's no longer on screen; keeping it would let the Add
		// button quietly add a feed the results no longer show.
		state.selectedFeedUrl = '';
		state.status = 'idle';
		paint();
		scheduleSearch(SEARCH_DEBOUNCE_MS);
	});

	// Emptying the field empties the search behind it, which is the same emptying the caller does once
	// a feed has been added: the pending debounce dropped and the query id bumped, so a search already
	// in flight recognizes itself as stale instead of landing in a field that was just cleared.
	addClearButton(input, {
		label: 'Clear search',
		onClear: () => {
			resetPodcastSearch(state);
			paint();
		},
	});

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
	if (searchable(state.term) && state.resultsTerm !== state.term.trim()) scheduleSearch(SEARCH_DEBOUNCE_MS);
}

function searchable(term: string): boolean {
	const trimmed = term.trim();
	return trimmed.length >= MIN_TERM_LENGTH && httpUrl(trimmed) === undefined;
}

async function runSearch(state: PodcastSearchState): Promise<void> {
	const term = state.term.trim();
	if (!searchable(term)) {
		state.status = 'idle';
		state.results = [];
		state.resultsTerm = '';
		state.paint?.();
		return;
	}

	const queryId = ++state.queryId;
	state.status = 'searching';
	state.paint?.();

	try {
		const results = await searchApplePodcasts(term);
		if (queryId !== state.queryId) return;
		state.results = results;
		state.resultsTerm = term;
		state.status = 'done';
		// A picked show survives a re-search only if it's still one of the answers.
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
 * One result row: cover, title, publisher, and a line of what Apple knows about the show.
 *
 * A show already in the vault is shown but not selectable — addFeed would refuse it anyway, and a
 * row that looks addable until it's clicked is worse than one that says why it isn't. It's still
 * listed rather than filtered out, because "you already have this" is the actual answer to someone
 * searching for a show they subscribed to months ago.
 */
function renderResult(
	plugin: DownlinkPlugin,
	listEl: HTMLElement,
	state: PodcastSearchState,
	result: ApplePodcastResult,
	paint: () => void,
): void {
	const subscribed = plugin.feedRegistry.getByFeedUrl(result.feedUrl) !== undefined;
	const selected = state.selectedFeedUrl === result.feedUrl;

	// A button rather than a clickable div: it's a control, and this way the keyboard reaches it
	// without a hand-rolled tabindex/Enter/Space of its own.
	const row = listEl.createEl('button', {
		cls: 'downlink-podcast-result',
		attr: { type: 'button', 'aria-pressed': String(selected) },
	});
	row.toggleClass('is-selected', selected);
	row.toggleClass('is-subscribed', subscribed);
	row.disabled = subscribed;

	const artEl = row.createDiv({ cls: 'downlink-podcast-result-art' });
	if (result.artworkUrl) {
		artEl.createEl('img', { attr: { src: result.artworkUrl, alt: '', loading: 'lazy' } });
	}

	const info = row.createDiv({ cls: 'downlink-podcast-result-info' });
	info.createDiv({ cls: 'downlink-podcast-result-title', text: result.title });
	if (result.author) info.createDiv({ cls: 'downlink-podcast-result-author', text: result.author });

	const details: string[] = [];
	if (result.genre) details.push(result.genre);
	if (result.episodeCount !== undefined) {
		details.push(`${result.episodeCount} episode${result.episodeCount === 1 ? '' : 's'}`);
	}
	if (subscribed) details.push('Already in your vault');
	if (details.length > 0) info.createDiv({ cls: 'downlink-podcast-result-meta', text: details.join(' · ') });

	row.addEventListener('click', () => {
		state.selectedFeedUrl = selected ? '' : result.feedUrl;
		paint();
	});
}
