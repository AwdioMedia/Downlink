// A folder note carries its own Base: a fenced `base` code block under its own H1, listing what the
// folder holds. `Podcasts` on a network note, `Episodes` on a show's, `Videos` on a channel's,
// `Playlists` on the playlists hub, `Shorts` on the shorts folder's — and `Videos` on an individual
// playlist note, which is not a folder note but stands for a set the same way.
//
// Never a `.base` file. The note is the record, and a block travels with the note through sync,
// rename and Publish; a sidecar file would be a second thing to keep pointed at the first. Written
// whether or not the Bases core plugin is enabled, and without touching `app.internalPlugins`: with
// the plugin off the fence is inert YAML, and turning it on lights up every folder note with no refresh
// in between (after a restart, if it was switched off mid-session; see src/ui/bases-required.ts).
// That is the Dependencies rule in its strongest form.
//
// Three facts about Bases decide the shape of every block here, all verified against the installed
// `obsidian.asar`:
//
// - `file.inFolder(path)` is `path.startsWith(folder + "/")` — recursive. That is what lets a show's
//   block reach `Season 2/` and `2024/`, and it's why every block also filters on a property only the
//   right kind of note carries (`feed-url`, `podcast`, `video-url`, `playlist-id`): a channel's folder
//   holds `Playlists/` and `Shorts/`, and the folder note itself is a note in the folder. Never filter
//   by path shape; the property is what says what a note is.
// - Inside an embedded block `this.file` is the note the block sits in, so one literal per content
//   type serves every feed in the vault with nothing substituted into it.
// - **A hyphenated property is `note["image-url"]` inside an expression and `note.image-url` outside
//   one.** Filters and formulas go through the expression grammar, whose identifiers don't include `-`,
//   so `note.is-short` parses as `note.is - short` — which is how the first build of the channel filter
//   silently matched nothing it meant to. Core's own autocomplete writes the bracket form for exactly
//   these names. `order`, `sort`, `image` and `groupBy` hold property *ids*, split on their first `.`
//   and never parsed, so the bare spelling is right there and only there.
//
// **Backfilled once, then claimed — and offered again only when a release changes the YAML.**
// `DownlinkManifestEntry.baseSectionVersion` is undefined until the block is written, which is what a
// refresh backfills on: a note already carrying the H1 is claimed without a write, and a section the
// user deletes stays deleted. The number is which generation of the literals the note holds, and
// `baseSectionHash` is the hash of the text Downlink wrote. Together they let a newer generation reach
// existing notes through Downlink Review (`pendingBaseUpdates` / `collectBaseUpdates`), the way every
// other section update does: a note still holding exactly what Downlink wrote is offered the new block
// as a diff; one the user has changed — in the Bases view, which rewrites this YAML in place, or by hand
// — is settled as edited and never offered, the same rule `SettledUpdates.edited` states for
// descriptions. A refresh compares the version only under Accept, where it does what the review would.
// So in steady state nobody reviews anything here: the trigger is a Downlink release, never a feed.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkContentType, DownlinkFeed, DownlinkManifestEntry } from '../types';
import { ensureListEntry } from '../utils/frontmatter';
import { hashText } from '../utils/hash';
import { headedSection } from './description-sync';
import { FOLDER_NOTE_BASENAME } from './folder-note';
import { appendSection, hasHeading, insertSectionBefore, readSection, replaceSection } from './note-sections';
import { finishCollection, noUpdates, UpdateCollection, updateTitle } from './pending-updates';
import { reviewsUpdates } from './update-mode';

/** The notes that carry a block: every container type, plus the individual playlist note. */
export type BaseContainerType = Exclude<DownlinkContentType, 'podcast-episode' | 'youtube-video'>;

/** The H1 each block sits under. Two `Videos`, because a playlist's block lists videos too. */
export const BASE_HEADINGS: Record<BaseContainerType, string> = {
	'podcast-network': 'Podcasts',
	'podcast-show': 'Episodes',
	'youtube-channel': 'Videos',
	'youtube-playlists': 'Playlists',
	'youtube-playlist': 'Videos',
	'youtube-shorts': 'Shorts',
};

export function isBaseContainerType(type: DownlinkContentType): type is BaseContainerType {
	return type in BASE_HEADINGS;
}

/**
 * Which generation of the YAML below a note's block was written from. Bumped whenever a literal
 * changes; that is what puts every note holding an older generation in front of Downlink Review (or,
 * for a feed set to Accept, in front of the next refresh). Nothing else reads it.
 *
 * 2: groups newest first, `imageFit: contain`, the episode cover falls back to the show's, and the
 *    channel filter spells `is-short` in the bracket form the grammar needs.
 * 3: the channel's videos group by folder, the way a show's episodes already do — a channel filed by
 *    year is otherwise one flat wall of cards in the very view the folder note exists to anchor.
 * 4: a playlist's videos are found by asking the videos. Membership moved onto the video note as a
 *    `playlists` key, so the playlist's filter reads the inbound direction — see playlist-videos.ts.
 */
export const BASE_SECTION_VERSION = 4;

/**
 * Added to the `cssclasses` of every note that carries a block, so styles.css can let those notes run
 * full width under "Readable line length" — a Base is a grid of cards, and 700px of it is three
 * columns where the pane could hold eight. Named for what the note holds, as `downlink-chapters` is;
 * what that means on screen is the stylesheet's business. Obsidian puts `cssclasses` on the reading
 * view's `.markdown-preview-view` and Live Preview's `.markdown-source-view`, the same two elements it
 * toggles `is-readable-line-width` on, which is what makes the override a matter of one rule.
 */
export const BASE_CSS_CLASS = 'downlink-base';

/** Claims Downlink's entry in the note's `cssclasses`. Add-only, like every other list this touches. */
export function ensureBaseCssClass(fm: Record<string, unknown>): void {
	ensureListEntry(fm, 'cssclasses', BASE_CSS_CLASS);
}

/**
 * The fence is a fixed three backticks, unlike `# XML`'s computed one: that block holds a stranger's
 * CDATA, this one holds Downlink's own text, and none of the six literals below contains a backtick.
 * Keep it that way — a backtick inside a `name:` would close the fence early and render the rest of
 * the note as code.
 */
const FENCE = '```';

/**
 * Height ÷ width, which is how the cards view reads `imageAspectRatio` (`coverHeight = cardWidth ×
 * ratio`). A video thumbnail and a playlist cover are 16:9; a short is a phone held upright.
 */
const WIDE = 0.5625;
const TALL = 1.7778;

/**
 * The fenced block alone, as a pure function of the content type.
 *
 * Filters and formulas are single-quoted YAML scalars: they carry double quotes, commas and `!=`, and
 * none carries a single quote. Property ids in `order`, `sort`, `image` and `groupBy` are bare — Bases
 * splits them on `.`, so the hyphens in `note.image-url` are safe there — and the same names inside a
 * filter or formula are bracketed, for the reason the module comment gives.
 *
 * `imageFit: contain` everywhere but Shorts: a 16:9 thumbnail on a card is otherwise cropped to the
 * card's shape, and a video's title card is what identifies it. Shorts are the exception because
 * YouTube's `hqdefault.jpg` for one is the vertical frame pillarboxed to 4:3 — on a 9:16 card `cover`
 * crops the black bars away and shows the video, where `contain` would shrink the whole padded frame
 * to a strip across the middle.
 */
export function baseBlock(type: BaseContainerType): string {
	switch (type) {
		case 'podcast-network':
			// The shows on this network: the show notes in the folder, told apart from the network's
			// own note (and any note the user keeps here) by the `feed-url` only a channel-level note has.
			return fenced(`filters:
  and:
    - 'file.inFolder(this.file.folder)'
    - 'file.hasProperty("feed-url")'
views:
  - type: cards
    name: Podcasts
    image: note.image-url
    imageFit: contain
    order:
      - note.title
      - note.episode-count
      - note.author
    sort:
      - property: note.title
        direction: ASC`);

		case 'podcast-show':
			// Grouped by the note's *actual* folder, not by `season-number`: the group follows the file,
			// so a Reorganize regroups with no body write, and one expression serves Season, Year and
			// Flat alike. Newest group first — `Season 4` over `Season 1`, `2026` over `2019` — which
			// puts the `""` group (an episode in the show's own folder, the same answer `''` is in the
			// subfolder pass) last. `podcast` is the link every episode carries to its show; it's what
			// keeps `index.md` and the user's own notes out.
			//
			// The cover falls back to the show's own art through that same link: `asFile()` resolves it
			// (the alias survives parsing) and `properties` is the show note's frontmatter. Every step is
			// null-safe, so an episode of a show with no art still gets a blank card rather than an error.
			// `isEmpty()` rather than `!`: `if()` refuses anything but a Boolean condition, and `!` on an
			// absent value yields null rather than true — which would make the whole `if()` null in exactly
			// the case the fallback exists for. `isEmpty()` is true of null and of the empty string.
			return fenced(`filters:
  and:
    - 'file.inFolder(this.file.folder)'
    - 'file.hasProperty("podcast")'
formulas:
  folder: 'if(file.folder == this.file.folder, "", file.folder.replace(this.file.folder + "/", ""))'
  cover: 'if(note["image-url"].isEmpty(), note.podcast.asFile().properties["image-url"], note["image-url"])'
views:
  - type: cards
    name: Episodes
    image: formula.cover
    imageFit: contain
    groupBy:
      property: formula.folder
      direction: DESC
    order:
      - note.title
      - note.published
      - note.duration
      - note.episode-number
      - note.season-number
    sort:
      - property: note.published
        direction: DESC`);

		case 'youtube-channel':
			// `is-short != true`, not `!is-short`: an absent value is "didn't find out" and stays in, the
			// same "include unknown" the shorts sweep files by. Bracketed, or the grammar reads it as a
			// subtraction. `video-url` is what keeps the playlist notes under `Playlists/` and the two
			// folder notes out of a recursive `inFolder`.
			//
			// Grouped by the note's actual folder, the same expression `podcast-show` uses and for the
			// same reasons: the group follows the file, so a Reorganize regroups with no body write, and
			// one expression serves Year and None alike — None yields a single `""` group, which is what
			// a channel filed flat should look like. That `""` sorts last under DESC, as an episode in
			// the show's own folder does. `Shorts/` never appears as a group even though `inFolder` is
			// recursive, because the filter above has already dropped everything in it.
			return fenced(`filters:
  and:
    - 'file.inFolder(this.file.folder)'
    - 'file.hasProperty("video-url")'
    - 'note["is-short"] != true'
formulas:
  folder: 'if(file.folder == this.file.folder, "", file.folder.replace(this.file.folder + "/", ""))'
views:
  - type: cards
    name: Videos
    image: note.thumbnail-url
    imageFit: contain
    imageAspectRatio: ${WIDE}
    groupBy:
      property: formula.folder
      direction: DESC
    order:
      - note.title
      - note.published
      - note.duration
    sort:
      - property: note.published
        direction: DESC`);

		case 'youtube-playlists':
			return fenced(`filters:
  and:
    - 'file.inFolder(this.file.folder)'
    - 'file.hasProperty("playlist-id")'
views:
  - type: cards
    name: Playlists
    image: note.image-url
    imageFit: contain
    imageAspectRatio: ${WIDE}
    order:
      - note.title
      - note.published
      - note.item-count
      - note.is-podcast
    sort:
      - property: note.published
        direction: DESC`);

		case 'youtube-playlist':
			// Membership is a `playlists` key on each video note, so this reads the inbound direction.
			// `hasLink` walks the subject's *own* links and compares resolved files rather than link text
			// (verified in obsidian.asar), so `file.hasLink(this.file)` is "this video names this playlist"
			// and survives an alias or a moved note. It sees frontmatter links: the iterator behind it walks
			// `frontmatterLinks` before the body's. The `video-url` clause still earns its place, for a new
			// reason — the other notes that link *to* a playlist are the Playlists hub, whose own `playlists`
			// list names every one of them, and a linked show note's `youtube-playlists` mirror.
			return fenced(`filters:
  and:
    - 'file.hasLink(this.file)'
    - 'file.hasProperty("video-url")'
views:
  - type: cards
    name: Videos
    image: note.thumbnail-url
    imageFit: contain
    imageAspectRatio: ${WIDE}
    order:
      - note.title
      - note.published
      - note.duration
    sort:
      - property: note.published
        direction: DESC`);

		case 'youtube-shorts':
			// Portrait, and a smaller card so a tall cover doesn't take the row — a short is a phone
			// held upright, the argument the folder's badge already makes. Cover fit, not contain: see
			// baseBlock's doc comment.
			return fenced(`filters:
  and:
    - 'file.inFolder(this.file.folder)'
    - 'file.hasProperty("video-url")'
views:
  - type: cards
    name: Shorts
    image: note.thumbnail-url
    imageAspectRatio: ${TALL}
    cardSize: 160
    order:
      - note.title
      - note.published
    sort:
      - property: note.published
        direction: DESC`);
	}
}

/** The full `# Heading` + block, the shape every other section a note is created with has. */
export function baseSection(type: BaseContainerType): string {
	return headedSection(BASE_HEADINGS[type], baseBlock(type));
}

/**
 * Marks an entry as carrying the current block, for a note *created* with the section in its body.
 *
 * Load-bearing rather than tidy: a note created a moment ago has no metadata-cache row yet, so
 * `hasHeading` would answer false and syncBaseSection would append a second copy. The caller persists,
 * as createItemNote does after seeding its hashes.
 */
export function seedBaseSection(entry: DownlinkManifestEntry, type: BaseContainerType): void {
	claim(entry, type);
}

/**
 * Claims whatever block a note picked back up without its record is holding — see recover-notes.ts.
 *
 * The current block word for word is Downlink's own text, and is recorded as that, so a later generation
 * can still be offered. Anything else — changed, an older generation, deleted — is claimed the way an H1
 * the user wrote is, and left alone. The caller persists.
 */
export function recoverBaseSection(entry: DownlinkManifestEntry, type: BaseContainerType, body: string): void {
	if (body.includes(baseBlock(type))) claim(entry, type);
	else claimVersion(entry);
}

/** Both records onto the block just written: which generation, and the text it was. */
function claim(entry: DownlinkManifestEntry, type: BaseContainerType): void {
	entry.baseSectionVersion = BASE_SECTION_VERSION;
	entry.baseSectionHash = hashText(baseBlock(type));
}

/**
 * The version alone, for a block Downlink is not writing: a section the user deleted or rewrote, or an
 * H1 they wrote themselves that Downlink claimed on sight. The hash is left as it was — undefined where
 * Downlink never wrote here, or the record of what it last wrote — so a later generation can tell the
 * same thing again without re-reading anything it already decided.
 */
function claimVersion(entry: DownlinkManifestEntry): void {
	entry.baseSectionVersion = BASE_SECTION_VERSION;
}

/**
 * Writes the block into a note that has never had one, applies a newer generation where a feed accepts
 * those without review, and leaves every other note alone.
 *
 * The branches, in the order every other `sync*` writer takes them:
 *
 * 1. Claimed and current — nothing to do. Every refresh after the first takes this branch: no reads,
 *    no writes.
 * 2. Claimed at an older generation — `acceptNewerBlock`, which returns at once unless this feed is
 *    set to Accept for Bases blocks. Under Review the older version *is* the record, and
 *    `pendingBaseUpdates` counts it.
 * 3. The note already carries the H1 (the user wrote one, or a claim never persisted) — claimed
 *    without a write, the first-sighting judgement syncXml makes.
 * 4. Deferred, not dropped, when the write would splice at a cached offset another write in this
 *    pass has invalidated. Only the *insert* path reads offsets — an append never does — so the gate
 *    applies only where `before` names a heading the note actually has. The flag stays undefined and
 *    the next refresh writes it.
 * 5. Written, ahead of `before` where the note has it (a show note's `# XML` stays the last H1) and
 *    at the end otherwise, then claimed and persisted. `save()` is `touch()`, so inside a suspended
 *    pass it folds into that pass's one write.
 *
 * Returns whether it wrote to the body, so the caller can gate whatever it runs next.
 */
export async function syncBaseSection(
	plugin: DownlinkPlugin,
	file: TFile,
	entry: DownlinkManifestEntry,
	type: BaseContainerType,
	options: { canWriteBody?: boolean; before?: string; feed?: DownlinkFeed } = {},
): Promise<boolean> {
	const { canWriteBody = true, before, feed } = options;

	if (entry.baseSectionVersion !== undefined) {
		if (entry.baseSectionVersion >= BASE_SECTION_VERSION) return false;
		return acceptNewerBlock(plugin, file, entry, type, feed, canWriteBody);
	}

	const heading = BASE_HEADINGS[type];
	if (hasHeading(plugin, file, heading)) {
		claimVersion(entry);
		await plugin.manifestStore.save();
		return false;
	}

	const inserts = before !== undefined && hasHeading(plugin, file, before);
	if (inserts && !canWriteBody) return false;

	const block = baseBlock(type);
	if (inserts) {
		await insertSectionBefore(plugin, file, heading, block, before);
	} else {
		await appendSection(plugin, file, heading, block);
	}

	claim(entry, type);
	await plugin.manifestStore.save();
	return true;
}

/**
 * The Accept half of a newer generation: exactly what the review would have offered, applied by the
 * refresh — the rule every other kind's Accept follows. A block the user has changed is settled here
 * as it would be in the review, never overwritten; that is the one way this kind's Accept is narrower
 * than the others', and it's because the "source" here is Downlink rather than a publisher, so there
 * is no drift to keep up with — only Downlink's own text to replace with Downlink's own text.
 *
 * Takes the `canWriteBody` gate for the reason syncXml does: replaceSection slices at offsets read from
 * the metadata cache, and a write earlier in this pass has invalidated them. Deferred, not dropped —
 * the version stays behind and the next refresh applies it.
 */
async function acceptNewerBlock(
	plugin: DownlinkPlugin,
	file: TFile,
	entry: DownlinkManifestEntry,
	type: BaseContainerType,
	feed: DownlinkFeed | undefined,
	canWriteBody: boolean,
): Promise<boolean> {
	if (!feed || reviewsUpdates(feed, 'base', plugin.settings)) return false;
	if (!canWriteBody) return false;

	const { verdict } = await judgeBlock(plugin, file, entry, type);
	if (verdict === 'stale') {
		await replaceSection(plugin, file, BASE_HEADINGS[type], baseBlock(type));
		claim(entry, type);
		await plugin.manifestStore.save();
		return true;
	}

	if (verdict === 'matched') claim(entry, type);
	else claimVersion(entry);
	await plugin.manifestStore.save();
	return false;
}

/**
 * What a note holding an older generation actually holds, judged against what Downlink wrote and what
 * it would write now. Shared by the review's collector and the Accept path so the two can't disagree.
 *
 * - `matched`: the note already holds the current block — a hand-paste, or an accept whose claim never
 *   persisted. Nothing to offer; claiming is provably true.
 * - `edited`: not Downlink's text. The section is gone, or it differs from the recorded hash, or there
 *   is no hash because Downlink never wrote here (an H1 claimed on sight). Settled without an offer.
 * - `stale`: exactly what Downlink last wrote, and Downlink would write it differently now. Offered.
 *
 * The one exception is a version-1 entry with no hash: those predate the hash, so "not Downlink's text"
 * can't be told from "Downlink's text, unrecorded", and they are offered rather than settled — a diff
 * with whatever the note holds on the left, once. Deletable once vaults have moved past version 1, the
 * shape legacyYouTubeDescription has.
 */
async function judgeBlock(
	plugin: DownlinkPlugin,
	file: TFile,
	entry: DownlinkManifestEntry,
	type: BaseContainerType,
): Promise<{ verdict: 'matched' | 'edited' | 'stale'; current: string | undefined }> {
	const current = await readSection(plugin, file, BASE_HEADINGS[type]);
	return { verdict: verdictOn(current, entry, type), current };
}

function verdictOn(
	current: string | undefined,
	entry: DownlinkManifestEntry,
	type: BaseContainerType,
): 'matched' | 'edited' | 'stale' {
	if (current === undefined) return 'edited';
	if (current === baseBlock(type)) return 'matched';
	if (entry.baseSectionHash !== undefined) return hashText(current) === entry.baseSectionHash ? 'stale' : 'edited';
	return entry.baseSectionVersion === 1 ? 'stale' : 'edited';
}

/**
 * Entries whose block was written from an older generation than this build writes — the ones a review
 * can offer the new one to. Nothing under Accept, for the reason the other counters return nothing
 * there: the refresh applies it, so there is no question left to ask.
 *
 * A network note belongs to no feed (its entry has no `feedUrl`), so it rides with the shows on it —
 * counted once, under the **first podcast on that network by title**, which is the order the review's
 * index and the dashboard already list feeds in. A network with no tracked show on it has nothing to
 * ride with and keeps its block until one arrives, which is also when it next matters.
 */
export function pendingBaseUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): DownlinkManifestEntry[] {
	if (!reviewsUpdates(feed, 'base', plugin.settings)) return [];

	const pending = plugin.manifestStore.getByFeedUrl(feed.feedUrl).filter(holdsOlderBlock);
	const network = networkNoteRidingWith(plugin, feed);
	if (network && holdsOlderBlock(network)) pending.push(network);
	return pending;
}

function holdsOlderBlock(entry: DownlinkManifestEntry): boolean {
	return (
		isBaseContainerType(entry.contentType) &&
		entry.baseSectionVersion !== undefined &&
		entry.baseSectionVersion < BASE_SECTION_VERSION
	);
}

/** The network note's entry, if this feed is the one it rides with — see pendingBaseUpdates. */
function networkNoteRidingWith(plugin: DownlinkPlugin, feed: DownlinkFeed): DownlinkManifestEntry | undefined {
	if (feed.type !== 'podcast') return undefined;
	// The parent of the show's folder, which is what feedNetworkPath in podcast-network.ts answers —
	// spelled here rather than imported because that module imports this one.
	const networkPath = feed.episodeFolderPath.slice(0, Math.max(0, feed.episodeFolderPath.lastIndexOf('/')));
	if (!networkPath) return undefined;

	const first = plugin.feedRegistry
		.unique()
		.filter((candidate) => candidate.type === 'podcast' && candidate.episodeFolderPath.startsWith(`${networkPath}/`))
		.sort((a, b) => a.title.localeCompare(b.title))[0];
	if (first?.feedUrl !== feed.feedUrl) return undefined;

	const entry = plugin.manifestStore.getByPath(`${networkPath}/${FOLDER_NOTE_BASENAME}.md`);
	return entry?.contentType === 'podcast-network' ? entry : undefined;
}

/**
 * Works out what every older block in a feed *would* become, without writing any of it — the shape of
 * every other collector, minus the fetch: the source here is this build's own literals.
 *
 * Three answers, judged by judgeBlock: already current (matched, claimed), no longer Downlink's text
 * (edited, claimed without an offer), or exactly what Downlink last wrote (offered as a diff). A
 * deleted section counts as edited — a section the user deletes stays deleted, here as everywhere.
 */
export async function collectBaseUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): Promise<UpdateCollection> {
	const collection = noUpdates('base', feed);

	for (const entry of pendingBaseUpdates(plugin, feed)) {
		const file = plugin.manifestStore.fileOf(entry);
		if (!file || !isBaseContainerType(entry.contentType)) continue;
		const type = entry.contentType;

		const { verdict, current } = await judgeBlock(plugin, file, entry, type);
		if (verdict === 'matched') {
			claim(entry, type);
			collection.settled.matched++;
			continue;
		}
		if (verdict === 'edited') {
			claimVersion(entry);
			collection.settled.edited++;
			continue;
		}

		collection.updates.push({
			entry,
			file,
			title: updateTitle(plugin, file),
			heading: BASE_HEADINGS[type],
			current,
			incoming: baseBlock(type),
			commit: () => claim(entry, type),
		});
	}

	return finishCollection(plugin, collection);
}

function fenced(yaml: string): string {
	return `${FENCE}base\n${yaml}\n${FENCE}`;
}
