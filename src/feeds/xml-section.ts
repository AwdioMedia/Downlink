// Keeps a copy of the publisher's own XML in the note, and tracks the publisher editing it.
//
// Everything else Downlink writes is its *reading* of a feed — frontmatter it chose to lift, prose it
// moved into the body. This section is the source itself, which is what makes a vault an archive
// rather than a summary of one: a show that moves host, a feed that goes offline, a tag Downlink
// doesn't parse yet, all survive in the note. See CLAUDE.md's Customers & Use Cases.
//
// The arrangement around it is the one descriptions and chapters already use, for the same reason:
// the note body is the user's (CLAUDE.md's Note Content Safety), so a refresh *detects* that the
// source has moved on and records it, the dashboard turns that into an "Update XML" button, and the
// rewrite happens on that click. See description-sync.ts — the two hashes here mean exactly what the
// two there do.
//
// Unlike chapters there's no second file and no poll: the XML arrives with every refresh already.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkFeed, DownlinkManifestEntry } from '../types';
import { hashText } from '../utils/hash';
import { readSection } from './note-sections';
import { fetchFeedXml } from './fetch-feed';
import { finishCollection, noUpdates, updateTitle, type UpdateCollection } from './pending-updates';
import { parsePodcastFeed } from './podcast-rss-parser';

/**
 * The H1 the block sits under, and deliberately the *last* one in the note.
 *
 * It's the one section nobody opens a note to read — the show notes, the chapters and the user's own
 * writing all come first, and this sits under them where scrolling past it is the default. That
 * position is also what keeps it out of the way of replaceSection, which slices a section from its
 * own heading to the next H1.
 */
export const XML_HEADING = 'XML';

/**
 * A fence long enough to survive whatever the XML contains.
 *
 * A `<description>` arrives as CDATA holding whatever a publisher pasted into their CMS, and release
 * notes with a code sample in them are not rare. Three backticks inside the block would close it
 * early and render the rest of the note as code. Same class of bug as the `|` escaping in a chapters
 * table and the leading `#` in a YouTube description.
 */
function fenceFor(xml: string): string {
	const longest = (xml.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
	return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * The fenced block alone — what replaceSection rewrites, and what the hashes are taken over.
 *
 * A bare fence rather than a foldable callout or a `<details>` wrapper. A callout would prefix every
 * line of every episode's XML with `> `, which is thousands of characters a note doesn't need and
 * which stops the file holding the publisher's bytes as they were sent — the whole point of keeping
 * them. Obsidian's heading-fold arrow collapses the section for anyone who wants it collapsed.
 */
export function xmlBlock(xml: string | undefined): string {
	if (!xml) return '';
	const fence = fenceFor(xml);
	return `${fence}xml\n${xml}\n${fence}`;
}

/** `# XML` + that block, for the joinSections call a new note's body is built from. */
export function xmlSection(xml: string | undefined): string {
	const block = xmlBlock(xml);
	return block ? `# ${XML_HEADING}\n\n${block}\n` : '';
}

/**
 * Hashed over the *rendered block*, not the raw string — the same call hashChapters makes.
 *
 * It means the hash moves exactly when the note's text would, so nothing reports a pending update
 * that would rewrite the section into the identical bytes. It also makes an absent `sourceXml` hash
 * equal to another absent one, which is what stops a feed that yields no block reporting an update
 * forever against a section that was never written.
 */
export function hashXml(xml: string | undefined): string {
	return hashText(xmlBlock(xml));
}

/**
 * Whether this feed embeds the publisher's markup — its own setting, or the vault's default.
 *
 * Takes the default *value* rather than the plugin, matching getEffectiveRefreshIntervalMinutes, the
 * other per-feed override. Unset on the feed means inherit, so a feed the user never touched keeps
 * following the global toggle when they change it.
 *
 * `??`, never `||` or a truthiness test: a stored `false` is falsy, and reading it as "unset" would
 * make the off state unreachable for a single feed.
 */
export function embedsSourceXml(feed: DownlinkFeed, defaultEmbedSourceXml: boolean): boolean {
	return feed.embedSourceXml ?? defaultEmbedSourceXml;
}

/** Seeds both hashes for a note created with its XML already in the body, so it starts out matching
 *  its source and only reports drift once the publisher actually edits the feed. */
export function seedXmlHashes(entry: DownlinkManifestEntry, xml: string | undefined): void {
	entry.xmlHash = hashXml(xml);
	entry.sourceXmlHash = entry.xmlHash;
}

/**
 * One note's XML, re-measured against what its body holds. Called for every podcast note a refresh
 * walks — the show's own and every episode still inside the feed's window.
 *
 * syncChapters with the fetch taken out, and in the same order:
 *
 * 1. **What the source published is recorded first**, whether or not anything is done about it.
 * 2. **A note that has never had an XML section gets one appended.** That covers everything ingested
 *    before this existed, and it's safe for the reason replaceSection gives when it appends:
 *    nothing already in the note is touched. It lands at the end, which is where this section goes.
 * 3. **A note that already has one is only measured**, never rewritten. The divergence between the
 *    two hashes is what the dashboard counts, and what its button acts on.
 *
 * The entry is mutated in place and the caller persists, matching every other drift write in a
 * refresh.
 */
export async function syncXml(
	plugin: DownlinkPlugin,
	feed: DownlinkFeed,
	file: TFile,
	entry: DownlinkManifestEntry,
	xml: string | undefined,
): Promise<void> {
	if (!embedsSourceXml(feed, plugin.settings.embedSourceXml)) return;

	const incoming = hashXml(xml);
	// Always, and before the branch below: this is what the source published.
	entry.sourceXmlHash = incoming;

	// Already tracked. From here the divergence *is* the record — see pendingXmlUpdates.
	if (entry.xmlHash !== undefined) return;

	// Nothing to write, or a section the note already carries. The second case is the same judgement
	// trackDescriptionDrift makes on first sighting: nothing can be inferred about edits from before
	// now, so the note is assumed to match and only later changes are reported. Claiming the hash
	// either way is what stops this being reconsidered on every refresh forever.
	if (!xml || hasXmlHeading(plugin, file)) {
		entry.xmlHash = incoming;
		return;
	}

	await appendXmlSection(plugin, file, xml);
	entry.xmlHash = incoming;
}

/**
 * Entries whose feed has moved on from the XML their note holds.
 *
 * Podcasts only. A YouTube note is built from the Data API rather than from feed XML, and the Atom
 * entry behind it carries almost nothing the note doesn't already have in frontmatter — see
 * ROADMAP.md.
 *
 * Returns nothing at all when embedding is off for this feed — whether that's the feed's own
 * override or the vault-wide default it inherits. A note keeps a section it was already given (body
 * content is never taken back), it just stops being counted and stops offering to change.
 */
export function pendingXmlUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): DownlinkManifestEntry[] {
	if (feed.type !== 'podcast' || !embedsSourceXml(feed, plugin.settings.embedSourceXml)) return [];

	return plugin.manifestStore
		.getByFeedUrl(feed.feedUrl)
		.filter(
			(entry) =>
				(entry.contentType === 'podcast-episode' || entry.contentType === 'podcast-show') &&
				entry.sourceXmlHash !== undefined &&
				entry.xmlHash !== entry.sourceXmlHash,
		);
}

/**
 * Works out what the `# XML` block of every drifted note in a feed *would* become, without writing any
 * of it. The review modal turns this into a diff; applyUpdates writes whichever rows the user accepted.
 *
 * The feed is re-fetched rather than the markup being cached in data.json, for the reason
 * descriptions and chapters are: that file is read on every startup, and a feed's worth of XML has no
 * business in it. The consequence is the same too — only items still inside the feed's window can be
 * updated, which is the same window the drift was detected in.
 *
 * A source that no longer yields a block doesn't get to blank the section: the note is the only copy
 * of that markup still in existence. Those entries are marked settled instead, so they stop being
 * counted without anything being lost.
 *
 * This is the kind where the review matters most. Every other update replaces Downlink's reading of a
 * feed; this one replaces the archived copy of the feed itself, so applying it is the only action that
 * discards a record of what a publisher used to say. Nothing here writes — see pending-updates.ts.
 */
export async function collectXmlUpdates(plugin: DownlinkPlugin, feed: DownlinkFeed): Promise<UpdateCollection> {
	const pending = pendingXmlUpdates(plugin, feed);
	if (pending.length === 0) return noUpdates('xml', feed);

	let showXml: string | undefined;
	let xmlByGuid: Map<string, string | undefined>;
	try {
		const parsed = parsePodcastFeed(await fetchFeedXml(feed.feedUrl));
		showXml = parsed.podcast.sourceXml;
		xmlByGuid = new Map(parsed.episodes.map((episode) => [episode.guid, episode.sourceXml]));
	} catch (error) {
		return noUpdates('xml', feed, error instanceof Error ? error.message : String(error));
	}

	const collection = noUpdates('xml', feed);

	for (const entry of pending) {
		const file = plugin.app.vault.getAbstractFileByPath(entry.path);
		if (!(file instanceof TFile)) continue;

		const xml = entry.contentType === 'podcast-show' ? showXml : xmlByGuid.get(entry.sourceId);
		const block = xmlBlock(xml);
		if (!block) {
			// Nothing left at the source — this item has aged out of the feed's window, or the feed
			// stopped yielding it. Settled, not applied; see the note above.
			entry.xmlHash = entry.sourceXmlHash;
			collection.settled.gone++;
			continue;
		}

		const current = await readSection(plugin, file, XML_HEADING);
		if (current?.trim() === block.trim()) {
			// The note already holds what the source publishes, so there is no diff to show and nothing
			// to ask about. Claiming the hash is provably true rather than a shortcut: xmlHash means
			// "what this note's body holds", and the body demonstrably holds this.
			claim(entry, xml);
			collection.settled.matched++;
			continue;
		}

		collection.updates.push({
			entry,
			file,
			title: updateTitle(plugin, file),
			heading: XML_HEADING,
			current,
			incoming: block,
			commit: () => claim(entry, xml),
		});
	}

	return finishCollection(plugin, collection);
}

/** Both hashes onto the markup just fetched — what the note holds, and what the source published. */
function claim(entry: DownlinkManifestEntry, xml: string | undefined): void {
	entry.xmlHash = hashXml(xml);
	entry.sourceXmlHash = entry.xmlHash;
}

/** Appends an XML section to a note that has none. Never used on a note that already carries one —
 *  that's what the heading check is for. */
async function appendXmlSection(plugin: DownlinkPlugin, file: TFile, xml: string): Promise<void> {
	const section = xmlSection(xml);
	if (!section) return;

	await plugin.app.vault.process(file, (content) => {
		const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
		return `${content}${separator}\n${section}`;
	});
}

/** Whether a note already has an `# XML` H1. Read off the metadata cache rather than scanned for,
 *  because the cache's parse already knows a `#` inside frontmatter or a code block isn't a heading —
 *  which matters more here than anywhere else, since this section *is* a code block. */
function hasXmlHeading(plugin: DownlinkPlugin, file: TFile): boolean {
	const headings = plugin.app.metadataCache.getFileCache(file)?.headings ?? [];
	return headings.some(
		(heading) => heading.level === 1 && heading.heading.trim().toLowerCase() === XML_HEADING.toLowerCase(),
	);
}
