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
//   inserted anywhere, never a word replaced (below). Prose is the first sixty words of each side. A
//   live cut is a broadcast whose episode was published within hours of the stream ending — the
//   channel went live, then shipped the audio — which is the only evidence the "Apple Event LIVE
//   Recap" pairs carry, their two titles sharing too few words for anything else.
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

export interface MatchOptions {
	/** Episodes some other video in the same playlist already links to: one video per episode per
	 *  playlist at the inferred strengths, where the publisher's own word may double up. */
	linkedEpisodeIds: ReadonlySet<string>;
	/** Video ids that recur across the show's episode bodies — a "subscribe" footer, not evidence. */
	footerVideoIds: ReadonlySet<string>;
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

/**
 * The first DESCRIPTION_WORDS words of a description, normalized the way a title is.
 *
 * A markdown link is read as its text (a video description's hashtags arrive as links to YouTube's
 * hashtag pages), bare URLs are dropped (they're the one thing the two ends never share verbatim), and
 * so is anything shorter than two letters.
 */
export function descriptionWords(text: string): string[] {
	return text
		.replace(MARKDOWN_LINK, '$1')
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

/** Whether two descriptions open with the same prose — the same words, whatever their order. */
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

	return { ctx: { ...options, sharedVideoIds }, prepared };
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
	if (video.words && episode.words && wordSetsAgree(video.words, episode.words)) return { strength: 1, evidence: 'prose' };
	if (isLiveCut(video.candidate, facts.publishedAt)) return { strength: 1, evidence: 'live-cut' };
	return undefined;
}

/**
 * The video↔episode pairs that are safe to act on, each with its strength and its evidence — the
 * caller decides which strengths it writes and which it asks about.
 *
 * Each video takes the episodes at the best strength it reaches. Exactly one is the answer; several
 * at an inferred strength fall to the tiebreak — the one published within TIEBREAK_WINDOW_MS of the
 * video, if exactly one is — and several at the publisher's own strength are no answer at all, because
 * an id every episode carries is a footer, not evidence. Then one-to-one: the publisher's word stands
 * on its own; among inferred claims on one episode the strictly strongest wins, and a tie links neither.
 */
export function matchVideos(videos: VideoCandidate[], episodes: EpisodeCandidate[], options: MatchOptions): EpisodeMatch[] {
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
