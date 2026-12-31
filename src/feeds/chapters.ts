// Chapters: reading the two formats a podcast feed publishes them in, writing them into an episode
// note as a table, and reading that table back out again.
//
// **The note is the record, and the table is the format it's kept in.** Everything downstream, the
// Preview panel included, reads chapters back out of the note rather than re-fetching them: it's the
// same principle a network's card grid follows, that the panel previews the note in front of the
// user. A user who edits a chapter title, corrects a start time, or deletes a row sees exactly that,
// and browsing between episodes costs no network at all.
//
// **The file is polled, though, because it is a file.** That's the point of the format — chapters
// live beside the audio rather than inside it, so a publisher can add them the day after release or
// fix a typo in one long after the episode is out, which ID3 chapters baked into an mp3 can never
// do. Downlink re-checks it on every refresh (conditionally, so an unchanged file costs a bodiless
// 304) and records the drift; what it does *not* do is rewrite the note off the back of it. See
// chapter-sync.ts, and CLAUDE.md's Note Content Safety section.
//
// That round trip is why the writer and the reader are in one file: the table is a wire format
// between them, and a change to one side that missed the other would lose a listener's chapters
// without ever failing.
//
// Two formats arrive here and leave as the same table. **Podcasting 2.0's `<podcast:chapters>`**
// points at a JSON file, which is why the polling above exists at all. **Podlove Simple Chapters**
// (`psc:`) predates it and is still what Podlove Publisher emits; it carries the chapters inline in
// the `<item>` — no second request, and they change when the feed does — or names an external `.psc`
// file, which goes down the same polled path as the JSON one. Their fields map 1:1, so everything
// past parsePodloveChapters and parseChaptersJson is shared.
//
// Embedded ID3 chapter frames remain out of scope — reading those means downloading and demuxing the
// audio file itself, and they can't be corrected after publication anyway.

import { requestUrl } from 'obsidian';
import { downlinkUserAgent } from './user-agent';
import { PodcastChapter } from '../types';
import { formatTimecode, parseTimecode } from '../utils/duration';
import { ensureListEntry } from '../utils/frontmatter';
import { hashText } from '../utils/hash';
import { escapeHashtags, unescapeHashtags } from '../utils/hashtags';
import { hostOf, httpUrl } from '../utils/urls';
import { queryNodes, queryText } from './xpath-utils';

/** The H1 an episode note's chapters table lives under, after `# Show Notes`. */
export const CHAPTERS_HEADING = 'Chapters';

/**
 * The `rel` a Podlove feed hangs an external `.psc` file off — `<atom:link rel="…" href="…">`.
 *
 * The same string as the namespace URI, which is the convention for a link relation nobody has
 * registered with IANA. It's the rel that identifies the link, so it's compared as a whole rather
 * than resolved as a namespace, and it lives here beside the parser that reads what's behind it.
 */
export const PODLOVE_CHAPTERS_REL = 'http://podlove.org/simple-chapters';

/**
 * The table's columns, in order — every column that can be written, not every column that is.
 *
 * `Start` sits directly beside `Chapter` because those two are what anyone actually reads across —
 * a title and where it begins. The two URL columns go last: most chapters carry neither, so putting
 * `Link` between the title and the time separated them with a column of blanks, and when a URL *is*
 * there its length pushes the timecode far off to the right.
 */
const COLUMNS = ['#', 'Chapter', 'Start', 'Link', 'Image'] as const;

type Column = (typeof COLUMNS)[number];

/**
 * Added to the `cssclasses` of a note that carries a chapters table, so styles.css can reach the
 * table without a rule that applies to every table in the vault.
 *
 * A column of URLs is what makes this necessary: auto table layout hands width out in proportion to
 * what a column's content demands, so at readable line width (700px) a bare URL takes the room the
 * chapter titles need and crushes them to Obsidian's 6ch floor. Obsidian applies `cssclasses` to
 * the reading view's `.markdown-preview-view` and Live Preview's `.markdown-source-view` alike —
 * and to a published note — which is why the hook is per-note rather than per-table: a table in
 * Live Preview is a CodeMirror widget that no markdown post-processor ever sees.
 */
export const CHAPTERS_CSS_CLASS = 'downlink-chapters';

/**
 * Claims Downlink's entry in the `cssclasses` of a note that carries a chapters table.
 *
 * Add-only, like every other list this touches. A publisher who removes their chapters doesn't get
 * to blank the table (see collectChapterUpdates), so the note still holds one and still needs the
 * class — and a class a user has since styled themselves isn't a refresh's to take away.
 */
export function ensureChaptersCssClass(fm: Record<string, unknown>): void {
	ensureListEntry(fm, 'cssclasses', CHAPTERS_CSS_CLASS);
}

/** Where each field sits in a row, when the table has no header to say otherwise. Derived from
 *  COLUMNS rather than written out, so reordering the table above moves the reader with it. */
const DEFAULT_LAYOUT: ColumnLayout = {
	title: COLUMNS.indexOf('Chapter'),
	start: COLUMNS.indexOf('Start'),
	url: COLUMNS.indexOf('Link'),
	image: COLUMNS.indexOf('Image'),
};

/** Which cell of a row holds which field. An index of -1 means the table has no such column, which
 *  reads back as an absent value rather than an error. */
interface ColumnLayout {
	title: number;
	start: number;
	url: number;
	image: number;
}

/**
 * What one attempt at an episode's chapters file came back with.
 *
 * Three outcomes rather than a nullable array, because the caller does something different with each
 * and collapsing any two of them has a real cost. `fetched` is an answer to compare against what the
 * note holds — an empty list included, since "the publisher removed their chapters" is an answer.
 * `unchanged` is the server saying so itself, which is the cheap common case. `unavailable` means try
 * again later and change nothing.
 */
export type ChaptersFetch =
	| { status: 'fetched'; chapters: PodcastChapter[]; etag?: string; modifiedAt?: string }
	| { status: 'unchanged' }
	| { status: 'unavailable' };

/** The `ETag` / `Last-Modified` a previous fetch came back with, replayed to ask "has this changed?" */
export interface ChaptersValidators {
	etag?: string;
	modifiedAt?: string;
}

/**
 * Fetches and parses an episode's chapters file.
 *
 * Requests go through `requestUrl` for the same reason the feed's do: it sidesteps CORS, which a
 * publisher's chapters file has no reason to have configured for a desktop app. The status is read
 * as a value to branch on (`throw: false`) rather than as an exception to reconstruct one from.
 *
 * **A 4xx is an answer, not an outage.** The file isn't there, which for these purposes is the same
 * as a file holding no chapters — where a 5xx is a server having a bad day, and a rejection with no
 * response at all (DNS, TLS, a timeout, no network) is the clearest retry there is.
 *
 * `validators` turn the poll into a conditional request. Downlink asks this file the same question on
 * every refresh cycle, so a server that can answer "unchanged" in a bodiless 304 should be given the
 * chance to — that's what HTTP validators are for, and it's the difference between being a good
 * citizen on a publisher's server and hammering it. It is only ever an optimization: if the server
 * ignores the headers and sends a 200, the body is hashed and compared exactly as it would have been.
 */
export async function fetchChapters(url: string, validators?: ChaptersValidators): Promise<ChaptersFetch> {
	let response;
	try {
		response = await requestUrl({
			url,
			throw: false,
			headers: { 'User-Agent': downlinkUserAgent(), ...conditionalHeaders(validators) },
		});
	} catch (error) {
		// The host, never the URL: a chapters URL can carry the same per-listener tokens an enclosure
		// does, and the console is not where those belong.
		console.warn('[Downlink] Could not reach the chapters file on', hostOf(url), error);
		return { status: 'unavailable' };
	}

	if (response.status === 304) return { status: 'unchanged' };

	if (response.status >= 500) {
		console.warn('[Downlink] Chapters file on', hostOf(url), 'returned HTTP', response.status);
		return { status: 'unavailable' };
	}

	if (response.status >= 400) {
		console.warn('[Downlink] Chapters file on', hostOf(url), 'returned HTTP', response.status);
		return { status: 'fetched', chapters: [] };
	}

	return {
		status: 'fetched',
		chapters: parseChaptersDocument(response.text),
		etag: header(response.headers, 'etag'),
		modifiedAt: header(response.headers, 'last-modified'),
	};
}

function conditionalHeaders(validators: ChaptersValidators | undefined): Record<string, string> {
	const headers: Record<string, string> = {};
	if (validators?.etag) headers['If-None-Match'] = validators.etag;
	if (validators?.modifiedAt) headers['If-Modified-Since'] = validators.modifiedAt;
	return headers;
}

/** Header lookup that doesn't assume a casing. HTTP header names are case-insensitive, and which
 *  case a given stack hands back is not something to build on. */
function header(headers: Record<string, string>, name: string): string | undefined {
	const match = Object.keys(headers).find((key) => key.toLowerCase() === name);
	return match ? headers[match] : undefined;
}

/**
 * A chapter set's fingerprint, for telling whether the publisher has changed it.
 *
 * Hashes the *table* rather than the chapters, so it measures exactly what a note would hold: a
 * change the table can't represent — the `endTime` or `location` Downlink doesn't ingest, a
 * reordering that sorts back to the same place — correctly isn't a change worth offering anybody.
 */
export function hashChapters(chapters: PodcastChapter[]): string {
	return hashText(chaptersSection(chapters));
}

/**
 * Reads the JSON chapters format (v1.2) into the subset Downlink keeps.
 *
 * Every field is validated rather than trusted: this is a JSON file on a stranger's server, reached
 * by following a URL out of an XML file on another one. A chapter missing the format's one required
 * field (`startTime`) is dropped, since without it there's nothing to number, sort, or seek to;
 * everything else is optional and simply comes back undefined.
 *
 * Sorted by start time. The format says chapters are "assumed to be in ascending order", which is an
 * assumption and not a guarantee — and the order is what the table's numbering and the panel's
 * which-chapter-is-playing lookup are both built on.
 */
export function parseChaptersJson(text: string): PodcastChapter[] {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return [];
	}

	if (!isRecord(data) || !Array.isArray(data.chapters)) return [];

	const chapters: PodcastChapter[] = [];
	for (const raw of data.chapters) {
		if (!isRecord(raw)) continue;

		const { startTime } = raw;
		if (typeof startTime !== 'number' || !Number.isFinite(startTime) || startTime < 0) continue;

		chapters.push({
			startSeconds: startTime,
			title: cleanText(raw.title),
			url: httpUrl(raw.url),
			imageUrl: httpUrl(raw.img),
		});
	}

	return sortByStart(chapters);
}

/**
 * Reads Podlove Simple Chapters — `<psc:chapters>` holding a `<psc:chapter>` per entry — out of an
 * `<item>`, or out of a standalone `.psc` document whose root element *is* `<psc:chapters>`. The
 * expression is relative, so one function covers both and the caller just picks the context node.
 *
 * The `[1]` is the spec's own rule: there must be only one `<psc:chapters>` element, and clients
 * should ignore any extras.
 *
 * PSC's four attributes map exactly onto the four fields the table holds, so there's nothing here to
 * decide about what to keep. A chapter whose `start` won't parse is dropped, the same rule
 * parseChaptersJson applies to `startTime`: without it there's nothing to number, sort or seek to.
 * `title` is mandatory too by the letter of the spec, but a missing one is a silent chapter
 * everywhere else in Downlink rather than a reason to throw the entry away — see the leniency
 * parseChapters already extends to `<podcast:chapters>` missing its required `type`.
 *
 * `version` is deliberately not read. The spec's header says 1.2 while its own body still says "the
 * current version is 1.1", and nothing about the format has ever changed in a way a parser branches
 * on — a chapter written against 1.0 parses identically today.
 */
export function parsePodloveChapters(doc: XMLDocument, context: Node): PodcastChapter[] {
	const chapters = queryNodes(doc, context, 'psc:chapters[1]/psc:chapter')
		.map((node): PodcastChapter | undefined => {
			// Normal Play Time, which parseTimecode already reads — see its own doc comment for why a
			// dedicated NPT parser would be the wrong move.
			const startSeconds = parseTimecode(queryText(doc, node, '@start') ?? '');
			if (startSeconds === undefined) return undefined;

			return {
				startSeconds,
				title: cleanText(queryText(doc, node, '@title')),
				url: httpUrl(queryText(doc, node, '@href')),
				imageUrl: httpUrl(queryText(doc, node, '@image')),
			};
		})
		.filter((chapter): chapter is PodcastChapter => chapter !== undefined);

	return sortByStart(chapters);
}

/**
 * A fetched chapters file, whichever of the two formats it turns out to be in.
 *
 * **Told apart by the first character, not by `Content-Type`.** A `.psc` served as `text/plain` and
 * a JSON chapters file served as `application/octet-stream` are both routine — a header a publisher's
 * web server guessed from a file extension is not something to hang a parse on, where `<` versus `{`
 * separates XML from JSON with no ambiguity at all. It also means a `<podcast:chapters>` URL that
 * actually points at a PSC file works, which publishers do.
 *
 * The BOM strip is not defensive programming for its own sake: Podlove's own reference parser strips
 * `\xef\xbb\xbf` explicitly, which is what production taught them.
 */
export function parseChaptersDocument(text: string): PodcastChapter[] {
	const trimmed = text.replace(/^\uFEFF/, '').trimStart();
	return trimmed.startsWith('<') ? parseChaptersXml(trimmed) : parseChaptersJson(trimmed);
}

/** A standalone Podlove `.psc` document. Malformed XML reads as no chapters rather than throwing —
 *  nothing in the chapters path throws, because this is a second server's file and failing the
 *  refresh that just ingested the episode over it is a far worse trade. */
function parseChaptersXml(text: string): PodcastChapter[] {
	const doc = new DOMParser().parseFromString(text, 'text/xml');
	if (doc.querySelector('parsererror')) {
		console.warn('[Downlink] Chapters file is not well-formed XML.');
		return [];
	}

	return parsePodloveChapters(doc, doc);
}

/**
 * The `# Chapters` block written into an episode note's body, or nothing when there are no chapters.
 *
 * A markdown table rather than a list: a chapter is a handful of facts, and a handful of facts per
 * row is a table everywhere else in the world. It renders in reading view, in Live Preview, and on
 * Obsidian Publish, and it's the shape a reader can edit a title in without needing to know
 * anything about Downlink. Which columns it has depends on what the chapters carry — see
 * columnsFor.
 *
 * Start times are written as timecodes rather than raw seconds — this is a note a person reads, and
 * "1:09:21" is the form the same number takes in the transport bar a few pixels away. parseTimecode
 * reads them back, so nothing is lost but the fractions of a second, which no seek can hear.
 *
 * URLs go in bare. They're long, and a shortened label would read better — but this table is the
 * archival record of a file that lives on someone else's server and can be edited or deleted after
 * publication, so the whole URL is the point. Obsidian links a bare URL in reading view anyway.
 *
 * A hashtag in a title is escaped, or Obsidian would add the publisher's hashtag to the user's tags. The
 * title reads the same in the note, and parseChaptersTable takes the backslash off again.
 */
export function chaptersSection(chapters: PodcastChapter[]): string {
	const table = chaptersTable(chapters);
	return table ? `# ${CHAPTERS_HEADING}\n\n${table}\n` : '';
}

/**
 * Just the table, without the heading over it — what goes *inside* an existing `# Chapters` section
 * when the user applies an update to one. Empty when there are no chapters, which is what makes both
 * this and chaptersSection safe to call unconditionally.
 */
export function chaptersTable(chapters: PodcastChapter[]): string {
	if (chapters.length === 0) return '';

	const columns = columnsFor(chapters);
	const rows = chapters.map((chapter, index) => tableRow(tableCells(chapter, index, columns)));
	return [tableRow([...columns]), tableRow(columns.map(() => '---')), ...rows].join('\n');
}

/**
 * The columns this particular chapter set is written with: the three every chapter has, plus a URL
 * column only where some chapter actually carries one.
 *
 * A column nothing fills still costs the width the chapter titles need. Most episodes publish no
 * chapter artwork and many no links, so writing the full five would leave the common table with a
 * column or two of blanks squeezing the one thing anybody reads — and unlike the stylesheet's own
 * answer to that, this one reaches Obsidian Publish, exports, and any other renderer of the note.
 */
function columnsFor(chapters: PodcastChapter[]): Column[] {
	return COLUMNS.filter((column) => {
		if (column === 'Link') return chapters.some((chapter) => chapter.url !== undefined);
		if (column === 'Image') return chapters.some((chapter) => chapter.imageUrl !== undefined);
		return true;
	});
}

/** One chapter's cells, placed by the columns this table is being written with rather than listed in
 *  order — so reordering COLUMNS moves the writer and the reader together, and can't put a start
 *  time in the column the reader looks for a URL in. A field whose column isn't being written has
 *  nowhere to go, which is exactly the case columnsFor has already established is empty. */
function tableCells(chapter: PodcastChapter, index: number, columns: Column[]): string[] {
	const cells = columns.map(() => '');
	const place = (column: Column, value: string): void => {
		const at = columns.indexOf(column);
		if (at !== -1) cells[at] = value;
	};

	// Written but never read back — a chapter's number is its position, so a hand-renumbered table
	// still reads correctly.
	place('#', String(index + 1));
	place('Chapter', escapeHashtags(chapter.title ?? ''));
	place('Start', formatTimecode(chapter.startSeconds));
	place('Link', chapter.url ?? '');
	place('Image', chapter.imageUrl ?? '');
	return cells;
}

/**
 * Reads a `# Chapters` section's markdown back into chapters.
 *
 * Deliberately tolerant of a table the user has edited, because they're allowed to: rows are found
 * by looking for a cell that parses as a timecode in the start column, which means the header row
 * and the `---` separator filter themselves out without this having to know which line they were on.
 * A row that doesn't parse is skipped rather than failing the whole read, so one mangled line costs
 * one chapter instead of all of them.
 *
 * Numbers are taken from position rather than from the `#` column, so the panel and the note agree
 * even if a hand-edit renumbered them.
 */
export function parseChaptersTable(markdown: string): PodcastChapter[] {
	const rows = markdown
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line.startsWith('|'))
		.map(splitTableRow);

	const layout = columnLayout(rows);
	const chapters: PodcastChapter[] = [];

	for (const cells of rows) {
		const startSeconds = parseTimecode(cells[layout.start] ?? '');
		if (startSeconds === undefined) continue;

		chapters.push({
			startSeconds,
			title: cleanText(unescapeHashtags(cells[layout.title] ?? '')),
			url: cellUrl(cells[layout.url]),
			imageUrl: cellUrl(cells[layout.image]),
		});
	}

	return sortByStart(chapters);
}

/**
 * Works out which cell holds which field, by reading the table's own header row.
 *
 * Positions are not a safe assumption across time: the columns have been reordered once already, a
 * note written by an earlier build still sits in the vault with its own order and its own header
 * saying so, and a table written today carries only the columns its chapters filled. Reading the
 * header is what lets all of them be understood, rather than a change on this side silently
 * emptying the chapters tab on every note written before it.
 *
 * A table with no recognizable header — the user renamed the columns — falls back to the full
 * five-column order, which is the best guess available and the behavior this replaced.
 */
function columnLayout(rows: string[][]): ColumnLayout {
	for (const cells of rows) {
		const headings = cells.map((cell) => cell.toLowerCase());
		const start = headings.indexOf('start');
		const title = headings.indexOf('chapter');
		// Both, because one alone could be a chapter titled "Start". A row carrying the two of them as
		// whole cells is a header; a row carrying a timecode is not.
		if (start === -1 || title === -1) continue;

		return { title, start, url: headings.indexOf('link'), image: headings.indexOf('image') };
	}

	return DEFAULT_LAYOUT;
}

/** Ascending by start time, which is what the numbering and the playhead lookup both assume. */
function sortByStart(chapters: PodcastChapter[]): PodcastChapter[] {
	return chapters.sort((a, b) => a.startSeconds - b.startSeconds);
}

function tableRow(cells: string[]): string {
	return `| ${cells.map(escapeCell).join(' | ')} |`;
}

/**
 * Makes one publisher-supplied string safe to sit in a table cell.
 *
 * A raw `|` would end the cell early and shift every column after it — a chapter titled "Rock | Paper
 * | Scissors" would otherwise write three columns of nonsense into a five-column table and take the
 * reader's row count with it. Newlines break the row outright, so they collapse to spaces.
 */
function escapeCell(value: string): string {
	return value.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
}

/** Splits a `| a | b |` row into its cells, undoing escapeCell. The lookbehind is what keeps an
 *  escaped pipe inside a chapter title from splitting the cell it's part of. */
function splitTableRow(row: string): string[] {
	return row
		.replace(/^\|/, '')
		.replace(/\|$/, '')
		.split(/(?<!\\)\|/)
		.map((cell) => cell.replace(/\\\|/g, '|').trim());
}

/** A URL cell, whether it holds the bare URL this file writes or a markdown link a user replaced it
 *  with. Anything that isn't http(s) comes back undefined — see httpUrl. */
function cellUrl(cell: string | undefined): string | undefined {
	const raw = cell?.trim();
	if (!raw) return undefined;

	const markdownLink = /^\[[^\]]*\]\(([^)\s]+)/.exec(raw);
	return httpUrl(markdownLink ? markdownLink[1] : raw);
}

/** One line of prose, or nothing. Whitespace is collapsed because a chapter title arrives from a JSON
 *  file that may have wrapped it, and it has one line of a table row to live in. */
function cleanText(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const text = value.replace(/\s+/g, ' ').trim();
	return text.length > 0 ? text : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}
