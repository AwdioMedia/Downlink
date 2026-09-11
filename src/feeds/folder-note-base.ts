// A folder note carries its own Base: a fenced `base` code block under its own H1, listing what the
// folder holds. `Podcasts` on a network note, `Episodes` on a show's, `Videos` on a channel's,
// `Playlists` on the playlists hub, `Shorts` on the shorts folder's — and `Videos` on an individual
// playlist note, which is not a folder note but stands for a set the same way.
//
// Never a `.base` file. The note is the record, and a block travels with the note through sync,
// rename and Publish; a sidecar file would be a second thing to keep pointed at the first. Written
// whether or not the Bases core plugin is enabled, and without touching `app.internalPlugins`: with
// the plugin off the fence is inert YAML, and turning it on lights up every folder note with no refresh
// in between. That is the Dependencies rule in its strongest form.
//
// Two facts about Bases decide the shape of every block here, both verified against the installed
// `obsidian.asar`:
//
// - `file.inFolder(path)` is `path.startsWith(folder + "/")` — recursive. That is what lets a show's
//   block reach `Season 2/` and `2024/`, and it's why every block also filters on a property only the
//   right kind of note carries (`feed-url`, `podcast`, `video-url`, `playlist-id`): a channel's folder
//   holds `Playlists/` and `Shorts/`, and the folder note itself is a note in the folder. Never filter
//   by path shape; the property is what says what a note is.
// - Inside an embedded block `this.file` is the note the block sits in, so one literal per content
//   type serves every feed in the vault with nothing substituted into it.
//
// **Backfilled once, then claimed.** `DownlinkManifestEntry.baseSectionVersion` is the same class of
// flag as `xmlHash`: undefined means the block was never written, so the next refresh writes it and
// claims; a note already carrying the H1 is claimed without a write; and a section the user deletes
// stays deleted. The number records which YAML the note holds and is never compared on this path —
// bumping BASE_SECTION_VERSION reaches new and un-backfilled notes only, because the body is the user's
// once written (CLAUDE.md's Note Content Safety). A newer block reaching an existing note would go
// through Downlink Review, never a refresh; the version is what would let a review find them.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkContentType, DownlinkManifestEntry } from '../types';
import { headedSection } from './description-sync';
import { appendSection, hasHeading, insertSectionBefore } from './note-sections';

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

/**
 * Which generation of the YAML wrote a note's block. Recorded on the manifest entry, never compared
 * against it in a refresh — see the module comment for why a bump reaches only notes with no block.
 */
export const BASE_SECTION_VERSION = 1;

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
 * splits them on `.`, so the hyphens in `note.image-url` are safe there.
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
			// Flat alike. `""` is the group for an episode in the show's own folder — the same answer `''`
			// is in the subfolder pass, and for the same reason: an episode with no season is the common
			// case, not the broken one. `podcast` is the link every episode carries to its show; it's what
			// keeps `index.md` and the user's own notes out.
			return fenced(`filters:
  and:
    - 'file.inFolder(this.file.folder)'
    - 'file.hasProperty("podcast")'
formulas:
  folder: 'if(file.folder == this.file.folder, "", file.folder.replace(this.file.folder + "/", ""))'
views:
  - type: cards
    name: Episodes
    image: note.image-url
    groupBy:
      property: formula.folder
      direction: ASC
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
			// same "include unknown" the shorts sweep files by. `video-url` is what keeps the playlist
			// notes under `Playlists/` and the two folder notes out of a recursive `inFolder`.
			return fenced(`filters:
  and:
    - 'file.inFolder(this.file.folder)'
    - 'file.hasProperty("video-url")'
    - 'note.is-short != true'
views:
  - type: cards
    name: Videos
    image: note.thumbnail-url
    imageAspectRatio: ${WIDE}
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
			// Membership is the note's own `videos` list, so the block reads the note it sits in. The
			// `video-url` clause is what excludes the `channel` and `podcast` links the note also carries.
			return fenced(`filters:
  and:
    - 'this.file.hasLink(file)'
    - 'file.hasProperty("video-url")'
views:
  - type: cards
    name: Videos
    image: note.thumbnail-url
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
			// held upright, the argument the folder's badge already makes.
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
 * Marks an entry as carrying its block, for a note *created* with the section in its body.
 *
 * Load-bearing rather than tidy: a note created a moment ago has no metadata-cache row yet, so
 * `hasHeading` would answer false and syncBaseSection would append a second copy. The caller persists,
 * as createItemNote does after seeding its hashes.
 */
export function seedBaseSection(entry: DownlinkManifestEntry): void {
	entry.baseSectionVersion = BASE_SECTION_VERSION;
}

/**
 * Writes the block into a note that has never had one, and leaves every other note alone.
 *
 * The four branches, in the order every other `sync*` writer takes them:
 *
 * 1. Claimed — nothing to do. Every refresh after the first takes this branch: no reads, no writes.
 * 2. The note already carries the H1 (the user wrote one, or a claim never persisted) — claimed
 *    without a write, the first-sighting judgement syncXml makes.
 * 3. Deferred, not dropped, when the write would splice at a cached offset another write in this
 *    pass has invalidated. Only the *insert* path reads offsets — an append never does — so the gate
 *    applies only where `before` names a heading the note actually has. The flag stays undefined and
 *    the next refresh writes it.
 * 4. Written, ahead of `before` where the note has it (a show note's `# XML` stays the last H1) and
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
	options: { canWriteBody?: boolean; before?: string } = {},
): Promise<boolean> {
	if (entry.baseSectionVersion !== undefined) return false;

	const heading = BASE_HEADINGS[type];
	if (hasHeading(plugin, file, heading)) {
		seedBaseSection(entry);
		await plugin.manifestStore.save();
		return false;
	}

	const { canWriteBody = true, before } = options;
	const inserts = before !== undefined && hasHeading(plugin, file, before);
	if (inserts && !canWriteBody) return false;

	const block = baseBlock(type);
	if (inserts) {
		await insertSectionBefore(plugin, file, heading, block, before);
	} else {
		await appendSection(plugin, file, heading, block);
	}

	seedBaseSection(entry);
	await plugin.manifestStore.save();
	return true;
}

function fenced(yaml: string): string {
	return `${FENCE}base\n${yaml}\n${FENCE}`;
}
