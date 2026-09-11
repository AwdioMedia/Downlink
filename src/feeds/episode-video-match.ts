// Deciding which of a show's episodes a video in its linked playlist is — the item-level half of
// joining a podcast to its YouTube playlist, and the half that decides rather than suggests.
//
// Pure on purpose: everything here is a function of primitives the I/O half (episode-video-link.ts)
// has already read off the notes, so the rule set can be reasoned about — and, should a runner ever
// land, tested — without a vault. Nothing here reads a file or the metadata cache.
//
// The evidence, strongest first:
//
// - **A URL cross-reference, in either direction, is definitive.** A simulcasting publisher puts the
//   video URL in the episode's own feed — Content Piggies in `<link>`, others in an alternate
//   enclosure or the show notes — and a video's description as often quotes the episode's own page.
//   It is the evidence the playlist-level suggestion runs on, asked of one episode instead of a show.
// - **Titles and descriptions are compared only inside an already-linked pair**, under a published
//   window and a duration check, and only ever as a *unique* best answer. That is what makes it safe
//   here where the show-level suggestion refused to match on names at all: there the candidates were
//   every show in the vault, and two on one network routinely share a name; here they are one show's
//   episodes, and two of them with one title inside two weeks is precisely the case that gets no link
//   rather than a wrong one.
// - **`duration` is not on the list, and an exact `published` isn't either.** `duration` is derived
//   from `duration-seconds` by the same writer, so it would be one fact checked twice; and the PSP
//   pair this was built against is published two minutes apart, with iTunes durations publishers
//   round and video edits that carry an intro card. An absent value is no opinion, never a mismatch.
//
// Every threshold is a constant rather than a setting, for the reason the transcript caps are: two
// machines sharing a vault have to decide the same way, or each refresh on one undoes the other's.

/** How far apart the two `published` stamps may be for a heuristic match. A simulcast is usually
 *  hours apart; some publishers hold the video a week. Wider than this starts admitting re-runs. */
export const PUBLISHED_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** The proximity that breaks a tie between equally good heuristic candidates — if exactly one is
 *  this close, it's the one. Two days is generous for a simulcast and well short of a weekly gap. */
export const TIEBREAK_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Duration slack, in seconds and as a share of the longer of the two: intro cards, end screens,
 *  and iTunes durations typed by hand. */
export const DURATION_TOLERANCE_SECONDS = 90;
export const DURATION_TOLERANCE_RATIO = 0.05;

/** The shorter of two normalized titles must be at least this long before containing it counts —
 *  "bonus" inside "bonus episode the reunion" says nothing. */
export const MIN_CONTAINS_LENGTH = 10;

/** How much of each description is compared, in words, and the least either may hold for the
 *  comparison to mean anything. The opening is what a publisher pastes to both ends; the tail is
 *  where the boilerplate lives. */
export const DESCRIPTION_WORDS = 60;
export const DESCRIPTION_MIN_WORDS = 15;
/** Jaccard similarity of the two word sets at which descriptions are taken to agree. */
export const DESCRIPTION_SIMILARITY = 0.7;

/** 3 is a URL naming the other side; 2 an equal title; 1 a contained title or agreeing prose. */
export type MatchStrength = 1 | 2 | 3;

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
}

export interface MatchOptions {
	/** Episodes some other video in the same playlist already links to: one video per episode per
	 *  playlist at the heuristic strengths, where a definitive one may double up. */
	linkedEpisodeIds: ReadonlySet<string>;
	/** Video ids that recur across the show's episode bodies — a "subscribe" footer, not evidence. */
	footerVideoIds: ReadonlySet<string>;
}

/** Whether two publication instants are close enough for a heuristic match to be considered at all. */
export function withinWindow(a: number | undefined, b: number | undefined): boolean {
	return a !== undefined && b !== undefined && Math.abs(a - b) <= PUBLISHED_WINDOW_MS;
}

/** Whether two runtimes agree — and they do, by definition, when either side is unknown. */
export function durationsAgree(a: number | undefined, b: number | undefined): boolean {
	if (a === undefined || b === undefined) return true;
	return Math.abs(a - b) <= Math.max(DURATION_TOLERANCE_SECONDS, DURATION_TOLERANCE_RATIO * Math.max(a, b));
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

/** Whether one normalized title contains the other as whole words, the shorter being long enough
 *  to mean it — "Foo (Full Episode)" against "Foo", or "Foo | The Show" against "Foo". */
export function titlesOverlap(a: string, b: string): boolean {
	const [short, long] = a.length <= b.length ? [a, b] : [b, a];
	if (short.length < MIN_CONTAINS_LENGTH) return false;
	return ` ${long} `.includes(` ${short} `);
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

function score(video: PreparedVideo, episode: PreparedEpisode, ctx: MatchContext): MatchStrength | undefined {
	const { videoId, description } = video.candidate;
	const facts = episode.candidate;

	// Definitive: one side names the other. No window, no duration — the publisher said so.
	if (!ctx.sharedVideoIds.has(videoId)) {
		if (facts.frontmatterVideoIds.has(videoId)) return 3;
		if (facts.bodyVideoIds?.has(videoId) && !ctx.footerVideoIds.has(videoId)) return 3;
	}
	if (description !== undefined && episode.urls.some((url) => quotesUrl(description, url))) return 3;

	// Heuristic: a short is never an episode, and an episode another video already links to is
	// spoken for at these strengths.
	if (video.candidate.isShort || ctx.linkedEpisodeIds.has(facts.id)) return undefined;
	if (!withinWindow(video.candidate.publishedAt, facts.publishedAt)) return undefined;
	if (!durationsAgree(video.candidate.durationSeconds, facts.durationSeconds)) return undefined;

	if (video.titleKey.length > 0 && video.titleKey === episode.titleKey) return 2;
	if (titlesOverlap(video.titleKey, episode.titleKey)) return 1;
	if (video.words && episode.words && wordSetsAgree(video.words, episode.words)) return 1;
	return undefined;
}

/**
 * The video↔episode pairs to write, and nothing that isn't safe to.
 *
 * Each video takes the episodes at the best strength it reaches. Exactly one is the answer; several
 * at a heuristic strength fall to the tiebreak — the one published within TIEBREAK_WINDOW_MS of the
 * video, if exactly one is — and several at the definitive strength are no answer at all, because a
 * URL every episode carries is a footer, not evidence. Then one-to-one: two videos that reach the
 * same episode heuristically link neither, where a definitive claim stands on its own.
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

		let best: MatchStrength | undefined;
		let at: PreparedEpisode[] = [];
		for (const episode of prepared) {
			const strength = score(video, episode, ctx);
			if (strength === undefined) continue;
			if (best === undefined || strength > best) {
				best = strength;
				at = [episode];
			} else if (strength === best) {
				at.push(episode);
			}
		}
		if (best === undefined) continue;

		let chosen: PreparedEpisode | undefined;
		if (at.length === 1) {
			chosen = at[0];
		} else if (best < 3 && candidate.publishedAt !== undefined) {
			const publishedAt = candidate.publishedAt;
			const near = at.filter(
				(episode) =>
					episode.candidate.publishedAt !== undefined &&
					Math.abs(episode.candidate.publishedAt - publishedAt) <= TIEBREAK_WINDOW_MS,
			);
			if (near.length === 1) chosen = near[0];
		}
		if (chosen) tentative.push({ video: candidate.id, episode: chosen.candidate.id, strength: best });
	}

	const claims = new Map<string, number>();
	for (const match of tentative) claims.set(match.episode, (claims.get(match.episode) ?? 0) + 1);
	return tentative.filter((match) => match.strength === 3 || claims.get(match.episode) === 1);
}
