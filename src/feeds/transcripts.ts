// Transcripts: choosing which of an episode's published transcripts to keep, reading the five formats
// they arrive in, writing one into the note body as readable prose, and reading it back out again.
//
// **The note is the record, and merged paragraphs are the format it's kept in.** Everything
// downstream — the Preview panel's transcript tab included — reads the transcript back out of the
// note rather than re-fetching it, the same principle chapters.ts opens with. A user who corrects a
// misheard word, fixes a speaker's name, or deletes a paragraph sees exactly that.
//
// **The file is polled, though, because it is a file.** A transcript is very often added *after*
// release — automated transcription runs late — and corrected afterwards, which is the same reason
// chapters are re-checked. What a refresh does *not* do is rewrite the note off the back of it. See
// transcript-sync.ts, and CLAUDE.md's Note Content Safety section.
//
// That round trip is why the writer and the reader are in one file: the section is a wire format
// between them, and a change to one side that missed the other would lose a listener's transcript
// without ever failing loudly.
//
// **Five formats arrive here and leave as one shape.** WebVTT and SubRip are timed and often
// speaker-attributed; the Podcast Index's JSON is both, structurally, and is frequently word-level;
// `text/html` and `text/plain` are prose that may carry no timing at all. Only the parsers differ —
// everything past parseTranscriptDocument is shared, and an untimed transcript is a first-class state
// rather than an error, because it is what most `text/html` transcripts actually are.
//
// **Nothing here depends on another plugin.** The formats are read in-house against their own specs;
// see CLAUDE.md's Dependencies section for why that isn't negotiable.

import { requestUrl } from 'obsidian';
import { downlinkUserAgent } from './user-agent';
import { PodcastTranscript } from '../types';
import { formatTimecode, parseTimecode } from '../utils/duration';
import { hashText } from '../utils/hash';
import { hostOf } from '../utils/urls';

/** The H1 an episode note's transcript lives under, after `# Chapters` and before `# XML`. */
export const TRANSCRIPT_HEADING = 'Transcript';

/**
 * One cue as a publisher published it, or one paragraph as the note holds it — the same shape at both
 * ends of mergeCues, which is what makes the merge a filter rather than a conversion.
 */
export interface TranscriptCue {
	/**
	 * Seconds from the start of the episode, or undefined for a format carrying no timing.
	 *
	 * The one field PodcastChapter's equivalent is never allowed to be optional. A chapter without a
	 * start is nothing at all; a paragraph of an HTML transcript without one is still the episode's
	 * words, and dropping it would throw away a whole transcript to enforce a rule against nobody.
	 */
	startSeconds?: number;
	/** Who is speaking, where the format says so or the text convention gives it away. */
	speaker?: string;
	/** The speech. **Always exactly one line** — see the invariant on escapeSpeech. */
	text: string;
}

/** The formats Downlink can read — not every `type` a publisher may declare. See transcriptFormat. */
export type TranscriptFormat = 'vtt' | 'srt' | 'json' | 'html' | 'text';

/**
 * Format preference, best first.
 *
 * Timed formats lead, because following the playhead is most of what a transcript is *for* in the
 * Preview panel, and it's the one thing an untimed one can never do. WebVTT is first because it's
 * what Apple Podcasts ingests and what browsers support natively, so it's both the most published
 * and the best specified.
 *
 * JSON outranks HTML deliberately, against the intuition that a bespoke format should rank below a
 * universal one: the Podcast Index's JSON is fully timed and structurally speaker-attributed, where
 * the spec's own notes call `text/html` the low-fidelity option for when timecode data is limited.
 * Ranking HTML above it would cost playhead-following on exactly the episodes best equipped for it.
 */
const FORMAT_RANK: TranscriptFormat[] = ['vtt', 'srt', 'json', 'html', 'text'];

/**
 * Mime types per format, because one string per format isn't enough.
 *
 * The Podcasting 2.0 spec's own table writes `application/srt`; the type actually registered is
 * `application/x-subrip`; `text/srt` and `application/x-srt` are both in the wild. Same story for
 * `text/vtt` against the occasional `text/webvtt`.
 */
const FORMAT_TYPES: Record<TranscriptFormat, string[]> = {
	vtt: ['text/vtt', 'text/webvtt'],
	srt: ['application/x-subrip', 'application/srt', 'text/srt', 'application/x-srt'],
	json: ['application/json', 'application/x-json'],
	html: ['text/html', 'application/xhtml+xml'],
	text: ['text/plain'],
};

/**
 * The format a declared mime type names, or undefined for one nothing here can read.
 *
 * An unreadable type makes that entry unselectable entirely — an episode publishing only
 * `application/x-sami` gets no transcript section and no `transcript-url`, which is the honest
 * answer rather than a section built by guessing at bytes.
 */
export function transcriptFormat(type: string): TranscriptFormat | undefined {
	// Parameters off first: `text/vtt; charset=utf-8` is routine.
	const normalized = (type.split(';')[0] ?? '').trim().toLowerCase();
	if (!normalized) return undefined;

	return FORMAT_RANK.find((format) => FORMAT_TYPES[format].includes(normalized));
}

/**
 * Which of an episode's transcripts the note is built from. `<podcast:transcript>` is repeatable, so
 * something has to choose, and the choice is ranked on three keys in this order:
 *
 * 1. **Language, which leads format.** An untimed transcript in the language the show is in is still
 *    the episode's words, where a timed one in a language the listener can't read is not. It only
 *    ever decides anything for a multilingual episode: in the common case — one transcript published
 *    in three formats — every entry ties and format decides.
 * 2. **Format**, per FORMAT_RANK.
 * 3. **`rel="captions"` as a de-preference**, and only ever as a tiebreak. A captions file is a
 *    subtitle track: line-broken for on-screen display, and it routinely drops the speaker labels
 *    this note format is built around. A publisher shipping both a captions VTT and a transcript VTT
 *    has said which is meant to be read. It never promotes a *format*, because `rel` says nothing
 *    about what parser can read the bytes.
 *
 * Ties fall to document order — the publisher listed them in some order, and the first is the
 * likeliest primary.
 *
 * **An absent `language` scores as a match, never better than one.** The spec says an absent
 * `language` means the channel's, so it can't be penalized; but treating it as *preferred* would
 * pick a bare `text/html` over a `language="en"` VTT on an English show, which is exactly backwards.
 * And where the show's own language is unknown every entry scores zero, so the rule degrades cleanly
 * to format-then-order rather than to a guess.
 */
export function selectTranscript(
	transcripts: PodcastTranscript[],
	options?: { language?: string },
): PodcastTranscript | undefined {
	let best: { transcript: PodcastTranscript; score: number[] } | undefined;

	for (const transcript of transcripts) {
		const format = transcriptFormat(transcript.type);
		if (format === undefined) continue;

		const score = [
			languageScore(transcript.language, options?.language),
			FORMAT_RANK.indexOf(format),
			transcript.rel === 'captions' ? 1 : 0,
		];

		// Strictly less-than, so an equal score leaves the earlier entry in place.
		if (!best || compareScores(score, best.score) < 0) best = { transcript, score };
	}

	return best?.transcript;
}

function languageScore(published: string | undefined, wanted: string | undefined): number {
	if (!wanted || !published) return 0;
	return primarySubtag(published) === primarySubtag(wanted) ? 0 : 1;
}

/** `en-US` and `en` are the same language for this purpose: a regional variant of the show's own
 *  language is not a reason to prefer a worse format. */
export function primarySubtag(language: string): string {
	return language.trim().toLowerCase().split(/[-_]/)[0] ?? '';
}

function compareScores(a: number[], b: number[]): number {
	for (const [index, value] of a.entries()) {
		const difference = value - (b[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

/**
 * What one attempt at an episode's transcript came back with.
 *
 * The same three outcomes fetchChapters distinguishes, for the same reasons: `fetched` is an answer
 * to compare against what the note holds — an empty list included, since "the publisher withdrew
 * their transcript" is an answer — `unchanged` is the server saying so itself, and `unavailable`
 * means try again later and change nothing.
 */
export type TranscriptFetch = TranscriptFetched | { status: 'unchanged' } | { status: 'unavailable' };

/** The answered case, named because two callers hold on to one — see seedTranscriptHashes. */
export interface TranscriptFetched {
	status: 'fetched';
	cues: TranscriptCue[];
	etag?: string;
	modifiedAt?: string;
}

/** The `ETag` / `Last-Modified` a previous fetch came back with, replayed to ask "has this changed?" */
export interface TranscriptValidators {
	etag?: string;
	modifiedAt?: string;
}

/**
 * Fetches and parses an episode's transcript.
 *
 * fetchChapters's contract exactly (`throw: false`, a 4xx read as an empty transcript rather than an
 * outage, a 5xx and a rejection with no response read as retry) — see its doc comment for the
 * reasoning, which is unchanged here.
 *
 * **It takes the whole `PodcastTranscript`, not a bare URL.** parseChaptersDocument gets away with a
 * URL because its two formats are told apart by their first character. Five need more than that, and
 * the tag's declared `type` is the best hint available — so the fetch needs it too.
 *
 * The conditional request matters more here than it does for chapters: a chapters file is a couple
 * of kilobytes where a transcript is tens, so a server that can answer "unchanged" in a bodiless 304
 * is saving a real download on every refresh cycle. It's still only an optimization — a server that
 * ignores the headers sends a 200 and the body is hashed exactly as it would have been. The cadence
 * that bounds this when validators *aren't* honoured lives in transcript-sync.ts.
 */
export async function fetchTranscript(
	transcript: PodcastTranscript,
	validators?: TranscriptValidators,
): Promise<TranscriptFetch> {
	let response;
	try {
		response = await requestUrl({
			url: transcript.url,
			throw: false,
			headers: { 'User-Agent': downlinkUserAgent(), ...conditionalHeaders(validators) },
		});
	} catch (error) {
		// The host, never the URL — the same rule the chapters fetch and the player follow.
		console.warn('[Downlink] Could not reach the transcript on', hostOf(transcript.url), error);
		return { status: 'unavailable' };
	}

	if (response.status === 304) return { status: 'unchanged' };

	if (response.status >= 500) {
		console.warn('[Downlink] Transcript on', hostOf(transcript.url), 'returned HTTP', response.status);
		return { status: 'unavailable' };
	}

	if (response.status >= 400) {
		console.warn('[Downlink] Transcript on', hostOf(transcript.url), 'returned HTTP', response.status);
		return { status: 'fetched', cues: [] };
	}

	return {
		status: 'fetched',
		cues: parseTranscriptDocument(response.text, transcript.type),
		etag: header(response.headers, 'etag'),
		modifiedAt: header(response.headers, 'last-modified'),
	};
}

function conditionalHeaders(validators: TranscriptValidators | undefined): Record<string, string> {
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
 * A fetched transcript, read into the paragraphs a note holds — **merged, not raw cues**.
 *
 * This is the one path from a publisher's bytes to note content, so the merge happens here rather
 * than at each call site, where it could be forgotten. The five parsers below stay raw so each can be
 * reasoned about on its own.
 *
 * **The format is sniffed from the body, not taken from the declared type**, the same call
 * parseChaptersDocument makes and for the same recorded reason: a header a publisher's web server
 * guessed from a file extension is not something to hang a parse on. Transcripts are mis-declared
 * routinely, and a VTT served as `text/plain` would otherwise land in the note as one untimed
 * paragraph beginning "WEBVTT". The declared type is consulted only where the bytes are genuinely
 * ambiguous — an HTML fragment with no leading tag, or an SRT with no index lines.
 */
export function parseTranscriptDocument(text: string, declaredType?: string): TranscriptCue[] {
	const trimmed = stripBom(text).trimStart();

	switch (sniffFormat(trimmed, declaredType)) {
		// The three cue-based formats publish fragments — a few words at a time — so they're merged
		// into paragraphs. See mergeCues.
		case 'vtt':
			return mergeCues(normalizeTiming(parseWebVtt(trimmed)));
		case 'srt':
			return mergeCues(normalizeTiming(parseSubRip(trimmed)));
		case 'json':
			return mergeCues(normalizeTiming(parseTranscriptJson(trimmed)));
		// **HTML and plain text are not merged, and that is the point of the distinction.** Their units
		// are already paragraphs — a `<p>` element, a blank-line-separated block — written by whoever
		// prepared the transcript. Running the merge over those would collapse an author's structure
		// into 1200-character slabs, which is the opposite of what it exists to do.
		case 'html':
			return normalizeTiming(parseTranscriptHtml(trimmed));
		default:
			return normalizeTiming(parseTranscriptText(trimmed));
	}
}

/**
 * Makes a transcript either wholly timed or wholly untimed, never a mixture.
 *
 * A partly-timed transcript is a real thing — an HTML one where the author put a `<time>` on some
 * paragraphs and not others — and it breaks the note format, because parseTranscriptSection cannot
 * read a mixed section back. Its untimed pass is gated on the timed pass finding nothing, which is
 * what stops a reader's own prose under the transcript being swallowed as transcript; so in a mixed
 * section the untimed paragraphs would be written to the note and then silently dropped on the way
 * back, and the Preview panel would show less than the note holds.
 *
 * So a mixed transcript is demoted to untimed. **The note keeps every word either way** — this only
 * decides whether the paragraphs carry anchors — and partial timing could never follow a playhead
 * usefully in any case, since the highlight would jump over every gap. The alternative, giving an
 * untimed paragraph the previous one's start, is inventing a fact the publisher didn't state, which
 * is the thing this codebase refuses everywhere else.
 *
 * The cost lands only on `text/html`, which is the format the spec itself calls low-fidelity, and
 * only when its author was inconsistent.
 */
function normalizeTiming(cues: TranscriptCue[]): TranscriptCue[] {
	const timed = cues.filter((cue) => cue.startSeconds !== undefined).length;
	if (timed === 0 || timed === cues.length) return cues;

	return cues.map((cue) => (cue.speaker ? { speaker: cue.speaker, text: cue.text } : { text: cue.text }));
}

/** An SRT's opening: an index line, then a comma-or-dot timing line. */
const SRT_OPENING = /^\d+\s*\n\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/;

function sniffFormat(text: string, declaredType?: string): TranscriptFormat {
	const normalized = text.replace(/\r\n?/g, '\n');

	if (/^WEBVTT/.test(normalized)) return 'vtt';
	// `{` only, never a leading `[`. The transcript JSON format is an object carrying `segments`, so a
	// bare array was never readable anyway — and `[` is how a plain-text transcript writes its first
	// bracketed timecode, which this would otherwise hand to the JSON parser to fail on.
	if (normalized.startsWith('{')) return 'json';
	if (SRT_OPENING.test(normalized)) return 'srt';
	if (normalized.startsWith('<')) return 'html';

	const declared = declaredType ? transcriptFormat(declaredType) : undefined;

	// A cue-timing arrow is proof enough for the two line-based formats — an SRT that omits its index
	// lines, or a VTT whose header was stripped. parseSubRip is the more tolerant of the two (it has
	// no keyword blocks to skip), so it takes anything the publisher didn't label.
	if (normalized.includes('-->')) return declared === 'vtt' ? 'vtt' : 'srt';

	return declared === 'html' ? 'html' : 'text';
}

/**
 * WebVTT. Blocks separated by blank lines; the one carrying `-->` is a cue, and any line above that
 * arrow inside the same block is the optional cue identifier, which nothing here needs.
 *
 * Speakers come from the spec's voice span (`<v Sarah>`, `<v.loud Sarah>`) where a publisher wrote
 * one. The closing `</v>` is optional per spec, so nothing depends on it. Failing that, the
 * `Speaker:` text convention is picked up by attributeSpeakers below.
 *
 * `X-TIMESTAMP-MAP` — the HLS offset header — is deliberately not read. It exists to align cues with
 * a media segment timeline, which is not the timeline an episode's transport bar is on.
 */
export function parseWebVtt(text: string): TranscriptCue[] {
	const cues: TranscriptCue[] = [];

	for (const block of splitBlocks(text)) {
		// Skipped wholesale rather than filtered by "has no arrow": a NOTE comment can perfectly well
		// discuss a timecode, and a STYLE block's CSS is not cue text under any reading.
		if (BLOCK_KEYWORD.test(block)) continue;

		const lines = block.split('\n');
		const timingAt = lines.findIndex((line) => TIMING.test(normalizeStamps(line)));
		if (timingAt === -1) continue;

		const startSeconds = timingStart(lines[timingAt] ?? '');
		if (startSeconds === undefined) continue;

		const cue = cueFromPayload(lines.slice(timingAt + 1).join(' '), startSeconds);
		if (cue) cues.push(cue);
	}

	return sortByStart(attributeSpeakers(cues));
}

/**
 * SubRip. The same block shape as WebVTT with an index line in front of the timing, which is
 * discarded — a cue's number is its position, the same call tableCells makes about a chapter's.
 *
 * **The comma is the whole of what differs, and one `replace` is the whole of the fix.** SRT writes
 * `00:00:02,760` where parseTimecode wants a dot. CLAUDE.md's rule against writing a second timecode
 * parser applies verbatim: normalizing one character to reach the shared reader is right, a parser
 * of its own is not.
 */
export function parseSubRip(text: string): TranscriptCue[] {
	const cues: TranscriptCue[] = [];

	for (const block of splitBlocks(text)) {
		const lines = block.split('\n');
		const timingAt = lines.findIndex((line) => TIMING.test(normalizeStamps(line)));
		if (timingAt === -1) continue;

		const startSeconds = timingStart(lines[timingAt] ?? '');
		if (startSeconds === undefined) continue;

		// `{\an8}` and friends are ASS positioning overrides that some tools emit into SRT; `- ` is the
		// dash-dialogue convention, which reads as a speaker marker rather than as speech.
		const payload = lines
			.slice(timingAt + 1)
			.join(' ')
			.replace(/\{\\[^}]*\}/g, '')
			.replace(/^\s*-\s+/, '');

		const cue = cueFromPayload(payload, startSeconds);
		if (cue) cues.push(cue);
	}

	return sortByStart(attributeSpeakers(cues));
}

/**
 * The Podcast Index's JSON transcript — `{ "segments": [ { speaker, startTime, body } ] }`.
 *
 * Validated field by field and never trusted, the same stance and nearly the same code as
 * parseChaptersJson: this is a JSON file on a stranger's server, reached by following a URL out of
 * an XML file on another one.
 *
 * A segment with no `body` is dropped, which is where this parts company with chapters: an untitled
 * chapter is the format's meaningful "silent" marker, where an empty transcript segment is nothing.
 * `text` and `start` are accepted as aliases because implementations differ and the two `??`s cost
 * nothing.
 *
 * This format is very often **word-level**, which is precisely why mergeCues is not optional.
 */
export function parseTranscriptJson(text: string): TranscriptCue[] {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return [];
	}

	if (!isRecord(data) || !Array.isArray(data.segments)) return [];

	const cues: TranscriptCue[] = [];
	for (const raw of data.segments) {
		if (!isRecord(raw)) continue;

		const startTime = raw.startTime ?? raw.start;
		if (typeof startTime !== 'number' || !Number.isFinite(startTime) || startTime < 0) continue;

		const body = cleanText(raw.body ?? raw.text);
		if (!body) continue;

		cues.push({ startSeconds: startTime, speaker: cleanSpeaker(raw.speaker), text: body });
	}

	return sortByStart(cues);
}

/** Block elements a transcript's paragraphs are likely to be written as. */
const HTML_BLOCKS = 'p, li, tr, div, blockquote, section';

/**
 * An HTML transcript — the Podcasting 2.0 convention being `<cite>Kevin:</cite> <time>0:00</time>`
 * inside a block per paragraph.
 *
 * **Timing here is best-effort and usually absent**, which is not a defect to work around: it's what
 * makes the untimed branch of everything downstream a first-class state. A `<time datetime="PT1M4S">`
 * is given up on rather than guessed at — an ISO 8601 duration is not something parseTimecode reads,
 * and it isn't worth a second parser for the format the spec itself calls low-fidelity.
 *
 * Only *leaf* blocks are taken. A transcript wrapped in a `<div>` full of `<p>`s would otherwise be
 * read twice — once as the div, once per paragraph — and land in the note in duplicate.
 */
export function parseTranscriptHtml(html: string): TranscriptCue[] {
	const doc = new DOMParser().parseFromString(html, 'text/html');

	// textContent reads the *source* of a <script> or <style>, so a page carrying either would spill
	// CSS or JS into the transcript. The same guard flattenHtmlToText documents.
	for (const element of Array.from(doc.body.querySelectorAll('script, style, noscript'))) {
		element.remove();
	}

	const blocks = Array.from(doc.body.querySelectorAll(HTML_BLOCKS)).filter(
		(block) => block.querySelector(HTML_BLOCKS) === null,
	);

	const cues: TranscriptCue[] = [];
	for (const block of blocks.length > 0 ? blocks : [doc.body]) {
		const speaker = cleanSpeaker(block.querySelector('cite')?.textContent);
		const timeEl = block.querySelector('time');
		const startSeconds =
			parseTimecode(timeEl?.textContent?.trim() ?? '') ?? parseTimecode(timeEl?.getAttribute('datetime')?.trim() ?? '');

		// Removed rather than subtracted from the text, so a `<cite>` in the middle of a paragraph
		// doesn't leave its name embedded in the speech as well as on the row. Safe to mutate: only
		// leaf blocks are visited, so nothing else reads this subtree afterwards.
		for (const element of Array.from(block.querySelectorAll('cite, time'))) element.remove();

		const body = cleanText(block.textContent);
		if (!body) continue;

		cues.push({ startSeconds, speaker, text: body });
	}

	return sortByStart(attributeSpeakers(cues));
}

/** A leading `[0:00]` on a plain-text paragraph. Bracketed only — see parseTranscriptText. */
const BRACKETED_TIME = /^\[\s*(\d{1,3}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*\]\s*/;

/**
 * A plain-text transcript: blank-line-separated paragraphs, with the `Speaker:` convention picked up
 * by attributeSpeakers.
 *
 * A **bracketed** leading timecode is read, because brackets make it unambiguous. An unbracketed one
 * is deliberately refused: a paragraph beginning "12:30 was when we finally shipped" is not a cue,
 * and this format promises nothing that would let the two be told apart.
 */
export function parseTranscriptText(text: string): TranscriptCue[] {
	const cues: TranscriptCue[] = [];

	for (const block of splitBlocks(text)) {
		const bracketed = BRACKETED_TIME.exec(block);
		const startSeconds = bracketed ? parseTimecode(bracketed[1] ?? '') : undefined;

		const body = cleanText(bracketed ? block.slice(bracketed[0].length) : block);
		if (!body) continue;

		cues.push({ startSeconds, text: body });
	}

	return sortByStart(attributeSpeakers(cues));
}

// --- Shared cue reading -------------------------------------------------------------------------

/** A block whose first word means it carries no cue text. */
const BLOCK_KEYWORD = /^(?:WEBVTT|NOTE|STYLE|REGION)\b/;

/** A cue's timing line. No `g` flag — a stateful regex tested in a loop skips every other match. */
const TIMING = /^(\S+)\s+-->\s+(\S+)/;

/** WebVTT's voice span, with any number of classes on it. */
const VOICE = /^<v(?:\.[^\s>]+)*\s+([^>]*)>/;

function timingStart(line: string): number | undefined {
	const match = TIMING.exec(normalizeStamps(line));
	return match ? parseTimecode(match[1] ?? '') : undefined;
}

/** SubRip's comma decimal separator, normalized to the dot parseTimecode reads. Harmless for a VTT,
 *  which never has one. */
function normalizeStamps(line: string): string {
	return line.replace(/,/g, '.');
}

function cueFromPayload(payload: string, startSeconds: number): TranscriptCue | undefined {
	const voice = VOICE.exec(payload.trimStart());
	const speaker = voice ? cleanSpeaker(voice[1]) : undefined;

	const text = stripCueMarkup(voice ? payload.trimStart().slice(voice[0].length) : payload);
	if (!text) return undefined;

	return { startSeconds, speaker, text };
}

/** The five entities WebVTT defines. Decoded in one pass so `&amp;lt;` comes back as `&lt;` rather
 *  than being decoded twice into `<`. */
const CUE_ENTITIES: Record<string, string> = {
	'&amp;': '&',
	'&lt;': '<',
	'&gt;': '>',
	'&nbsp;': ' ',
	// Written as code points rather than as themselves: the two directional marks are invisible, and
	// an invisible character sitting in a source file is one nobody can see to maintain.
	'&lrm;': String.fromCharCode(0x200e),
	'&rlm;': String.fromCharCode(0x200f),
};

/**
 * Strips a cue's inline markup — `<b>`, `<i>`, `<c.loud>`, `<ruby>`, and the `<00:00:12.500>`
 * timestamps a word-level VTT is made of.
 *
 * **A regex rather than DOMParser, and the reason is a spec guarantee rather than laziness.** WebVTT
 * requires a literal `<` in cue text to be written `&lt;`, so a bare `<` is *always* markup. That is
 * exactly the guarantee flattenHtmlToText does not have for a publisher's `<description>`, which is
 * why that one parses and this one doesn't.
 *
 * Tags are removed rather than replaced with a space, which is what a browser does with them too:
 * `<b>hel</b>lo` is one word.
 */
function stripCueMarkup(text: string): string {
	const stripped = text.replace(/<[^>]*>/g, '');
	return stripped
		.replace(/&(?:amp|lt|gt|nbsp|lrm|rlm);/g, (entity) => CUE_ENTITIES[entity] ?? entity)
		.replace(/\s+/g, ' ')
		.trim();
}

/** How long a `Speaker:` label may be before it stops looking like a name. */
const MAX_SPEAKER_CHARS = 40;

/** The `Speaker: text` convention, as a shape only — whether it's really a speaker is decided by
 *  attributeSpeakers, which can see the whole file. */
const SPEAKER_PREFIX = /^([^:]{1,40}):\s+(\S.*)$/;

function speakerCandidate(text: string): { speaker: string; text: string } | undefined {
	const match = SPEAKER_PREFIX.exec(text);
	if (!match) return undefined;

	const label = match[1] ?? '';
	// Sentence punctuation rules a label out on its own: a name doesn't contain a full stop, and the
	// commonest false positive is a cue that simply contains a colon.
	if (label.length > MAX_SPEAKER_CHARS || /[.!?]/.test(label)) return undefined;

	const speaker = cleanSpeaker(label);
	return speaker ? { speaker, text: match[2] ?? '' } : undefined;
}

/**
 * Commits the `Speaker:` text convention, but only for labels that **recur**.
 *
 * The shape alone is a trap: a cue reading "So here's the thing: nobody tells you" would otherwise
 * write a speaker called "So here's the thing" into a note, permanently. Length and punctuation
 * bounds help and don't settle it, because that example passes both.
 *
 * What settles it is that a speaker label repeats and an accidental colon doesn't. So this is a
 * whole-file pass: count the candidates, then commit only those seen at least twice. The cost is a
 * genuine speaker who says exactly one thing in an episode, who loses their label — a missing bold
 * prefix, never mangled speech, which is the right direction to be wrong in.
 *
 * Cues that already carry a *structural* speaker — a VTT voice span, a JSON `speaker`, an HTML
 * `<cite>` — are left entirely alone; the publisher has already answered.
 */
function attributeSpeakers(cues: TranscriptCue[]): TranscriptCue[] {
	const counts = new Map<string, number>();
	for (const cue of cues) {
		if (cue.speaker) continue;
		const candidate = speakerCandidate(cue.text);
		if (candidate) counts.set(candidate.speaker, (counts.get(candidate.speaker) ?? 0) + 1);
	}

	return cues.map((cue) => {
		if (cue.speaker) return cue;

		const candidate = speakerCandidate(cue.text);
		if (!candidate || (counts.get(candidate.speaker) ?? 0) < 2) return cue;

		return { ...cue, speaker: candidate.speaker, text: candidate.text };
	});
}

/**
 * U+FEFF, held as a code point rather than written into a regex as itself — a byte-order mark in a
 * source file is a character nobody can see.
 *
 * Stripped rather than tolerated because it defeats every sniff and every parser: a BOM in front of
 * `WEBVTT` means the header no longer matches, and one in front of `{` means the JSON no longer
 * parses. Podlove's own reference chapter parser strips it explicitly, which is what production
 * taught them.
 */
const BOM = String.fromCharCode(0xfeff);

function stripBom(text: string): string {
	return text.startsWith(BOM) ? text.slice(BOM.length) : text;
}

function splitBlocks(text: string): string[] {
	return stripBom(text)
		.replace(/\r\n?/g, '\n')
		.split(/\n{2,}/)
		.map((block) => block.trim())
		.filter((block) => block.length > 0);
}

/**
 * Ascending by start time — but **only where every cue is timed**.
 *
 * A partly-timed transcript (an HTML one carrying a few `<time>` elements) is in the order its
 * author wrote it, and interleaving the timed ones by value would scramble the rest around them.
 */
function sortByStart(cues: TranscriptCue[]): TranscriptCue[] {
	if (cues.some((cue) => cue.startSeconds === undefined)) return cues;
	return cues.sort((a, b) => (a.startSeconds ?? 0) - (b.startSeconds ?? 0));
}

// --- The merge ----------------------------------------------------------------------------------

/** How long one paragraph may run before a new one starts, whatever the speaker is doing. */
const MAX_PARAGRAPH_SECONDS = 45;
/** Where a paragraph starts looking for a sentence to end on. */
const SOFT_PARAGRAPH_CHARS = 600;
/** Where it stops looking and breaks anyway. */
const MAX_PARAGRAPH_CHARS = 1200;

/** A sentence that has actually ended, closing quotes and brackets included. */
const SENTENCE_END = /[.!?…]["'”’)\]]*$/;

/**
 * Runs of consecutive cues by one speaker, collapsed into the paragraphs a note holds.
 *
 * **Only the cue-based formats go through this** — WebVTT, SubRip and JSON, which publish fragments.
 * An HTML or plain-text transcript is already divided into paragraphs by whoever wrote it, and
 * merging those would replace their structure with slabs; see parseTranscriptDocument.
 *
 * **This is what makes a transcript readable and what makes the Preview tab work.** An hour of
 * automated transcription is 700–1500 cues of a few words each; as one line per cue that is a note
 * nobody reads and a highlight that moves every two seconds. Merged, it's a few hundred paragraphs
 * that look like a published transcript, and the playhead highlight moves at the pace of speech.
 *
 * **`MAX_PARAGRAPH_SECONDS` is why a single-speaker file still works.** A captions track with no
 * speaker changes to break on would otherwise merge an entire hour into one paragraph, whose
 * anchoring timecode is a lie for fifty-nine minutes of it and whose highlight never moves. It is
 * also the DOM budget for the Preview pane, so it is load-bearing twice.
 *
 * **These are constants and must not become settings.** hashTranscript is taken over the rendered
 * body, so anything that changes the rendering is a vault-wide "Update transcripts" the moment it
 * moves — CLAUDE.md already records this for the chapters table's columns. A *setting* would be
 * worse than a constant: two machines sharing a vault would render the same episode differently, and
 * each refresh on one would light up a pending update on the other, forever.
 */
export function mergeCues(cues: TranscriptCue[]): TranscriptCue[] {
	const merged: TranscriptCue[] = [];

	for (const cue of cues) {
		const paragraph = merged[merged.length - 1];
		if (paragraph && canMerge(paragraph, cue)) {
			paragraph.text = `${paragraph.text} ${cue.text}`;
			continue;
		}

		// Copied rather than pushed by reference: the input is a parser's array, and appending to a
		// caller's object is the kind of shared mutation that shows up two features later.
		merged.push({ ...cue });
	}

	return merged;
}

function canMerge(paragraph: TranscriptCue, cue: TranscriptCue): boolean {
	if (paragraph.speaker !== cue.speaker) return false;
	// A timed paragraph and an untimed cue are not the same paragraph — the anchor would claim to
	// cover text it can't speak for.
	if ((paragraph.startSeconds === undefined) !== (cue.startSeconds === undefined)) return false;
	if (paragraph.text.length >= MAX_PARAGRAPH_CHARS) return false;

	if (
		paragraph.startSeconds !== undefined &&
		cue.startSeconds !== undefined &&
		cue.startSeconds - paragraph.startSeconds > MAX_PARAGRAPH_SECONDS
	) {
		return false;
	}

	// Past the soft cap, the first sentence end is where the paragraph stops — so a break lands
	// between sentences rather than mid-clause wherever the character count happened to run out.
	return !(paragraph.text.length >= SOFT_PARAGRAPH_CHARS && SENTENCE_END.test(paragraph.text));
}

// --- The note ------------------------------------------------------------------------------------

/**
 * The `# Transcript` block written into an episode note's body, or nothing when there's no
 * transcript. Empty when there are no cues, which is what makes this safe to call unconditionally.
 */
export function transcriptSection(cues: TranscriptCue[]): string {
	const body = transcriptBody(cues);
	return body ? `# ${TRANSCRIPT_HEADING}\n\n${body}\n` : '';
}

/**
 * Just the paragraphs, without the heading over them — what replaceSection writes into an existing
 * section, and what readSection reads back.
 *
 * One paragraph is one line:
 *
 * ```
 * `0:00` **Sarah:** In today's episode, you'll learn whether or not you should start a podcast.
 * ```
 *
 * Prose rather than a table, which is what chapters use: a table is right for twelve rows of facts
 * and wrong for five hundred rows of speech, where the cells don't wrap comfortably and the whole
 * thing reads as data rather than as somebody talking. The timecode is a code span because that
 * makes it a delimited, unambiguous parse token *and* renders as a distinct chip beside the prose.
 *
 * **The blank line between paragraphs is not cosmetic.** A single newline renders as one run-on
 * paragraph in reading view and in Live Preview, which is the wall of text this format exists to
 * break up.
 */
export function transcriptBody(cues: TranscriptCue[]): string {
	return cues
		.map(transcriptLine)
		.filter((line) => line.length > 0)
		.join('\n\n');
}

function transcriptLine(cue: TranscriptCue): string {
	// The speech starts the line only when there's neither a timecode nor a speaker in front of it —
	// which is the ordinary shape of an untimed, unattributed HTML or plain-text transcript.
	const startsLine = cue.startSeconds === undefined && cue.speaker === undefined;
	const text = escapeSpeech(cue.text, startsLine);
	if (!text) return '';

	const parts: string[] = [];
	if (cue.startSeconds !== undefined) parts.push(`\`${formatTimecode(cue.startSeconds)}\``);
	if (cue.speaker) parts.push(`**${cue.speaker}:**`);
	parts.push(text);

	return parts.join(' ');
}

/**
 * A markdown block marker at the very start of a line. Used by escapeSpeech to add a backslash and by
 * unescapeSpeech to take exactly that backslash off again — **one pattern, so the two are inverses by
 * construction** rather than by two edits staying in step.
 */
const LINE_START_MARKER = /^(?:#{1,6}\s|>|[-+*]\s|\d+[.)]\s|\||~~~|\*\*)/;

/**
 * Makes one publisher-supplied line of speech safe to sit in the note, without mangling it.
 *
 * **The one-line invariant does most of the work.** Every parser collapses whitespace, so a paragraph
 * is exactly one line and the timecode and speaker sit in front of the speech — which means a leading
 * `#`, `>`, `-` or `|` inside the speech can never start a markdown block. That is the same rule
 * escapeCell enforces for a chapters table cell, and here it is what makes the whole format safe
 * rather than merely tidy. **It is also the easiest thing for a later change to break**, so: if a
 * parser ever stops collapsing whitespace, this stops being true.
 *
 * What still has to be escaped:
 *
 * - **Backticks**, the direct analogue of the XML section's computed fence length. The timecode in
 *   front of the speech is a single-backtick code span, so a backtick in the speech opens a second
 *   one and renders a run of dialogue as inline code.
 * - **`[[`**, because a dead wikilink in a note body *creates* the note when it's clicked — a hazard
 *   the codebase already designs around in resolveLinkedNotes. A single `[` is deliberately left
 *   alone: it does nothing on its own, and escaping it would litter the section for no gain.
 * - **A leading block marker**, but only where the speech actually starts the line.
 *
 * Deliberately *not* escaped: `*` and `_` mid-speech. **The reader takes everything after the prefix
 * verbatim, so it never has to strip markdown from the speech** — which means a stray `**` round-trips
 * byte for byte and costs only some italics in reading view, where escaping every asterisk would put
 * backslashes through a sixty-kilobyte section to fix something cosmetic.
 *
 * A literal backslash isn't escaped either, so speech genuinely containing a backslash-backtick pair
 * round-trips wrong. escapeCell has the identical gap with `\|` and it has never mattered; noted so
 * it doesn't read as an oversight.
 */
function escapeSpeech(text: string, startsLine: boolean): string {
	// Collapsed again here rather than trusted: every parser does it, and this is the one place that
	// has to be true for the note to be safe.
	const speech = text.replace(/\s+/g, ' ').trim();
	if (!speech) return '';

	const escaped = speech.replace(/`/g, '\\`').replace(/\[\[/g, '[\\[');
	if (!startsLine) return escaped;

	return LINE_START_MARKER.test(escaped) ? `\\${escaped}` : escaped;
}

/** The exact inverse of escapeSpeech. The lookahead is what keeps it exact: a leading backslash is
 *  only removed when what follows it is the block marker that put it there, so speech that genuinely
 *  begins with an escaped backtick keeps it. */
function unescapeSpeech(text: string): string {
	const trimmed = text.trim();
	const unmarked =
		trimmed.startsWith('\\') && LINE_START_MARKER.test(trimmed.slice(1)) ? trimmed.slice(1) : trimmed;

	return unmarked.replace(/\[\\\[/g, '[[').replace(/\\`/g, '`');
}

/** A written paragraph: a timecode span, an optional bold speaker, then the speech. */
const TIMED_LINE = /^`([^`]+)`\s*(?:\*\*([^*]+):\*\*\s*)?(.*)$/;
/** The same without the timecode, for a transcript that never had one. */
const UNTIMED_LINE = /^(?:\*\*([^*]+):\*\*\s*)?(.+)$/;

/**
 * Reads a `# Transcript` section's markdown back into paragraphs.
 *
 * Deliberately tolerant of a section the user has edited, because they're allowed to: a timed
 * paragraph is found by testing its leading code span for a timecode, which is the same discipline
 * parseChaptersTable uses on its start column. That's what lets a reader add prose of their own
 * under the transcript without the Preview panel losing it, and what makes one mangled line cost one
 * paragraph rather than all of them.
 *
 * **Two passes, and the untimed one is gated on the timed one finding nothing.** An HTML or
 * plain-text transcript has no timecodes at all and would otherwise be unreadable back; running the
 * untimed pass unconditionally would instead swallow a user's own prose as transcript paragraphs.
 *
 * **The speaker capture is `[^*]+` and that is not incidental.** A greedy `(.+)` on speech containing
 * bold would capture "Sarah:** he said **note" as a speaker; `[^*]+` can't cross the closing `**`.
 * It's safe because cleanSpeaker strips asterisks from a name on the way in, so a written speaker
 * never contains one.
 *
 * **It does not sort.** The parsers sort; the reader preserves what the note says, because the note
 * is the record. A hand-edited line out of sequence costs one wrong highlight, which is why the
 * Preview panel's playhead scan doesn't break early the way the chapter one does.
 */
export function parseTranscriptSection(markdown: string): TranscriptCue[] {
	const lines = markdown
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line.length > 0);

	const timed: TranscriptCue[] = [];
	for (const line of lines) {
		const match = TIMED_LINE.exec(line);
		if (!match) continue;

		const startSeconds = parseTimecode(match[1] ?? '');
		if (startSeconds === undefined) continue;

		const text = unescapeSpeech(match[3] ?? '');
		if (!text) continue;

		timed.push({ startSeconds, speaker: cleanSpeaker(match[2]), text });
	}

	if (timed.length > 0) return timed;

	const untimed: TranscriptCue[] = [];
	for (const line of lines) {
		const match = UNTIMED_LINE.exec(line);
		if (!match) continue;

		const text = unescapeSpeech(match[2] ?? '');
		if (!text) continue;

		untimed.push({ speaker: cleanSpeaker(match[1]), text });
	}

	return untimed;
}

/**
 * A transcript's fingerprint, for telling whether the publisher has changed it.
 *
 * Hashes the **body** rather than the section, following hashXml rather than hashChapters: it is
 * exactly what replaceSection writes and exactly what readSection returns, which is what keeps the
 * collector's "the note already says this" test and the hash agreeing about what a match is.
 *
 * Hashing the rendered text rather than the source file is what stops a publisher re-running their
 * transcription tool and producing byte-different input that merges to identical prose from
 * reporting an update that would rewrite the section into the same characters.
 *
 * An empty transcript hashes equal to another empty transcript. Miss that and every episode that
 * publishes no transcript reports a pending update forever, against a section that was never
 * written — the same trap chapters records for an empty chapter set.
 */
export function hashTranscript(cues: TranscriptCue[]): string {
	return hashText(transcriptBody(cues));
}

// --- Small shared helpers -------------------------------------------------------------------------

/** One line of prose, or nothing. Whitespace is collapsed because a cue arrives from a file that may
 *  have wrapped it, and it has one line of the note to live in — see escapeSpeech. */
function cleanText(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const text = value.replace(/\s+/g, ' ').trim();
	return text.length > 0 ? text : undefined;
}

/**
 * A speaker's name, made safe by **stripping** rather than escaping.
 *
 * A name is a short label, so losing a literal asterisk from one costs nothing — where a backslash
 * inside the bold run would cost the round trip, since the reader's `[^*]+` capture depends on a
 * written speaker containing no asterisk at all. Stripping is also idempotent, which is what a
 * value that gets written and re-read on every refresh needs.
 *
 * A trailing colon comes off because the HTML convention writes one (`<cite>Kevin:</cite>`) and the
 * note format supplies its own.
 */
function cleanSpeaker(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;

	const speaker = value
		.replace(/[*`[\]]/g, '')
		.replace(/\s+/g, ' ')
		.replace(/:\s*$/, '')
		.trim();

	return speaker.length > 0 ? speaker : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}
