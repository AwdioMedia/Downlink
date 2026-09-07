// Shows a user what an update would do to their notes, before it does it.
//
// The three drift buttons on the dashboard used to be all-or-nothing: a click rewrote a body section in
// every drifted note in the feed, and there was no way to know beforehand which notes, what in them, or
// whether an edit of the user's own was about to be replaced. The two-hash arrangement exists so that
// the click is the user's consent (CLAUDE.md's Note Content Safety) — this is what makes that consent
// informed rather than nominal.
//
// **Nothing is accepted by default**, and that asymmetry is deliberate. Declining costs nothing and is
// never final: an update left out is simply not written, its hashes stay divergent, and it is offered
// again next time. Accepting is the direction that can't be undone — Downlink caches nothing between
// detection and apply, so once a section is replaced the text that was there is gone. The safe state is
// therefore the resting state, and the user opts in per row or with Accept all.
//
// The "before" is read off the note on disk rather than reconstructed from a hash, which is the whole
// honesty of the thing: a user who corrected or annotated a section sees their own words in the removed
// half of the diff. See readSection in ../feeds/note-sections.ts.

import { App, ButtonComponent, Modal, Setting, setIcon } from 'obsidian';
import { PendingUpdate, UpdateCollection } from '../feeds/pending-updates';
import { DiffRow, collapseContext, diffLines, diffStat } from '../utils/diff';

/**
 * How many diff lines one row will draw before giving up and reporting a count.
 *
 * A wholesale rewrite of a large channel-level XML block is thousands of lines, and a modal holding
 * thousands of divs per row — times however many rows — is a modal that takes a visible moment to open.
 * Past a few hundred lines nobody is reading the diff anyway; they're deciding on the shape of it.
 */
const MAX_DIFF_ROWS = 400;

/** ASCII, not the typographic minus: these read as a diff, and `-` is what a diff uses. */
const MARKERS: Record<'added' | 'removed' | 'context', string> = {
	added: '+',
	removed: '-',
	// A non-breaking space, so the marker column keeps its width on an unchanged line.
	context: ' ',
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
}

function plural(count: number, one: string, many: string): string {
	return count === 1 ? one : many;
}

class ReviewUpdatesModal extends Modal {
	private readonly rows: ReviewRow[] = [];
	private applyButton?: ButtonComponent;
	private countEl?: HTMLElement;

	constructor(
		app: App,
		private readonly collection: UpdateCollection,
		private readonly resolve: (accepted: PendingUpdate[] | undefined) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.addClass('downlink-review');

		const header = contentEl.createDiv({ cls: 'downlink-modal-header' });
		header.createEl('h2', { text: this.collection.feed.title });

		this.renderStatus(contentEl);
		this.renderToolbar(contentEl);

		const list = contentEl.createDiv({ cls: 'downlink-review-list' });
		for (const update of this.collection.updates) this.renderRow(list, update);

		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((button) => {
				this.applyButton = button.setCta().onClick(() => {
					// Resolved before closing: onClose resolves undefined for every other way out of
					// this dialog, and a promise keeps whichever answer arrives first.
					this.resolve(this.accepted());
					this.close();
				});
			});

		this.syncApplyState();

		// With one row there is nothing to scan, so a collapsed row is only a click standing between
		// the reader and the single thing they opened this for.
		const only = this.rows.length === 1 ? this.rows[0] : undefined;
		if (only) this.setExpanded(only, true);
	}

	onClose(): void {
		this.contentEl.empty();
		// Harmless after a confirmed choice, and the only thing that answers Escape, the close button,
		// and a click outside.
		this.resolve(undefined);
	}

	/** Each medium's own word for the section being replaced, matching the H1 it will rewrite. */
	private sectionNoun(): string {
		if (this.collection.kind === 'xml') return 'XML';
		if (this.collection.kind === 'chapters') return 'chapters';
		// "Show notes" only once an episode is actually in the set: a podcast feed's pending updates
		// can be nothing but the show note's own blurb, which sits under `# Description`.
		return this.collection.updates.some((update) => update.entry.contentType === 'podcast-episode')
			? 'show notes'
			: 'description';
	}

	private renderStatus(container: HTMLElement): void {
		const status = container.createDiv({ cls: 'downlink-modal-status' });
		const count = this.collection.updates.length;

		status.createDiv({
			text:
				`The source has changed the ${this.sectionNoun()} on ${count} ${plural(count, 'note', 'notes')}. ` +
				'Nothing is written until you accept it.',
		});

		if (this.collection.kind === 'xml') {
			// The one update that discards a record rather than replacing a reading of one. Said out
			// loud here because it's the difference between this button and the other two.
			status.createDiv({
				cls: 'downlink-setting-warning',
				text: 'Applying replaces the archived markup — Downlink keeps no copy of what it replaces.',
			});
		}

		const { gone, matched } = this.collection.settled;
		const { unavailable } = this.collection;

		// Said out loud so a count that dropped between the dashboard and this modal reads as an
		// answer rather than as something having gone wrong.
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

		if (unavailable > 0) {
			status.createDiv({
				text:
					`${unavailable} chapter ${plural(unavailable, 'file', 'files')} could not be reached — ` +
					`${plural(unavailable, 'it', 'they')} will be offered again.`,
			});
		}
	}

	private renderToolbar(container: HTMLElement): void {
		const toolbar = container.createDiv({ cls: 'downlink-review-toolbar' });

		const acceptAll = toolbar.createEl('button', {
			cls: 'downlink-review-accept-all',
			attr: { type: 'button' },
		});
		setIcon(acceptAll.createSpan({ cls: 'downlink-review-accept-all-icon' }), 'check-check');
		acceptAll.createSpan({ text: 'Accept all' });
		acceptAll.addEventListener('click', () => {
			for (const row of this.rows) this.applyVerdict(row, 'accepted');
			this.syncApplyState();
		});

		// No "Decline all": Cancel already is it, and a second control that means the same thing is a
		// second thing to reason about.
		this.countEl = toolbar.createDiv({ cls: 'downlink-review-count' });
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

		const diffEl = rowEl.createDiv({ cls: 'downlink-review-diff' });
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

		summaryEl.setText(this.renderDiff(diffEl, update));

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

	/** Draws the diff and returns the one-line summary its row is labelled with. */
	private renderDiff(host: HTMLElement, update: PendingUpdate): string {
		const lines = diffLines(update.current ?? '', update.incoming);
		const stat = diffStat(lines);

		let drawn = 0;
		let hidden = 0;
		for (const row of collapseContext(lines)) {
			if (drawn >= MAX_DIFF_ROWS) {
				if (row.kind !== 'gap' && row.kind !== 'context') hidden++;
				continue;
			}
			this.renderDiffRow(host, row);
			drawn++;
		}

		if (hidden > 0) {
			host.createDiv({
				cls: 'downlink-review-diff-more',
				text: `… ${hidden} more changed ${plural(hidden, 'line', 'lines')} not shown`,
			});
		}

		// A note with no such section isn't having anything replaced — it's getting one appended, which
		// is a different promise and worth saying rather than showing as a wall of additions.
		if (update.current === undefined) return `New section · +${stat.added}`;

		const parts: string[] = [];
		if (stat.added > 0) parts.push(`+${stat.added}`);
		if (stat.removed > 0) parts.push(`-${stat.removed}`);
		return parts.join(' ');
	}

	private renderDiffRow(host: HTMLElement, row: DiffRow): void {
		if (row.kind === 'gap') {
			host.createDiv({
				cls: 'downlink-review-diff-line is-gap',
				text: `⋯ ${row.count} unchanged ${plural(row.count, 'line', 'lines')}`,
			});
			return;
		}

		const line = host.createDiv({ cls: `downlink-review-diff-line is-${row.kind}` });
		// The marker, not just the colour: a diff that only distinguishes added from removed by
		// background is a diff some readers can't read.
		line.createSpan({ cls: 'downlink-review-diff-marker', text: MARKERS[row.kind] });
		line.createSpan({ cls: 'downlink-review-diff-text', text: row.text });
	}

	private setExpanded(row: ReviewRow, expanded: boolean): void {
		row.expanded = expanded;
		// Hidden rather than rebuilt, so reopening a row costs nothing and the diff is computed once.
		row.diffEl.hidden = !expanded;
		row.disclosureEl.setAttribute('aria-expanded', String(expanded));
		setIcon(row.chevronEl, expanded ? 'chevron-down' : 'chevron-right');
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

	private accepted(): PendingUpdate[] {
		return this.rows.filter((row) => row.verdict === 'accepted').map((row) => row.update);
	}

	private syncApplyState(): void {
		const count = this.accepted().length;

		this.countEl?.setText(`${count} of ${this.rows.length} accepted`);
		this.applyButton
			?.setButtonText(count === 0 ? 'Apply updates' : `Apply ${count} ${plural(count, 'update', 'updates')}`)
			.setDisabled(count === 0);
	}
}

/**
 * Asks which of a feed's pending updates to write, resolving undefined if the user would rather not
 * write any.
 *
 * Chooses; never writes. The caller hands the accepted list to applyUpdates, which keeps this file out
 * of the vault entirely and matches how promptSeasonlessStructure keeps the feeds layer out of the UI.
 */
export function reviewUpdates(app: App, collection: UpdateCollection): Promise<PendingUpdate[] | undefined> {
	return new Promise((resolve) => {
		new ReviewUpdatesModal(app, collection, resolve).open();
	});
}
