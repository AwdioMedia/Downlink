// What each drift kind is called, how to count it, and how to collect it — in one table, read by both
// surfaces that offer an update.
//
// The dashboard needs a button label and a count; the review view needs the same count for its index, the
// collector behind it, and the wording of the notices that follow an apply. Those were four near-identical
// copies of the same three facts before this file existed, one per kind per surface. This is the argument
// UPDATE_KINDS in ../feeds/update-mode.ts already makes — a fourth tracked section becomes an entry here
// and nothing else — and it's a separate module because that one can't import the sync modules without a
// cycle: description-sync.ts imports update-mode.ts for `reviewsUpdates`.

import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry } from '../types';
import { collectDescriptionUpdates, pendingDescriptionUpdates } from '../feeds/description-sync';
import { collectChapterUpdates, pendingChapterUpdates } from '../feeds/chapter-sync';
import { collectTranscriptUpdates, pendingTranscriptUpdates } from '../feeds/transcript-sync';
import { collectXmlUpdates, pendingXmlUpdates } from '../feeds/xml-section';
import { collectBaseUpdates, pendingBaseUpdates } from '../feeds/folder-note-base';
import { collectEpisodeLinkUpdates, pendingEpisodeLinkUpdates } from '../feeds/episode-link-review';
import { DownlinkUpdateKind, UpdateCollection } from '../feeds/pending-updates';

export interface UpdateAction {
	kind: DownlinkUpdateKind;
	/** Cheap and synchronous — a filter over the manifest, safe to call on every render. */
	pending: (plugin: DownlinkPlugin, feed: DownlinkFeed) => DownlinkManifestEntry[];
	/** Fetches. One feed request, plus one per episode for chapters that live in a file. */
	collect: (plugin: DownlinkPlugin, feed: DownlinkFeed) => Promise<UpdateCollection>;
	/**
	 * The review's opening line, for a kind whose change isn't a source's. Absent means the default —
	 * "The source has changed the … on N notes" — which is true of every kind that fetches something
	 * and a lie about the one whose source is Downlink itself.
	 */
	status?: (count: number) => string;
	/**
	 * This kind's word for the section it rewrites, matching the H1 in the note.
	 *
	 * Takes the pending entries because one of the three can't answer without them: a podcast feed's
	 * description updates can be nothing but the show note's own blurb, which sits under `# Description`
	 * like every other kind, so "show notes" is only right once an episode is actually in the set.
	 */
	noun: (entries: DownlinkManifestEntry[]) => string;
	/** Pluralised for a count — "chapters" is already plural, "show notes" too, "description" isn't. */
	plural: (entries: DownlinkManifestEntry[], count: number) => string;
	/** Said when the feed answered but had nothing pending left to offer. */
	nothing: string;
	/** Takes the entries that were actually written, so the description kind can name the section it
	 *  just replaced the way its button did — "show notes" where episodes were in the set. */
	done: (updated: number, entries: DownlinkManifestEntry[]) => string;
	/** The button and index-row label, for a kind whose verb isn't "update" — "Link videos (7)".
	 *  Absent means `Update <plural> (n)`. */
	label?: (count: number) => string;
	/** What the diff's right-hand column is headed, for a kind whose incoming text isn't a source's.
	 *  Absent means "New from source". */
	incomingLabel?: string;
}

function countable(noun: string, count: number): string {
	return count === 1 ? noun : `${noun}s`;
}

/** The six kinds, in the order the dashboard draws their buttons and a refresh writes their sections. */
export const UPDATE_ACTIONS: UpdateAction[] = [
	{
		kind: 'description',
		pending: pendingDescriptionUpdates,
		collect: collectDescriptionUpdates,
		noun: (entries) => (entries.some((entry) => entry.contentType === 'podcast-episode') ? 'show notes' : 'description'),
		plural(entries, count) {
			const noun = this.noun(entries);
			// Already plural, so it takes no -s: "Update show notes (3)", not "show notess".
			return noun === 'show notes' ? noun : countable(noun, count);
		},
		nothing: 'Downlink: nothing to update — those items may have aged out of the feed.',
		done(updated, entries) {
			const noun = this.noun(entries);
			return `Downlink: updated ${updated} ${noun === 'show notes' ? noun : countable(noun, updated)}.`;
		},
	},
	{
		kind: 'chapters',
		pending: pendingChapterUpdates,
		collect: collectChapterUpdates,
		noun: () => 'chapters',
		plural: () => 'chapters',
		nothing: 'Downlink: nothing to update — those episodes may have aged out of the feed.',
		done: (updated) => `Downlink: updated chapters on ${updated} ${countable('episode', updated)}.`,
	},
	{
		kind: 'transcript',
		pending: pendingTranscriptUpdates,
		collect: collectTranscriptUpdates,
		noun: () => 'transcript',
		plural: (_entries, count) => countable('transcript', count),
		nothing: 'Downlink: nothing to update — those episodes may have aged out of the feed.',
		done: (updated) => `Downlink: updated transcripts on ${updated} ${countable('episode', updated)}.`,
	},
	{
		kind: 'xml',
		pending: pendingXmlUpdates,
		collect: collectXmlUpdates,
		noun: () => 'XML',
		plural: () => 'XML',
		nothing: 'Downlink: nothing to update — those items may have aged out of the feed.',
		done: (updated) => `Downlink: updated XML on ${updated} ${countable('note', updated)}.`,
	},
	{
		kind: 'base',
		pending: pendingBaseUpdates,
		collect: collectBaseUpdates,
		status: (count) =>
			`This version of Downlink writes the Bases block differently on ${count} ${countable('note', count)}. ` +
			'Nothing is written until you accept it.',
		noun: () => 'Bases block',
		plural: (_entries, count) => countable('Bases block', count),
		nothing: 'Downlink: nothing to update — every Bases block is current.',
		done: (updated) => `Downlink: updated Bases blocks on ${updated} ${countable('note', updated)}.`,
	},
	{
		kind: 'links',
		pending: pendingEpisodeLinkUpdates,
		collect: collectEpisodeLinkUpdates,
		status: (count) =>
			`Downlink has worked out which episode ${count} ${countable('video', count)} ${count === 1 ? 'is' : 'are'}, ` +
			'from evidence short of the publisher saying so. Nothing is written until you accept it, and a ' +
			'declined suggestion is not offered again.',
		noun: () => 'video links',
		plural: () => 'video links',
		nothing: 'Downlink: nothing to link — every suggestion has been settled.',
		done: (updated) => `Downlink: linked ${updated} ${countable('video', updated)} to ${updated === 1 ? 'its episode' : 'their episodes'}.`,
		label: (count) => `Link videos (${count})`,
		incomingLabel: 'Suggested link',
	},
];

/** The action for a kind. Every kind has one, so a `find` that could miss would hide a kind added to the
 *  union but not to the table above — the same contract updateKindDescriptor keeps. */
export function updateAction(kind: DownlinkUpdateKind): UpdateAction {
	const action = UPDATE_ACTIONS.find((candidate) => candidate.kind === kind);
	if (!action) throw new Error(`Downlink: no update action for "${kind}".`);
	return action;
}

/** What the button and the index row say — "Update chapters (25)". */
export function updateActionLabel(action: UpdateAction, entries: DownlinkManifestEntry[]): string {
	return action.label?.(entries.length) ?? `Update ${action.plural(entries, entries.length)} (${entries.length})`;
}

/** One kind's outstanding work on one feed. */
export interface PendingUpdateKindGroup {
	action: UpdateAction;
	entries: DownlinkManifestEntry[];
}

/** One feed's outstanding work, across every kind that has any. */
export interface PendingUpdateGroup {
	feed: DownlinkFeed;
	kinds: PendingUpdateKindGroup[];
	total: number;
}

/**
 * Everything outstanding across the vault, ordered by feed title, feeds with nothing left out.
 *
 * No network and no disk: the three counters are filters over manifest entries already in memory. It's
 * what the review view's index is built from and what the dashboard's tile totals, so the number on the
 * tile and the rows behind the button can't disagree — and the dashboard calls it **once per render** and
 * hands the per-feed groups down to the rows, rather than each row scanning the manifest again. That's
 * the same judgement the item counts make: getByFeedUrl walks every entry, so a per-row call would walk
 * a few thousand of them once per feed per re-render.
 *
 * A feed set to accept a kind contributes nothing to it, because its counter returns nothing — the
 * refresh that found the drift has already applied it.
 */
export function pendingUpdateGroups(plugin: DownlinkPlugin): PendingUpdateGroup[] {
	const groups: PendingUpdateGroup[] = [];

	for (const feed of plugin.feedRegistry.unique()) {
		const kinds = UPDATE_ACTIONS.map((action) => ({ action, entries: action.pending(plugin, feed) })).filter(
			(kind) => kind.entries.length > 0,
		);

		if (kinds.length > 0) {
			groups.push({ feed, kinds, total: kinds.reduce((sum, kind) => sum + kind.entries.length, 0) });
		}
	}

	return groups.sort((a, b) => a.feed.title.localeCompare(b.feed.title));
}
