// A note's frontmatter, read the way a pass that runs moments after notes were written has to.
//
// `metadataCache.getFileCache` is the cheap answer — Obsidian holds every indexed note's frontmatter
// in memory — and it is `null` for a note created in the same refresh, because the cache catches up
// asynchronously (the `is-short` lesson in youtube-shorts.ts). A pass that read only the cache would
// see the notes it most wants to look at as having no frontmatter at all. So a missing row falls back
// to the file, parsed with the same pair `processFrontMatter` uses; a row that exists but carries no
// frontmatter is a note that genuinely has none, and gets no fallback.
//
// Three answers, and callers keep them apart: a record (possibly empty) is what the note says;
// undefined is "couldn't read it" — a note that failed to open or to parse — and is the hold-still
// direction, never to be read as "no frontmatter".

import { getFrontMatterInfo, parseYaml, TFile } from 'obsidian';
import DownlinkPlugin from '../main';

export async function noteFrontmatter(
	plugin: DownlinkPlugin,
	file: TFile,
): Promise<Record<string, unknown> | undefined> {
	const cached = plugin.app.metadataCache.getFileCache(file);
	if (cached) return cached.frontmatter ?? {};

	let content: string;
	try {
		content = await plugin.app.vault.cachedRead(file);
	} catch {
		return undefined;
	}

	const info = getFrontMatterInfo(content);
	if (!info.exists) return {};
	try {
		const parsed: unknown = parseYaml(info.frontmatter);
		return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return undefined;
	}
}
