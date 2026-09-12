// Keeps track of a publisher adding or replacing an episode's transcript after it was published, and
// applies the change when — and only when — the user asks for it.
//
// **Transcripts arrive late more often than any other tracked section does.** Automated transcription
// runs after an episode is out, so a feed that carried no `<podcast:transcript>` at ingest routinely
// carries one weeks later; and a corrected transcript — a re-run, a fixed name — replaces the file
// without the episode changing at all. That's the same reason chapters are polled, only more so.
//
// What happens next is the arrangement descriptions and chapters already have, for the same reason:
// the note body is the user's (see CLAUDE.md's Note Content Safety), and the transcript in it is one
// they're free to correct. A refresh *detects* the change and records it; the dashboard turns that
// into an "Update transcripts" button; the rewrite happens on that click. See description-sync.ts —
// the two hashes here mean exactly what the two there do.
//
// This is chapter-sync.ts with four differences worth knowing about: an embedding gate that decides
// whether any request is made at all, a selection step (the tag is repeatable, so something has to
// choose), validators that are pinned to the URL they came from, and an age-based poll cadence. The
// last of those is the one place transcripts deliberately part company with chapters — see pollDue.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry, PodcastEpisode, PodcastTranscript } from '../types';
import {
	TRANSCRIPT_HEADING,
	TranscriptCue,
	TranscriptFetched,
	fetchTranscript,
	hashTranscript,
	selectTranscript,
	transcriptBody,
} from './transcripts';
import { hasHeading, insertSectionBefore, readSection, replaceSection } from './note-sections';
import { XML_HEADING } from './xml-section';
import { fetchFeedXml } from './fetch-feed';
import { finishCollection, noUpdates, updateTitle, type UpdateCollection } from './pending-updates';
import { parsePodcastFeed } from './podcast-rss-parser';
import { reviewsUpdates } from './update-mode';

/**
 * Whether this feed's episodes carry the publisher's transcript — its own setting, or the vault's.
 *
 * Takes the default *value* rather than the plugin, matching `embedsSourceXml` and
 * `getEffectiveRefreshIntervalMinutes`. Unset on the feed means inherit, so a feed the user never
 * chose for keeps following the global toggle when they change it.
 *
 * `??`, never `||` or a truthiness test: a stored `false` is falsy, and reading it as "unset" would
 * make the off state unreachable for a single feed.
 */
export function embedsTranscripts(feed: DownlinkFeed, defaultEmbedTranscripts: boolean): boolean {
	return feed.embedTranscripts ?? defaultEmbedTranscripts;
}

/** The hash of a transcript with nothing in it — see isTranscriptUntracked. Computed once; hashTranscript of an
 *  empty list is a constant. */
export const EMPTY_TRANSCRIPT_HASH = hashTranscript([]);

/**
 * Whether this note has never actually been given a transcript section.
 *
 * Two states mean that, and collapsing them is what makes a late-arriving transcript work. The
 * obvious one is an unset hash. The other is a hash equal to the empty transcript's — which is what
 * an episode gets when its `<podcast:transcript>` was declared at ingest but the file was missing, or
 * held nothing. Both mean the note carries no section and Downlink knows it, so a transcript arriving
 * later is a **backfill** rather than a pending update: the "appending destroys nothing" rule applies
 * exactly as much to the second case as to the first.
 *
 * A section the user *deleted* is not either of these — that leaves a real hash behind — so it stays
 * deleted, which is the rule this must not break.
 */
export function isTranscriptUntracked(entry: DownlinkManifestEntry): boolean {
	return entry.transcriptHash === undefined || entry.transcriptHash === EMPTY_TRANSCRIPT_HASH;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** How old an episode has to be before its transcript stops being asked after on every refresh. */
const SETTLED_AFTER_DAYS = 30;
/** How long a settled episode's transcript goes unasked before it's checked again. */
const RECHECK_AFTER_DAYS = 7;

/**
 * Whether this episode's transcript is due a poll.
 *
 * **This is the one deliberate divergence from chapter-sync.ts, and it is not "optimizing the poll
 * back out".** That rule — see CLAUDE.md's Chapters section — is about the failure of fetching once
 * at ingest and never looking again, which would throw away the whole advantage of a file that lives
 * beside the audio. Nothing here stops looking: every transcript is re-checked forever. What this
 * does is stop asking *daily* about a file that has gone quiet, and the reason is that a transcript
 * is tens of kilobytes where a chapters file is two, times every episode in every feed's window,
 * against a publisher's server, forever.
 *
 * The bound is when a transcript actually changes: in the days and weeks after release, when the
 * transcription lands and gets corrected — not in year three. So an episode older than
 * SETTLED_AFTER_DAYS is asked after every RECHECK_AFTER_DAYS rather than every cycle.
 *
 * **Every clause that could hide a change answers "poll".** A note with no section yet, a transcript
 * at a URL other than the tracked one, an unparseable date, a missing check stamp: all poll. Those
 * are what keep a transcript published months after the episode from being missed — it has no
 * tracked hash, so the cadence never applies to it.
 */
function pollDue(entry: DownlinkManifestEntry, transcript: PodcastTranscript, publishedAt: string | undefined): boolean {
	if (isTranscriptUntracked(entry)) return true;
	if (entry.transcriptUrl !== transcript.url) return true;

	const checkedAt = Date.parse(entry.transcriptCheckedAt ?? '');
	const published = Date.parse(publishedAt ?? '');
	if (!Number.isFinite(checkedAt) || !Number.isFinite(published)) return true;

	const now = Date.now();
	if (now - published < SETTLED_AFTER_DAYS * DAY_MS) return true;

	return now - checkedAt >= RECHECK_AFTER_DAYS * DAY_MS;
}

/**
 * One episode's transcript, re-checked against what its note holds. Called for every episode a
 * refresh walks, which is every episode still inside the feed's window.
 *
 * The same four branches syncChapters has, in the order the hashes require:
 *
 * 1. **What the source is publishing right now is read** — a conditional poll, subject to the cadence
 *    above. See currentTranscript.
 * 2. **A note that has never had a transcript section gets one**, inserted ahead of `# XML` rather
 *    than appended, because that's where the section belongs and an episode note usually already has
 *    the markup at the end of it.
 * 3. **A note that already has one is only measured**, never rewritten, while this feed reviews its
 *    transcript updates. Divergence between the two hashes is what the dashboard counts.
 * 4. **Or rewritten in place, where the user has set this feed's transcript updates to Accept.** The
 *    file was polled at step 1 either way, so that costs no extra request.
 *
 * `canWriteBody` is the caller's answer to "has anything already written to this note in this pass?".
 * Unlike syncChapters it gates the backfill too, because this one inserts at an offset rather than
 * appending — see insertSectionBefore.
 *
 * Returns whether it wrote to the body, so the caller can gate whatever it runs next. The entry is
 * mutated in place and the caller persists, matching every other drift write in a refresh.
 */
export async function syncTranscript(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	file: TFile,
	entry: DownlinkManifestEntry,
	episode: PodcastEpisode,
	language: string | undefined,
	canWriteBody = true,
): Promise<boolean> {
	// First, and before anything is fetched: this is what makes "off" cost nothing rather than
	// downloading a transcript per episode and throwing it away.
	if (!embedsTranscripts(feed, plugin.settings.embedTranscripts)) return false;

	const transcript = selectTranscript(episode.transcripts, { language });
	if (!transcript) return false;

	const cues = await currentTranscript(entry, transcript, episode.pubDate);
	if (!cues) return false;

	const incoming = hashTranscript(cues);
	// Always, and before the branches below: this is what the source published, whether or not
	// anything is done about it.
	entry.sourceTranscriptHash = incoming;

	if (isTranscriptUntracked(entry)) {
		// Nothing to write, or a section the note already carries — the second case is the same
		// judgement trackDescriptionDrift makes on first sighting: nothing can be inferred about edits
		// from before now, so the note is assumed to match and only later changes are reported.
		if (cues.length === 0 || hasHeading(plugin, file, TRANSCRIPT_HEADING)) {
			claim(entry, cues);
			return false;
		}

		// Deferred rather than dropped, exactly as the replace below is: the insert reads heading
		// offsets from a metadata cache another write in this pass would have invalidated. The hashes
		// stay divergent and isTranscriptUntracked stays true, so the next refresh writes it.
		if (!canWriteBody) return false;

		await insertSectionBefore(plugin, file, TRANSCRIPT_HEADING, transcriptBody(cues), XML_HEADING);
		claim(entry, cues);
		return true;
	}

	// Tracked, and the note already says what the file says.
	if (entry.transcriptHash === incoming) return false;

	// Tracked and drifted. Reviewing means stopping here: from now on the divergence *is* the record,
	// and pendingTranscriptUpdates counts it.
	if (reviewsUpdates(feed, 'transcript', plugin.settings)) return false;

	const body = transcriptBody(cues);
	if (!body) {
		// The publisher has withdrawn their transcript. Settled, not applied, exactly as
		// collectTranscriptUpdates settles it: replacing a transcript with nothing destroys the only
		// copy of it the user has, and that's true whether a user is accepting or a refresh is.
		claim(entry, cues);
		return false;
	}

	if (!canWriteBody) return false;

	await replaceSection(plugin, file, TRANSCRIPT_HEADING, body);
	claim(entry, cues);
	return true;
}

/**
 * What the source is publishing right now, or undefined when there's nothing new to measure.
 *
 * Validators are replayed only for the URL they came from, which chapters doesn't bother with and
 * transcripts have to. A corrected transcript usually arrives at a *new* filename rather than
 * replacing the bytes at the old one — so a static host serving both files with the same
 * `Last-Modified` would answer `If-Modified-Since` with a 304 about a file this note has never read,
 * and the new transcript would never be seen. (Chapters has the same latent bug; it matters less
 * there because a chapters URL rarely moves.)
 *
 * The check stamp is written for an answer and not for an outage: a server having a bad day
 * shouldn't buy itself a week of silence under the cadence.
 */
async function currentTranscript(
	entry: DownlinkManifestEntry,
	transcript: PodcastTranscript,
	publishedAt: string | undefined,
): Promise<TranscriptCue[] | undefined> {
	if (!pollDue(entry, transcript, publishedAt)) return undefined;

	const result = await fetchTranscript(transcript, validators(entry, transcript));
	if (result.status === 'unavailable') return undefined;

	entry.transcriptCheckedAt = new Date().toISOString();
	if (result.status === 'unchanged') return undefined;

	entry.transcriptUrl = transcript.url;
	rememberValidators(entry, result);
	return result.cues;
}

/**
 * Seeds a note created with its transcript already in the body, so it starts out matching its source
 * and only reports drift once the publisher actually replaces the file.
 *
 * Takes the whole fetch rather than just the cues, because the validators it carries are worth
 * keeping: without them the very next refresh would download every transcript in the window again in
 * full, having just downloaded them all to build the notes.
 */
export function seedTranscriptHashes(
	entry: DownlinkManifestEntry,
	fetched: TranscriptFetched,
	transcript: PodcastTranscript,
): void {
	claim(entry, fetched.cues);
	entry.transcriptUrl = transcript.url;
	entry.transcriptCheckedAt = new Date().toISOString();
	rememberValidators(entry, fetched);
}

/**
 * Entries whose transcript has moved on from what their note holds.
 *
 * Three gates rather than chapters' two — the union of chapters' and XML's. Nothing at all when this
 * feed doesn't embed transcripts (there's no section for an update to be about), and nothing when it
 * accepts transcript updates rather than reviewing them (the refresh that found the drift has already
 * applied it).
 *
 * **Untracked entries are excluded, and that's what keeps a deferred backfill out of the count.** An
 * entry whose section hasn't been written yet has a divergence, but it isn't a question for the user
 * — it's work the next refresh does on its own. See isTranscriptUntracked.
 */
export function pendingTranscriptUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): DownlinkManifestEntry[] {
	if (feed.type !== 'podcast' || !embedsTranscripts(feed, plugin.settings.embedTranscripts)) return [];
	if (!reviewsUpdates(feed, 'transcript', plugin.settings)) return [];

	return plugin.manifestStore
		.getByFeedUrl(feed.feedUrl)
		.filter(
			(entry) =>
				entry.contentType === 'podcast-episode' &&
				!isTranscriptUntracked(entry) &&
				entry.sourceTranscriptHash !== undefined &&
				entry.transcriptHash !== entry.sourceTranscriptHash,
		);
}

/**
 * Works out what the `# Transcript` section of every drifted note in a feed *would* become, without
 * writing any of it. The review view turns this into a diff; applyUpdates writes whichever rows the
 * user accepted.
 *
 * The files are re-fetched rather than cached in `data.json` for the reason descriptions and chapters
 * are, and more so: that file is read on every startup, and an hour of dialogue per episode across a
 * vault has no business in it. Unconditionally, too — a validator here would earn a 304 saying
 * "unchanged since you last looked", which is not the question this is asking. **That means one
 * transcript download per pending episode**, which is the honest cost of not caching them.
 *
 * **The selection is re-run against the fresh feed**, which chapters has no equivalent of: a
 * publisher who has added a VTT beside their HTML has changed *which file* the note should be built
 * from, not just what's in it.
 *
 * **A source that has withdrawn its transcript doesn't get to blank the section.** Those entries are
 * settled instead, which now also covers an episode that has dropped out of the feed's window
 * entirely. A transcript that simply didn't answer is the one case that is *not* settled: a server
 * having a bad day says nothing about what it publishes.
 */
export async function collectTranscriptUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): Promise<UpdateCollection> {
	const pending = pendingTranscriptUpdates(plugin, feed);
	if (pending.length === 0) return noUpdates('transcript', feed);

	let episodes: PodcastEpisode[];
	let language: string | undefined;
	try {
		const parsed = parsePodcastFeed(await fetchFeedXml(feed.feedUrl));
		episodes = parsed.episodes;
		language = parsed.podcast.language;
	} catch (error) {
		return noUpdates('transcript', feed, error instanceof Error ? error.message : String(error));
	}

	const episodeByGuid = new Map(episodes.map((episode) => [episode.guid, episode]));
	const collection = noUpdates('transcript', feed);

	for (const entry of pending) {
		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;

		const episode = episodeByGuid.get(entry.sourceId);
		const transcript = episode ? selectTranscript(episode.transcripts, { language }) : undefined;
		if (!transcript) {
			// The episode has left the feed's window, or the publisher has stopped declaring a
			// transcript for it. Either way there's nothing left to offer. Settled, not applied.
			entry.transcriptHash = entry.sourceTranscriptHash;
			collection.settled.gone++;
			continue;
		}

		const result = await fetchTranscript(transcript);
		if (result.status !== 'fetched') {
			collection.unavailable++;
			continue;
		}

		entry.transcriptUrl = transcript.url;
		entry.transcriptCheckedAt = new Date().toISOString();
		rememberValidators(entry, result);

		const body = transcriptBody(result.cues);
		if (!body) {
			// Nothing left at the source — see the note above.
			entry.transcriptHash = entry.sourceTranscriptHash;
			collection.settled.gone++;
			continue;
		}

		const current = await readSection(plugin, file, TRANSCRIPT_HEADING);
		if (current?.trim() === body.trim()) {
			// The note already says what the file says — a user who fixed it by hand, or a section
			// written since the hash was taken. No diff to show, so nothing to ask about.
			claim(entry, result.cues);
			collection.settled.matched++;
			continue;
		}

		collection.updates.push({
			entry,
			file,
			title: updateTitle(plugin, file),
			heading: TRANSCRIPT_HEADING,
			current,
			incoming: body,
			commit: () => claim(entry, result.cues),
		});
	}

	return finishCollection(plugin, collection);
}

/** Both hashes onto the transcript just read — what the note holds, and what the source published. */
function claim(entry: DownlinkManifestEntry, cues: TranscriptCue[]): void {
	entry.transcriptHash = hashTranscript(cues);
	entry.sourceTranscriptHash = entry.transcriptHash;
}

/** Validators, but only for the file they were collected from. See currentTranscript. */
function validators(
	entry: DownlinkManifestEntry,
	transcript: PodcastTranscript,
): { etag?: string; modifiedAt?: string } | undefined {
	if (isTranscriptUntracked(entry) || entry.transcriptUrl !== transcript.url) return undefined;
	return { etag: entry.transcriptEtag, modifiedAt: entry.transcriptModifiedAt };
}

/** Set-or-delete, so a server that stops sending a validator doesn't leave the entry replaying one it
 *  no longer honors. */
function rememberValidators(entry: DownlinkManifestEntry, result: TranscriptFetched): void {
	if (result.etag) entry.transcriptEtag = result.etag;
	else delete entry.transcriptEtag;

	if (result.modifiedAt) entry.transcriptModifiedAt = result.modifiedAt;
	else delete entry.transcriptModifiedAt;
}
