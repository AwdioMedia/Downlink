// The shared shape of "a source has moved on from what this note holds, and here is exactly what would
// change" — plus the one writer that acts on the subset a user accepted.
//
// Descriptions, chapters and raw XML are three different pieces of a note tracked by three modules, but
// the arrangement is identical in all three: two hashes diverge, the dashboard counts the divergence,
// and a click resolves it. What each of those modules knows — which H1, how to derive the new body from
// the feed, what bookkeeping follows a write — stays in that module. What they share is this vocabulary
// and applyUpdates below, which is why neither the modal nor the applier has to know which kind it's
// looking at.
//
// **Collecting is not applying.** Each collector fetches the source, works out what it would write, and
// reads what the note holds right now — and then stops. Nothing reaches a note until applyUpdates is
// called with the updates the user actually accepted. That split is the whole point: it's what lets the
// review modal show a before and an after before anything is at stake.
//
// The asymmetry worth keeping in mind while reading this file:
//
// - **Declining costs nothing and is never final.** An update left out of the accepted list is simply
//   not written. Its two hashes stay divergent, so it's still counted and still offered next time.
//   There is deliberately no "declined" flag anywhere — the divergence *is* the record (see CLAUDE.md),
//   and a second record could disagree with it. Decline means "not now". The one exception is a
//   suggested video↔episode link, which has no divergence behind it; PendingUpdate.decline says why.
// - **Accepting cannot be undone by Downlink.** Nothing is cached between detection and apply — all
//   three kinds re-fetch on demand precisely to keep kilobytes of feed text out of data.json — so once
//   a section is replaced, the text that was there is gone and Downlink holds no copy. That's why
//   nothing is accepted by default.
//
// The Bases block is the one kind with no source to fetch: its "source" is this build's own literals, so
// its collector reads the vault and nothing else, and the drift it finds is a Downlink release rather
// than a publisher's edit. See src/feeds/folder-note-base.ts.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry, PodcastEpisode } from '../types';
import { folderNoteTitle } from './folder-note';
import { replaceSection } from './note-sections';

/** Which piece of a note an update is about. Only the modal's wording turns on this. */
export type DownlinkUpdateKind = 'description' | 'chapters' | 'xml' | 'transcript' | 'base' | 'links';

/** A fact shown on one side of a comparison. A `url` renders the text as a link out. */
export interface ComparisonValue {
	text: string;
	url?: string;
}

/** One row of a comparison: a label and the two notes' answers. `evidence` marks the row the
 *  suggestion actually rests on, so the reason under the title points at something on screen. */
export interface ComparisonRow {
	label: string;
	left?: ComparisonValue;
	right?: ComparisonValue;
	evidence?: boolean;
}

/** What one side can play. A YouTube video is its embed; an episode is Preview's own player over the
 *  tracks its note publishes, with a cover for the audio stage. */
export type ComparisonMedia =
	| { kind: 'youtube'; videoId: string }
	| { kind: 'episode'; episode: PodcastEpisode; posterUrl?: string };

export interface ComparisonSide {
	/** The kind line over the column — "YouTube video", "Podcast episode". */
	kind: string;
	title: string;
	/** The note's path, so the title links to it. */
	path: string;
	media?: ComparisonMedia;
}

/**
 * Two notes side by side, for a row that is a claim about a pair rather than a change to one.
 *
 * A diff answers "what would this note hold afterwards"; a suggested link is answered by "are these
 * the same recording", which is the two notes' facts read across and, where the reader wants to be
 * sure, the two recordings played. The rows are fixed per kind and the evidence row is marked.
 */
export interface UpdateComparison {
	left: ComparisonSide;
	right: ComparisonSide;
	rows: ComparisonRow[];
}

/** One note's pending change, resolved far enough to be shown but not yet written. */
export interface PendingUpdate {
	entry: DownlinkManifestEntry;
	file: TFile;
	/** What the review lists this row as — the note's display name, not its filename. */
	title: string;
	/** The H1 whose body would be replaced. */
	heading: string;
	/** What the note holds right now, read off disk. Undefined means there's no such section, in
	 *  which case applying appends one rather than replacing anything. */
	current: string | undefined;
	/** What would be written in its place. */
	incoming: string;
	/**
	 * Everything the owning module does once the section has landed — its hash bookkeeping, and for
	 * chapters the cssclass claim. Held as a closure so applyUpdates stays kind-blind, and so each
	 * kind's rules about which hashes move live next to the rest of that kind's rules.
	 *
	 * Allowed to be synchronous, because for two of the three kinds it is: only chapters has a second
	 * write to make. applyUpdates awaits it either way.
	 */
	commit: () => void | Promise<void>;
	/** A line under the title saying why this row is here — the evidence behind a suggested link. Only
	 *  the links kind has one; a diff explains itself. */
	detail?: string;
	/**
	 * Writes the update, for a kind whose write isn't a section replace — a link goes into frontmatter.
	 * Absent means replaceSection with `heading` and `incoming`, which is every other kind.
	 */
	apply?: () => Promise<void>;
	/**
	 * Records a decline, for the one kind where declining has to be remembered.
	 *
	 * Every other kind's record is a divergence between what a source publishes and what the note holds,
	 * and a decline leaves it standing — "not now", see the header. A suggested link is Downlink's own
	 * inference, with nothing diverging behind it, so a decline that wasn't recorded would be offered
	 * again on every refresh, forever. The record is the stamp the pass already honours as "settled".
	 */
	decline?: () => Promise<void>;
	/** What the row's head says in place of a diff's `+n -m` — the evidence in two words. */
	summary?: string;
	/** Drawn instead of a diff when present. See UpdateComparison. */
	compare?: UpdateComparison;
}

/**
 * Entries resolved during collection without being offered, counted so the review can say so.
 *
 * Both are real answers rather than failures, and both are worth reporting: a count that silently
 * dropped between the dashboard and the modal reads as something having gone wrong.
 */
export interface SettledUpdates {
	/** The note already holds exactly what the source publishes. */
	matched: number;
	/** The source no longer carries this item at all — see collectionFor's note on windows. */
	gone: number;
	/**
	 * The note's section is no longer what Downlink wrote, and the only reason it was pending is that
	 * Downlink's own renderer moved on. That makes the difference the user's own work, and a re-render
	 * has no business proposing to replace it — so the version is claimed and nothing is offered.
	 *
	 * A note whose *source* has genuinely drifted is never settled this way: it is offered with the
	 * user's own text on the left, which is the whole point of the review.
	 */
	edited: number;
}

export interface UpdateCollection {
	kind: DownlinkUpdateKind;
	feed: DownlinkFeed;
	updates: PendingUpdate[];
	settled: SettledUpdates;
	/**
	 * Entries skipped because a second server didn't answer — chapters and transcripts, the two kinds
	 * that fetch a file of their own. Deliberately *not* settled: a host having a bad day says nothing
	 * about what it publishes, so these stay counted and are offered again next time.
	 *
	 * Reported rather than silently dropped, because otherwise a button reading (12) opens a review
	 * listing ten rows, and an unexplained gap between the two reads as a bug.
	 */
	unavailable: number;
	/** The feed couldn't be fetched; `updates` is empty and the caller reports this. */
	error?: string;
}

/**
 * What a note is called, for a list a person reads.
 *
 * Every feed's channel note is `index.md`, so a review of a show's own description would otherwise be a
 * row headed "index". folderNoteTitle reads the note's own `title` frontmatter and returns undefined
 * for anything that isn't a folder note, which is exactly the fallback-to-filename contract it
 * documents.
 */
export function updateTitle(plugin: DownlinkPlugin, file: TFile): string {
	return folderNoteTitle(plugin, file) ?? file.basename;
}

/** An empty result — the collectors' early returns, and the accumulator each of them fills. */
export function noUpdates(kind: DownlinkUpdateKind, feed: DownlinkFeed, error?: string): UpdateCollection {
	return { kind, feed, updates: [], settled: { matched: 0, gone: 0, edited: 0 }, unavailable: 0, error };
}

/**
 * Persists any hashes a collector claimed while settling, and hands the collection back.
 *
 * Settling is a manifest write that happens at *collection* time rather than on the user's click, and
 * it deliberately stands even if they then cancel the review. Nothing about a note changes — the claim
 * is only that Downlink has stopped offering an update it can't make, or has noticed the note already
 * says what the source says. Both were true before the user was asked, and cancelling doesn't make
 * them false again.
 */
export async function finishCollection(plugin: DownlinkPlugin, collection: UpdateCollection): Promise<UpdateCollection> {
	const { matched, gone, edited } = collection.settled;
	if (matched + gone + edited > 0) await plugin.manifestStore.save();
	return collection;
}

/**
 * Writes the updates the user accepted, and nothing else.
 *
 * Only the section between its own H1 and the next H1 is touched — chapters, transcripts, the XML block
 * and anything the user wrote elsewhere in the note all survive. A note whose heading was renamed or
 * deleted gets the section appended rather than skipped, which is replaceSection's own judgement: the
 * user asked for this content, and appending destroys nothing.
 *
 * Updates left out are left *entirely* alone — not marked, not remembered, not suppressed. They stay
 * divergent, stay counted, and are offered again the next time the button is pressed.
 */
export async function applyUpdates(
	plugin: DownlinkPlugin,
	accepted: PendingUpdate[],
	declined: PendingUpdate[] = [],
): Promise<number> {
	let updated = 0;

	for (const update of accepted) {
		if (update.apply) await update.apply();
		else await replaceSection(plugin, update.file, update.heading, update.incoming);
		await update.commit();
		updated++;
	}

	// Only a kind that records a decline has anything to do here. For every other kind a declined row
	// is simply not in `accepted`, and that is the whole of declining.
	let settled = 0;
	for (const update of declined) {
		if (!update.decline) continue;
		await update.decline();
		settled++;
	}

	if (updated + settled > 0) await plugin.manifestStore.save();
	return updated;
}
