// Deciding which of a show's episodes a video in its linked playlist is — the item-level half of
// joining a podcast to its YouTube playlist. It *decides* for the two strengths nobody would argue
// with and *suggests* for the rest: episode-video-link.ts is what writes, and episode-link-review.ts
// is where a suggestion is put to the user with its reason.
//
// Pure on purpose: everything here is a function of primitives the I/O half (episode-video-link.ts)
// has already read off the notes, so the rule set can be reasoned about — and, should a runner ever
// land, tested — without a vault. Nothing here reads a file or the metadata cache.
//
// The evidence, strongest first:
//
// - **4 — the publisher named the video.** The episode's `link`, `guid` or `alternate-enclosure-url`
//   carries the video id — Content Piggies puts the YouTube URL in `<link>`. No window: the feed said
//   so. But the duration check applies — Primary Technology's "CES 2026 Highlights" names the 12-minute
//   LIVE special from the show floor in its `<link>`, a related video, and only the runtime says so.
//   A video id two or more episodes carry is a show page, not evidence.
// - **3 — the titles are equal**, inside the published window and the duration slack. Two episodes
//   of one show with one title inside two weeks is the "Part 1" / "Part 2" case, which the tiebreak
//   refuses rather than guesses.
// - **2 — one side's body names the other**: the episode's show notes carry the video id, or the
//   video's description quotes the episode's own page or enclosure URL. This *was* definitive and
//   ranked first, and it put four Primary Technology videos on the wrong episode: a "2024 Year in
//   Review" whose show notes link the year's best videos claimed a June video from December, a "CES
//   2026 Highlights" linking the previous day's live stream claimed the stream, and a description's
//   "Links from the show" quoting the Friend AI interview's page claimed the video *for* that
//   interview. Show notes and descriptions routinely name other episodes — so a body reference takes
//   the window and the duration check like every inference, and ranks below a title that agrees. Ids
//   that recur across the show's newest bodies are a footer and count for nothing.
// - **1 — a contained title, agreeing prose, or a live cut.** A contained title includes a word
//   inserted anywhere, never a word replaced (below). Prose is the first sixty words of each side,
//   agreeing two ways: as word sets, or by opening with the same run of words verbatim. A live cut
//   is a broadcast whose episode was published within hours of the stream ending — the channel went
//   live, then shipped the audio — which is the only evidence the "Apple Event LIVE Recap" pairs
//   carry, their two titles sharing too few words for anything else.
//
// **Where a video sits between two confirmed links is the last resort.** Every strength above reads
// something the two notes say; a show whose feed retitles and rewrites for YouTube says nothing the
// same twice, and for those the answer is that the videos and the episodes are one sequence. Confirmed
// links cut both lists into corresponding segments, and a segment holding as many unclaimed videos as
// unclaimed episodes has exactly one order-preserving assignment. It runs only over what scored
// nothing, so it can never overrule evidence — see alignBySequence for the four guards and for why
// its real purpose is making a link the user made by hand do some work.
//
// **What writes and what asks.** A match at AUTO_LINK_STRENGTH or above is written by the pass. Below
// it, the match is recorded as a suggestion and offered in Downlink Review with its reason, unless the
// show is set to accept these. That split is the answer to "how does a rule tuned on one show translate
// to every other": the two strengths that can't be argued with write, and everything inferred is read
// by a person once. A decline is remembered, so a bonus clip that matched nothing real is asked about
// once and not on every refresh after.
//
// - **`duration` is not on the list, and an exact `published` isn't either.** `duration` is derived
//   from `duration-seconds` by the same writer, so it would be one fact checked twice; and the PSP
//   pair this was built against is published two minutes apart, with iTunes durations publishers
//   round and video edits that carry an intro card. An absent value is no opinion, never a mismatch.
// - **The duration slack is a segment, not an intro card.** A video edit and an audio edit of one
//   episode differ by a sponsor read placed differently, a membership break, a video-only bit —
//   minutes, at every strength. Primary Technology's episode 9 runs 4356 s in the feed and 4587 s on
//   YouTube (231 s, 5.04 %); episode 8 runs 4310 s against 4598 s (288 s, 6.3 %); episode 11 runs
//   3845 s against 4300 s (455 s, 10.6 %), all three under one title. What the check is there to
//   refuse is a clip or a re-run wearing the episode's title, and 15 % of a full episode refuses a
//   clip at every strength.
// - **A live stream may run longer than its cut, and only in that direction.** A stream carries a
//   pre-show, a countdown, a waiting room; the cut drops them. The M4 iPad Pro stream runs 3201 s
//   against a 2602 s episode (599 s, 18.7 %), and a cut is never *longer* than the stream it was cut
//   from — so a live video gets LIVE_TRIM_SECONDS on that side alone, and the cut still has to be most
//   of the stream, or a twelve-minute bonus would read as a cut of an hour-long broadcast.
// - **A contained title includes a word inserted anywhere, never a word replaced.** The substring
//   form reads "Foo (Full Episode)" against "Foo"; the set form reads "Prime Video Price Gouging"
//   against "Prime Video Gouging". "Monday" against "Tuesday", or "Part 1" against "Part 2", is a
//   different episode wearing the same boilerplate, and a subset rule refuses those on its own.
// - **Prose agrees two ways, and the second is there because the first is diluted by boilerplate.**
//   The word-set form asks whether the two openings are made of the same words, which is right where
//   both ends publish a blurb and little else. It fails on a publisher who pads: In the Booth with
//   Babish pastes one paragraph to both ends, then the feed adds a standing credits block and the
//   video adds its chapter list — so each side spends half its sixty words on boilerplate the other
//   hasn't got, and twenty-eight verbatim shared words score 0.39 against a threshold of 0.7. Nothing
//   else in that show reaches any strength either, because the feed retitles most episodes, so the
//   pairs simply never linked. Hence a shared **opening run**: OPENING_RUN_WORDS leading words
//   agreeing in sequence is one blurb pasted to both ends, whatever either end pads after it. What
//   that risks is a show whose every episode opens with the same sentence, and the answer is the one
//   sharedVideoIds and footerVideoIds already give — what recurs across a show's own episodes is
//   boilerplate, so the run has to be longer than the one those episodes share with each other.
//   Timecodes are dropped before any of this: a chapter list is numbering, not prose.
//
// Every threshold is a constant rather than a setting, for the reason the transcript caps are: two
// machines sharing a vault have to decide the same way, or each refresh on one undoes the other's.

import { DownlinkEpisodeEvidence } from '../types';

/** How far apart the two `published` stamps may be for an inferred match. A simulcast is usually
 *  hours apart; some publishers hold the video a week. Wider than this starts admitting re-runs. */
export const PUBLISHED_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** The proximity that breaks a tie between equally good inferred candidates — if exactly one is
 *  this close, it's the one. Two days is generous for a simulcast and well short of a weekly gap. */
export const TIEBREAK_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Duration slack, in seconds and as a share of the longer of the two: a segment cut into one edit
 *  and not the other — see the header. A clip is still outside it. */
export const DURATION_TOLERANCE_SECONDS = 300;
export const DURATION_TOLERANCE_RATIO = 0.15;

/** How much longer than its cut a live stream may run — the pre-show — and the least of the stream
 *  the cut has to be, so a short bonus isn't read as a cut of an hour-long broadcast. */
export const LIVE_TRIM_SECONDS = 30 * 60;
export const LIVE_CUT_MIN_SHARE = 0.5;

/** How long after a stream ends its cut may be published and still read as the same recording. A
 *  channel that goes live and ships the audio that evening is an hour or two; overnight is the outside
 *  of it. */
export const LIVE_CUT_WINDOW_MS = 12 * 60 * 60 * 1000;

/** At or above this strength the pass writes the link itself; below it, the match is a suggestion. */
export const AUTO_LINK_STRENGTH = 3;

/** The shorter of two normalized titles must be at least this long before containing it counts —
 *  "bonus" inside "bonus episode the reunion" says nothing. */
export const MIN_CONTAINS_LENGTH = 10;

/** The share of the longer title's words the shorter must hold for the set form of containment —
 *  one word inserted into a sixteen-word title, not half a title rewritten. */
export const TITLE_WORD_SHARE = 0.8;

/** How much of each description is compared, in words, and the least either may hold for the
 *  comparison to mean anything. The opening is what a publisher pastes to both ends; the tail is
 *  where the boilerplate lives. */
export const DESCRIPTION_WORDS = 60;
export const DESCRIPTION_MIN_WORDS = 15;
/** Jaccard similarity of the two word sets at which descriptions are taken to agree. */
export const DESCRIPTION_SIMILARITY = 0.7;

/** How many leading words the two descriptions must share verbatim to agree that way instead — one
 *  blurb pasted to both ends, which is what the word sets stop seeing once each end pads its own.
 *  See the header. */
export const OPENING_RUN_WORDS = 12;

/** 4 the publisher named the video; 3 an equal title; 2 a body naming the other side; 1 a contained
 *  title, agreeing prose, or a live cut. See the header. */
export type MatchStrength = 1 | 2 | 3 | 4;

export interface VideoCandidate {
	/** The video note's manifest id — what a match is reported by. */
	id: string;
	/** The YouTube video id, which is what an episode would name. */
	videoId: string;
	title: string;
	/** Unix ms, or undefined when `published` didn't parse. */
	publishedAt?: number;
	durationSeconds?: number;
	isShort: boolean;
	/** When a broadcast actually started and ended, unix ms — set only for a video that was live. */
	liveStartedAt?: number;
	liveEndedAt?: number;
	/** The video's `# Description` body, or undefined when it couldn't be read this pass. */
	description?: string;
}

export interface EpisodeCandidate {
	/** The episode note's manifest id. */
	id: string;
	title: string;
	publishedAt?: number;
	durationSeconds?: number;
	/** The episode's `link`, unique across the show or not — the matcher decides which. */
	link?: string;
	enclosureUrl?: string;
	/** Video ids named by `link`, `alternate-enclosure-url` and `guid`. */
	frontmatterVideoIds: ReadonlySet<string>;
	/** Video ids anywhere in the note body, or undefined when the body wasn't read this pass. */
	bodyVideoIds?: ReadonlySet<string>;
	/** The show notes, flattened to prose, or undefined when not read this pass. */
	description?: string;
}

export interface EpisodeMatch {
	/** The video candidate's id. */
	video: string;
	/** The episode candidate's id. */
	episode: string;
	strength: MatchStrength;
	/** What the match rests on — what a review row says, and what a suggestion stores. */
	evidence: DownlinkEpisodeEvidence;
}

/** One confirmed video↔episode link, as the alignment needs it. */
export interface SequenceAnchor {
	/** When the video was published, unix ms — undefined where its `published` didn't parse, which
	 *  costs the anchor rather than the show. */
	videoPublishedAt?: number;
	/** The episode candidate's id. */
	episode: string;
}

export interface MatchOptions {
	/** Episodes some other video in the same playlist already links to: one video per episode per
	 *  playlist at the inferred strengths, where the publisher's own word may double up. */
	linkedEpisodeIds: ReadonlySet<string>;
	/** Video ids that recur across the show's episode bodies — a "subscribe" footer, not evidence. */
	footerVideoIds: ReadonlySet<string>;
	/** Every link in this pairing already confirmed — written by Downlink at a strength it doesn't
	 *  argue with, accepted in Downlink Review, or made by hand. What alignBySequence rests on; the
	 *  pass has always had these and kept only the episode ids, to exclude them. */
	anchors: readonly SequenceAnchor[];
}

/** Whether two publication instants are close enough for an inferred match to be considered at all. */
export function withinWindow(a: number | undefined, b: number | undefined): boolean {
	return a !== undefined && b !== undefined && Math.abs(a - b) <= PUBLISHED_WINDOW_MS;
}

/**
 * Whether two runtimes agree — and they do, by definition, when either side is unknown.
 *
 * Asymmetric for a live stream: the stream may run up to LIVE_TRIM_SECONDS longer than its cut, which
 * is what a pre-show costs, but never the other way round, and the cut still has to be most of it.
 */
export function durationsAgree(video: number | undefined, episode: number | undefined, videoIsLive = false): boolean {
	if (video === undefined || episode === undefined) return true;
	if (videoIsLive && video > episode && episode >= LIVE_CUT_MIN_SHARE * video) {
		return video - episode <= Math.max(LIVE_TRIM_SECONDS, DURATION_TOLERANCE_RATIO * video);
	}
	return Math.abs(video - episode) <= Math.max(DURATION_TOLERANCE_SECONDS, DURATION_TOLERANCE_RATIO * Math.max(video, episode));
}

/**
 * Whether an episode was published in the hours after a stream ended — the channel went live, then
 * shipped the audio. False whenever either side is unknown: elsewhere an absent value is no opinion,
 * but here the timing *is* the evidence, so no timing is no evidence.
 */
export function isLiveCut(
	video: { liveStartedAt?: number; liveEndedAt?: number },
	episodePublishedAt: number | undefined,
): boolean {
	if (video.liveEndedAt === undefined || episodePublishedAt === undefined) return false;
	const from = video.liveStartedAt ?? video.liveEndedAt;
	return episodePublishedAt >= from && episodePublishedAt <= video.liveEndedAt + LIVE_CUT_WINDOW_MS;
}

/** Apostrophes, straight and curly, dropped outright so "let's" and "lets" are one word. */
const APOSTROPHES = /[‘’‚‛′']/g;
const NOT_WORD = /[^\p{L}\p{N}]+/gu;
/** "ep 12 ", "episode 12 ", "12 " — the numbering a feed and a channel apply differently, if at
 *  all. Bounded to three digits so a year ("2024 in review") survives. */
const NUMBER_PREFIX = /^(?:ep(?:isode)?\s*)?\d{1,3}\s+/;

/**
 * A title reduced to the words in it: NFKC, lowercased, `&` read as "and", punctuation gone, and a
 * leading episode number stripped. What survives is what two publishers of one episode would agree on.
 */
export function normalizeTitle(title: string): string {
	return title
		.normalize('NFKC')
		.toLowerCase()
		.replace(APOSTROPHES, '')
		.replace(/&/g, ' and ')
		.replace(NOT_WORD, ' ')
		.trim()
		.replace(NUMBER_PREFIX, '')
		.trim();
}

/** Whether one normalized title contains the other — as whole words in sequence, the shorter being
 *  long enough to mean it ("Foo (Full Episode)" against "Foo"), or as a set, every word of the shorter
 *  in the longer and the shorter holding most of the longer's words ("Prime Video Price Gouging"
 *  against "Prime Video Gouging"). A word replaced fails both, on purpose — see the header. */
export function titlesOverlap(a: string, b: string): boolean {
	const [short, long] = a.length <= b.length ? [a, b] : [b, a];
	if (short.length < MIN_CONTAINS_LENGTH) return false;
	if (` ${long} `.includes(` ${short} `)) return true;
	const shortWords = new Set(short.split(' '));
	const longWords = new Set(long.split(' '));
	if (shortWords.size < TITLE_WORD_SHARE * longWords.size) return false;
	for (const word of shortWords) if (!longWords.has(word)) return false;
	return true;
}

const MARKDOWN_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const URL_TOKEN = /^(?:https?:\/\/|www\.)/i;
/** A chapter list's timecodes, which NOT_WORD would otherwise split into two or three separate digit
 *  tokens apiece — half a video description's window spent on numbering. Not every all-digit token,
 *  because "2024" in "2024 Year in Review" is real signal where a timecode never is. */
const TIMECODE = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;

/**
 * The first DESCRIPTION_WORDS words of a description, normalized the way a title is.
 *
 * A markdown link is read as its text (a video description's hashtags arrive as links to YouTube's
 * hashtag pages), bare URLs are dropped (they're the one thing the two ends never share verbatim), so
 * are a chapter list's timecodes, and so is anything shorter than two letters.
 */
export function descriptionWords(text: string): string[] {
	return text
		.replace(MARKDOWN_LINK, '$1')
		.replace(TIMECODE, ' ')
		.split(/\s+/)
		.filter((token) => token.length > 0 && !URL_TOKEN.test(token))
		.join(' ')
		.normalize('NFKC')
		.toLowerCase()
		.replace(APOSTROPHES, '')
		.replace(NOT_WORD, ' ')
		.trim()
		.split(' ')
		.filter((word) => word.length >= 2)
		.slice(0, DESCRIPTION_WORDS);
}

/** Whether two descriptions open with the same prose — the same words, whatever their order.
 *
 *  The word-set form alone. `score` also takes a shared opening run (see the header), which this
 *  cannot, because the boilerplate a run has to beat is a fact about the whole show rather than
 *  about one pair. Keep that in view if this ever gains a caller. */
export function descriptionsAgree(a: string | undefined, b: string | undefined): boolean {
	if (!a || !b) return false;
	return wordSetsAgree(descriptionWords(a), descriptionWords(b));
}

function wordSetsAgree(wordsA: string[], wordsB: string[]): boolean {
	if (wordsA.length < DESCRIPTION_MIN_WORDS || wordsB.length < DESCRIPTION_MIN_WORDS) return false;
	const setA = new Set(wordsA);
	const setB = new Set(wordsB);
	let shared = 0;
	for (const word of setA) if (setB.has(word)) shared++;
	const union = setA.size + setB.size - shared;
	return union > 0 && shared / union >= DESCRIPTION_SIMILARITY;
}

/**
 * How many leading words two normalized word lists share — the length of their common prefix.
 *
 * The evidence a word set can't hold: two descriptions opening with the same twenty-eight words in
 * sequence are one blurb the publisher pasted to both ends, however differently each end pads after it.
 */
export function sharedOpeningRun(a: string[], b: string[]): number {
	const limit = Math.min(a.length, b.length);
	let shared = 0;
	while (shared < limit && a[shared] === b[shared]) shared++;
	return shared;
}

/**
 * Whether `text` quotes `url` as a whole — followed by nothing, whitespace or punctuation — so an
 * episode page at `/ep/5` isn't found inside a link to `/ep/50`.
 */
export function quotesUrl(text: string, url: string): boolean {
	let from = 0;
	while (from < text.length) {
		const at = text.indexOf(url, from);
		if (at === -1) return false;
		const next = text.charAt(at + url.length);
		if (next === '' || !/[\p{L}\p{N}_-]/u.test(next)) return true;
		from = at + 1;
	}
	return false;
}

/** Whether a URL names something more specific than a site — a show's home page is not an episode's. */
export function identifiesEpisode(url: string): boolean {
	try {
		return new URL(url).pathname.length > 1;
	} catch {
		return false;
	}
}

/** What's computed once per candidate rather than once per pair. */
interface PreparedVideo {
	candidate: VideoCandidate;
	titleKey: string;
	words: string[] | undefined;
}

interface PreparedEpisode {
	candidate: EpisodeCandidate;
	titleKey: string;
	words: string[] | undefined;
	/** The episode-specific URLs a video description might quote — never a show page. */
	urls: string[];
}

interface MatchContext extends MatchOptions {
	/** Video ids two or more episodes name in frontmatter — a show page, not an episode's. */
	sharedVideoIds: ReadonlySet<string>;
	/** The longest opening run two of the show's own episodes share — a standing intro sentence, which
	 *  is boilerplate rather than evidence, so a pair's own run has to beat it. */
	openingBoilerplate: number;
}

interface Scored {
	strength: MatchStrength;
	evidence: DownlinkEpisodeEvidence;
}

function prepare(episodes: EpisodeCandidate[], options: MatchOptions): { ctx: MatchContext; prepared: PreparedEpisode[] } {
	const idCounts = new Map<string, number>();
	const linkCounts = new Map<string, number>();
	for (const episode of episodes) {
		for (const id of episode.frontmatterVideoIds) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
		if (episode.link) linkCounts.set(episode.link, (linkCounts.get(episode.link) ?? 0) + 1);
	}
	const sharedVideoIds = new Set([...idCounts].filter(([, count]) => count > 1).map(([id]) => id));

	const prepared = episodes.map((candidate): PreparedEpisode => {
		const urls: string[] = [];
		// A `link` every episode carries is the show's page; only one that occurs once names an episode.
		if (candidate.link && linkCounts.get(candidate.link) === 1 && identifiesEpisode(candidate.link)) {
			urls.push(candidate.link);
		}
		if (candidate.enclosureUrl && identifiesEpisode(candidate.enclosureUrl)) urls.push(candidate.enclosureUrl);
		return {
			candidate,
			titleKey: normalizeTitle(candidate.title),
			words: candidate.description === undefined ? undefined : descriptionWords(candidate.description),
			urls,
		};
	});

	return { ctx: { ...options, sharedVideoIds, openingBoilerplate: openingBoilerplate(prepared) }, prepared };
}

/**
 * The longest opening run two of these episodes share — the show's standing intro sentence, where it
 * has one. What recurs across a show's own episodes says nothing about which of them a video is, the
 * rule sharedVideoIds and footerVideoIds already apply to ids.
 *
 * The longest common prefix over a set is maximised by an adjacent pair once they're in lexicographic
 * order, so this is a sort and one pass rather than every episode against every other. Only an episode
 * whose show notes were read carries `words`, and syncEpisodeLinks reads those only inside a video's
 * own window — so this walks a handful, never a back catalogue.
 */
function openingBoilerplate(prepared: PreparedEpisode[]): number {
	const lists = prepared.map((episode) => episode.words).filter((words): words is string[] => words !== undefined);
	if (lists.length < 2) return 0;
	const sorted = [...lists].sort((a, b) => (a.join(' ') < b.join(' ') ? -1 : 1));
	let longest = 0;
	for (let at = 1; at < sorted.length; at++) {
		const previous = sorted[at - 1];
		const current = sorted[at];
		if (!previous || !current) continue;
		longest = Math.max(longest, sharedOpeningRun(previous, current));
	}
	return longest;
}

function score(video: PreparedVideo, episode: PreparedEpisode, ctx: MatchContext): Scored | undefined {
	const { videoId, description } = video.candidate;
	const facts = episode.candidate;
	const named = !ctx.sharedVideoIds.has(videoId);

	const live = video.candidate.liveEndedAt !== undefined;

	// The publisher named the video. No window — the feed said so — but the runtimes still have to
	// agree: a <link> at a video a quarter the episode's length names a related recording, not this one.
	if (
		named &&
		facts.frontmatterVideoIds.has(videoId) &&
		durationsAgree(video.candidate.durationSeconds, facts.durationSeconds, live)
	) {
		return { strength: 4, evidence: 'publisher-id' };
	}

	// Everything below is inferred: a short is never an episode, an episode another video already
	// links to is spoken for, and the pair has to have been published together and run about as long.
	if (video.candidate.isShort || ctx.linkedEpisodeIds.has(facts.id)) return undefined;
	if (!withinWindow(video.candidate.publishedAt, facts.publishedAt)) return undefined;
	if (!durationsAgree(video.candidate.durationSeconds, facts.durationSeconds, live)) return undefined;

	if (video.titleKey.length > 0 && video.titleKey === episode.titleKey) return { strength: 3, evidence: 'equal-title' };

	if (named && facts.bodyVideoIds?.has(videoId) && !ctx.footerVideoIds.has(videoId)) {
		return { strength: 2, evidence: 'body-reference' };
	}
	if (description !== undefined && episode.urls.some((url) => quotesUrl(description, url))) {
		return { strength: 2, evidence: 'body-reference' };
	}

	if (titlesOverlap(video.titleKey, episode.titleKey)) return { strength: 1, evidence: 'contained-title' };
	if (video.words && episode.words) {
		// Two ways to agree — see the header. The word sets stop seeing a shared blurb once each end
		// pads its own, and a run that only matches what every episode of this show opens with is
		// boilerplate rather than evidence.
		if (wordSetsAgree(video.words, episode.words)) return { strength: 1, evidence: 'prose' };
		const run = sharedOpeningRun(video.words, episode.words);
		if (run >= OPENING_RUN_WORDS && run > ctx.openingBoilerplate) return { strength: 1, evidence: 'prose' };
	}
	if (isLiveCut(video.candidate, facts.publishedAt)) return { strength: 1, evidence: 'live-cut' };
	return undefined;
}

/**
 * The video↔episode pairs that are safe to act on, each with its strength and its evidence — the
 * caller decides which strengths it writes and which it asks about.
 *
 * Two stages, and the order between them is the whole of their relationship: everything the two notes
 * say is scored first, and only the videos that came out of that with nothing are offered to the
 * alignment. So a positional inference can never contradict evidence, and adding it changed nothing
 * that linked before it existed.
 */
export function matchVideos(videos: VideoCandidate[], episodes: EpisodeCandidate[], options: MatchOptions): EpisodeMatch[] {
	const scored = scoreVideos(videos, episodes, options);
	return [...scored, ...alignBySequence(videos, episodes, options, scored)];
}

/**
 * The pairs the two notes' own contents settle.
 *
 * Each video takes the episodes at the best strength it reaches. Exactly one is the answer; several
 * at an inferred strength fall to the tiebreak — the one published within TIEBREAK_WINDOW_MS of the
 * video, if exactly one is — and several at the publisher's own strength are no answer at all, because
 * an id every episode carries is a footer, not evidence. Then one-to-one: the publisher's word stands
 * on its own; among inferred claims on one episode the strictly strongest wins, and a tie links neither.
 */
function scoreVideos(videos: VideoCandidate[], episodes: EpisodeCandidate[], options: MatchOptions): EpisodeMatch[] {
	const { ctx, prepared } = prepare(episodes, options);
	const tentative: EpisodeMatch[] = [];

	for (const candidate of videos) {
		const video: PreparedVideo = {
			candidate,
			titleKey: normalizeTitle(candidate.title),
			words: candidate.description === undefined ? undefined : descriptionWords(candidate.description),
		};

		let best: Scored | undefined;
		let at: { episode: PreparedEpisode; scored: Scored }[] = [];
		for (const episode of prepared) {
			const scored = score(video, episode, ctx);
			if (scored === undefined) continue;
			if (best === undefined || scored.strength > best.strength) {
				best = scored;
				at = [{ episode, scored }];
			} else if (scored.strength === best.strength) {
				at.push({ episode, scored });
			}
		}
		if (best === undefined) continue;

		let chosen: { episode: PreparedEpisode; scored: Scored } | undefined;
		if (at.length === 1) {
			chosen = at[0];
		} else if (best.strength < 4 && candidate.publishedAt !== undefined) {
			const publishedAt = candidate.publishedAt;
			const near = at.filter(
				({ episode }) =>
					episode.candidate.publishedAt !== undefined &&
					Math.abs(episode.candidate.publishedAt - publishedAt) <= TIEBREAK_WINDOW_MS,
			);
			if (near.length === 1) chosen = near[0];
		}
		if (chosen) {
			tentative.push({
				video: candidate.id,
				episode: chosen.episode.candidate.id,
				strength: chosen.scored.strength,
				evidence: chosen.scored.evidence,
			});
		}
	}

	const claims = new Map<string, EpisodeMatch[]>();
	for (const match of tentative) {
		const list = claims.get(match.episode) ?? [];
		list.push(match);
		claims.set(match.episode, list);
	}
	return tentative.filter((match) => {
		if (match.strength === 4) return true;
		const rivals = (claims.get(match.episode) ?? []).filter((other) => other !== match);
		return rivals.every((other) => other.strength < match.strength);
	});
}

/**
 * The pairs forced by where they sit between confirmed links — the fallback for a show whose two sides
 * share no text at all.
 *
 * Confirmed links, and the matches scoreVideos just made, are **cut points**: they partition the videos
 * and the episodes into corresponding segments, and a segment holding as many unclaimed videos as
 * unclaimed episodes has exactly one order-preserving assignment, so that assignment is the answer. In
 * the Booth with Babish publishes nine of each on the same days, and "The RELENTLESS Comedy of Josh
 * Scherer" is the only video left between two linked pairs — which is what makes it "Tony Hale's
 * Characters", a title it shares not one word with.
 *
 * **It exists mostly so a link the user made by hand does some work.** Downlink has never learned
 * anything from one; two of them are a correspondence, and everything consistent with it follows.
 *
 * Four guards, every one of which refuses rather than guesses:
 *
 * - **Cardinality is checked per segment, never assumed of the show.** A clip in the playlist, or an
 *   episode the feed's window dropped, leaves one segment's counts unequal and only that segment is
 *   skipped. The 1:1 correspondence is therefore verified locally rather than asserted globally.
 * - **The anchors have to be monotonic.** If their episodes aren't in the same order as their videos
 *   then the correspondence this rests on isn't there, and nothing is inferred for the show at all.
 * - **Two confirmed anchors at least.** One is a coincidence; two are a correspondence. A match
 *   scoreVideos just made counts as a cut point but never towards this floor — it is inference, and
 *   inference doesn't get to bootstrap itself.
 * - **Every pair still takes the window and the duration check**, and one failure refuses the whole
 *   segment, because a pair that doesn't hold means the alignment doesn't either. That is what stops a
 *   trailing segment marrying a one-minute trailer to a forty-five-minute episode when the feed's
 *   window has dropped the old episodes out from under it.
 *
 * Strength 1 throughout: a one-to-one correspondence is Downlink's own reading and not anything a
 * publisher asserted, so it is offered in Downlink Review rather than written.
 */
function alignBySequence(
	videos: VideoCandidate[],
	episodes: EpisodeCandidate[],
	options: MatchOptions,
	decided: EpisodeMatch[],
): EpisodeMatch[] {
	if (options.anchors.length < 2) return [];

	const videoById = new Map(videos.map((video) => [video.id, video]));
	const episodeById = new Map(episodes.map((episode) => [episode.id, episode]));

	const cuts: { video: number; episode: number }[] = [];
	for (const anchor of options.anchors) {
		const episode = episodeById.get(anchor.episode);
		if (anchor.videoPublishedAt === undefined || episode?.publishedAt === undefined) continue;
		cuts.push({ video: anchor.videoPublishedAt, episode: episode.publishedAt });
	}
	// Counted before this pass's own matches join them, so inference can't make up the floor.
	if (cuts.length < 2) return [];
	for (const match of decided) {
		const video = videoById.get(match.video);
		const episode = episodeById.get(match.episode);
		if (video?.publishedAt === undefined || episode?.publishedAt === undefined) continue;
		cuts.push({ video: video.publishedAt, episode: episode.publishedAt });
	}

	cuts.sort((a, b) => b.video - a.video);
	for (let at = 1; at < cuts.length; at++) {
		const above = cuts[at - 1];
		const below = cuts[at];
		if (!above || !below || below.episode >= above.episode) return [];
	}

	const claimedVideos = new Set(decided.map((match) => match.video));
	const claimedEpisodes = new Set(decided.map((match) => match.episode));
	const freeVideos = videos
		.filter((video) => !video.isShort && !claimedVideos.has(video.id) && video.publishedAt !== undefined)
		.sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0));
	const freeEpisodes = episodes
		.filter(
			(episode) =>
				!claimedEpisodes.has(episode.id) &&
				!options.linkedEpisodeIds.has(episode.id) &&
				episode.publishedAt !== undefined,
		)
		.sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0));

	const matches: EpisodeMatch[] = [];
	// One more segment than there are cuts: the run newer than the first, each run between two, and the
	// run older than the last. The ends are segments like any other — a channel trailer sits in one.
	for (let at = 0; at <= cuts.length; at++) {
		const above = at === 0 ? undefined : cuts[at - 1];
		const below = at === cuts.length ? undefined : cuts[at];
		const segmentVideos = between(freeVideos, above?.video, below?.video);
		const segmentEpisodes = between(freeEpisodes, above?.episode, below?.episode);
		if (segmentVideos.length === 0 || segmentVideos.length !== segmentEpisodes.length) continue;

		const paired: EpisodeMatch[] = [];
		for (let n = 0; n < segmentVideos.length; n++) {
			const video = segmentVideos[n];
			const episode = segmentEpisodes[n];
			if (
				!video ||
				!episode ||
				!withinWindow(video.publishedAt, episode.publishedAt) ||
				!durationsAgree(video.durationSeconds, episode.durationSeconds, video.liveEndedAt !== undefined)
			) {
				paired.length = 0;
				break;
			}
			paired.push({ video: video.id, episode: episode.id, strength: 1, evidence: 'sequence' });
		}
		matches.push(...paired);
	}
	return matches;
}

/** The items of a list sorted newest-first that fall strictly between two instants, either of which
 *  may be absent for the open end of the first and last segments. */
function between<T extends { publishedAt?: number }>(items: T[], newer: number | undefined, older: number | undefined): T[] {
	return items.filter(
		(item) =>
			item.publishedAt !== undefined &&
			(newer === undefined || item.publishedAt < newer) &&
			(older === undefined || item.publishedAt > older),
	);
}
