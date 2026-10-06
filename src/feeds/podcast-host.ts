// Who hosts a show, and who measures it — read off the newest episode's enclosure URL.
//
// Both answers come from the Open Podcast Analytics Working Group's lists (podcast-hosts and
// podcast-prefixes, bundled in podcast-hosts-data.ts), matched the way Podnews matches them: as
// substrings of the audio URL's host + path. Pure — no Obsidian import — so it can be bundled and
// checked from Node. See .claude/rules/hosting-provider.md for the reasoning behind each rule.

import { PodcastEpisode } from '../types';
import { httpUrl } from '../utils/urls';
import { PODCAST_HOSTS, PODCAST_PREFIXES } from './podcast-hosts-data';

/** `YYYY-MM-DDTHH:mm` — the shape parsePubDate produces; anything else is the feed's raw string. */
const PARSED_PUB_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/**
 * The host + path of an http(s) URL, lowercased, with the query, fragment, port and scheme dropped.
 *
 * The path is kept because a measured show's audio is reached through a chain of redirects —
 * `dts.podtrac.com/redirect.mp3/chrt.fm/track/XYZ/traffic.megaphone.fm/ep.mp3` — and the host
 * at the end of that chain, the one that actually stores the file, sits in the *path* of the URL
 * the feed publishes. The query goes because tracking parameters never name anyone.
 */
function hostAndPath(url: string): string | undefined {
	const safe = httpUrl(url);
	if (!safe) return undefined;
	try {
		const parsed = new URL(safe);
		return `${parsed.hostname}${parsed.pathname}`.toLowerCase();
	} catch {
		return undefined;
	}
}

/**
 * Index of the rightmost occurrence of `pattern` at a label boundary, or -1.
 *
 * The lists are matched as substrings, and a bare substring test lets `acast.com` claim
 * `cdn.enacast.com` — Enacast is a real entry. So an occurrence counts only when what precedes it
 * is the start of the string, a `.` (a subdomain boundary) or a `/` (the previous hop of a redirect
 * chain). A pattern that starts with `.` (`.podbean.com`) carries its own boundary and is taken
 * wherever it occurs. Rightmost rather than first because the origin host is the *last* hop.
 */
function lastBoundaryMatch(haystack: string, pattern: string): number {
	if (pattern.startsWith('.')) return haystack.lastIndexOf(pattern);
	let from = haystack.length;
	for (;;) {
		const at = haystack.lastIndexOf(pattern, from);
		if (at === -1) return -1;
		if (at === 0 || haystack[at - 1] === '.' || haystack[at - 1] === '/') return at;
		from = at - 1;
		if (from < 0) return -1;
	}
}

/**
 * The hosting provider's name for this enclosure, or undefined when no pattern matches.
 *
 * Among the entries whose pattern occurs in the URL, one whose `rssPattern` also occurs in the
 * feed URL wins — that is how `simplecastcdn.com` and `feeds.simplecast.com` together name
 * Simplecast where a CDN hostname alone wouldn't. Then the match furthest *right* in the URL wins:
 * a prefix company that also hosts (AdBarker, Blubrry's `media.blubrry.com`) sits in front of the
 * real host in a chain, and the file lives at the end of it. Then list order, which upstream treats
 * as meaningful. A feed URL is never matched on its own: a Feedburner feed is identified by its
 * audio or not at all, which is the reference implementation's behaviour too.
 */
export function identifyPodcastHost(enclosureUrl: string, feedUrl: string | undefined): string | undefined {
	const target = hostAndPath(enclosureUrl);
	if (!target) return undefined;
	const feedTarget = feedUrl ? hostAndPath(feedUrl) : undefined;

	let best: { rssHit: boolean; at: number; index: number; hostname: string } | undefined;
	PODCAST_HOSTS.forEach((entry, index) => {
		const at = lastBoundaryMatch(target, entry.pattern);
		if (at === -1) return;
		const rssHit = entry.rssPattern !== undefined && feedTarget !== undefined && lastBoundaryMatch(feedTarget, entry.rssPattern) !== -1;
		const candidate = { rssHit, at, index, hostname: entry.hostname };
		if (
			!best ||
			(candidate.rssHit && !best.rssHit) ||
			(candidate.rssHit === best.rssHit && candidate.at > best.at)
		) {
			best = candidate;
		}
	});
	return best?.hostname;
}

/**
 * Every analytics prefix company in this enclosure's redirect chain, named once each, outermost
 * first — the order a listener's request actually passes through them. One show is routinely
 * measured by two or three (Podtrac in front of Chartable in front of the host), and several
 * companies have more than one pattern (Podtrac has three, Chartable two), hence the dedupe.
 * Empty when none match, or when the URL doesn't parse.
 */
export function identifyAnalyticsPrefixes(enclosureUrl: string): string[] {
	const target = hostAndPath(enclosureUrl);
	if (!target) return [];
	const hits = new Map<string, number>();
	for (const entry of PODCAST_PREFIXES) {
		// Leftmost occurrence here: the question is where in the chain the company first appears.
		const at = firstBoundaryMatch(target, entry.pattern);
		if (at === -1) continue;
		const seen = hits.get(entry.name);
		if (seen === undefined || at < seen) hits.set(entry.name, at);
	}
	return [...hits.entries()].sort((a, b) => a[1] - b[1]).map(([name]) => name);
}

function firstBoundaryMatch(haystack: string, pattern: string): number {
	if (pattern.startsWith('.')) return haystack.indexOf(pattern);
	let from = 0;
	for (;;) {
		const at = haystack.indexOf(pattern, from);
		if (at === -1) return -1;
		if (at === 0 || haystack[at - 1] === '.' || haystack[at - 1] === '/') return at;
		from = at + 1;
	}
}

/**
 * The enclosure URL of the newest episode that has one — the evidence both answers above are read
 * from, because the newest episode is what reflects a show that has moved hosts or changed who it
 * measures with. Newest by parsed `pubDate`; an episode whose date didn't parse can't be placed and
 * is passed over, and a feed where none parsed falls back to document order, which is newest-first
 * by convention. Undefined when no episode carries an enclosure at all, which callers must read as
 * "nothing to judge" rather than "no host".
 */
export function newestEnclosureUrl(episodes: readonly PodcastEpisode[]): string | undefined {
	let newest: PodcastEpisode | undefined;
	let first: PodcastEpisode | undefined;
	for (const episode of episodes) {
		if (!episode.enclosureUrl) continue;
		first ??= episode;
		if (!episode.pubDate || !PARSED_PUB_DATE.test(episode.pubDate)) continue;
		if (!newest?.pubDate || episode.pubDate > newest.pubDate) newest = episode;
	}
	return (newest ?? first)?.enclosureUrl;
}
