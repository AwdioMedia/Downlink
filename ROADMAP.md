<p align="center">
  <img src="./media/logo.png" alt="Downlink" width="300">
</p>

# Roadmap

What Downlink intends to build, and why each item isn't built yet. Nothing here is dated or
promised — it's a record of decisions already made about direction, so that work picked up later
starts from what's already known rather than re-deriving it.

Items are grouped by what's standing in the way, because that's what determines when they can be
started. **Blocked on upstream** work can't begin no matter how much time it's given.

---

## Blocked on upstream

### YouTube series — seasons and episodes

YouTube now lets creators in the YouTube Partner Program mark a playlist as a **series** in YouTube
Studio, organized into **seasons** and **episodes**. That's exactly the structure Downlink already
models for podcasts (`season-number`, `episode-number`, `episode-type` on episode notes), so a
YouTube series should land in the same shape and be usable in the same Bases views — one column set
across both mediums, which is the whole reason those keys are named generically.

**Why not yet:** as far as we know these fields are not exposed by the YouTube Data API. The
designation is settable in Studio but doesn't appear to come back on `playlists.list`, and there's
no series resource to query.

**What to check when revisiting:** the `status` and `contentDetails` parts of `playlists.list` —
Downlink already requests `status` there for `podcastStatus` (see `fetchChannelPlaylists`), so
series fields appearing on that resource would cost **no additional quota**, since quota is charged
per call rather than per part. Also worth watching for a new part or a separate resource, and for
whether season/episode numbers arrive on `playlistItems` rather than on the playlist itself.

**Where it lands:** playlist notes gain the series designation alongside `is-podcast`; video notes
in a series gain `season-number` / `episode-number`, matching podcast episodes exactly.

### Subfolders for YouTube channels

Podcast episodes can be filed into subfolders inside their show's folder — by season, by year, or
not at all (see the Episode subfolders section of `CLAUDE.md`). A channel with two thousand videos
has exactly the same problem, and two of the three structures already apply to it unchanged: a video
has a `published` date, and Flat is what it does today.

**Why not yet:** `seasons` has no YouTube equivalent. Offering a channel two of the three structures
means either a picker that silently differs between the two mediums, or a Seasons option that can
never do anything there — and both read as an oversight rather than as a decision. It's a small gap
and it's the whole gap.

**What unblocks it:** the YouTube series work above. Once a video in a series carries
`season-number`, the same vocabulary covers both mediums and the pickers stop needing a medium
check at all.

**What's already in place:** `episodeSubfolder` takes the item, not the feed type, and
`createItemNote` computes the subfolder for podcasts only by an explicit `isEpisode` test — the
placement rules themselves are medium-agnostic. `DownlinkSubfolderStructure` lives on the feed, not
on a podcast-specific record.

### `<podcast:publisher>`

Two features off one tag, because it points at a **publisher feed** — a feed whose job is to
describe a network and list every show on it as `<podcast:remoteItem>` entries. Read from either
end:

**From a show → its network.** Fill in the network when a feed is added, instead of asking the user
for it.

**From a network → all its shows.** Point Downlink at a publisher feed and subscribe to the whole
network in one action: each remote item becomes a feed, all filed under one network folder, with the
network note listing them. It's a master feed in the sense that matters here — a single URL that
stands for a catalog — and it's the difference between a network operator onboarding forty shows one
URL at a time and doing it once. Because the publisher feed stays live, it's also the mechanism for
noticing a show being *added* to a network later.

**Why not yet:** adoption of the tag is far too thin to depend on. Downlink instead treats a network
as the folder a show's folder sits in, chosen by the user at ingest — see the Podcast networks
section of `CLAUDE.md`.

**What's already in place:** `<podcast:remoteItem>` is parsed (`PodcastRemoteItem`, with `feedGuid`,
`feedUrl` and `medium`) for `<podcast:podroll>`, so reading a publisher feed's list is largely the
same code. Networks-as-folders exist and are user-chosen, which is the shape a bulk subscribe would
write into.

**When it lands** it should *suggest* a network, never overrule the one the user picked — and a bulk
subscribe has to stay resumable, since forty feeds is forty chances for one to fail.

---

## Ingestion and metadata

### Manifest paths survive a network folder rename

`DownlinkManifestStore.handleFolderRename` rewrites every tracked note path under a renamed folder,
which is what stops a renamed `Show/Season 2` stranding its episodes. `DownlinkFeedRegistry`'s
handler of the same name is still an **exact match** on `episodeFolderPath`, so renaming or moving a
*network* folder leaves every feed inside it pointing at a folder that no longer exists.

**Why it hasn't bitten:** `reconcile()` re-finds the notes by `downlink-id` at the next startup, so
the notes recover. The feed's own `episodeFolderPath` does not — it stays stale until the feed is
touched, which is what `feedNetworkPath` reads the show's network from.

**Where it lands:** the same prefix rewrite, in `feed-registry.ts`, re-keying `folderIndex` as it
goes. Worth doing alongside anything else that touches feed folder paths.

### Transcripts

Chapters have landed, in both formats publishers use: `<podcast:chapters>`, whose JSON file is
written into the note body as a `# Chapters` table, and the older Podlove Simple Chapters (`psc:`),
whose `<psc:chapter>` elements come inline in the `<item>` and cost no request at all. Either way the
table is read back by the Preview panel's chapters tab and re-checked on every refresh, so a
publisher editing chapters after publication surfaces as an "Update chapters" button. See the
Chapters section of `CLAUDE.md`.

`<podcast:transcript>` is parsed and stored on episode notes as a URL, and is the same shape of
problem one step harder. What's left is fetching the file and writing it into the note body under
its own H1 — never rewritten without a click, per the Note Content Safety rules in `CLAUDE.md` — and
the chapters work has already built most of the surface it needs: the two-hash drift mechanism in
`chapter-sync.ts` (which is itself `description-sync.ts` applied to a second kind of section, so a
third would be a well-worn path), the conditional-poll and backfill-on-refresh paths with their
window limit, and the Preview panel's tabbed sections, which were built to take a third tab and
highlight it the same way.

**What's different, and why it isn't just a copy:** a transcript is not a table. The tag is
repeatable and carries a `language`, so an episode can publish several and something has to choose
between them. The formats are several and unequal — SRT and WebVTT are timed and speaker-attributed,
`text/html` and `text/plain` are neither — so unlike chapters there's no one shape every source
parses into. And they're long: a full hour of dialogue in a note body is a different proposition
from twelve table rows, both for the file and for the Preview panel, which would want the transcript
to follow the playhead rather than sit there as prose.

Chapter support is via `<podcast:chapters>` and Podlove Simple Chapters. Embedded ID3 chapters and
chapter artwork remain out of scope — reading those means downloading and demuxing the audio file
itself, and they can't be corrected after publication anyway, which is most of what makes the other
two worth polling.

### A YouTube channel's description in the note body

Podcast show notes now keep their `<description>` in the note body under `# Description`, with a
flattened plain-prose copy in the `description` property — because a podcast description is HTML and
a property can only print the tags. A YouTube channel's is **deliberately still a property**: the
Data API publishes it as plain text, so it reads correctly in the properties panel as-is and there is
no markup to render.

Two things would be gained by moving it anyway, and neither is urgent: one arrangement instead of
two across the channel-level notes, and links in a channel's description becoming clickable in
Preview rather than sitting as bare URLs. What it costs is the reason to wait — a channel's
description does not come from the feed `collectDescriptionUpdates` re-fetches, so extending drift
tracking to it means an extra `channels.list` call on every apply, and `trackedTypes` in
`description-sync.ts` would need the channel type only once that call exists. Revisit once the show
note's arrangement has proven itself across a few feeds.

### Source XML for YouTube notes

Podcast notes now carry the publisher's own markup in a `# XML` section — the feed header on the
show's note, each episode's `<item>` on its own (`src/feeds/xml-section.ts`). YouTube notes
deliberately get nothing, and the reason is that there is no equivalent source to keep.

A YouTube note is built from the Data API, which answers in JSON that Downlink has already unpacked
into frontmatter field by field; the Atom feed behind it is only the polling signal, and one
`<entry>` carries a title, an id, a link, a thumbnail and a publish date — every one of which is
already a property on the note. Storing it would be storing a second copy of the note's own
frontmatter in a less readable format, which is the opposite of what the section is for on the
podcast side, where a feed carries dozens of tags Downlink doesn't parse.

If this is ever revisited, the thing actually worth keeping is the **`channels.list` / `videos.list`
JSON response**, not the Atom entry — that does hold fields the note drops. It would want its own
heading (`# JSON`, not `# XML`), and it would need a decision about the API key: a response can echo
request parameters, and the key must never reach a note. Not planned.

### Item-level `<podcast:person>`

The channel-level tag is ingested — a show's `person-name` / `person-role` pair says who hosts it.
The item-level form answers a different and better question ("who was on episode 412"), and it's
deferred for one reason: it's thousands of notes rather than one. Channel credits are written once
per show per refresh; per-episode credits are two more index-aligned lists on every episode note in
the vault, which is the kind of thing that earns its own decision rather than riding along.

`parsePersons` already takes a context node, so the parsing is free — this is entirely a question of
whether the notes should carry it.

### `<podcast:location>` coordinates

The tag's text is ingested as `location`. Its `@geo` (an RFC 5870 geo URI) and `@osm` (an
OpenStreetMap identifier) are not: nothing in Downlink draws a map, so they'd be two properties with
no reader, and both are sitting in the note's `# XML` block already. Revisit if a geo view is ever
built — of the tags refused during that pass, this is the cheapest to change its mind about.

### `<podcast:updateFrequency>` as a refresh-interval suggestion

The tag's prose is marketing copy ("Every other Tuesday-ish") and its `@complete` attribute
duplicates `itunes:complete`, which already owns the `complete` key — so it isn't worth a property.
Its `@rrule` is a different matter: it's the only honest source for *suggesting* a per-feed refresh
interval, rather than making every user pick one blind. Shaped exactly like `<podcast:publisher>`
below: it should suggest, never overrule what the user chose.

### Podcast Index `/podcasts/byfeedurl`

Search is built (`src/feeds/podcast-index.ts`, proxied through `worker/`). The lookup-by-feed-URL
endpoint is the other half of that API and is deliberately unused: a pasted feed URL already skips
the search entirely via the source's `direct()`, and enriching it would produce data with nowhere to
go, since only `feedUrl` survives a pick. It becomes interesting only if something is ever built that
wants a directory's opinion about a feed the user already has — a "this show has moved" check, say.

### Identify Downlink in podcast analytics

Podcast analytics (OP3, Podtrac) count requests for the media file, and Downlink's already arrive
identifiable as Obsidian — Electron puts the app name in the User-Agent by default, so a play shows
up as `... obsidian/1.8.9 Chrome/132.0.6834.210 Electron/34.3.0 ...`. This traffic is not anonymous
and never was.

So the work is **asking OP3 to map the `obsidian/` token** in their app identification, which is a
conversation with an open-source project rather than a code change, and close to accurate for as
long as Downlink is the main thing streaming podcasts inside Obsidian.

Setting a *custom* User-Agent is separately blocked, recorded here so it isn't attempted: the
requests that get counted are made by Chromium's media loader for the `<audio>`/`<video>` element,
which exposes no JS header hook, and on the paths that do have one (hls.js's `xhrSetup`) Chromium
silently drops a `User-Agent` set from renderer JS. The only remaining lever is Electron's
`session.webRequest.onBeforeSendHeaders` — which is *Obsidian's* app-wide session, undocumented, and
would rewrite the UA for everything the app does. A UA *is* settable on `requestUrl`, and one is set
there now — see CLAUDE.md → "Identifying Downlink to the servers it polls" — but those are feed and
chapter fetches, which is not what analytics count. That work does nothing for this item.

If listenership attribution ever becomes a feature rather than a mapping request, note that it needs
the explicit opt-in Obsidian requires for analytics: retaining who played what is a different thing
from a proxy that forgets.

### Created dates on mobile

Ingest stamps each note's filesystem creation time with its item's publication date, so the file
explorer's "Created time" sort reads as release order. Obsidian does that through a bundled native
`btime` addon that only covers Windows and macOS — Linux has the settled answer (the kernel exposes
no way to set a birth time at all) and a shipped fallback, the Advanced setting that stamps the
modified date instead.

Mobile is the open question. `CAN_SET_CREATED_TIME` is false there because the addon never loads,
but Obsidian's mobile adapter routes both stamps through Capacitor's `setTimes({ ctime, mtime })` —
so a phone may well set a creation time fine, and nobody has checked. Worth an hour on a device
before deciding anything: if it works, mobile needs nothing; if it doesn't, the Linux fallback
already exists and only `NEEDS_MODIFIED_DATE_FALLBACK` has to widen to admit it. Offering the
fallback now, for a problem that may not exist, would be the worse of the two mistakes.

### `<podcast:podping>`

Notify users when a podcast they follow goes live, and surface it in a dashboard health section.
The `podping` flag is already ingested onto show notes; the notification side is the work.

The dashboard's YouTube API tile is the first tenant of that idea — quota spent today plus the
outcome of the last call, from `src/feeds/youtube-api-health.ts`. A podping equivalent would be a
second tile rather than a second surface.

---

## Views

### Per-feed channel dashboard

A full-width view for one channel or show. The channel banner (`banner-url`) is **already ingested
for this**, and is still not drawn in the Preview panel itself — a wide header image reads as a strip
in a narrow sidebar. It is now reachable from Preview's fullscreen viewer, as a `viewerOnly` artwork
level on the channel card, which is the first surface with the width to show it properly. A banner
across the top of a dedicated channel view is still the placement this is waiting for.

### Playlists view

A view of a channel's playlists modeled on YouTube's own Playlists tab. The `Playlists` folder note
already carries the data it needs: a `playlists` list of wikilinks and a `playlist-count`.

### Playlist view

A view for a single playlist, showing its videos in playlist order.

### Refinements to the update review

The review view (`src/ui/review-updates-view.ts`) covers what it needs to; three things were
considered during its design and deliberately left out.

**No word-level diff inside a changed line.** The diff is line-level, which is right for what it
compares — a `# XML` block is one element per line and a chapters table is one chapter per row, so
the changed line *is* the changed thing. The case that would change this is a **minified feed**,
which serializes to a single line and therefore diffs as one whole-line removal against one
whole-line addition. That is technically correct and says nothing useful. If minified feeds turn out
to be common enough to matter, the fix is a character-level diff *within* a pair of changed lines,
not abandoning the line diff.

**No rendered-markdown preview of a description beside its source.** A podcast description arrives as
publisher HTML, so the diff shows tags rather than the prose a reader would see. Rendering both sides
through `MarkdownRenderer` would read better and lose the ability to point at what changed, which is
the review's entire job. A third "rendered" tab per row is the shape this would take if asked for.

**No combined "apply everything" surface.** The view's index now lists every feed with something
outstanding, so finding the work no longer depends on spotting a button on a feed row — but picking a
row still opens one feed and one kind, and Apply still acts only on that. A single button that wrote
across feeds and kinds at once is the thing left out, on the argument the Reorganize button makes
against a vault-wide command: it acts on feeds the user wasn't thinking about and can't be aimed at
the one they were. Collecting all three kinds for one feed is the smaller version of this, and costs
up to three full feed fetches to answer what the index answers in a click.

### Whether volatile-value churn needs suppressing

Two feeds in the working vault drift permanently on values that carry no information:

- **XML.** A channel-level `<lastBuildDate>` or `<pubDate>` that moves on every publish leaves a show
  with a standing `Update XML (1)` against its own `index.md` — a known and accepted behavior (see
  CLAUDE.md's Raw XML section, which names the fix: strip those two elements before hashing).
- **Chapters.** Podcasting 2.0's chapter `image` URLs carry a cache-busting `?t=…` query parameter that
  changes on every fetch, so ~9 of its episodes report an `Update chapters` whose entire diff is a
  timestamp inside a URL. Same class of problem, one level down: the value that moves is inside a
  field Downlink does ingest, so the fix is normalizing volatile query parameters before hashing rather
  than dropping an element.

Two things are new since this was written. The review modal makes the churn **visible** — opening that
standing count shows a two-line diff of a timestamp rather than a number with no explanation, which is
the evidence this decision was always waiting on. And the `accept` update mode (CLAUDE.md's "Review, or
accept") gives a user a way out that doesn't need this fixed at all.

But Accept changes the cost, and not in the direction it looks: under Review the churn is one standing
button, where under Accept it is **a note rewrite per affected item on every single refresh** — real
writes, real modified-time moves, and a sync upload each time for a change that alters nothing anyone
reads. So Accept is a reason to weigh this sooner, not a reason to close it.

Don't do the strip on spec, either way: hashing over normalized text means the note's archived block and
the hash tracking it stop being taken over the same bytes, which is a real cost of its own.

---

## Playback

### Seamless switching inside one HLS playlist

Preview's audio/video toggle switches between the two sources an episode *publishes* — its
`<enclosure>` and its `<podcast:alternateEnclosure>` — by rebuilding the media element and carrying
the playhead and play state across. The switch is continuous to the listener, but it does rebuffer.

The genuinely seamless version is a different case: one HLS master playlist that carries an
audio-only rendition alongside its A/V variants, where `hls.currentLevel` drops the video track
without touching the timeline at all. Two things are in the way, and neither is small:

- **It can't be known in advance.** Whether a manifest has an audio-only rendition is only visible
  after `MANIFEST_PARSED`, so the toggle would have to appear mid-playback on some episodes and not
  others — a control that materializes a second after the user hits play.
- **The element problem got smaller, and is still a problem.** Staying seamless means staying in the
  same `<video>` element, which then has no video track to show. That used to be the harder half:
  collapsing a `<video>` element to its control bar depended on how Chromium sizes native media
  controls in a short element, which is undocumented and has no guarantee across Electron versions.
  The transport is now Downlink's own and lives outside the stage, so a video element with nothing to
  show could simply be covered by the episode's artwork the way an audio track already is. What's left
  is the discovery blocker above, plus the question of what an audio-only rendition does to hls.js's
  own recovery paths — enough that this still isn't a small change.

Worth revisiting if podcast hosts start publishing combined manifests — today they publish separate
alternate enclosures, which is the shape the toggle already handles.

### Local downloads

An opt-in "Download content locally" toggle under Settings → Advanced, for users who want episodes
on disc rather than streamed. Streaming stays the default. Enabling it must warn plainly that it
will consume disc space.

The dashboard's "On disk" tile is the surface that reports what it costs, and it is already measured
the way this needs — over each feed's own folder and each network folder rather than by summing the
notes in the manifest, so a downloaded episode counts the moment it lands beside its note, with no
change to the tile at all.

---

## Docs

### Recommend against stacking Preview with another sidebar panel

Preview wants a sidebar tab of its own. Stacked above or below another panel, the two split the
sidebar's height, and Preview spends its height on a 16:9 stage, a transport and a details band before
it shows a word of the note — so a stack is where it looks worst and where the layout is doing the most
work to stay usable.

It already degrades rather than breaking: the controls step down under 520px and 420px of pane height,
the volume slider drops, the scroll region gives up its floor so the transport is never pushed below
the fold, and the stage shrinks from `100cqh` minus what everything else needs. That's a floor, not the
intended arrangement — no amount of stepping down makes a 300px-tall player good.

The work is user-facing guidance rather than code: a line in the README's FAQ and in the docs site,
saying to give Preview its own tab. Worth writing once the panel's layout has settled, so the
recommendation doesn't need rewording a week later.

---

## New feed types

Downlink ingests podcasts and YouTube today. The same machinery — one folder per feed, a folder
note for the channel, one note per item — extends to anything with a feed:

**Video** — Twitch, Vimeo, PeerTube

**Journalism and blogs** — Ghost, Substack, beehiiv

**Business** — finance industry press releases, stock tickers

**Law and policy** — the Federal Register

**Academia** — academic journals

---

<p align="center">
  <img src="./media/logo.png" alt="logo" width="300"><br>
  Pull down, link up.<br>
  © Awdio LLC. All rights reserved.
</p>
