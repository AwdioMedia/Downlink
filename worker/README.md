# Downlink Podcast Index proxy

A single Cloudflare Worker that lets Downlink search the Podcast Index without every user having to
register for an API key of their own.

The source is published here because that is the only thing that makes Downlink's privacy claim
checkable. Read `src/index.ts` — the reasoning for every decision is at the top of it.

## Why a proxy rather than a key in the plugin

The Podcast Index terms of service state that "developer credentials (such as passwords, keys, and
client IDs) ... may not be embedded in open source projects." Downlink is GPL-3.0. So the options
were: ask every user to register for their own key, or hold one key somewhere that isn't the
repository. This is the second.

It is **not** a general-purpose proxy for the Podcast Index API. The same terms say "you will not
create an API Client that functions substantially the same as the APIs and offer it for use by third
parties," so this exposes exactly one operation — a search term in, Downlink's own row shape out.

## What it does and does not record

It **necessarily reads** the search term; that is what it is for. What it does not do is keep it.

- The term arrives in a POST body, never a query string, so it stays out of Cloudflare's own HTTP
  request logs (those record URLs, not bodies).
- Nothing logs the term. No Analytics Engine, no KV, no D1, no Logpush.
- `CF-Connecting-IP` is never read. No cookies, no install identifier.

The honest claim is therefore **non-retention**, and Downlink's README says exactly that. It does not
say "we cannot see it", because that would not be true of any proxy that works.

## Cost

Both sides are free, and neither can produce a surprise bill.

- **The Podcast Index API** is free with no paid tier.
- **Cloudflare Workers Free** allows 100,000 requests/day, resetting at midnight UTC, and has **no
  overage billing**. Past the cap requests fail with Error 1027 rather than being charged for. Being
  billed requires explicitly upgrading to Workers Paid.

When the cap is hit, Downlink falls back to searching Apple Podcasts and says so on screen, so a
exhausted day degrades the feature rather than breaking it.

**Keep this account on the Workers Free plan.** That is the entire no-cost guarantee.

## Deploying

It answers on **`search.downlink.io`**, configured as a Custom Domain in `wrangler.toml`. That needs
`downlink.io` to be an active zone in the same Cloudflare account, which it is. Wrangler creates the
DNS record itself on the first deploy; it can't claim a hostname that already has a CNAME, so check
the zone if that first deploy refuses.

```sh
cd worker
npx wrangler login                  # pick the account holding downlink.io

npx wrangler secret put PI_KEY      # your Podcast Index API key
npx wrangler secret put PI_SECRET   # your Podcast Index API secret

npx wrangler deploy
```

Get the key and secret from https://api.podcastindex.org (free account). `secret put` prompts rather
than taking the value as an argument, which is why it's used instead of a `vars` entry — the values
never reach `wrangler.toml`, the repo, or a shell history file.

**Before the first deploy, confirm the account is on the Workers _Free_ plan** (Workers & Pages →
Plans). That is the entire no-cost guarantee, and nothing else here protects against a bill.

The endpoint is already wired into `PODCAST_INDEX_ENDPOINT` in `src/feeds/podcast-index.ts`. If you
deploy this somewhere else, that constant is what to change.

## Verifying after a deploy

```sh
curl -X POST https://search.downlink.io \
  -H 'Content-Type: application/json' \
  -d '{"term":"content piggies"}'
```

Then confirm the privacy posture actually holds:

- `wrangler tail` while searching — no search term should appear in any line.
- Check the Workers request analytics for the route — no term should appear there either, because it
  was never in a URL.

## What the response shape actually is

Verified against a live `search/byterm` payload and the published OpenAPI schema, since `toRow` in
`src/index.ts` depends on all three:

- **`categories` is an id-to-name object map, not an array** — hence `Object.values()` in
  `categoryNames()`.
- **`newestItemPubdate` is unix seconds**, not a date string — hence `unixToIso()`.
- **There is no `value` field.** `byterm` answers with the directory's `feed_search` object, which
  carries no value-for-value block at all. A `hasValue` flag was built and then removed rather than
  shipped permanently undefined. Reaching it would mean a second lookup per row — a request per
  search result, to decorate a picker. **Check the schema before adding it back.**
