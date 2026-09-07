// A line-level diff, for showing a user what an update would do to their note before it does it.
//
// Hand-rolled rather than pulled from npm. It's a hundred lines, and the alternative is a second
// runtime dependency next to hls.js — which is there because Chromium genuinely cannot play HLS, a bar
// a diff doesn't clear. Nothing here touches the DOM or Obsidian, so it can be reasoned about alone.
//
// Lines rather than words or characters, because of what's actually being compared. A `# XML` block is
// one element per line and a publisher's edit is usually one of them; a chapters table is one chapter
// per row. In both, the changed line *is* the changed thing, and a word-level diff inside it would add
// precision nobody needs. See ROADMAP.md for the case that would change that.

/** One line of the diff, in the order it appears in the merged result. */
export interface DiffLine {
	kind: 'context' | 'added' | 'removed';
	text: string;
}

/** Stands in for a run of unchanged lines collapseContext folded away. */
export interface DiffGap {
	kind: 'gap';
	count: number;
}

export type DiffRow = DiffLine | DiffGap;

/**
 * The ceiling on the LCS table, in cells.
 *
 * The table is an Int32Array, so a million cells is 4MB and a few tens of milliseconds — fine for a
 * modal that has already waited on a network fetch. Past that the quadratic cost stops being worth
 * paying for a better-looking diff, and the fallback below is still a truthful answer.
 */
const MAX_LCS_CELLS = 1_000_000;

/**
 * Splits into lines for comparison.
 *
 * CRLF is normalized away, or a note saved by an editor with different line endings from the feed it
 * came from would report every single line as changed — a diff that is technically right and
 * completely useless. An empty string is no lines rather than one empty one, so a note with no section
 * at all comes out as pure additions instead of a phantom blank line being "replaced".
 */
function splitLines(text: string): string[] {
	if (text.length === 0) return [];
	return text.replace(/\r\n?/g, '\n').split('\n');
}

/**
 * A unified line diff of `before` against `after`.
 *
 * Common prefix and suffix are trimmed before the LCS runs, which is what makes the common case cheap:
 * a publisher moving one `<pubDate>` inside an otherwise identical block reduces to a two-line problem
 * however long the block is.
 */
export function diffLines(before: string, after: string): DiffLine[] {
	const a = splitLines(before);
	const b = splitLines(after);

	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;

	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}

	return [
		...context(a.slice(0, start)),
		...diffMiddle(a.slice(start, endA), b.slice(start, endB)),
		...context(a.slice(endA)),
	];
}

const context = (lines: string[]): DiffLine[] => lines.map((text) => ({ kind: 'context', text }));
const removed = (lines: string[]): DiffLine[] => lines.map((text) => ({ kind: 'removed', text }));
const added = (lines: string[]): DiffLine[] => lines.map((text) => ({ kind: 'added', text }));

/**
 * The part that actually differs, once the matching ends have been taken off.
 *
 * Above the cell ceiling this degrades to "all of the old, then all of the new" rather than trying
 * harder. That's the honest reading of two blocks too different to align — and it's the shape a
 * minified feed produces anyway, where the whole document is a single line.
 */
function diffMiddle(a: string[], b: string[]): DiffLine[] {
	if (a.length === 0) return added(b);
	if (b.length === 0) return removed(a);

	if ((a.length + 1) * (b.length + 1) > MAX_LCS_CELLS) return [...removed(a), ...added(b)];

	// Longest common subsequence, filled from the back so the walk below can go forwards — which is
	// what keeps the output in document order without a reverse at the end.
	const width = b.length + 1;
	const table = new Int32Array((a.length + 1) * width);
	/** Reads a cell. Past the filled edge an LCS length genuinely is 0, so the fallback is the
	 *  definition rather than a guess made to satisfy noUncheckedIndexedAccess. */
	const cell = (i: number, j: number): number => table[i * width + j] ?? 0;

	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			table[i * width + j] = a[i] === b[j] ? cell(i + 1, j + 1) + 1 : Math.max(cell(i + 1, j), cell(i, j + 1));
		}
	}

	const rows: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		const left = a[i];
		const right = b[j];
		// Both indices are in range, so this is unreachable; bailing keeps the walk total without an
		// assertion, and the tail loops below emit whatever is left either way.
		if (left === undefined || right === undefined) break;

		if (left === right) {
			rows.push({ kind: 'context', text: left });
			i++;
			j++;
		} else if (cell(i + 1, j) >= cell(i, j + 1)) {
			// `>=` rather than `>`: at a tie, spend the removal first, so a replaced line reads as the
			// old one struck out above the new one rather than the other way round.
			rows.push({ kind: 'removed', text: left });
			i++;
		} else {
			rows.push({ kind: 'added', text: right });
			j++;
		}
	}

	return [...rows, ...removed(a.slice(i)), ...added(b.slice(j))];
}

/**
 * Folds runs of unchanged lines more than `radius` away from any change into a single gap marker.
 *
 * Without this, a one-element edit in a 400-line `<channel>` block renders as 400 rows the reader has
 * to scan for the two that matter. The kept context is what makes a change legible — a line on its own
 * says what it now is, but not where in the document it sits.
 */
export function collapseContext(lines: DiffLine[], radius = 2): DiffRow[] {
	const keep = new Array<boolean>(lines.length).fill(false);
	for (const [i, line] of lines.entries()) {
		if (line.kind === 'context') continue;
		for (let j = Math.max(0, i - radius); j <= Math.min(lines.length - 1, i + radius); j++) keep[j] = true;
	}

	const rows: DiffRow[] = [];
	let gap = 0;
	for (const [i, line] of lines.entries()) {
		if (!keep[i]) {
			gap++;
			continue;
		}
		if (gap > 0) {
			rows.push({ kind: 'gap', count: gap });
			gap = 0;
		}
		rows.push(line);
	}
	if (gap > 0) rows.push({ kind: 'gap', count: gap });

	return rows;
}

/** How much moved, for the one-line summary on a collapsed row. */
export function diffStat(lines: DiffLine[]): { added: number; removed: number } {
	let addedCount = 0;
	let removedCount = 0;
	for (const line of lines) {
		if (line.kind === 'added') addedCount++;
		else if (line.kind === 'removed') removedCount++;
	}
	return { added: addedCount, removed: removedCount };
}

/** One side of a split row. `empty` is the side a change has nothing on — a pure addition's left. */
export interface DiffCell {
	kind: 'context' | 'added' | 'removed' | 'empty';
	text: string;
}

/** One line of the diff as the two columns show it: what the note holds, and what would replace it. */
export interface DiffSplitRow {
	kind: 'row';
	left: DiffCell;
	right: DiffCell;
}

export type DiffSplitEntry = DiffSplitRow | DiffGap;

const EMPTY_CELL: DiffCell = { kind: 'empty', text: '' };

/**
 * Pairs a unified diff into the two columns the review view draws.
 *
 * A layout pass over what collapseContext already returned, not a second diff: the alignment comes from
 * zipping each run of removals against the run of additions that follows it, which is exactly the pairing
 * `diffLines` already implies by emitting the removal first on a tie. Where one run is longer, the short
 * side runs out into `empty` cells — a pure addition is an empty left and a filled right, which is what
 * makes an insertion read as one at a glance rather than as a line that changed into something else.
 *
 * Gaps pass straight through; the renderer spans them across both columns, since a run of unchanged lines
 * was unchanged on both sides by definition.
 */
export function splitRows(rows: DiffRow[]): DiffSplitEntry[] {
	const split: DiffSplitEntry[] = [];
	let removals: DiffLine[] = [];
	let additions: DiffLine[] = [];

	const flush = () => {
		for (let i = 0; i < Math.max(removals.length, additions.length); i++) {
			split.push({
				kind: 'row',
				left: removals[i] ?? EMPTY_CELL,
				right: additions[i] ?? EMPTY_CELL,
			});
		}
		removals = [];
		additions = [];
	};

	for (const row of rows) {
		if (row.kind === 'removed') {
			// A removal after an addition starts a new pairing: the run that addition belonged to is
			// over, and holding both open would align this line against a change it isn't part of.
			if (additions.length > 0) flush();
			removals.push(row);
			continue;
		}
		if (row.kind === 'added') {
			additions.push(row);
			continue;
		}

		flush();
		if (row.kind === 'gap') split.push(row);
		else split.push({ kind: 'row', left: row, right: row });
	}
	flush();

	return split;
}
