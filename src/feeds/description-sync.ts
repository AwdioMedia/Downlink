// Tracks whether a source has rewritten a description since Downlink wrote it into the note body,
// and applies the update when — and only when — the user asks for it.
//
// The note body is never rewritten by a refresh (see CLAUDE.md's Note Content Safety section), so a
// creator's edit can't simply be synced in. But silently keeping the original is its own failure:
// the user has no way to know there's anything to recover. So a refresh detects the drift and
// records it, and the dashboard turns that into a button. The rewrite only ever happens on an
// explicit click, which is the user's consent to replace text they could have edited themselves.
//
// An item's description, a podcast *show's* own and a YouTube playlist's all live in the note body, under an H1. Frontmatter has
// nowhere to render the HTML a podcast publishes, so a property holding it prints the tags at the
// reader — see showDescriptionBody below, and src/utils/html-text.ts for the flattened copy the
// property keeps instead.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import {
	DownlinkContentType,
	DownlinkFeed,
	DownlinkManifestEntry,
	PodcastEpisode,
	PodcastFeedMetadata,
	YouTubeVideo,
} from '../types';
import { hashText } from '../utils/hash';
import { fetchFeedXml } from './fetch-feed';
import { readSection, replaceSection, sectionSettled } from './note-sections';
import { finishCollection, noUpdates, updateTitle, type UpdateCollection } from './pending-updates';
import { parsePodcastFeed } from './podcast-rss-parser';
import { youtubeHashtagUrl } from './resolve-youtube-feed-url';
import { NOT_IN_A_TAG } from '../utils/hashtags';
import { reviewsUpdates } from './update-mode';
import { fetchYouTubePlaylistDetails, fetchYouTubeVideoDetails, requireYouTubeApiKey } from './youtube-api';

/** The H1 each medium's description lives under, in its own vocabulary. */
export const SHOW_NOTES_HEADING = 'Show Notes';
export const DESCRIPTION_HEADING = 'Description';

/**
 * The H1 a tracked note's description section is titled with.
 *
 * Only a podcast *episode* gets "Show Notes" — that's the medium's own word for the text a publisher
 * attaches to one episode. The show's own note carries a plain "Description", the way a video's and
 * a playlist's do: "show notes" on the note that stands for the whole show would name the wrong
 * thing, and the panel reads the heading back by name.
 */
export function entryHeading(contentType: DownlinkContentType): string {
	return contentType === 'podcast-episode' ? SHOW_NOTES_HEADING : DESCRIPTION_HEADING;
}

/**
 * Escapes a `#` that would open an ATX heading in a YouTube description.
 *
 * YouTube descriptions are plain text, so Obsidian reads them as Markdown, and `# ` at the start of a
 * line means something there that it didn't mean at the source: it opens an H1. Both the Preview
 * panel and replaceSection slice a section from its heading to the next H1, so a heading inside the
 * text would silently truncate the description it's part of.
 *
 * **Only the heading case.** `#hashtag` is not a heading — ATX requires the space after the `#` — and
 * it's a different problem with a different answer, handled by linkYouTubeHashtags below. One regex
 * doing both jobs is exactly what left 25 of an episode's 26 hashtags as live tags while mangling the
 * first one with a backslash.
 *
 * `[ \t]*` rather than `\s*`: under the `m` flag `\s` matches newlines too, so the leading run could
 * swallow blank lines and shift the match off the line it was meant for.
 */
export function escapeYouTubeHeadings(description: string): string {
	return description.replace(/^([ \t]*)#(?=#{0,5}(?:\s|$))/gm, '$1\\#');
}

/**
 * A hashtag as *Obsidian* would read one — its own tag regex, read out of `obsidian.asar`.
 *
 * Copied rather than approximated, because the target is exactly the set of tokens Obsidian would
 * otherwise make a tag of. The obvious hand-written version — letters, numbers, `_` and `-` — reads
 * like the same thing and isn't: Obsidian's is a *negated* class, so it accepts emoji and a long tail
 * of symbols that a positive class silently leaves behind as live tags.
 *
 * `/` is the one deliberate departure. Obsidian accepts it for nested tags, but a YouTube hashtag
 * stops there, so linking `#a/b` whole would point at a page that does not exist. Excluded, it
 * links `#a` and leaves `/b` as text — which still leaves no tag behind, because the `#` has been
 * consumed into the link and `/b` cannot start one on its own.
 */
const HASHTAG = new RegExp(String.raw`(^|\s)#([^${NOT_IN_A_TAG}/]+)`, 'gu');
/** Obsidian's `/^#\d+$/`: a purely numeric token isn't a tag, and in prose it means "number one". */
const NUMERIC_ONLY = /^\d+$/;

/**
 * Turns a publisher's hashtags into links to YouTube's own hashtag pages.
 *
 * **A `#` on YouTube and a `#` in Obsidian are homographs, not the same character doing the same
 * job.** On YouTube `#podcasts` is a link into *YouTube's* namespace; in a note it's a link into the
 * *user's vault-wide* one. So passing it through untouched isn't fidelity — it silently re-points the
 * publisher's link at a namespace they never wrote in, and buries the user's own tags under `#tgif`
 * and `#blossom` from every channel ingested. See CLAUDE.md's Tags section. Linking it out is the
 * reading that keeps both halves: it renders as `#podcasts`, it clicks through to where the publisher
 * aimed it, and it is not a tag.
 *
 * **The output is safe for the same reason the input match is**, and that is the assumption the whole
 * approach rests on: the word boundary above is Obsidian's own, so the `#` in `[#podcasts](…)` —
 * preceded by `[` — can never be read as a tag either. Verified against the tag regex in
 * `obsidian.asar` rather than assumed; if that ever stops holding, the fallback is `[&#35;…](…)`,
 * which renders identically and leaves no literal `#` behind to match.
 *
 * The charset's own reasoning lives on HASHTAG above. A purely numeric token is left alone, which is
 * both what Obsidian does and what the prose means.
 */
export function linkYouTubeHashtags(description: string): string {
	return description.replace(HASHTAG, (match: string, lead: string, tag: string) =>
		NUMERIC_ONLY.test(tag) ? match : `${lead}[#${tag}](${youtubeHashtagUrl(tag)})`,
	);
}

/**
 * A YouTube description as it should sit in a note body.
 *
 * Headings first, then hashtags, and that order is safe rather than arbitrary: the heading pass only
 * ever writes `\#`, and a `#` preceded by a backslash fails the hashtag pass's word-boundary test.
 */
export function renderYouTubeDescription(description: string): string {
	return linkYouTubeHashtags(escapeYouTubeHeadings(description));
}

/**
 * How Downlink used to render a YouTube description, kept only so it can recognize its own past work.
 *
 * Both description hashes are taken over the *rendered* body, so changing the rendering moves
 * `sourceDescriptionHash` for every note still inside a feed's window. The pending update that
 * produces is wanted — it's the migration path, and its diff shows the hashtags becoming links, which
 * is a real change to a real note. The change *date* it would record is not: the publisher edited
 * nothing. trackDescriptionDrift uses this to tell those two apart. Deletable once vaults have moved
 * past it, exactly as pruneKeywordsFromTags is.
 */
export function legacyYouTubeDescription(description: string): string {
	return description.replace(/^(\s*)#/gm, '$1\\#');
}

/**
 * Which generation of the YouTube description renderer wrote a note's body.
 *
 * 1 — hashtags as links to YouTube's hashtag pages; a `#` escaped only where it would open a
 *     heading. Everything before that escaped the first `#` of a line and nothing else.
 *
 * **Bumping this offers every tracked YouTube video note a re-render in Downlink Review**, which is
 * not free: one `videos.list` call per 50 notes when the review is opened, and a diff row for every
 * note whose description actually renders differently. Bump it only when the *rendering* changes —
 * the two hashes above already cover the source changing.
 */
export const DESCRIPTION_RENDER_VERSION = 1;

/** Whether this note's body was written by a renderer older than the current one. */
function renderIsStale(entry: DownlinkManifestEntry): boolean {
	return entry.contentType === 'youtube-video' && (entry.descriptionRenderVersion ?? 0) < DESCRIPTION_RENDER_VERSION;
}

/**
 * Records that this note's body is what the current renderer would write.
 *
 * Called wherever `descriptionHash` moves — the body having just been written is exactly what makes
 * the claim true — and wherever an entry is settled, which is the other way of saying "there is
 * nothing left for a re-render to offer here".
 *
 * YouTube videos only: a podcast description is the publisher's HTML verbatim, so there is no
 * rendering of it to version, and writing the key for 1,400 episode entries would be noise in
 * data.json. A playlist's is rendered by the same function and deliberately not versioned either: it
 * is re-read on every refresh (playlists.list is unconditional), so a renderer change reaches it
 * through `legacyBody` in trackDescriptionDrift — source hash moved, no change date, the entry left
 * divergent and offered as a diff — with no migration key to write.
 */
function claimRenderVersion(entry: DownlinkManifestEntry): void {
	if (entry.contentType === 'youtube-video') entry.descriptionRenderVersion = DESCRIPTION_RENDER_VERSION;
}

/** The description as it should appear in a note body — HTML passes through, plain text is rendered. */
export function descriptionBody(
	item: PodcastEpisode | YouTubeVideo | undefined,
	isEpisode: boolean,
): string | undefined {
	if (!item) return undefined;
	// A podcast <description> is HTML (the parser already unwrapped its CDATA) and Obsidian renders
	// embedded HTML natively, so it needs no escaping. A YouTube description does — see above.
	if (isEpisode) return (item as PodcastEpisode).description || undefined;
	return youtubeDescriptionBody((item as YouTubeVideo).description);
}

/**
 * A YouTube description as it sits in a note body, or nothing where none was published.
 *
 * One function for a video's and a playlist's, so the two are rendered alike and hashed alike — a
 * playlist note is created from this and measured against it on every refresh.
 */
export function youtubeDescriptionBody(description: string | undefined): string | undefined {
	return description ? renderYouTubeDescription(description) : undefined;
}

/** The same under the previous renderer — see legacyYouTubeDescription. */
export function legacyYouTubeDescriptionBody(description: string | undefined): string | undefined {
	return description ? legacyYouTubeDescription(description) : undefined;
}

/**
 * The same description under the previous renderer, or nothing where the renderer never changed.
 *
 * A podcast's body is the publisher's HTML verbatim and always has been, so there is no older form of
 * it to recognize. See legacyYouTubeDescription for what this is for.
 */
export function legacyDescriptionBody(
	item: PodcastEpisode | YouTubeVideo | undefined,
	isEpisode: boolean,
): string | undefined {
	if (!item || isEpisode) return undefined;
	return legacyYouTubeDescriptionBody((item as YouTubeVideo).description);
}

/**
 * The same, for a podcast show's own note.
 *
 * A channel-level <description> is HTML for the identical reason an episode's is — it comes out of
 * the same rich-text editor — so it gets the identical treatment: verbatim into the body, where
 * Obsidian renders it and the publisher's links stay clickable. The show note's `description`
 * *property* keeps a flattened copy (see flattenHtmlToText) for Bases and the Preview mini card.
 */
export function showDescriptionBody(podcast: PodcastFeedMetadata): string | undefined {
	return podcast.description ? podcast.description : undefined;
}

/** A `# Heading` + body block, or nothing at all when there's no body to put under it. */
export function headedSection(heading: string, body: string | undefined): string {
	return body ? `# ${heading}\n\n${body}\n` : '';
}

/**
 * Stacks the sections a note is created with, dropping the empty ones.
 *
 * Every section already ends in a newline, so joining on one more leaves a blank line between them —
 * and dropping the empties is what keeps an episode with no description but with chapters from
 * opening on a stray gap where its show notes would have been.
 */
export function joinSections(...sections: string[]): string {
	return sections.filter((section) => section.length > 0).join('\n');
}

/** The full `# Heading` + body block written into a new item note. */
export function descriptionSection(item: PodcastEpisode | YouTubeVideo, isEpisode: boolean): string {
	const heading = entryHeading(isEpisode ? 'podcast-episode' : 'youtube-video');
	return headedSection(heading, descriptionBody(item, isEpisode));
}

/** Matches the leading `---` … `---` block, so what follows it can be tested for being empty. */
const FRONTMATTER_BLOCK = /^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/;

/**
 * Writes `section` into a note that has no body yet, and leaves a note that has one completely alone.
 *
 * A container note is created empty and filled in by the refresh that follows it (see add-feed.ts),
 * so unlike an item note there's no single creation moment to write body copy at. An empty body is
 * the safe equivalent: there is nothing in it to lose, which is the whole of what Note Content
 * Safety asks. Once this has run the body is non-empty, so in practice it writes exactly once.
 *
 * The consequence worth knowing: a show note the user has already written in never gets a
 * Description seeded into it. That's the right trade — their prose is not Downlink's to append to on
 * a refresh — and the source rewriting its description later still surfaces as a pending update,
 * which appends the section on their click.
 *
 * Returns whether it wrote, so the caller can seed the hash of what's now in the body.
 */
export async function seedEmptyBody(plugin: DownlinkPlugin, file: TFile, section: string): Promise<boolean> {
	if (!section) return false;

	let wrote = false;
	await plugin.app.vault.process(file, (content) => {
		if (content.replace(FRONTMATTER_BLOCK, '').trim().length > 0) return content;
		wrote = true;
		const frontmatter = content.trimEnd();
		// One newline, not two: the heading is the first line of the body, exactly as it is in an
		// item note (whose body is written before its frontmatter, so it never had the chance to
		// gain one). A blank line under the properties panel reads as an empty line the user is
		// meant to have typed.
		return frontmatter ? `${frontmatter}\n${section}` : section;
	});

	return wrote;
}

/**
 * The whole of a podcast show note's description handling, in the order the two hashes require.
 *
 * Kept here rather than in refresh-feed.ts because it's the two-hash mechanism that dictates the
 * order: what the body holds has to be recorded before the tracker decides whether the source has
 * moved on from it. The entry is mutated in place and the caller persists, matching how every other
 * drift write in a refresh works.
 *
 * Returns the change dates, for the show note's own `description-changes` frontmatter, and whether it
 * wrote to the body — which the caller carries into syncXml on the same note, for the reason
 * syncDescription's own `canWriteBody` exists.
 */
export async function syncShowDescription(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	entry: DownlinkManifestEntry | undefined,
	file: TFile,
	podcast: PodcastFeedMetadata,
): Promise<{ changes: string[]; wrote: boolean }> {
	const body = showDescriptionBody(podcast);
	const seeded = await seedEmptyBody(plugin, file, headedSection(DESCRIPTION_HEADING, body));
	if (!entry) return { changes: [], wrote: seeded };

	// Only when the body was actually written: `descriptionHash` means "what this note's body holds",
	// so claiming the source's text for a note the seed declined to touch would be a lie the pending
	// count is computed from.
	if (seeded && body) entry.descriptionHash = hashText(body);

	// `backfill: false`, because seedEmptyBody above *is* this note's version of that step and it is
	// deliberately the narrower one: a show note the user has already written in never gets a
	// Description appended underneath their prose by a refresh. An item note has no such history to
	// respect — it was created by Downlink, body and all.
	const { changes, wrote } = await syncDescription(plugin, feed, file, entry, body, DESCRIPTION_HEADING, {
		backfill: false,
		canWriteBody: !seeded,
	});
	return { changes, wrote: wrote || seeded };
}

/**
 * One note's description, re-measured against what its body holds — trackDescriptionDrift below with
 * the two writes the other two kinds already had, in the order syncXml and syncChapters run theirs:
 *
 * 1. **What the source published is recorded**, along with the change date, whether or not anything is
 *    done about it. That's trackDescriptionDrift, unchanged, and still the whole of the bookkeeping.
 * 2. **A note that has never had a description section gets one appended.** The reason this was
 *    missing is historical rather than principled: an item note got its show notes at creation and
 *    there was no second chance at it. This reaches a note ingested before description tracking
 *    existed, and an episode that published no description then and has one now. Appending destroys
 *    nothing, and claiming `descriptionHash` is what stops it recurring — so a section the user
 *    *deleted* stays deleted, exactly as it does for chapters and XML.
 * 3. **A note that already has one is only measured** while this feed reviews its description updates.
 * 4. **Or rewritten in place, where the user has set this feed's description updates to Accept.** The
 *    text came out of the item loop, so that costs no fetch — it's the one write the review path
 *    declines to make. See src/feeds/update-mode.ts for why it's a choice rather than a default.
 *
 * A backfilled section lands at the *end* of the note rather than where a new note puts it, which is
 * the trade a backfilled `# Chapters` already makes: by then the body may hold the user's own writing,
 * and guessing where in it a heading belongs is a rewrite.
 *
 * Returns the change dates the caller writes to frontmatter, and whether it wrote to the body.
 */
export async function syncDescription(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	file: TFile,
	entry: DownlinkManifestEntry,
	body: string | undefined,
	heading: string,
	options: { backfill?: boolean; canWriteBody?: boolean; legacyBody?: string } = {},
): Promise<{ changes: string[]; wrote: boolean }> {
	const { backfill = true, canWriteBody = true, legacyBody } = options;

	// Nothing published. trackDescriptionDrift leaves both hashes alone for this, which is what keeps a
	// source that has dropped its description from blanking the note's copy of it — the same refusal
	// collectDescriptionUpdates makes when it settles one instead of applying it.
	if (body === undefined) return { changes: trackDescriptionDrift(entry, body, legacyBody), wrote: false };

	const incoming = hashText(body);
	let wrote = false;

	// Before trackDescriptionDrift, not after: its first-sighting rule claims `descriptionHash` for the
	// note as it stands, which is the right answer for a note that already carries the section and the
	// wrong one for a note that never got it.
	if (backfill && canWriteBody && entry.descriptionHash === undefined && !sectionSettled(plugin, file, entry, heading)) {
		await appendDescription(plugin, file, heading, body);
		entry.descriptionHash = incoming;
		claimRenderVersion(entry);
		wrote = true;
	}

	const changes = trackDescriptionDrift(entry, body, legacyBody);

	// Already what the note holds — either it always was, or the append above has just made it so.
	if (entry.descriptionHash === incoming) return { changes, wrote };

	// Drifted. Reviewing means stopping here: from now on the divergence *is* the record, and
	// pendingDescriptionUpdates counts it.
	if (reviewsUpdates(feed, 'description', plugin.settings)) return { changes, wrote };

	// Deferred rather than dropped when something has already written to this note in this pass:
	// replaceSection slices at offsets read from the metadata cache before that write, and the cache
	// updates asynchronously. Both hashes stay divergent, so the next refresh applies it.
	if (!canWriteBody || wrote) return { changes, wrote };

	await replaceSection(plugin, file, heading, body);
	entry.descriptionHash = incoming;
	claimRenderVersion(entry);
	return { changes, wrote: true };
}

/** Appends a description section to a note that has none. Never used on a note that already carries
 *  one — that's what the heading check above is for. */
async function appendDescription(plugin: DownlinkPlugin, file: TFile, heading: string, body: string): Promise<void> {
	await plugin.app.vault.process(file, (content) => {
		const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
		return `${content}${separator}\n${headedSection(heading, body)}`;
	});
}

/**
 * Compares the live description against what the note body holds and records any change on the
 * manifest entry, which is mutated in place — the caller is responsible for persisting.
 *
 * Two hashes are kept, and the distinction is the whole mechanism:
 *
 * - `descriptionHash` is what the note body contains. It only moves when the body actually changes,
 *   i.e. at creation or when the user applies an update.
 * - `sourceDescriptionHash` is what the source last published. It moves whenever the creator edits.
 *
 * They diverge exactly when there's a pending update, which is what the dashboard counts. Recording
 * the change date off `sourceDescriptionHash` (rather than off the divergence) is what stops the
 * count inflating by one on every refresh while an update sits unapplied.
 *
 * Takes the body text rather than the item it came from, so a show note — whose description arrives
 * with the channel metadata rather than out of the item loop — tracks through the same two hashes.
 *
 * `legacyBody` is the same description under Downlink's previous renderer, where there is one. It
 * is what keeps a change to that renderer from being recorded as a change the *publisher* made —
 * see legacyYouTubeDescription.
 *
 * Returns the full list of change dates, newest last.
 */
export function trackDescriptionDrift(
	entry: DownlinkManifestEntry,
	body: string | undefined,
	legacyBody?: string,
): string[] {
	if (body === undefined) return entry.descriptionChanges ?? [];

	const incoming = hashText(body);

	if (entry.sourceDescriptionHash === undefined) {
		// First time this note has been seen by description tracking. Nothing can be inferred about
		// changes that happened before now, so both sides are seeded to the current text — a note
		// ingested before this existed is assumed to match rather than reported as drifted.
		entry.sourceDescriptionHash = incoming;
		if (entry.descriptionHash === undefined) {
			// Written by the current renderer a moment ago, at note creation, which is what makes the
			// version claim true. A note that already has a hash got its body from some earlier build, so
			// it keeps whatever version it had and the review offers it a re-render.
			entry.descriptionHash = incoming;
			claimRenderVersion(entry);
		}
		return entry.descriptionChanges ?? [];
	}

	if (entry.sourceDescriptionHash !== incoming) {
		// Downlink's own renderer moved rather than the publisher's text: the stored hash is what this
		// exact description used to render to. The divergence from `descriptionHash` is left standing,
		// because that pending update *is* the migration and its diff shows the hashtags becoming links.
		// A change date would not be — it would be Downlink inventing an edit that nobody made.
		const rerendered = legacyBody !== undefined && entry.sourceDescriptionHash === hashText(legacyBody);
		entry.sourceDescriptionHash = incoming;
		if (!rerendered) {
			entry.descriptionChanges = [...(entry.descriptionChanges ?? []), new Date().toISOString().slice(0, 10)];
		}
	}

	return entry.descriptionChanges ?? [];
}

/**
 * Settles an entry on `body`: what the note holds, what the source publishes, and which renderer wrote it.
 *
 * Everything the collector below resolves goes through here — a note that already matched, one the user
 * has made their own, and one whose update has just been applied — because all three have to come out
 * with the two hashes agreeing, or the entry stays counted. The source side goes through
 * trackDescriptionDrift rather than being assigned, so a publisher edit the collector is the first to
 * see is dated by the same rule a refresh dates one, and a re-render is not.
 *
 * **The source side is the half that was missing.** The first build of the collector moved
 * `descriptionHash` alone, which was enough for as long as a refresh had always moved
 * `sourceDescriptionHash` to the same text first — true of a podcast, where the refresh and the collector
 * read one feed. A YouTube video outside the Atom window is walked by no refresh at all, so its source
 * hash still held the *previous* renderer's output, and every note whose re-render the user accepted
 * came out divergent: counted on the dashboard, and settled as "already up to date" on every click
 * without ever leaving the count.
 */
function settleOn(entry: DownlinkManifestEntry, body: string, legacyBody: string | undefined): void {
	trackDescriptionDrift(entry, body, legacyBody);
	entry.descriptionHash = hashText(body);
	claimRenderVersion(entry);
}
/**
 * The content types a feed keeps a tracked description section for.
 *
 * A podcast show's own note is in here alongside its episodes: its <description> is body copy like
 * theirs, and a publisher rewriting the show blurb is exactly the drift this file exists to catch.
 * A YouTube playlist's note is in for the same reason — its description is body copy under the same
 * H1, re-read on the playlists.list call every refresh already makes. A YouTube channel note
 * deliberately isn't: its description is plain text that reads fine as a property, and it comes from
 * channels.list rather than from anything this re-fetches. See ROADMAP.md.
 */
function trackedTypes(feed: DownlinkFeed): DownlinkContentType[] {
	return feed.type === 'podcast' ? ['podcast-episode', 'podcast-show'] : ['youtube-video', 'youtube-playlist'];
}

/**
 * Entries with something for the review to offer — for either of two reasons.
 *
 * **The source moved**, which is the two hashes diverging and the whole of what this used to mean.
 * Or **Downlink's own renderer moved**, which is `renderIsStale`: the note's body is what the
 * source said, written the way an older build wrote it. The second is a migration rather than
 * drift, and it is deliberately routed through the same review — the change is to body copy the
 * user may have made their own, so it is theirs to look at and accept per note.
 *
 * Nothing at all when this feed accepts description updates rather than reviewing them: there is no
 * question left to put to the user, because the refresh that found the drift has already applied it.
 * Anything still divergent under Accept is something a refresh couldn't reach — an item that has left
 * the feed's window — and a button offering to go and fetch it would find exactly as little.
 */
export function pendingDescriptionUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): DownlinkManifestEntry[] {
	if (!reviewsUpdates(feed, 'description', plugin.settings)) return [];

	const types = trackedTypes(feed);
	return plugin.manifestStore
		.getByFeedUrl(feed.feedUrl)
		.filter(
			(entry) =>
				types.includes(entry.contentType) &&
				((entry.sourceDescriptionHash !== undefined && entry.descriptionHash !== entry.sourceDescriptionHash) ||
					renderIsStale(entry)),
		);
}

/**
 * Works out what the description section of every drifted note in a feed *would* become, without
 * writing any of it. The review modal turns this into a diff; applyUpdates writes whichever rows the
 * user accepted.
 *
 * The source is re-read rather than the text being cached in data.json: descriptions run to
 * kilobytes, and data.json is read on every startup.
 *
 * **What that costs differs by medium, and only one of them has a window.** A podcast is re-fetched
 * from its feed, so only episodes still inside it can be updated — the same window drift is
 * detected in, so nothing is lost, and the show's own description is at the top of every fetch. A
 * YouTube video is read from `videos.list` by id instead of from the fifteen-entry Atom feed, so a
 * channel's whole back catalogue is reachable. That asymmetry is real rather than an inconsistency:
 * an `<item>` that scrolled out of a feed is genuinely gone, where a video is still there to ask
 * about.
 *
 * **An item the feed no longer carries is settled here**, the way XML and chapters settle theirs. It
 * used to be skipped silently, which left the entry divergent forever: the dashboard kept counting an
 * update, and every click spent a fetch to discover it still couldn't be delivered. The note keeps its
 * text either way — all that goes is an offer nothing could honour.
 */
export async function collectDescriptionUpdates(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
): Promise<UpdateCollection> {
	const pending = pendingDescriptionUpdates(plugin, feed);
	if (pending.length === 0) return noUpdates('description', feed);

	const isEpisode = feed.type === 'podcast';

	/** What each pending note's description section should say now, by sourceId. */
	const bodyBySourceId = new Map<string, string>();
	/** What the *previous* renderer would have written for it. YouTube only — see legacyYouTubeDescription. */
	const legacyBySourceId = new Map<string, string>();
	/** The channel-level description, for the feed's own `podcast-show` note. */
	let showBody: string | undefined;

	try {
		if (isEpisode) {
			const parsed = parsePodcastFeed(await fetchFeedXml(feed.feedUrl));
			showBody = showDescriptionBody(parsed.podcast);
			for (const episode of parsed.episodes) {
				const body = descriptionBody(episode, true);
				if (body !== undefined) bodyBySourceId.set(episode.guid, body);
			}
		} else {
			// The Data API rather than the Atom feed, and this is the whole reason a channel's back
			// catalogue is reachable at all. `videos.xml` carries about fifteen entries, so everything the
			// library walk ingested was permanently out of reach of this review — a note Downlink wrote
			// but could never offer to correct. `videos.list` answers for any video the channel has ever
			// published, at 1 unit per 50 ids, and the ids are already in the manifest.
			//
			// This is the one place a podcast's window limit does *not* transfer: a `<item>` that scrolled
			// out of a feed is genuinely gone, where a video's description is still there to be asked for.
			const apiKey = requireYouTubeApiKey(plugin.app, plugin.settings.youtubeApiKeySecretId);
			// Split by type: a playlist id sent to videos.list comes back as nothing, and a playlist whose
			// description merely changed would be settled as gone.
			const ids = (type: 'youtube-video' | 'youtube-playlist') =>
				pending.filter((entry) => entry.contentType === type).map((entry) => entry.sourceId);
			const sources = new Map<string, string | undefined>();
			for (const [id, video] of await fetchYouTubeVideoDetails(apiKey, ids('youtube-video'))) {
				sources.set(id, video.description);
			}
			for (const [id, playlist] of await fetchYouTubePlaylistDetails(apiKey, ids('youtube-playlist'))) {
				sources.set(id, playlist.description);
			}
			for (const [id, description] of sources) {
				const body = youtubeDescriptionBody(description);
				const legacy = legacyYouTubeDescriptionBody(description);
				if (body === undefined || legacy === undefined) continue;
				bodyBySourceId.set(id, body);
				legacyBySourceId.set(id, legacy);
			}
		}
	} catch (error) {
		return noUpdates('description', feed, error instanceof Error ? error.message : String(error));
	}

	const collection = noUpdates('description', feed);

	for (const entry of pending) {
		const file = plugin.manifestStore.fileOf(entry);
		if (!file) continue;

		const body = entry.contentType === 'podcast-show' ? showBody : bodyBySourceId.get(entry.sourceId);
		if (body === undefined) {
			// Gone from the source, or publishing no description any more. Settled rather than skipped —
			// see the note above. `descriptionHash` is what the body holds and nothing has been written to it,
			// so it takes the source's value and the two agree again. Guarded: an entry pending only for its
			// render version may never have had a source hash at all, and `undefined` would claim the body
			// holds nothing.
			if (entry.sourceDescriptionHash !== undefined) entry.descriptionHash = entry.sourceDescriptionHash;
			claimRenderVersion(entry);
			collection.settled.gone++;
			continue;
		}

		const heading = entryHeading(entry.contentType);
		const current = await readSection(plugin, file, heading);
		const legacy = legacyBySourceId.get(entry.sourceId);
		if (current?.trim() === body.trim()) {
			// The note already says what the source says. No diff to show, so nothing to ask about, and
			// claiming the hash is provably true: descriptionHash means "what this body holds".
			settleOn(entry, body, legacy);
			collection.settled.matched++;
			continue;
		}

		// Here only because the renderer moved, and the section is no longer the text Downlink wrote. The
		// proof of both halves at once is `descriptionHash` still being the hash of the *previous* renderer's
		// output for this exact source text: the body was written from it, and the source hasn't moved since.
		// So the difference is the user's, and nothing is offered. See SettledUpdates.edited.
		//
		// Not "the two hashes agree", which was the first test here and is wrong for a video still inside
		// the Atom window: the refresh has already moved `sourceDescriptionHash` on to the current renderer's
		// output (the re-render rule in trackDescriptionDrift), so there the two disagree for a note whose
		// source never moved, and every edited in-window note was offered as a diff.
		if (legacy !== undefined && entry.descriptionHash === hashText(legacy) && current?.trim() !== legacy.trim()) {
			// `descriptionHash` can't be true of a body the user rewrote; settling it on the source's text is
			// what withdraws the offer, and the next thing to move the two apart is a genuine source edit.
			settleOn(entry, body, legacy);
			collection.settled.edited++;
			continue;
		}

		collection.updates.push({
			entry,
			file,
			title: updateTitle(plugin, file),
			heading,
			current,
			incoming: body,
			commit: () => settleOn(entry, body, legacy),
		});
	}

	return finishCollection(plugin, collection);
}
