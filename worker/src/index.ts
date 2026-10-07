// Downlink's Podcast Index proxy.
//
// Why this exists at all: the Podcast Index API is authenticated, and its terms are explicit that
// "developer credentials (such as passwords, keys, and client IDs) ... may not be embedded in open
// source projects." Downlink is GPL-3.0, so shipping a key was never available — and asking every
// user to register for their own is the friction that keeps a feature from being used. One key,
// held here, is the remaining option.
//
// What this deliberately is NOT: a transparent pass-through. The Podcast Index terms also say "you
// will not create an API Client that functions substantially the same as the APIs and offer it for
// use by third parties," and a bare proxy is arguably exactly that. So this exposes ONE operation —
// a search term in, Downlink's own row shape out — carrying only the fields the picker draws. That
// is both the terms answer and the anti-scraping one: the endpoint is useless to anyone who wants
// the real API, because it isn't the real API.
//
// Privacy posture, which is a design constraint rather than a nice-to-have. This Worker necessarily
// *reads* the search term — that is its whole function, and no amount of encryption changes it, so
// the claim Downlink makes is non-retention and never "we can't see it". Concretely:
//
//   - The term arrives in a POST body, never a query string. Cloudflare's own HTTP request logs
//     record the URL including its query string and do not record bodies, so a GET would leak every
//     term into the operator's platform logs without a line of logging code being written.
//   - Nothing here logs the term. No console.log of it, no Analytics Engine, no KV, no D1.
//   - CF-Connecting-IP is never read. No cookies, no install id, nothing that would make two
//     searches attributable to one person.
//
// Deploying, and the two secrets it needs: see worker/README.md.

/** Bindings this Worker expects. The rate limiter is optional — see wrangler.toml. */
interface Env {
	PI_KEY: string;
	PI_SECRET: string;
	/** Cloudflare's rate-limiting binding, when configured. Soft-checked so a deploy without it
	 *  still works: the free plan's own 100k/day request cap is the backstop either way. */
	RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

const PI_SEARCH = 'https://api.podcastindex.org/api/1.0/search/byterm';

/**
 * The Podcast Index asks for a User-Agent identifying the calling application. A Worker's outbound
 * fetch can set one freely, which is the other thing this proxy quietly fixes: Obsidian's requestUrl
 * goes through Electron's net stack, which sets its own and may not honour an override.
 *
 * It names the *software*, not this Worker's hostname — the `+URL` convention points at a page a
 * human can read to find out what the client is, so it's the product's home rather than an address
 * or a repo path that could move. The version is the Worker's own. The plugin's request to this
 * proxy carries its own `Downlink/<version>` User-Agent, as every request it makes does (see
 * src/feeds/user-agent.ts); nothing of that header, nor anything else about the caller, is forwarded
 * to the Podcast Index — upstream sees this constant and the term, and nothing else.
 *
 * Unrelated to listenership. Podcast analytics count requests for the media file, which the plugin's
 * `<audio>`/`<video>` element makes directly and which already identify as Obsidian via Electron's
 * own UA — see ROADMAP.md.
 */
const USER_AGENT = 'Downlink/1.0 (+https://downlink.io)';

/** Results asked for per query. Matches the Apple source's RESULT_LIMIT: a show someone is looking
 *  for by name is in the first handful or isn't in the results at all. */
const RESULT_LIMIT = 25;

/** One row, in Downlink's shape rather than the Podcast Index's. This is the wire contract the
 *  plugin's PodcastIndexResult mirrors; changing one means changing both. */
interface Row {
	feedUrl: string;
	title: string;
	author: string;
	artworkUrl?: string;
	/** The publisher's own description, still as published and in full — see searchUrl on `fulltext`,
	 *  without which this arrives truncated to 100 words. Flattened plugin-side by
	 *  flattenHtmlToText, which needs a DOMParser this runtime doesn't have. */
	description?: string;
	categories?: string[];
	episodeCount?: number;
	explicit?: boolean;
	dead?: boolean;
	locked?: boolean;
	newestItemAt?: string;
	language?: string;
	podcastIndexId?: number;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });
		// A GET says what this is rather than only what it isn't. Anyone who spots the domain in the
		// plugin's source and opens it in a browser — a curious user, a security researcher, a plugin
		// reviewer — lands here, and pointing them at the source is the whole basis on which the
		// privacy claim is checkable. Still a 405: the method genuinely isn't allowed.
		if (request.method !== 'POST') {
			return problem(
				405,
				"Downlink's Podcast Index API search proxy. " +
					'Source: github.com/AwdioMedia/Downlink/tree/main/worker. Stores nothing.',
			);
		}

		let term: string;
		try {
			const body = (await request.json()) as { term?: unknown };
			term = typeof body.term === 'string' ? body.term.trim() : '';
		} catch {
			return problem(400, 'Expected a JSON body.');
		}
		if (!term) return problem(400, 'Expected a non-empty search term.');

		// Rate limited on the term rather than on the caller, which is the point: keying on an IP
		// would mean reading one. It blunts a scraper walking the catalogue far more than it
		// inconveniences anyone searching for a show. The key is a hash of the term, never the term:
		// the binding keeps its keys in Cloudflare's rate-limit store for the period, and a key that
		// *is* the term would put every search into platform storage — the one thing this file
		// promises not to do. A hash is useless to read back and still counts repeats of one term.
		if (env.RATE_LIMITER) {
			const { success } = await env.RATE_LIMITER.limit({ key: await termKey(term) });
			if (!success) return problem(429, 'Too many searches right now. Wait a moment and try again.');
		}

		let upstream: Response;
		try {
			upstream = await fetch(searchUrl(term), { headers: await authHeaders(env) });
		} catch {
			// Never surface the cause: it can carry the request, and the request carries the key.
			return problem(502, 'Could not reach the Podcast Index.');
		}

		if (upstream.status === 429) return problem(429, 'The Podcast Index is rate limiting. Wait a moment.');
		if (!upstream.ok) return problem(502, `The Podcast Index returned HTTP ${upstream.status}.`);

		let payload: { status?: unknown; feeds?: unknown; description?: unknown };
		try {
			payload = (await upstream.json()) as typeof payload;
		} catch {
			return problem(502, 'The Podcast Index returned a response that could not be read.');
		}

		// A 200 carrying status "false" is how the API reports its own failures. Surface its wording,
		// which is about the query, and never anything about the request that produced it.
		if (payload.status === 'false' || payload.status === false) {
			const why =
				typeof payload.description === 'string'
					? withoutSecrets(payload.description, env)
					: 'The search failed.';
			return problem(502, why);
		}

		const feeds = Array.isArray(payload.feeds) ? payload.feeds : [];
		const rows = feeds
			.slice(0, RESULT_LIMIT)
			.map(toRow)
			.filter((row): row is Row => row !== undefined);
		return json(200, { rows }, upstream);
	},
};

/**
 * `fulltext` is not optional polish — without it the API truncates every text field to **100 words**
 * and appends its own `...`, which is what reached the picker's caption as a show description cut off
 * mid-sentence. It costs nothing: same endpoint, same one request, same quota.
 *
 * Sent with a value rather than bare, though the API documents it as usable either way — a bare key
 * serializes as `fulltext=`, and a server that reads the value instead of testing for the key would
 * see an empty string and truncate anyway.
 */
function searchUrl(term: string): string {
	const params = new URLSearchParams({ q: term, max: String(RESULT_LIMIT), fulltext: '1' });
	return `${PI_SEARCH}?${params.toString()}`;
}

/** SHA-256 of the term, hex — a rate-limit key that says nothing about what was searched. */
async function termKey(term: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(term.toLowerCase()));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The Podcast Index's four-header scheme: the key, a unix timestamp, and the SHA-1 of key + secret +
 * timestamp.
 *
 * Real SHA-1, so this uses Web Crypto — note that the plugin's own hashText is a 32-bit FNV variant
 * documented as non-cryptographic, and is emphatically not the function to reach for here. The
 * timestamp also has to land within a few minutes of the API's own clock, so a user with a skewed
 * system clock would have seen a 401 that had nothing to do with the key. Neither problem can occur
 * on a Worker, which is a quiet second dividend of moving this off the user's machine.
 */
async function authHeaders(env: Env): Promise<HeadersInit> {
	const date = Math.floor(Date.now() / 1000).toString();
	const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(env.PI_KEY + env.PI_SECRET + date));
	const authorization = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
	return {
		'X-Auth-Key': env.PI_KEY,
		'X-Auth-Date': date,
		Authorization: authorization,
		'User-Agent': USER_AGENT,
	};
}

/**
 * One Podcast Index feed record, reduced to the row the picker draws.
 *
 * Read defensively throughout: this is a third party's JSON, and a field that changes shape should
 * cost that field rather than the whole search. A record with no feed URL or no title is dropped —
 * the one thing a row exists to do is identify a show and supply its feed.
 */
function toRow(feed: unknown): Row | undefined {
	if (typeof feed !== 'object' || feed === null) return undefined;
	const f = feed as Record<string, unknown>;

	const feedUrl = str(f.url);
	const title = str(f.title);
	if (!feedUrl || !title) return undefined;

	return {
		feedUrl,
		title,
		author: str(f.author) ?? str(f.ownerName) ?? '',
		artworkUrl: str(f.artwork) ?? str(f.image),
		description: str(f.description),
		categories: categoryNames(f.categories),
		episodeCount: num(f.episodeCount),
		explicit: bool(f.explicit),
		dead: bool(f.dead),
		locked: bool(f.locked),
		// No value-for-value flag, and it isn't an oversight: search/byterm answers with the
		// directory's `feed_search` object, which carries no `value` field at all. It's reachable only
		// by a second lookup per row, which is a request per result to decorate a picker — so the
		// honest thing is to not claim it. Don't add `hasValue` back without checking the schema.
		newestItemAt: unixToIso(f.newestItemPubdate ?? f.lastUpdateTime),
		language: str(f.language),
		podcastIndexId: num(f.id),
	};
}

/** The API publishes categories as an id -> name object map rather than as an array. */
function categoryNames(value: unknown): string[] | undefined {
	if (typeof value !== 'object' || value === null) return undefined;
	const names = Object.values(value as Record<string, unknown>).filter(
		(name): name is string => typeof name === 'string' && name.trim() !== '',
	);
	return names.length > 0 ? names : undefined;
}

function str(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Reported as 0/1 rather than as booleans, though some fields do come back as real booleans. */
function bool(value: unknown): boolean | undefined {
	if (typeof value === 'boolean') return value;
	if (typeof value === 'number') return value !== 0;
	return undefined;
}

/** Dates arrive as unix seconds, not as date strings. */
function unixToIso(value: unknown): string | undefined {
	const seconds = num(value);
	if (seconds === undefined || seconds <= 0) return undefined;
	const date = new Date(seconds * 1000);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Anything the upstream says, with the credentials removed before it is relayed to the caller.
 *
 * The Podcast Index's own `description` on a failed query is the only third-party string this Worker
 * ever passes through to the client, and relaying a remote party's arbitrary text unexamined is how
 * a credential leaks in a way nobody predicted. There is no reason to think their API echoes a key
 * back — but "no reason to think so" is a weaker guarantee than one line of code, and the whole
 * point of this file is that the guarantee can be checked rather than trusted.
 *
 * split/join rather than a regex: a key can contain characters a pattern would treat as syntax.
 */
function withoutSecrets(text: string, env: Env): string {
	let safe = text;
	for (const secret of [env.PI_KEY, env.PI_SECRET]) {
		if (secret) safe = safe.split(secret).join('[redacted]');
	}
	return safe;
}

function cors(): Record<string, string> {
	return {
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Allow-Methods': 'POST, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type',
	};
}

/**
 * Passes the upstream cache headers through where there are any: the Podcast Index terms forbid
 * keeping copies longer than its own headers permit, so this defers to them rather than inventing a
 * caching policy of its own.
 */
function json(status: number, body: unknown, upstream?: Response): Response {
	const cacheControl = upstream?.headers.get('cache-control');
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			...(cacheControl ? { 'Cache-Control': cacheControl } : {}),
			...cors(),
		},
	});
}

/** An error the plugin can show verbatim. It must never carry the request URL, a header, or the key. */
function problem(status: number, message: string): Response {
	return json(status, { error: message });
}
