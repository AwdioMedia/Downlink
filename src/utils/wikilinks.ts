// Building the wikilinks Downlink writes into frontmatter.
//
// Shared rather than local to one writer because both sides of a relationship need the same shape:
// an episode links up to its show, a network note links down to the shows on it, and a link that
// reads differently depending on which end wrote it is a bug waiting to be noticed.

import { TFile } from 'obsidian';
import DownlinkPlugin from '../main';

/** Shortest wikilink form that still resolves from `sourcePath`, or undefined if the target is gone. */
export function wikilinkTo(plugin: DownlinkPlugin, targetPath: string, sourcePath: string): string | undefined {
	const target = plugin.app.vault.getAbstractFileByPath(targetPath);
	if (!(target instanceof TFile)) return undefined;
	return `[[${plugin.app.metadataCache.fileToLinktext(target, sourcePath, true)}]]`;
}

/**
 * A wikilink that resolves by path but *reads* as `label`.
 *
 * Every folder note is a file called `index.md`, so the resolvable form of a link to one is
 * `Relay FM/Cortex/index` — which renders as "index" wherever Obsidian shows it, and a frontmatter
 * list of them is a column of identical words. The alias puts the real name back without giving up
 * the path that makes the link work.
 */
export function aliasedWikilink(plugin: DownlinkPlugin, target: TFile, sourcePath: string, label: string): string {
	const linktext = plugin.app.metadataCache.fileToLinktext(target, sourcePath, true);
	const alias = label.trim();
	// Aliased only when it would read differently — `[[Foo|Foo]]` is noise. Pipes and brackets can't
	// appear in an alias and would break the link, so a name carrying one falls back to the bare form.
	if (!alias || alias === linktext || /[[\]|#^]/.test(alias)) return `[[${linktext}]]`;
	return `[[${linktext}|${alias}]]`;
}
