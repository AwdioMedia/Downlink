// Whether a drifted section is offered for review or simply applied, per kind and per feed.
//
// Five pieces of a note are tracked for drift — a description, a chapters table, a transcript, the
// archived XML, and the Bases block in a folder note — and each one carries its own mode, as does the
// one thing Downlink infers rather than reads: which episode a video is. They're separate for the same reason the dashboard draws a button per kind rather than one: a user may well
// trust a publisher's chapter corrections and want to read every rewrite of their show notes before it
// lands, and a single switch could never say which.
//
// This module owns the vocabulary the way refresh-scheduler.ts owns REFRESH_INTERVAL_OPTIONS and
// subfolders.ts owns SUBFOLDER_STRUCTURE_OPTIONS: the settings tab, the feed settings modal and all
// three sync modules read it, so none of them can drift from the others. UPDATE_KINDS in particular is
// what lets both surfaces build every control from one loop — a fourth tracked section becomes an
// entry here and nothing else.

import { DownlinkFeed, DownlinkUpdateMode } from '../types';
import type { DownlinkSettings } from '../settings';
import type { DownlinkUpdateKind } from './pending-updates';

export const UPDATE_MODE_OPTIONS: { value: DownlinkUpdateMode; label: string }[] = [
	{ value: 'review', label: 'Review' },
	{ value: 'accept', label: 'Accept' },
];

/**
 * The field a kind's mode is stored under — deliberately the same name on DownlinkSettings and on
 * DownlinkFeed, so one descriptor addresses both and `updateModeFor` needs no mapping table.
 */
type UpdateModeKey =
	| 'descriptionUpdateMode'
	| 'chapterUpdateMode'
	| 'transcriptUpdateMode'
	| 'xmlUpdateMode'
	| 'baseUpdateMode'
	| 'linkUpdateMode';

export interface UpdateKindDescriptor {
	kind: DownlinkUpdateKind;
	key: UpdateModeKey;
	/**
	 * What both controls are labelled — verbatim, in both places.
	 *
	 * It carries the word "updates" even though the settings tab already groups these under an
	 * "Updates" heading, because the feed settings modal has no such heading: there a row reading
	 * "Chapters" sits beside "Embed source XML" and reads as a switch for chapters themselves. Mild
	 * redundancy in one surface beats ambiguity in the other, and one label means the two can't drift.
	 */
	name: string;
	/** What both controls say, minus the sentence about overriding, which only the feed modal needs. */
	desc: string;
	/** Whether the control is drawn for podcast feeds only — see trackedTypes in description-sync.ts. */
	podcastOnly: boolean;
}

/**
 * The six kinds, in the order both surfaces list them — which is the order the dashboard draws their
 * buttons in, and the order a refresh writes their sections in.
 */
export const UPDATE_KINDS: UpdateKindDescriptor[] = [
	{
		kind: 'description',
		key: 'descriptionUpdateMode',
		name: 'Show notes and description updates',
		desc:
			'What happens when a publisher rewrites the description of something you already have a note ' +
			'for. “Review” shows you the change and writes nothing until you accept it. “Accept” lets a ' +
			'refresh replace that section itself, including any edits you made to it.',
		podcastOnly: false,
	},
	{
		kind: 'chapters',
		key: 'chapterUpdateMode',
		name: 'Chapter updates',
		desc:
			'What happens when a publisher edits an episode’s chapters after release — a title corrected, ' +
			'a start time nudged. “Review” shows you the change first. “Accept” lets a refresh rewrite the ' +
			'chapters table itself, including any corrections you made to it.',
		podcastOnly: true,
	},
	{
		kind: 'transcript',
		key: 'transcriptUpdateMode',
		name: 'Transcript updates',
		desc:
			'What happens when a publisher replaces an episode’s transcript after release — a re-run of ' +
			'their transcription, a corrected name. “Review” shows you the change first. “Accept” lets a ' +
			'refresh rewrite the transcript itself, including any corrections you made to it.',
		podcastOnly: true,
	},
	{
		kind: 'xml',
		key: 'xmlUpdateMode',
		name: 'Source XML updates',
		desc:
			'What happens when a feed’s markup changes. “Review” shows you the change first — this is the ' +
			'archived copy of the source, so replacing it is the one update that discards a record of what ' +
			'a feed used to say. “Accept” lets a refresh replace it without asking, which is worth ' +
			'considering for a feed whose build date moves on every publish.',
		podcastOnly: true,
	},
	{
		kind: 'base',
		key: 'baseUpdateMode',
		name: 'Bases block updates',
		desc:
			'What happens when a Downlink release changes the Bases block it writes into folder notes. ' +
			'“Review” shows you the new block first. “Accept” lets a refresh replace a block you haven’t ' +
			'touched. A block you have changed in the Bases view is left alone either way.',
		podcastOnly: false,
	},
	{
		kind: 'links',
		key: 'linkUpdateMode',
		name: 'Video link updates',
		desc:
			'What happens when Downlink works out which YouTube video is which episode from anything short ' +
			'of the publisher saying so or an identical title — a title that gained a word, matching show ' +
			'notes, a livestream cut into the episode. “Review” lists each suggested link with its reason ' +
			'and writes nothing until you accept it. “Accept” lets a refresh write them itself.',
		podcastOnly: true,
	},
];

/**
 * This feed's mode for one kind: its own override, or the vault default it inherits.
 *
 * `??`, never `||` or a truthiness test — the trap `embedsSourceXml` documents. There's no falsy member
 * of this union today, but the helpers should read alike, and a `||` here is a bug waiting for the
 * first one.
 *
 * Takes the whole settings object rather than a single value, unlike its neighbours, because the kind
 * is what selects the field — that indirection is the entire point of keying both records the same.
 */
export function updateModeFor(
	feed: DownlinkFeed,
	kind: DownlinkUpdateKind,
	settings: DownlinkSettings,
): DownlinkUpdateMode {
	const key = keyFor(kind);
	return feed[key] ?? settings[key];
}

/** Whether this feed still asks before rewriting a section of this kind. The reading every
 *  `pending*Updates` gate and every `sync*` does, spelled once so none of them inverts it by hand. */
export function reviewsUpdates(feed: DownlinkFeed, kind: DownlinkUpdateKind, settings: DownlinkSettings): boolean {
	return updateModeFor(feed, kind, settings) === 'review';
}

/**
 * The modes a *feed's* own dropdown offers: both, with the one matching the vault default naming
 * itself.
 *
 * Two entries rather than three, for the reason subfolderStructureChoices gives: a separate "Use
 * default" row would sit directly above the entry it points at, doing exactly the same thing to this
 * feed's notes, and the difference between them — whether the feed follows the vault default when that
 * default later changes — is invisible in a dropdown.
 *
 * The global setting's own dropdown reads UPDATE_MODE_OPTIONS unmarked: it *is* the default, so there's
 * nothing there to point at.
 */
export function updateModeChoices(vaultDefault: DownlinkUpdateMode): { value: DownlinkUpdateMode; label: string }[] {
	return UPDATE_MODE_OPTIONS.map((option) => ({
		value: option.value,
		label: option.value === vaultDefault ? `${option.label} (default)` : option.label,
	}));
}

/**
 * What to store on the feed for a picked mode — nothing when it's the vault default, so the feed keeps
 * inheriting. The same trade storedSubfolderStructure makes: a feed can't be *pinned* to the value the
 * vault default currently holds, which is indistinguishable from inheriting until that default changes.
 */
export function storedUpdateMode(
	picked: DownlinkUpdateMode,
	vaultDefault: DownlinkUpdateMode,
): DownlinkUpdateMode | undefined {
	return picked === vaultDefault ? undefined : picked;
}

/** The descriptor for a kind. Every kind has one — the lookup can't miss, and a `find` that could
 *  would hide a new kind added to the union but not to UPDATE_KINDS. */
export function updateKindDescriptor(kind: DownlinkUpdateKind): UpdateKindDescriptor {
	const descriptor = UPDATE_KINDS.find((candidate) => candidate.kind === kind);
	if (!descriptor) throw new Error(`Downlink: no update-mode descriptor for "${kind}".`);
	return descriptor;
}

function keyFor(kind: DownlinkUpdateKind): UpdateModeKey {
	return updateKindDescriptor(kind).key;
}
