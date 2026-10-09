// Where a user reads what an update would do to their notes, before it does it.
//
// This began as a modal, and the modal was the wrong medium. A review is a diff — a chapters row is a
// timecode, a title and a URL with a cache-busting query string on it, and an XML block is one element per
// line — and Obsidian's dialog is 760px wide with a 45vh list inside it. At that width every line wrapped
// three times, so a two-line edit read as a block of red above a block of green with no way to see what had
// actually moved. A dedicated tab has the room to put the two versions side by side, which is the only
// arrangement where a reader can find the one element that changed.
//
// Nothing about *what* an update is changed with the surface. The two-hash arrangement still makes the
// click the user's consent (CLAUDE.md's Note Content Safety); this is what makes that consent informed.
// **Nothing is accepted by default**, and that asymmetry is deliberate: declining costs nothing and is
// never final — an update left out is simply not written, its hashes stay divergent, and it is offered
// again next time — where accepting is the direction that can't be undone, since Downlink caches nothing
// between detection and apply. The safe state is the resting state.
//
// The "before" is read off the note on disk rather than reconstructed from a hash, which is the whole
// honesty of the thing: a user who corrected or annotated a section sees their own words in the left-hand
// column. See readSection in ../feeds/note-sections.ts.

import { ItemView, Notice, Scope, WorkspaceLeaf, debounce, setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed } from '../types';
import {
	ComparisonSide,
	ComparisonValue,
	DownlinkUpdateKind,
	PendingUpdate,
	UpdateCollection,
	UpdateComparison,
	applyUpdates,
} from '../feeds/pending-updates';
import { PendingUpdateGroup, UpdateAction, pendingUpdateGroups, updateAction, updateActionLabel } from './update-actions';
import { DiffCell, DiffSplitEntry, collapseContext, diffLines, diffStat, splitRows } from '../utils/diff';
import { FEED_ICONS } from './file-explorer';
import { DEFAULT_TRACK, resolveTrackKind, selectPlaybackTracks } from '../utils/enclosure-selection';
import { httpUrl } from '../utils/urls';
import { onExternalLinkContextMenu, onInternalLinkContextMenu, onLinkClick } from './link-clicks';
import { MediaPlayer } from './media-player';
import { renderYouTubeEmbed } from './youtube-embed';

export const REVIEW_UPDATES_VIEW_TYPE = 'downlink-review-updates';

/** Which feed's updates of which kind a review is of. One kind at a time, matching UpdateCollection's own
 *  shape and the three separate buttons the dashboard draws. */
export interface ReviewRequest {
	feedId: string;
	kind: DownlinkUpdateKind;
}

/**
 * How many split rows one diff will draw before giving up and reporting a count.
 *
 * A wholesale rewrite of a large channel-level XML block is thousands of lines, and every row here can be
 * open at once. Past a few hundred nobody is reading the diff anyway; they're deciding on the shape of it.
 */
const MAX_DIFF_ROWS = 400;

/** ASCII, not the typographic minus: these read as a diff, and `-` is what a diff uses. A space for the
 *  two that carry no verdict, so the marker column keeps its width. */
const MARKERS: Record<DiffCell['kind'], string> = {
	added: '+',
	removed: '-',
	context: ' ',
	empty: ' ',
};

type Verdict = 'undecided' | 'accepted' | 'declined';

interface ReviewRow {
	update: PendingUpdate;
	verdict: Verdict;
	expanded: boolean;
	rowEl: HTMLElement;
	disclosureEl: HTMLElement;
	chevronEl: HTMLElement;
	acceptEl: HTMLElement;
	declineEl: HTMLElement;
	diffEl: HTMLElement;
	/** The two media cells of a comparison row, empty until the row is open and on screen. */
	mediaHosts?: { left: HTMLElement; right: HTMLElement };
	/** Tears down whatever mountMedia built — a player, an embed. Set only while something is mounted. */
	disposeMedia?: () => void;
}

function plural(count: number, one: string, many: string): string {
	return count === 1 ? one : many;
}

export class ReviewUpdatesView extends ItemView {
	private collection?: UpdateCollection;
	private rows: ReviewRow[] = [];
	private loadingFeed?: DownlinkFeed;
	/** What the view was asked to show, kept so a leaf rebuilt elsewhere (src/ui/view-placement.ts)
	 *  can come back on the same review. In memory only: the view's state is never persisted. */
	private request?: ReviewRequest;
	/**
	 * Guards a collect against a newer one started before it landed.
	 *
	 * Collecting fetches a feed, so a user who clicks one row, goes back and clicks another has two in
	 * flight. Only the latest may render — the same guard the feed search's `queryId` provides.
	 */
	private generation = 0;

	private applyEl?: HTMLButtonElement;
	private countEl?: HTMLElement;
	/**
	 * Mounts a comparison row's recordings when the row is open *and* on screen.
	 *
	 * A diff is built up front and hidden; a YouTube iframe is a whole player page and an audio element
	 * opens a stream, so twenty-four rows would be forty-eight of those the moment "Expand all" was
	 * pressed. A row is observed when it opens, mounted once on first sight, and released when it closes.
	 */
	private observer?: IntersectionObserver;

	constructor(leaf: WorkspaceLeaf, private readonly plugin: DownlinkPlugin) {
		super(leaf);
		// Escape belongs to whatever is on screen, never to leaving this view. Obsidian registers a
		// global Escape on `app.scope` that, whenever the active leaf's view has `navigation === false`
		// — which every ItemView has — makes the most recently active *navigable* leaf active instead,
		// which reads here as Escape throwing the user into whatever note they last had open.
		//
		// Parented to `app.scope`, which is the chain the workspace scope would have used had this view
		// declared none, and what keeps every other hotkey working here. `true` rather than `false`:
		// `false` is what makes Obsidian's keymap call stopPropagation() from its window-level capture
		// listener, taking the key away from the DOM entirely. Any non-undefined return stops the scope
		// chain, which is all that's wanted.
		this.scope = new Scope(this.app.scope);
		this.scope.register([], 'Escape', () => true);
	}

	getViewType(): string {
		return REVIEW_UPDATES_VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Downlink Review';
	}

	getIcon(): string {
		return 'code-xml';
	}

	async onOpen(): Promise<void> {
		this.contentEl.addClass('downlink-review-view');
		this.observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					const row = this.rows.find((candidate) => candidate.diffEl === entry.target);
					if (row) this.mountMedia(row);
				}
			},
			// The view's own scroll container, so "on screen" means inside this tab rather than inside the
			// window — a row scrolled past the tab's edge is not in sight.
			{ root: this.contentEl },
		);
		this.render();

		const scheduleRender = debounce(
			() => {
				// Only while the index is what's on screen. A loaded review is the user's work in
				// progress — verdicts they've been making, diffs they've read — and a background refresh
				// landing mid-review must not throw it away. The argument the dashboard's search state
				// and the Preview panel's lock both make.
				if (!this.collection && !this.loadingFeed) this.render();
			},
			150,
			true,
		);
		this.registerEvent(this.plugin.events.on('data-changed', scheduleRender));
	}

	async onClose(): Promise<void> {
		// No player outlives the tab: a stream still running from a closed review is the one thing here
		// a reader couldn't find to stop.
		this.disposeAllMedia();
		this.observer?.disconnect();
		this.observer = undefined;
	}

	/**
	 * Shows the index, or collects and shows one feed's updates of one kind.
	 *
	 * The one entry point: the command opens with nothing, a dashboard button opens with a request. A
	 * request whose feed has since gone falls back to the index rather than erroring — a feed can be
	 * unsubscribed from between the click and this call.
	 */
	load(request?: ReviewRequest): void {
		this.request = request;
		this.generation++;
		this.collection = undefined;
		this.rows = [];
		this.loadingFeed = undefined;

		const feed = request ? this.plugin.feedRegistry.get(request.feedId) : undefined;
		if (!request || !feed) {
			this.render();
			return;
		}

		this.loadingFeed = feed;
		this.render();
		void this.collect(this.generation, feed, updateAction(request.kind));
	}

	/** The request behind what's on screen, or undefined on the index. */
	currentRequest(): ReviewRequest | undefined {
		return this.request;
	}

	private async collect(generation: number, feed: DownlinkFeed, action: UpdateAction): Promise<void> {
		const collection = await action.collect(this.plugin, feed);
		// A newer load has already taken over, or the view was closed under this one.
		if (generation !== this.generation) return;

		this.loadingFeed = undefined;

		if (collection.error) {
			new Notice(`Downlink: couldn't fetch "${feed.title}" — ${collection.error}`);
			this.load(undefined);
			return;
		}

		if (collection.updates.length === 0) {
			// Collecting can empty the set by settling entries that were counted but unresolvable, so say
			// which happened rather than reporting a flat "nothing to update" over real work.
			const { gone, matched, edited } = collection.settled;
			const settled = gone + matched + edited;
			new Notice(
				settled > 0
					? `Downlink: nothing to review — ${settled} ${settled === 1 ? 'item was' : 'items were'} already up to date, no longer in the feed, or edited by you.`
					: action.nothing,
			);
			this.load(undefined);
			return;
		}

		this.collection = collection;
		this.render();
	}

	private render(): void {
		const container = this.contentEl;
		// Before the rows go, so nothing keeps playing under a list that no longer holds it.
		this.disposeAllMedia();
		container.empty();
		this.rows = [];
		this.applyEl = undefined;
		this.countEl = undefined;

		if (this.collection) this.renderReview(container, this.collection);
		else if (this.loadingFeed) this.renderLoading(container, this.loadingFeed);
		else this.renderIndex(container);
	}

	// ----------------------------------------------------------------------------------------------
	// The index

	private renderIndex(container: HTMLElement): void {
		const entries = pendingUpdateGroups(this.plugin);

		const header = container.createDiv({ cls: 'downlink-review-header' });
		header.createEl('h2', { text: 'Review updates' });

		if (entries.length === 0) {
			container.createDiv({
				cls: 'downlink-review-empty',
				text:
					'Nothing to review. When a publisher rewrites a description, edits an episode’s chapters, ' +
					'replaces a transcript, or changes a feed’s markup — or Downlink works out which YouTube ' +
					'video is which episode — the change is listed here, and nothing is written to your notes ' +
					'until you accept it.',
			});
			container.createDiv({
				cls: 'downlink-review-empty-note',
				text:
					'Feeds set to accept updates rather than review them never appear here: a refresh has already ' +
					'applied theirs.',
			});
			return;
		}

		const total = entries.reduce((sum, entry) => sum + entry.total, 0);
		container.createDiv({
			cls: 'downlink-review-subtitle',
			text:
				`${total} pending ${plural(total, 'update', 'updates')} across ${entries.length} ` +
				`${plural(entries.length, 'feed', 'feeds')}. Nothing is written until you accept it.`,
		});

		const list = container.createDiv({ cls: 'downlink-review-index' });
		for (const entry of entries) this.renderIndexEntry(list, entry);
	}

	private renderIndexEntry(list: HTMLElement, entry: PendingUpdateGroup): void {
		const group = list.createDiv({ cls: 'downlink-review-index-group' });

		const title = group.createDiv({ cls: 'downlink-review-index-feed' });
		setIcon(title.createSpan({ cls: 'downlink-review-index-icon' }), FEED_ICONS[entry.feed.type]);
		title.createSpan({ text: entry.feed.title });

		for (const kind of entry.kinds) {
			const label = updateActionLabel(kind.action, kind.entries);
			// The whole row is the target rather than a button on the end of it: the row says one thing
			// and does one thing, and a narrow pane has nowhere to put a second column.
			const row = group.createEl('button', {
				cls: 'downlink-review-index-row',
				attr: { type: 'button', 'aria-label': `${label} — ${entry.feed.title}` },
			});
			row.createSpan({ cls: 'downlink-review-index-label', text: label });
			setIcon(row.createSpan({ cls: 'downlink-review-index-chevron' }), 'chevron-right');
			row.addEventListener('click', () => this.load({ feedId: entry.feed.feedId, kind: kind.action.kind }));
		}
	}

	// ----------------------------------------------------------------------------------------------
	// Collecting

	/**
	 * Named, because collecting is a fetch.
	 *
	 * One request for the feed, and for chapters one more per episode whose chapters live in a file — so
	 * this is a second or more, and a screen that said only "Loading…" would leave the click reading as
	 * having done nothing in particular.
	 */
	private renderLoading(container: HTMLElement, feed: DownlinkFeed): void {
		const header = container.createDiv({ cls: 'downlink-review-header' });
		this.renderBackButton(header);
		header.createEl('h2', { text: feed.title });

		container.createDiv({ cls: 'downlink-review-subtitle', text: `Fetching ${feed.title}…` });
		container.createDiv({
			cls: 'downlink-review-empty',
			text: 'Reading what the source publishes now, and what your notes hold. Nothing is written by this step.',
		});
	}

	private renderBackButton(header: HTMLElement): void {
		const back = header.createEl('button', {
			cls: 'clickable-icon downlink-review-back',
			attr: { type: 'button', 'aria-label': 'Back to all updates' },
		});
		setIcon(back, 'chevron-left');
		back.addEventListener('click', () => this.load(undefined));
	}

	// ----------------------------------------------------------------------------------------------
	// The review

	private renderReview(container: HTMLElement, collection: UpdateCollection): void {
		const header = container.createDiv({ cls: 'downlink-review-header' });
		this.renderBackButton(header);
		header.createEl('h2', { text: collection.feed.title });
		header.createDiv({ cls: 'downlink-review-kind', text: this.sectionNoun(collection) });

		this.renderStatus(container, collection);
		this.renderToolbar(container);

		const list = container.createDiv({ cls: 'downlink-review-list' });
		for (const update of collection.updates) this.renderRow(list, update);

		this.renderFooter(container);
		this.syncApplyState();

		// With one row there is nothing to scan, so a collapsed row is only a click standing between the
		// reader and the single thing they opened this for.
		const only = this.rows.length === 1 ? this.rows[0] : undefined;
		if (only) this.setExpanded(only, true);
	}

	/** Each medium's own word for the section being replaced, matching the H1 it will rewrite. */
	private sectionNoun(collection: UpdateCollection): string {
		return updateAction(collection.kind).noun(collection.updates.map((update) => update.entry));
	}

	private renderStatus(container: HTMLElement, collection: UpdateCollection): void {
		const status = container.createDiv({ cls: 'downlink-review-status' });
		const count = collection.updates.length;

		status.createDiv({
			text:
				updateAction(collection.kind).status?.(count) ??
				`The source has changed the ${this.sectionNoun(collection)} on ${count} ${plural(count, 'note', 'notes')}. ` +
					'Nothing is written until you accept it.',
		});

		if (collection.kind === 'xml') {
			// The one update that discards a record rather than replacing a reading of one. Said out loud
			// here because it's the difference between this kind and the other two.
			status.createDiv({
				cls: 'downlink-setting-warning',
				text: 'Applying replaces the archived markup — Downlink keeps no copy of what it replaces.',
			});
		}

		const { gone, matched, edited } = collection.settled;
		const { unavailable } = collection;

		// Said out loud so a count that dropped between the dashboard and this screen reads as an answer
		// rather than as something having gone wrong.
		if (gone > 0) {
			status.createDiv({
				text:
					`${gone} ${plural(gone, 'item is', 'items are')} no longer in the feed, ` +
					`so ${plural(gone, 'it has', 'they have')} been marked up to date.`,
			});
		}

		if (matched > 0) {
			status.createDiv({
				text: `${matched} already ${plural(matched, 'matches', 'match')} the source, and ${plural(matched, 'was', 'were')} left alone.`,
			});
		}

		if (edited > 0) {
			// Only ever the re-render case: these were pending because Downlink would write the section
			// differently today, and the note no longer holds what Downlink wrote. Said plainly, because
			// "we left your edits alone" is the reassurance, not an apology for a missing row.
			status.createDiv({
				text:
					`${edited} ${plural(edited, 'note has', 'notes have')} been edited since Downlink wrote ${plural(edited, 'it', 'them')}, ` +
					`so ${plural(edited, 'it was', 'they were')} left alone.`,
			});
		}

		if (unavailable > 0) {
			// Kind-agnostic wording: chapters and transcripts both fetch a file of their own, and naming
			// the kind here reads worse than leaving it out ("2 chapters files"). The heading above
			// already says which kind this review is.
			status.createDiv({
				text:
					`${unavailable} ${plural(unavailable, 'file', 'files')} could not be reached — ` +
					`${plural(unavailable, 'it', 'they')} will be offered again.`,
			});
		}
	}

	private renderToolbar(container: HTMLElement): void {
		const toolbar = container.createDiv({ cls: 'downlink-review-toolbar' });

		// Every row's diff is built up front and only hidden, so opening all of them costs nothing beyond
		// the height — which is what having a whole tab to put them in is for.
		this.renderToolbarButton(toolbar, 'unfold-vertical', 'Expand all', () => {
			for (const row of this.rows) this.setExpanded(row, true);
		});
		this.renderToolbarButton(toolbar, 'fold-vertical', 'Collapse all', () => {
			for (const row of this.rows) this.setExpanded(row, false);
		});

		// The count's own `margin-left: auto` carries everything after it to the right edge, which is where
		// Accept all belongs: it's the control that moves that number, so it reads beside it rather than at
		// the far end of a toolbar of view controls.
		this.countEl = toolbar.createDiv({ cls: 'downlink-review-count' });

		// No "Decline all": Cancel already is it, and a second control that means the same thing is a
		// second thing to reason about.
		this.renderToolbarButton(toolbar, 'check-check', 'Accept all', () => {
			for (const row of this.rows) this.applyVerdict(row, 'accepted');
			this.syncApplyState();
		});
	}

	private renderToolbarButton(toolbar: HTMLElement, icon: string, label: string, onClick: () => void): void {
		const button = toolbar.createEl('button', {
			cls: 'downlink-review-toolbar-button',
			attr: { type: 'button' },
		});
		setIcon(button.createSpan({ cls: 'downlink-review-toolbar-icon' }), icon);
		button.createSpan({ text: label });
		button.addEventListener('click', onClick);
	}

	private renderFooter(container: HTMLElement): void {
		const footer = container.createDiv({ cls: 'downlink-review-footer' });

		const cancel = footer.createEl('button', { text: 'Cancel', attr: { type: 'button' } });
		// Writes nothing and settles nothing: every row comes back next time, which is what makes
		// declining free. Back to the index rather than closing the tab — the user may have another feed
		// to work through, and a view that vanished on Cancel would have to be reopened to find out.
		cancel.addEventListener('click', () => this.load(undefined));

		this.applyEl = footer.createEl('button', { cls: 'mod-cta', attr: { type: 'button' } });
		this.applyEl.addEventListener('click', () => void this.apply());
	}

	private renderRow(list: HTMLElement, update: PendingUpdate): void {
		const rowEl = list.createDiv({ cls: 'downlink-review-item' });
		const head = rowEl.createDiv({ cls: 'downlink-review-item-head' });

		const disclosureEl = head.createEl('button', {
			cls: 'downlink-review-item-disclosure',
			attr: { type: 'button', 'aria-expanded': 'false' },
		});
		const chevronEl = disclosureEl.createSpan({ cls: 'downlink-review-item-chevron' });
		setIcon(chevronEl, 'chevron-right');
		disclosureEl.createSpan({ cls: 'downlink-review-item-title', text: update.title });
		const summaryEl = disclosureEl.createSpan({ cls: 'downlink-review-item-summary' });

		// Outside the disclosure button, never inside it: an interactive element nested in another is
		// neither valid nor reliably clickable — the same rule the chapter rows follow for anchors.
		const verdicts = head.createDiv({ cls: 'downlink-review-item-verdicts' });
		const acceptEl = this.renderVerdictButton(verdicts, 'is-accept', 'check', 'Accept this update');
		const declineEl = this.renderVerdictButton(verdicts, 'is-decline', 'x', 'Decline this update');

		// The reason a row is here, for the one kind whose row has to explain itself: a diff says what
		// would change, but a suggested link is a claim, and the claim's evidence is what's being judged.
		if (update.detail) rowEl.createDiv({ cls: 'downlink-review-item-detail', text: update.detail });

		// A comparison row gets a host of its own kind: the diff's class carries the two-column grid and the
		// monospace, neither of which a comparison wants. setExpanded hides either by property.
		const diffEl = rowEl.createDiv({ cls: update.compare ? 'downlink-review-compare' : 'downlink-review-diff' });
		diffEl.hidden = true;

		const row: ReviewRow = {
			update,
			verdict: 'undecided',
			expanded: false,
			rowEl,
			disclosureEl,
			chevronEl,
			acceptEl,
			declineEl,
			diffEl,
		};
		this.rows.push(row);

		if (update.compare) {
			summaryEl.setText(update.summary ?? '');
			this.renderComparison(diffEl, row, update.compare);
		} else {
			summaryEl.setText(update.summary ?? this.renderDiff(diffEl, update));
		}

		disclosureEl.addEventListener('click', () => this.setExpanded(row, !row.expanded));
		// Each verdict toggles, so a mis-click returns the row to undecided rather than needing a third
		// control to undo it.
		acceptEl.addEventListener('click', () => this.setVerdict(row, 'accepted'));
		declineEl.addEventListener('click', () => this.setVerdict(row, 'declined'));
	}

	private renderVerdictButton(container: HTMLElement, modifier: string, icon: string, label: string): HTMLElement {
		const button = container.createEl('button', {
			cls: `clickable-icon downlink-review-verdict ${modifier}`,
			attr: { type: 'button', 'aria-label': label, 'aria-pressed': 'false' },
		});
		setIcon(button, icon);
		return button;
	}

	/**
	 * Draws the diff and returns the one-line summary its row is labelled with.
	 *
	 * Two columns: what the note holds on the left, what would replace it on the right. One grid with the
	 * cells appended in pair order rather than two scrolling panes — a line that wraps on one side pushes
	 * both sides down together, so the columns can never drift out of step, and a narrow pane can collapse
	 * the grid to one column and get before-above-after with no change to the DOM.
	 */
	private renderDiff(host: HTMLElement, update: PendingUpdate): string {
		const lines = diffLines(update.current ?? '', update.incoming);
		const stat = diffStat(lines);

		host.createDiv({
			cls: 'downlink-review-diff-head',
			// A note with no such section has no "before" at all, and a column headed "In your vault" over
			// nothing but empty cells reads as a note whose section was emptied.
			text: update.current === undefined ? 'Not in your vault yet' : 'In your vault',
		});
		host.createDiv({
			cls: 'downlink-review-diff-head',
			text: (this.collection ? updateAction(this.collection.kind).incomingLabel : undefined) ?? 'New from source',
		});

		let drawn = 0;
		let hidden = 0;
		for (const entry of splitRows(collapseContext(lines))) {
			if (drawn >= MAX_DIFF_ROWS) {
				hidden += changedSides(entry);
				continue;
			}
			this.renderDiffEntry(host, entry);
			drawn++;
		}

		if (hidden > 0) {
			host.createDiv({
				cls: 'downlink-review-diff-more',
				text: `… ${hidden} more changed ${plural(hidden, 'line', 'lines')} not shown`,
			});
		}

		// A note with no such section isn't having anything replaced — it's getting one appended, which is
		// a different promise and worth saying rather than showing as a wall of additions.
		if (update.current === undefined) return `New section · +${stat.added}`;

		const parts: string[] = [];
		if (stat.added > 0) parts.push(`+${stat.added}`);
		if (stat.removed > 0) parts.push(`-${stat.removed}`);
		return parts.join(' ');
	}

	private renderDiffEntry(host: HTMLElement, entry: DiffSplitEntry): void {
		if (entry.kind === 'gap') {
			// Spans both columns: a run of unchanged lines was unchanged on both sides by definition.
			host.createDiv({
				cls: 'downlink-review-diff-gap',
				text: `⋯ ${entry.count} unchanged ${plural(entry.count, 'line', 'lines')}`,
			});
			return;
		}

		this.renderDiffCell(host, entry.left);
		this.renderDiffCell(host, entry.right);
	}

	private renderDiffCell(host: HTMLElement, cell: DiffCell): void {
		const el = host.createDiv({ cls: `downlink-review-diff-cell is-${cell.kind}` });
		// The marker, not just the colour: a diff that only distinguishes added from removed by background
		// is a diff some readers can't read, and that holds per column.
		el.createSpan({ cls: 'downlink-review-diff-marker', text: MARKERS[cell.kind] });
		el.createSpan({ cls: 'downlink-review-diff-text', text: cell.text });
	}

	/**
	 * Draws a comparison in place of a diff: the two notes' facts read across, the evidence row marked,
	 * and a cell per side for the recordings — left empty here, see mountMedia.
	 *
	 * Three grid columns — label, video, episode — with the cells appended in row order, the diff's own
	 * arrangement: a value that wraps takes its row down with it, so the two sides can never drift.
	 */
	private renderComparison(host: HTMLElement, row: ReviewRow, compare: UpdateComparison): void {
		host.createDiv({ cls: 'downlink-review-compare-corner' });
		this.renderComparisonHead(host, compare.left);
		this.renderComparisonHead(host, compare.right);

		if (compare.left.media || compare.right.media) {
			host.createDiv({ cls: 'downlink-review-compare-corner' });
			row.mediaHosts = {
				left: host.createDiv({ cls: 'downlink-review-compare-media' }),
				right: host.createDiv({ cls: 'downlink-review-compare-media' }),
			};
		}

		for (const fact of compare.rows) {
			const evidence = fact.evidence ? ' is-evidence' : '';
			host.createDiv({ cls: `downlink-review-compare-label${evidence}`, text: fact.label });
			this.renderComparisonCell(host, fact.left, compare.left, evidence);
			this.renderComparisonCell(host, fact.right, compare.right, evidence);
		}
	}

	/** The kind line over a column, and the note's title as a link into it. */
	private renderComparisonHead(host: HTMLElement, side: ComparisonSide): void {
		const head = host.createDiv({ cls: 'downlink-review-compare-head' });
		head.createDiv({ cls: 'downlink-review-compare-kind', text: side.kind });
		// `internal-link` for core's own link styling, the way Preview's meta rows read; the click still
		// has to be wired here, since core's delegated handler runs only on rendered-markdown containers.
		const link = head.createEl('a', {
			cls: 'internal-link downlink-review-compare-title',
			text: side.title,
			href: side.path,
		});
		// An empty sourcePath, as the dashboard passes: the target is a full vault path, so there is no
		// note for it to be relative to.
		onLinkClick(link, (pane) => void this.app.workspace.openLinkText(side.path, '', pane));
		onInternalLinkContextMenu(link, this.app, { target: side.path, sourcePath: '' });
	}

	private renderComparisonCell(
		host: HTMLElement,
		value: ComparisonValue | undefined,
		side: ComparisonSide,
		evidence: string,
	): void {
		// The narrow-pane layout stacks the two sides and names each cell's side off this attribute.
		const cell = host.createDiv({ cls: `downlink-review-compare-cell${evidence}`, attr: { 'data-side': side.kind } });
		if (!value) {
			// Said, faintly, rather than left blank: an empty cell in a row of facts reads as a gap.
			cell.addClass('is-absent');
			cell.setText('—');
			return;
		}
		const url = httpUrl(value.url);
		if (!url) {
			cell.setText(value.text);
			return;
		}
		// A real anchor, so left and middle click work natively; only the right button needs wiring.
		const anchor = cell.createEl('a', {
			cls: 'external-link',
			text: value.text,
			attr: { href: url, target: '_blank', rel: 'noopener', title: url },
		});
		onExternalLinkContextMenu(anchor, this.app, url);
	}

	/** Puts the recordings into an open row that has scrolled into view. Once per open: a second sight of
	 *  a mounted row is a no-op, and collapsing is what unmounts. */
	private mountMedia(row: ReviewRow): void {
		const compare = row.update.compare;
		const hosts = row.mediaHosts;
		if (!compare || !hosts || row.disposeMedia || !row.expanded) return;
		this.observer?.unobserve(row.diffEl);

		const disposers: (() => void)[] = [];
		for (const [side, host] of [
			[compare.left, hosts.left],
			[compare.right, hosts.right],
		] as const) {
			const media = side.media;
			if (!media) continue;
			if (media.kind === 'youtube') {
				// The same stage Preview embeds into, so the two sides are the same size on screen.
				const stage = host.createDiv({ cls: 'downlink-preview-stage' });
				renderYouTubeEmbed(stage, media.videoId);
				disposers.push(() => stage.remove());
				continue;
			}
			const tracks = selectPlaybackTracks(media.episode, {
				preferStandardVideoOverHls: this.plugin.settings.preferStandardVideoOverHls,
			});
			const kind = resolveTrackKind(tracks, DEFAULT_TRACK);
			if (!kind) continue;
			// Preview's own player, minus what only the panel wants of it: no playhead listener (there is no
			// chapter list here), no lock to set on play, no interval menu writing settings.
			const player = new MediaPlayer(host, {
				onFallback: (reason) => new Notice(`Downlink: ${reason}`),
				skipIntervals: () => ({
					back: this.plugin.settings.skipBackSeconds,
					forward: this.plugin.settings.skipForwardSeconds,
				}),
			});
			if (media.posterUrl) {
				// Its own class rather than Preview's stage-art one: that class carries the zoom cursor for
				// a click renderArtwork wires to the lightbox, and nothing is wired here — the cover is a
				// picture for the audio stage, not a control. The sizing is shared in styles.css.
				player.posterHostEl.createEl('img', {
					cls: 'downlink-review-compare-poster',
					attr: { src: media.posterUrl, alt: side.title },
				});
			}
			player.load(tracks, kind, {
				durationSeconds: media.episode.durationSeconds,
				videoDurationSeconds: media.episode.videoDurationSeconds,
				posterUrl: media.posterUrl,
			});
			disposers.push(() => player.destroy());
		}

		row.disposeMedia = () => {
			for (const dispose of disposers) dispose();
			row.disposeMedia = undefined;
		};
	}

	private disposeRowMedia(row: ReviewRow): void {
		this.observer?.unobserve(row.diffEl);
		row.disposeMedia?.();
	}

	/** Before the rows are thrown away — a re-render, or the view closing — so no player outlives its row. */
	private disposeAllMedia(): void {
		for (const row of this.rows) this.disposeRowMedia(row);
	}

	private setExpanded(row: ReviewRow, expanded: boolean): void {
		row.expanded = expanded;
		// Hidden rather than rebuilt, so reopening a row costs nothing and the diff is computed once.
		row.diffEl.hidden = !expanded;
		row.disclosureEl.setAttribute('aria-expanded', String(expanded));
		setIcon(row.chevronEl, expanded ? 'chevron-down' : 'chevron-right');

		// Media follows the row's open state, one direction each way: opening puts the row in front of the
		// observer, which mounts on sight; closing tears down at once, so a stream never plays on from
		// under a collapsed row.
		if (!row.mediaHosts) return;
		if (expanded) this.observer?.observe(row.diffEl);
		else this.disposeRowMedia(row);
	}

	private setVerdict(row: ReviewRow, verdict: Verdict): void {
		this.applyVerdict(row, row.verdict === verdict ? 'undecided' : verdict);
		this.syncApplyState();
	}

	private applyVerdict(row: ReviewRow, verdict: Verdict): void {
		row.verdict = verdict;
		row.rowEl.toggleClass('is-accepted', verdict === 'accepted');
		row.rowEl.toggleClass('is-declined', verdict === 'declined');
		row.acceptEl.setAttribute('aria-pressed', String(verdict === 'accepted'));
		row.declineEl.setAttribute('aria-pressed', String(verdict === 'declined'));

		// A declined row has been dealt with, so it stops taking up the height of an open diff.
		if (verdict === 'declined') this.setExpanded(row, false);
	}

	private accepted(): ReviewRow[] {
		return this.rows.filter((row) => row.verdict === 'accepted');
	}

	/** Declined rows the kind records a decline for — the only ones a decline does anything to. */
	private dismissed(): ReviewRow[] {
		return this.rows.filter((row) => row.verdict === 'declined' && row.update.decline !== undefined);
	}

	private syncApplyState(): void {
		const count = this.accepted().length;
		const dismissed = this.dismissed().length;

		this.countEl?.setText(`${count} of ${this.rows.length} accepted`);
		if (!this.applyEl) return;
		// A decline that is recorded is a decision the button has to be able to carry on its own: a
		// reader who declines every suggested link has nothing to accept and still needs to be done.
		if (count > 0) this.applyEl.setText(`Apply ${count} ${plural(count, 'update', 'updates')}`);
		else if (dismissed > 0) this.applyEl.setText(`Dismiss ${dismissed} ${plural(dismissed, 'suggestion', 'suggestions')}`);
		else this.applyEl.setText('Apply updates');
		this.applyEl.disabled = count + dismissed === 0;
	}

	/**
	 * Writes the accepted rows, and nothing else.
	 *
	 * What's left stays on screen rather than sending the reader back to the index: accepting two of
	 * twenty-five is a normal way to work through a list, and returning to the index would make carrying
	 * on cost another fetch of a feed already in hand. The applied rows go, since their diffs now describe
	 * a note that no longer holds that text; a declined row keeps its verdict, as the record of what this
	 * session has already been through.
	 */
	private async apply(): Promise<void> {
		const accepted = this.accepted();
		const dismissed = this.dismissed();
		if (accepted.length + dismissed.length === 0 || !this.collection) return;

		if (this.applyEl) {
			this.applyEl.disabled = true;
			this.applyEl.setText('Applying…');
		}

		const applied = new Set(accepted.map((row) => row.update));
		// A recorded decline is dealt with as finally as an accept, so those rows go too.
		const settled = new Set(dismissed.map((row) => row.update));
		const updated = await applyUpdates(this.plugin, [...applied], [...settled]);
		if (updated > 0) {
			new Notice(updateAction(this.collection.kind).done(updated, [...applied].map((update) => update.entry)));
		}
		if (settled.size > 0) {
			new Notice(`Downlink: dismissed ${settled.size} suggested ${plural(settled.size, 'link', 'links')}.`);
		}

		const remaining = this.collection.updates.filter((update) => !applied.has(update) && !settled.has(update));
		if (remaining.length === 0) {
			this.load(undefined);
			return;
		}

		// Expanded state travels with the verdict, keyed on the same update identity. A reader who opened
		// six diffs to work through them is still working through them after applying two of the rest, and
		// a re-render that shut all six would read as the list having been thrown away.
		const before = new Map(this.rows.map((row) => [row.update, { verdict: row.verdict, expanded: row.expanded }] as const));
		this.collection = { ...this.collection, updates: remaining };
		this.render();
		for (const row of this.rows) {
			const previous = before.get(row.update);
			if (!previous) continue;
			if (previous.verdict === 'declined') this.applyVerdict(row, 'declined');
			// After the verdict: declining collapses a row, and a row the reader had open should stay open.
			else if (previous.expanded) this.setExpanded(row, true);
		}
		this.syncApplyState();
	}
}

/** How many of a truncated row's two sides were changes, so the "not shown" count is a line count rather
 *  than a row count — the same number the unified diff reported. */
function changedSides(entry: DiffSplitEntry): number {
	if (entry.kind !== 'row') return 0;
	return (entry.left.kind === 'removed' ? 1 : 0) + (entry.right.kind === 'added' ? 1 : 0);
}
