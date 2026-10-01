---
paths:
  - "src/feeds/refresh-feed.ts"
  - "src/feeds/feed-registry.ts"
---
# Titles change; identity must not
- **An item's `title` is captured once, at ingest, and never overwritten.** YouTube A/B tests titles, and podcast publishers re-cut them for SEO — re-syncing would rewrite the note on every refresh (sync churn on every device) and drift the property away from the filename it was built from. The as-published title is the archival fact.
- **A channel's/show's `title` and `handle` stay live.** A channel is an ongoing entity, not a published artifact, and a stale handle is actively broken — the old one stops resolving as a URL the moment it changes. Renames are rare and never A/B tested, so keeping these current costs no churn.
- Every superseded value is appended to a `*-history` list (`title-history`, `handle-history`) as `YYYY-MM-DD — value`. Deduplicated, so a title alternating between two A/B variants records exactly two entries and then **stops writing forever**. The list is only written once it has two entries, so unchanged notes carry no history key. The first entry is stamped with the item's publish date (or the channel's creation date), not today — the original value was in force from the beginning; the drift is only being noticed now. See `recordHistory`.
- **`channel-id` is the only identifier that survives a rename**, and the feed URL is keyed on it (`videos.xml?channel_id=UC…`) — which is why the manifest and feed registry, both keyed by feed URL, are already rename-proof.
- On a rename, `DownlinkFeed.title` is updated (Downlink's own bookkeeping — the dashboard and notices should say what the feed is called now), but the channel note's **filename and folder are deliberately left alone**. Those are the user's to organize; renaming files underneath them isn't Downlink's call, and the note's filename is what every wikilink to it resolves through.
