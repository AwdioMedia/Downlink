// Downlink Review's sixth kind: the video↔episode links Downlink inferred rather than read.
//
// The other five kinds are a source moving on from what a note holds — two hashes diverge, and the
// review shows the diff. This one has no source and no diff. The matcher (episode-video-match.ts)
// ranks its evidence, the pass (episode-video-link.ts) writes the two strengths nobody would argue
// with and records the rest on the video's manifest entry as `episodeSuggestion`, and this module
// turns those records into review rows: the video, the episode it would be linked to, and *why*.
// Accept writes the link through the pass's own writer; Decline stamps the video as settled. That
// split is the user's answer to "how does a rule tuned on one show translate to every other": what
// can't be argued with writes, everything inferred is read by a person once.
//
// **A row is a comparison, not a diff.** The question a reader is answering is "are these two notes
// the same recording", and a diff of one `episode:` line answers none of it. So a row carries the two
// notes' facts side by side — the ones the matcher scored, with the row the evidence rests on marked
// — and what each side can play, so the two recordings can be run next to each other. See
// UpdateComparison in pending-updates.ts.
//
// **Almost nothing is read.** A row is built from the manifest and two notes' frontmatter, so opening
// this review costs no request — the only kind for which that's true besides the Bases block, and
// for the same reason: the "source" is Downlink itself. The one read past frontmatter is for the two
// evidences that live in a body: the line of show notes that names the video (or of the description
// that names the episode), and the opening words of each for a prose match. Both are cache reads of
// the two notes on the row, never of anything else.
//
// **A suggestion is verified at collect time, never trusted.** The pass refreshes it on every score,
// but a note can go, or the user can link the video by hand, between a refresh and the click. Both
// settle the row rather than offering it, and both are reported in the status lines the way the
// other kinds report theirs, so a count that dropped between the dashboard and this screen reads as
// an answer.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkEpisodeEvidence, DownlinkFeed, DownlinkManifestEntry, PodcastEpisode } from '../types';
import { formatDuration } from '../utils/duration';
import { playbackEpisodeFromFrontmatter } from '../utils/enclosure-selection';
import { publicationTimestamp } from '../utils/file-times';
import { flattenHtmlToText } from '../utils/html-text';
import { wikilinkTo } from '../utils/wikilinks';
import { DESCRIPTION_HEADING, SHOW_NOTES_HEADING } from './description-sync';
import { EPISODE_LINK_KEY, declineEpisodeSuggestion, writeEpisodeLink } from './episode-video-link';
import { quotesUrl } from './episode-video-match';
import { noteFrontmatter } from './note-frontmatter';
import { readSection } from './note-sections';
import {
	ComparisonMedia,
	ComparisonRow,
	ComparisonValue,
	PendingUpdate,
	UpdateCollection,
	finishCollection,
	noUpdates,
	updateTitle,
} from './pending-updates';
import { videoIdsIn } from './resolve-youtube-feed-url';
import { reviewsUpdates } from './update-mode';

/** How much of a body a prose row shows — the matcher's own window (DESCRIPTION_WORDS), so the row
 *  shows what was compared. */
const OPENING_WORDS = 60;

/**
 * The video entries whose suggested episode belongs to `feed` — the dashboard's count, and the
 * review's index. Synchronous: one `getByFeedUrl` for the show's episode ids, one manifest walk.
 * Nothing under Accept, where the pass has already written every match itself.
 */
export function pendingEpisodeLinkUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): DownlinkManifestEntry[] {
	if (feed.type !== 'podcast' || !reviewsUpdates(feed, 'links', plugin.settings)) return [];

	const episodeIds = new Set(
		plugin.manifestStore
			.getByFeedUrl(feed.feedUrl)
			.filter((entry) => entry.contentType === 'podcast-episode')
			.map((entry) => entry.downlinkId),
	);
	if (episodeIds.size === 0) return [];

	return Object.values(plugin.manifestStore.toJSON()).filter(
		(entry) =>
			entry.contentType === 'youtube-video' &&
			entry.episodeSuggestion !== undefined &&
			episodeIds.has(entry.episodeSuggestion.episode),
	);
}

/** Turns the show's standing suggestions into review rows, settling any that no longer hold. */
export async function collectEpisodeLinkUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): Promise<UpdateCollection> {
	const collection = noUpdates('links', feed);
	// An episode without art of its own plays under the show's cover, the way Preview shows it.
	const showCover = await showCoverUrl(plugin, feed);

	for (const entry of pendingEpisodeLinkUpdates(plugin, feed)) {
		const suggestion = entry.episodeSuggestion;
		if (!suggestion) continue;

		const video = plugin.app.vault.getAbstractFileByPath(entry.path);
		const episodeEntry = plugin.manifestStore.get(suggestion.episode);
		const episode = episodeEntry ? plugin.app.vault.getAbstractFileByPath(episodeEntry.path) : undefined;
		if (!(video instanceof TFile) || !episodeEntry || !(episode instanceof TFile)) {
			delete entry.episodeSuggestion;
			collection.settled.gone++;
			continue;
		}

		const videoFm = (await noteFrontmatter(plugin, video)) ?? {};
		const current: unknown = videoFm[EPISODE_LINK_KEY];
		if (typeof current === 'string' && current.length > 0) {
			// Linked meanwhile — by hand, or by a pass under Accept. The note already says what this row
			// would have offered, which is what `matched` means everywhere else.
			delete entry.episodeSuggestion;
			collection.settled.matched++;
			continue;
		}

		const link = wikilinkTo(plugin, episode.path, video.path);
		if (!link) {
			delete entry.episodeSuggestion;
			collection.settled.gone++;
			continue;
		}
		const episodeFm = (await noteFrontmatter(plugin, episode)) ?? {};
		const episodeTitle = stringOf(episodeFm.title) ?? episode.basename;
		const body = await bodyEvidence(plugin, suggestion.evidence, entry.sourceId, video, episode, episodeFm);

		const update: PendingUpdate = {
			entry,
			file: video,
			title: updateTitle(plugin, video),
			heading: EPISODE_LINK_KEY,
			current: undefined,
			incoming: `${EPISODE_LINK_KEY}: ${link}`,
			summary: summaryFor(suggestion.evidence, body?.direction),
			detail: reasonFor(suggestion.evidence, videoFm, episodeFm, body?.direction),
			compare: {
				left: {
					kind: 'YouTube video',
					title: stringOf(videoFm.title) ?? video.basename,
					path: video.path,
					media: { kind: 'youtube', videoId: entry.sourceId },
				},
				right: {
					kind: 'Podcast episode',
					title: episodeTitle,
					path: episode.path,
					media: episodeMedia(playbackEpisodeFromFrontmatter(episodeFm, episodeTitle), showCover),
				},
				rows: comparisonRows(suggestion.evidence, videoFm, episodeFm, body?.row),
			},
			apply: async () => {
				await writeEpisodeLink(plugin, entry, episodeEntry);
			},
			decline: async () => {
				await declineEpisodeSuggestion(plugin, entry);
			},
			commit: () => undefined,
		};
		collection.updates.push(update);
	}

	return finishCollection(plugin, collection);
}

// ----------------------------------------------------------------------------------------------
// The comparison

/**
 * The facts read across, in a fixed order: what the matcher scored, whether or not this row's
 * evidence touched it — a reader weighing a live cut still wants the titles, and a reader weighing
 * a title still wants the lengths. The evidence row is marked rather than promoted, so the eye finds
 * the same fact in the same place on every row.
 */
function comparisonRows(
	evidence: DownlinkEpisodeEvidence,
	videoFm: Record<string, unknown>,
	episodeFm: Record<string, unknown>,
	bodyRow: ComparisonRow | undefined,
): ComparisonRow[] {
	const titleEvidence = evidence === 'equal-title' || evidence === 'contained-title';
	const liveEvidence = evidence === 'live-cut';
	// Where the pair sits in publication order is the whole of a sequence match, so it marks the same row
	// a live cut does — the two strengths that rest on when rather than on what.
	const publishedEvidence = liveEvidence || evidence === 'sequence';

	const rows: ComparisonRow[] = [
		{ label: 'Title', left: value(stringOf(videoFm.title)), right: value(stringOf(episodeFm.title)), evidence: titleEvidence },
		{ label: 'Published', left: value(dateText(videoFm.published)), right: value(dateText(episodeFm.published)), evidence: publishedEvidence },
	];

	// Only a broadcast carries these, and only a live cut turns on them; drawn whenever the video has
	// them, because a stream's timing is worth seeing beside any evidence.
	const liveStarted = dateText(videoFm['live-started-at']);
	const liveEnded = dateText(videoFm['live-ended-at']);
	if (liveStarted) rows.push({ label: 'Went live', left: value(liveStarted), evidence: liveEvidence });
	if (liveEnded) rows.push({ label: 'Stream ended', left: value(liveEnded), evidence: liveEvidence });

	rows.push({
		label: 'Length',
		left: value(formatDuration(numberOf(videoFm['duration-seconds']))),
		right: value(formatDuration(numberOf(episodeFm['duration-seconds']))),
	});
	rows.push({
		label: 'URL',
		left: urlValue(stringOf(videoFm['video-url'])),
		right: urlValue(stringOf(episodeFm.link)),
		evidence: evidence === 'publisher-id',
	});

	if (bodyRow) rows.push(bodyRow);
	return rows;
}

/** What the episode side can play, or nothing for an episode note with no enclosure at all. */
function episodeMedia(episode: PodcastEpisode, showCover: string | undefined): ComparisonMedia | undefined {
	if (!episode.enclosureUrl && episode.alternateEnclosures.length === 0) return undefined;
	return { kind: 'episode', episode, posterUrl: episode.imageUrl ?? showCover };
}

async function showCoverUrl(plugin: DownlinkPlugin, feed: DownlinkFeed): Promise<string | undefined> {
	const channel = plugin.manifestStore.get(feed.channelNoteDownlinkId);
	const file = channel ? plugin.app.vault.getAbstractFileByPath(channel.path) : undefined;
	if (!(file instanceof TFile)) return undefined;
	return stringOf((await noteFrontmatter(plugin, file))?.['image-url']);
}

// ----------------------------------------------------------------------------------------------
// Evidence that lives in a body

/** Which note named the other, for a body reference — learned here, since the matcher records only
 *  that one of them did. */
type BodyDirection = 'notes' | 'description';

interface BodyEvidence {
	row: ComparisonRow;
	direction?: BodyDirection;
}

/**
 * The one row that needs a body: the line that names the other note, or the opening words of each.
 *
 * Read from the section the matcher read, then the whole note — a video id can sit in an episode's
 * archived `<item>` as readily as in its show notes, and the pass scans the whole body. The label
 * says which was found.
 */
async function bodyEvidence(
	plugin: DownlinkPlugin,
	evidence: DownlinkEpisodeEvidence,
	videoId: string,
	video: TFile,
	episode: TFile,
	episodeFm: Record<string, unknown>,
): Promise<BodyEvidence | undefined> {
	if (evidence === 'body-reference') {
		const named = await findLine(plugin, episode, SHOW_NOTES_HEADING, (line) => videoIdsIn(line).includes(videoId));
		if (named) {
			return {
				direction: 'notes',
				row: { label: named.label, right: { text: excerpt(named.line, videoId) }, evidence: true },
			};
		}

		const urls = [stringOf(episodeFm.link), stringOf(episodeFm['enclosure-url'])].filter(
			(url): url is string => url !== undefined,
		);
		for (const url of urls) {
			const quoted = await findLine(plugin, video, DESCRIPTION_HEADING, (line) => quotesUrl(line, url));
			if (quoted) {
				return {
					direction: 'description',
					row: { label: quoted.label, left: { text: excerpt(quoted.line, url) }, evidence: true },
				};
			}
		}
		return undefined;
	}

	if (evidence === 'prose') {
		const [notes, description] = await Promise.all([
			readSection(plugin, episode, SHOW_NOTES_HEADING),
			readSection(plugin, video, DESCRIPTION_HEADING),
		]);
		const left = opening(description);
		const right = opening(notes);
		if (!left && !right) return undefined;
		return { row: { label: 'Opens with', left: value(left), right: value(right), evidence: true } };
	}

	return undefined;
}

/**
 * The first line of `heading`'s section that passes `test`, falling back to the whole note. The
 * label reports which: a match in the section is the section's own name, one found anywhere else
 * is "Episode note" / "Video note".
 */
async function findLine(
	plugin: DownlinkPlugin,
	file: TFile,
	heading: string,
	test: (line: string) => boolean,
): Promise<{ line: string; label: string } | undefined> {
	const section = await readSection(plugin, file, heading);
	const inSection = section === undefined ? undefined : lineWhere(section, test);
	if (inSection) return { line: inSection, label: heading };

	const whole = await plugin.app.vault.cachedRead(file);
	const anywhere = lineWhere(whole, test);
	if (anywhere) return { line: anywhere, label: heading === SHOW_NOTES_HEADING ? 'Episode note' : 'Video note' };
	return undefined;
}

function lineWhere(text: string, test: (line: string) => boolean): string | undefined {
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (line.length > 0 && test(line)) return line;
	}
	return undefined;
}

/** The part of a line around the thing that matched, so a long paragraph of show notes shows the
 *  reference rather than its first two hundred characters. Raw, not flattened: an `href` holding the
 *  id is the evidence, and flattening would read it out. */
function excerpt(line: string, needle: string): string {
	const at = line.indexOf(needle);
	if (at === -1) return line.length > 240 ? `${line.slice(0, 240)}…` : line;
	const start = Math.max(0, at - 80);
	const end = Math.min(line.length, at + needle.length + 120);
	return `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
}

/** The first OPENING_WORDS of a body as prose — show notes arrive as publisher HTML. */
function opening(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const words = flattenHtmlToText(text).split(/\s+/).filter((word) => word.length > 0);
	if (words.length === 0) return undefined;
	return words.slice(0, OPENING_WORDS).join(' ') + (words.length > OPENING_WORDS ? ' …' : '');
}

// ----------------------------------------------------------------------------------------------
// Wording

/** The reason under the row's title: the evidence in words, pointing at the marked row. */
function reasonFor(
	evidence: DownlinkEpisodeEvidence,
	videoFm: Record<string, unknown>,
	episodeFm: Record<string, unknown>,
	direction: BodyDirection | undefined,
): string {
	switch (evidence) {
		case 'publisher-id':
			return 'The feed names this video';
		case 'equal-title':
			return 'Same title';
		case 'body-reference':
			if (direction === 'notes') return 'The show notes name this video';
			if (direction === 'description') return 'The description names this episode';
			return 'The show notes name this video, or the description names this episode';
		case 'contained-title':
			return 'Every word of one title is in the other';
		case 'prose':
			return 'The show notes and the description open the same way';
		case 'live-cut': {
			const ended = publicationTimestamp(videoFm['live-ended-at']);
			const published = publicationTimestamp(episodeFm.published);
			if (ended !== undefined && published !== undefined && published >= ended) {
				return `Published ${describeGap(published - ended)} after this stream ended`;
			}
			return 'Published while or just after this stream aired';
		}
		case 'sequence':
			return 'The videos and episodes either side of it are already linked, in the same order';
	}
}

/** The row head's two words, where a diff row says `+n -m`. */
function summaryFor(evidence: DownlinkEpisodeEvidence, direction: BodyDirection | undefined): string {
	switch (evidence) {
		case 'publisher-id':
			return 'Named by the feed';
		case 'equal-title':
			return 'Same title';
		case 'body-reference':
			if (direction === 'notes') return 'Show notes reference';
			if (direction === 'description') return 'Description reference';
			return 'Body reference';
		case 'contained-title':
			return 'Contained title';
		case 'prose':
			return 'Matching prose';
		case 'live-cut':
			return 'Live cut';
		case 'sequence':
			return 'In sequence';
	}
}

/** "58 min", "1 h 25 min" — a gap a reader can weigh against how a live show gets cut. */
function describeGap(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

// ----------------------------------------------------------------------------------------------
// Values

function value(text: string | undefined): ComparisonValue | undefined {
	return text ? { text } : undefined;
}

function urlValue(url: string | undefined): ComparisonValue | undefined {
	return url ? { text: url, url } : undefined;
}

/** `YYYY-MM-DDTHH:mm` as it reads: the T for a space. */
function dateText(value: unknown): string | undefined {
	return stringOf(value)?.replace('T', ' ');
}

function stringOf(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
