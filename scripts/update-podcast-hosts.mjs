// Regenerates src/feeds/podcast-hosts-data.ts from the Open Podcast Analytics Working Group's two
// lists — podcast hosting providers, and the analytics "prefix" companies that sit in front of a
// show's audio URLs. Run it before a release with `npm run update-podcast-hosts`; the output is
// committed, and the plugin never fetches either list at runtime.
//
// Only the fields the matcher reads are kept (a pattern, the optional feed-URL disambiguator, and
// the company's name). Everything else upstream — IAB flags, abilities, privacy-policy URLs, notes —
// is deliberately not carried: nothing in Downlink reads it, and "it's free" is not a reason to
// ship a field. See .claude/rules/hosting-provider.md.
//
// Offline run against local copies: node scripts/update-podcast-hosts.mjs --from-hosts h.json --from-prefixes p.json

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HOSTS_URL = 'https://raw.githubusercontent.com/opawg/podcast-hosts/master/src/hosts.json';
const PREFIXES_URL = 'https://raw.githubusercontent.com/opawg/podcast-prefixes/master/src/prefixes.json';
const HOSTS_COMMITS = 'https://api.github.com/repos/opawg/podcast-hosts/commits?path=src/hosts.json&per_page=1';
const PREFIXES_COMMITS = 'https://api.github.com/repos/opawg/podcast-prefixes/commits?path=src/prefixes.json&per_page=1';

/** Floors below which a response is read as truncated or wrong rather than as the list shrinking. */
const MIN_HOSTS = 150;
const MIN_PREFIXES = 20;

/**
 * Upstream entries that are not a pattern at all. `z.z` is the hosts list's "Global" row — a
 * placeholder for a network whose shows are identified only by feed URL, which this matcher never
 * does alone; left in, it would match any path containing `/z.zip`.
 */
const EXCLUDED_PATTERNS = new Set(['z.z']);

/**
 * Patterns the upstream lists are missing for a company they already name, each with the evidence.
 * Appended after the upstream rows so list order is untouched; worth sending upstream too.
 *
 * - Omny Studio publishes Podtrac's prefix with no subdomain (`https://podtrac.com/pts/redirect.mp3/…`,
 *   seen on every Omny-hosted show in the dev vault); upstream lists only `dts.`, `play.` and `www.`.
 */
const SUPPLEMENTAL_PREFIXES = [{ pattern: 'podtrac.com', name: 'Podtrac' }];

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/feeds/podcast-hosts-data.ts');

function arg(name) {
	const i = process.argv.indexOf(name);
	return i === -1 ? undefined : process.argv[i + 1];
}

async function loadJson(url, fromFile) {
	if (fromFile) return JSON.parse(await readFile(fromFile, 'utf8'));
	const res = await fetch(url);
	if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
	return res.json();
}

/** The latest commit touching the file, or undefined — the header is better with it and fine without. */
async function latestSha(url) {
	try {
		const res = await fetch(url, { headers: { Accept: 'application/vnd.github+json' } });
		if (!res.ok) return undefined;
		const [commit] = await res.json();
		return typeof commit?.sha === 'string' ? commit.sha.slice(0, 12) : undefined;
	} catch {
		return undefined;
	}
}

function text(value) {
	return typeof value === 'string' ? value.trim() : '';
}

function normalizeHosts(raw) {
	if (!Array.isArray(raw)) throw new Error('hosts.json: expected a top-level array');
	const out = [];
	const seen = new Set();
	let excluded = 0;
	let deduped = 0;
	for (const entry of raw) {
		const pattern = text(entry.pattern).toLowerCase();
		const hostname = text(entry.hostname);
		if (!pattern || !hostname) throw new Error(`hosts.json: entry missing pattern/hostname: ${JSON.stringify(entry)}`);
		if (EXCLUDED_PATTERNS.has(pattern)) {
			excluded++;
			continue;
		}
		const rssPattern = text(entry['rss-pattern']).toLowerCase() || undefined;
		const key = `${pattern}\u0000${rssPattern ?? ''}\u0000${hostname}`;
		if (seen.has(key)) {
			deduped++;
			continue;
		}
		seen.add(key);
		out.push({ pattern, rssPattern, hostname });
	}
	if (out.length < MIN_HOSTS) throw new Error(`hosts.json: only ${out.length} entries — refusing to write a truncated list`);
	return { out, excluded, deduped };
}

function normalizePrefixes(raw) {
	if (!Array.isArray(raw)) throw new Error('prefixes.json: expected a top-level array');
	const out = [];
	const seen = new Set();
	let excluded = 0;
	let deduped = 0;
	for (const entry of raw) {
		const pattern = text(entry.prefixpattern).toLowerCase();
		const name = text(entry.prefixname);
		if (!pattern || !name) throw new Error(`prefixes.json: entry missing prefixpattern/prefixname: ${JSON.stringify(entry)}`);
		if (EXCLUDED_PATTERNS.has(pattern)) {
			excluded++;
			continue;
		}
		const key = `${pattern}\u0000${name}`;
		if (seen.has(key)) {
			deduped++;
			continue;
		}
		seen.add(key);
		out.push({ pattern, name });
	}
	if (out.length < MIN_PREFIXES) throw new Error(`prefixes.json: only ${out.length} entries — refusing to write a truncated list`);
	for (const extra of SUPPLEMENTAL_PREFIXES) {
		if (!seen.has(`${extra.pattern}\u0000${extra.name}`)) out.push(extra);
	}
	return { out, excluded, deduped };
}

/** A pattern contained in another is where a substring match goes wrong; say so when the list is refreshed. */
function warnNested(label, entries) {
	for (const a of entries) {
		for (const b of entries) {
			if (a.pattern !== b.pattern && b.pattern.includes(a.pattern)) {
				console.warn(`${label}: "${a.pattern}" is contained in "${b.pattern}" — the label-boundary rule has to keep them apart`);
			}
		}
	}
}

function quote(value) {
	return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function render({ hosts, prefixes, hostsSha, prefixesSha, date }) {
	const lines = [];
	lines.push('// GENERATED by scripts/update-podcast-hosts.mjs — do not edit by hand; run `npm run update-podcast-hosts`.');
	lines.push(`// Fetched ${date}.`);
	lines.push(`// Hosts:    https://github.com/opawg/podcast-hosts (src/hosts.json${hostsSha ? `, commit ${hostsSha}` : ''})`);
	lines.push(`// Prefixes: https://github.com/opawg/podcast-prefixes (src/prefixes.json${prefixesSha ? `, commit ${prefixesSha}` : ''})`);
	lines.push('// Data © Open Podcast Analytics Working Group, MIT License — see THIRD_PARTY_LICENSES.md.');
	lines.push('// Only the fields the matcher reads are kept; IAB flags, abilities, URLs and notes are not ingested.');
	lines.push('// The last prefix rows may be SUPPLEMENTAL_PREFIXES from the script — see its comment for the evidence.');
	lines.push('');
	lines.push('/** A hosting provider, identified by a substring of the enclosure URL. */');
	lines.push('export interface PodcastHostPattern {');
	lines.push('\t/** Lowercase substring of the enclosure URL\'s host + path. A leading "." carries its own label boundary. */');
	lines.push('\tpattern: string;');
	lines.push('\t/** Optional disambiguator matched against the feed URL\'s host + path. Never matched on its own. */');
	lines.push('\trssPattern?: string;');
	lines.push('\t/** The provider\'s name as it appears on a note. */');
	lines.push('\thostname: string;');
	lines.push('}');
	lines.push('');
	lines.push('/** An analytics prefix company, identified by a substring of the enclosure URL. */');
	lines.push('export interface PodcastPrefixPattern {');
	lines.push('\t/** Lowercase substring of the enclosure URL\'s host + path. */');
	lines.push('\tpattern: string;');
	lines.push('\t/** The company\'s name as it appears on a note. */');
	lines.push('\tname: string;');
	lines.push('}');
	lines.push('');
	lines.push('export const PODCAST_HOSTS: readonly PodcastHostPattern[] = [');
	for (const h of hosts) {
		const rss = h.rssPattern ? `, rssPattern: ${quote(h.rssPattern)}` : '';
		lines.push(`\t{ pattern: ${quote(h.pattern)}${rss}, hostname: ${quote(h.hostname)} },`);
	}
	lines.push('];');
	lines.push('');
	lines.push('export const PODCAST_PREFIXES: readonly PodcastPrefixPattern[] = [');
	for (const p of prefixes) {
		lines.push(`\t{ pattern: ${quote(p.pattern)}, name: ${quote(p.name)} },`);
	}
	lines.push('];');
	lines.push('');
	return lines.join('\n');
}

const fromHosts = arg('--from-hosts');
const fromPrefixes = arg('--from-prefixes');

const [hostsRaw, prefixesRaw] = await Promise.all([loadJson(HOSTS_URL, fromHosts), loadJson(PREFIXES_URL, fromPrefixes)]);
const [hostsSha, prefixesSha] = await Promise.all([
	fromHosts ? undefined : latestSha(HOSTS_COMMITS),
	fromPrefixes ? undefined : latestSha(PREFIXES_COMMITS),
]);

const hosts = normalizeHosts(hostsRaw);
const prefixes = normalizePrefixes(prefixesRaw);
warnNested('hosts', hosts.out);
warnNested('prefixes', prefixes.out);

const date = new Date().toISOString().slice(0, 10);
await writeFile(OUT, render({ hosts: hosts.out, prefixes: prefixes.out, hostsSha, prefixesSha, date }));

console.log(`hosts: ${hosts.out.length} entries written, ${hosts.excluded} excluded, ${hosts.deduped} deduped`);
console.log(`prefixes: ${prefixes.out.length} entries written, ${prefixes.excluded} excluded, ${prefixes.deduped} deduped`);
console.log(`wrote ${path.relative(process.cwd(), OUT)}`);
