// Building the wikilinks Downlink writes into frontmatter.
//
// Shared rather than local to one writer because both sides of a relationship need the same shape:
// an episode links up to its show, a network note links down to the shows on it, and a link that
// reads differently depending on which end wrote it is a bug waiting to be noticed.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';

/** A wikilink to the note at `targetPath` that reads as its name, or undefined if there's no note there. */
export function wikilinkTo(plugin: DownlinkPlugin, targetPath: string, sourcePath: string): string | undefined {
	const target = plugin.app.vault.getAbstractFileByPath(targetPath);
	if (!(target instanceof TFile)) return undefined;
	return aliasedWikilink(plugin, target, sourcePath, target.basename);
}

/**
 * A wikilink that resolves by path but *reads* as `label`.
 *
 * Every folder note is a file called `index.md`, so the resolvable form of a link to one is
 * `Network/Show/index` — which renders as "index" wherever Obsidian shows it, and a frontmatter
 * list of them is a column of identical words. The alias puts the real name back without giving up
 * the path that makes the link work.
 *
 * And it always has the path. `fileToLinktext` leaves it out while no other file in the vault has the
 * name, which for a vault's first show or channel is true only until the next `index.md` arrives:
 * another feed's, the channel's own Shorts folder's, one the user made. From then on `[[index|Show]]`
 * opens whichever of them Obsidian prefers. An episode or a playlist is no different, only rarer: two
 * shows each have a "Trailer". Obsidian drops the path again when it updates a link to a note that has
 * moved, which is what src/feeds/link-folders.ts puts right.
 */
export function aliasedWikilink(plugin: DownlinkPlugin, target: TFile, sourcePath: string, label: string): string {
	const shortest = plugin.app.metadataCache.fileToLinktext(target, sourcePath, true);
	const linktext = shortest.includes('/') ? shortest : target.path.replace(/\.md$/, '');
	const alias = label.trim();
	// Aliased only when it would read differently — `[[Foo|Foo]]` is noise. Pipes and brackets can't
	// appear in an alias and would break the link, so a name carrying one falls back to the bare form.
	if (!alias || alias === linktext || /[[\]|#^]/.test(alias)) return `[[${linktext}]]`;
	return `[[${linktext}|${alias}]]`;
}

/**
 * The file a [[…|alias]] wikilink in frontmatter points at, if it resolves.
 *
 * The alias is display only; the path before the pipe is what resolves, through the same lookup a
 * rendered link uses. Beside wikilinkTo because a value one function wrote is what the other reads
 * back — the round trip the playlist and episode links both depend on.
 */
export function resolveLink(plugin: DownlinkPlugin, wikilink: string, sourcePath: string): TFile | undefined {
	const linktext = linktextOf(wikilink);
	if (!linktext) return undefined;
	return plugin.app.metadataCache.getFirstLinkpathDest(linktext, sourcePath) ?? undefined;
}

/**
 * resolveLink for a link that is being taken as proof: undefined where it gives only a name, and more
 * than one file has it.
 *
 * Downlink doesn't write such a link (see aliasedWikilink), but a vault can still hold `[[index|Show]]`:
 * from a version that did, or since Obsidian updated it for a note that moved. Once a second folder has an
 * `index.md`, that leads to whichever one Obsidian prefers. A link Obsidian would still write the same
 * way leads where it was meant to.
 */
export function resolveUnambiguousLink(
	plugin: DownlinkPlugin,
	wikilink: string,
	sourcePath: string,
): TFile | undefined {
	const target = resolveLink(plugin, wikilink, sourcePath);
	const linktext = linktextOf(wikilink);
	if (!target || !linktext) return undefined;
	if (linktext.includes('/')) return target;
	return plugin.app.metadataCache.fileToLinktext(target, sourcePath, true) === linktext ? target : undefined;
}

/** What a [[…|alias]] wikilink links to, as written: the part before the pipe. */
function linktextOf(wikilink: string): string | undefined {
	return /^\[\[([^\]]+)\]\]$/.exec(wikilink.trim())?.[1]?.split('|')[0] || undefined;
}
