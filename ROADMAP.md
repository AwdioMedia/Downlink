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

### YouTube Shows — seasons and episodes

YouTube channels now carry a **Shows** tab beside Videos, Shorts and Playlists, and a show is
organized into **seasons** and **episodes** — badged `S1:E12`, listed under "Season 1", "12
episodes". That's exactly the structure Downlink already models for podcasts (`season-number`,
`episode-number`, `episode-type` on episode notes), so a show should land in the same shape and be
usable in the same Bases views — one column set across both mediums, which is the whole reason those
keys are named generically.

**What a Show is:** a playlist with show features added. In YouTube Studio a creator either picks
Create → **New show**, or opens an existing playlist under Content → Playlists and chooses **Add
show features** — the same gesture as **Add podcast features**, one menu item apart. Every video in
the playlist becomes an episode of Season 1; a season number is then set **per video**; episode
numbers are **assigned automatically by publish date** unless the source playlist is reordered by
hand; and the show is **non-serial** (episodes in any order, listed newest first — the default) or
**serial** (listed oldest first). Eligibility is editorial guidance in the help article — a
consistent story or topic, a consistent look, high-quality video and sound — and Shows appear in no
tier of YouTube's feature-access table; nothing published says the Partner Program is required. See
[Create shows from your videos](https://support.google.com/youtube/answer/16590581). Verified
against one news publisher's show, which resolves to
`youtube.com/playlist?list=PLxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx` — a plain `PL…` playlist id.

**A show has an address of its own:** `youtube.com/show/VL` + that playlist id, `VL` being
YouTube's long-standing browse-id prefix. It is a *second surface on one playlist* rather than a
second playlist — the way a channel answers to both `/channel/UC…` and `/@handle`. The flat
`playlist?list=` page lists the videos; the `show/` page is the one carrying the season selector
and the `S1:E12` badges. Verified 2026-09-13 against a tech publisher's show:
`youtube.com/show/VLPLxxxxxxxxxxx`, whose playlist note in a tracked vault holds
`playlist-id: PLxxxxxxxxxxx`. **Id shape is not a designation test, and the two verified shows
rule it out between them** — this one's id is `PL` plus 11 characters where the first show's is
`PL` plus 32, so a show's id is neither a fixed length nor distinguishable from any other
playlist's.

**How it relates to podcasts:** it is the podcast checkbox's shape with more structure, and a
*separate* designation. A podcast is still a playlist with `status.podcastStatus` set — its own
Studio path ([Create a podcast in YouTube
Studio](https://support.google.com/youtube/answer/12751636)) and its own feature tier — and the
older "Set as official series for this playlist" flag (series playlists) is a third. Neither help
article mentions the other, and whether one playlist can carry both isn't published; don't assume
either way. What one channel does is at least visible: the tech publisher's show publishes
both, as **two separate playlists sharing one title** — the show `PLxxxxxxxxxxx` (4 seasons)
beside the podcast `PLyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy` (30 episodes). A creator who wanted both
making two is evidence, not proof, that one playlist can't carry both; the instruction above
stands.

**What Downlink already does with one:** ingests it. Because a show *is* a playlist,
`playlists.list` returns it and `syncPlaylists` writes it as an ordinary `youtube-playlist` note —
title, description, cover, `published`, `item-count` and `tracked-count`, with each episode's own
note naming it in `playlists` — so the vault already holds the show as a container with its episodes
linked. What it can't hold is the show designation,
the season numbers, the episode numbers and the serial flag.

**Why not yet: the designation is missing, not the address.** The URL above needs no API field at
all — it is `show/VL` plus a `playlist-id` already written on every playlist note — so a
`show-url` is blocked by the same single fact that blocks the badge: nothing says *which* of a
channel's playlists are shows. Writing either on a guess would mark every playlist a show and
link most of them to nothing, which is `youtubeChannelUrl`'s `/c/` versus `/user/` refusal one
level down. The Data API exposes none of the designation. Checked 2026-09-12 against the
`playlists` resource (only `status.podcastStatus`), `playlistItems` (`snippet.position`, nothing
episodic), every part of `videos`, and `channels`; re-checked 2026-09-13, adding `channelSections`
(no `shows` type), all unchanged and the revision history's newest entry still 2026-09-11 with no
2025 or 2026 entry mentioning shows, seasons, episodes or series. The private web API the site
itself uses does know the concept (a `showRenderer`, the `/shows` tab), and reading it is refused
for the reason the `timedtext` scrape is: it violates YouTube's ToS, breaks whenever the markup
moves, and is a catalog-review risk.

**Probing the `show/` URL to detect one does not work, and fails in the worst direction.** An
unauthenticated request for `youtube.com/show/VLPLxxxxxxxxxxx` answered **404** on 2026-09-13 for
a show that renders fine in a signed-in browser — so the probe reports "not a show" for a real
show. That is a wrong answer rather than an absent one, which is the line `fetchShortVideoIds` is
built along: it returns `undefined` for "didn't find out" precisely so a lookup that broke can
never relabel anything. It is a scrape besides, refused for the same reason as the private web API
above.

**What to check when revisiting:** the `status` and `contentDetails` parts of `playlists.list` —
Downlink already requests `status` there for `podcastStatus` (see `fetchChannelPlaylists`), so show
fields appearing on that resource would cost **no additional quota**, since quota is charged per
call rather than per part. Also a new part or a separate `shows` resource, `playlistItems.snippet`
gaining season or episode fields, and the revision history. And the one probe a docs check can't
make: a live
`playlists.list?id=<a show's playlist id>&part=snippet,status,contentDetails` (1 unit),
to see whether an undocumented field rides along.

**Where it lands:** the playlist note gains the show designation beside `is-podcast`, written by the
same rule — set-or-delete, and no key at all when YouTube didn't say, as `parsePodcastStatus` does.
**The file explorer badges it `tv`**, which is reserved for this and used for nothing else meanwhile.
That follows the podcast badge shipped for `is-podcast` (`podcastPlaylistIcon` in
`src/ui/file-explorer.ts`, `audio-lines`), and it is the whole reason a badge on an individual
playlist note earns its place at all: the folder already says these are playlists, so the only thing
worth marking is which of them a creator publishes as something more — and a channel that publishes
both a podcast and a show wants the two told apart at a glance. `tv` is in the bundled Lucide set
(verified against `obsidian-1.13.7.asar`, where it is an unquoted single-word key — the grep trap the
`smartphone` note in CLAUDE.md describes). Nothing else has to change: the badge is a frontmatter read
in a pass that already runs, so a show designation landing on the note is the whole of the work.
Video notes in a show gain `season-number` / `episode-number`, matching podcast episodes exactly.
`playlistItems.snippet.position` is free on the enumeration call `fetchPlaylistVideoIds` already
makes and is the natural source of episode order — but **only once a show flag exists**: a position
in an arbitrary playlist is not an episode number (the Playlist view entry below has the same gap
from the other side).

**`show-url` is the second key, and it is gated on the designation despite needing nothing from
the API.** It is not redundant with the `playlist-url` already written on every playlist note:
that one addresses the flat list, this one the season-selector page, and a note standing for a
show wants both for the reason a channel note carries `channel-url` beside its `@handle`. Write it
set-or-delete alongside the designation and never on a playlist lacking one. It should arrive as a
builder in `src/feeds/resolve-youtube-feed-url.ts`, beside `youtubeChannelUrl`, `youtubeVideoUrl`
and `youtubeHashtagUrl` — and the same change should lift the inline
`https://www.youtube.com/playlist?list=${playlist.playlistId}` template literal out of
`syncPlaylists` into a `youtubePlaylistUrl` there, since that module's charter is being where
Downlink keeps what it knows about YouTube URL shapes and the playlist URL is today its one
exception.

**The note name needs a `(Show)` qualifier, and a channel already in the wild needs it.** A show
and a podcast published under one title collide on the playlist-note name, which is the case
`playlistNoteNames` settles by naming the podcast `Title (Podcast)` and leaving its twin bare — so
today the *show* is the note named for nothing (see "Filenames must survive all three platforms"
in `CLAUDE.md`). The tech publisher's show above is already in that state, `Title` sitting
beside `Title (Podcast)`. Qualifying a show the same way is that rule with a second fact
to name it by, and it would be decided from the fetched set rather than on collision for the
reason the podcast qualifier is.

**How this lands now that channel subfolders exist.** Filing a channel by year shipped without
waiting for any of this (see "A channel's videos are filed by year" in `CLAUDE.md`), so the pieces a
Shows field would slot into are already built and the remaining work is small:

- `Season` becomes a third entry in `YOUTUBE_SUBFOLDER_STRUCTURE_OPTIONS`, and `videoSubfolder`'s
  `case 'seasons'` becomes real rather than the channel root it answers today. The `switch` is
  already exhaustive, so nothing else in the placement path has to change.
- `isStructureFolderName` already accepts `Season N`, so the reorganize pass and `pruneEmptyFolders`
  need nothing at all.
- The seasonless refusal gets a channel counterpart, and it needs almost no new code:
  `feedNotesCarrySeasons` in the feed settings modal already makes exactly the right read and is
  gated only on `podcast-episode`. Whether the *add-feed* dialog needs one too depends on whether
  `Season` would ever be the YouTube vault default; at today's `flat` it does not.
- **The shorts axis stays first, and settling it now settled it for this too.** A short is a short
  whether or not it is an episode of a show, so `Shorts/` wins over `Season N/` for the same reason
  it already wins over `2024/`.

**The one question that gates all of it, and it may never open:** whether a video can be an episode
of two shows. Series playlists forbade it; if Shows allow it, `Season N/` isn't well-defined for a
video and the designation stays on the playlist note alone — meaning `seasons` may never be
offerable for a channel however much the API eventually exposes. That is the same many-to-many
problem filing by playlist already lost to: a file has one parent folder, and there is no reverse
index from a video to the containers holding it.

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

### Shorts by year

A channel's videos are filed by year now, and its shorts are not: `Shorts/` is one flat folder, so a
channel that posts daily still has a thousand siblings in it. That is the residue of the composition
choice, recorded rather than forgotten — see "A channel's videos are filed by year" in `CLAUDE.md`
for why `Shorts/2024/` was refused: the folder stands for YouTube's own Shorts tab, and a tab is one
list, not a folder of folders.

**Why not yet:** nothing about it is blocked, and the reason to wait is that the question it raises
is "what does `Shorts/` stand for once it holds folders?" — which the badge, the folder note and the
`shorts-count` all currently answer one way. Shipping years underneath it without a new answer to
that would leave three surfaces describing a folder that no longer matches them.

**What it would touch, if it lands:** `videoSubfolder` stays the one composition point and would
return `Shorts/<year>` rather than `Shorts`, with `noteVideoSubfolder` following. What actually
breaks is everything downstream that assumes one level: `isManagedLocation`'s `!remainder.includes('/')`
rule, `pruneEmptyFolders` (which would need to trash a year inside `Shorts/` without ever trashing
`Shorts/` itself), and the shorts sweep's containment test — which this design deliberately did
*not* have to widen, and which would then have to.

**Worth measuring first:** how many vaults actually have a channel whose shorts run past a few
hundred. The wall this whole feature exists for was real and measured; this one is so far only
predicted.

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

### Chapters and transcripts: what's still out of scope

Both have landed. Chapters arrive in the two formats publishers use — `<podcast:chapters>`, whose
JSON file becomes a `# Chapters` table, and the older Podlove Simple Chapters (`psc:`), whose
elements come inline in the `<item>` and cost no request at all. Transcripts arrive in five formats,
ranked by language and then by format, and become a `# Transcript` section that the Preview panel
follows along with playback. See the Chapters and Transcripts sections of `CLAUDE.md`.

**Embedded ID3 chapters and chapter artwork remain out of scope** — reading those means downloading
and demuxing the audio file itself, and they can't be corrected after publication anyway, which is
most of what makes the other two worth polling.

**Word-level transcript highlighting is the obvious next step, and is deliberately not built.** The
Podcast Index's JSON format often carries a timing per word, and `mergeCues` discards them: it
collapses a run of cues into a paragraph and keeps the first start. Karaoke-style highlighting would
need those timings carried all the way through to the note, which means a section format storing a
timing per word rather than per paragraph — a much larger note, and a much larger decision, than the
one this feature made. Don't take it without a reason beyond the data being there.

**A per-feed transcript language is the other thing left undone.** `selectTranscript` ranks on the
show's own `<language>`, which is right for the overwhelming majority of feeds and wrong for a
listener who wants the Spanish transcript of an English show. That's a setting, and it's waiting for
someone to actually want it rather than for any technical reason — the selection rule already takes
the language as a parameter.

### YouTube captions: what's deferred

Caption ingestion (see CLAUDE.md, "YouTube captions, and the account behind them") shipped with the user's own OAuth client and a bounded, never-re-polled pass. Each of these was considered and left out:

- **A Downlink-hosted OAuth client — examined 2026-09-12 and refused, not deferred.** The seam is built (`YouTubeTokenBroker`) and stays; what was explored around it does not come back without new facts. **The hybrid that would have saved it does not exist**: a user's API key cannot be combined with Downlink's OAuth client to bill the user's project, because an API key identifies a project for public data only and on an OAuth-authorized request is neither needed nor used — so it is Downlink's client *or* the user's quota, never both. At 250 units a video that is **40 caption videos a day across every user combined**; with 20 users a 300-video channel takes 150 days, and `CAPTIONS_PER_REFRESH = 20` — sized as "half the default grant" when the grant was the user's own — would be half the *global* pool in one refresh. The audit needed to raise it is the deeper objection: it puts Downlink's permanent local archive in front of Developer Policy III.E.4's 30-day cap, a question a user-owned client is never asked. **Verification goes with it** — it exists to clean up Downlink's own consent screen, and without a hosted client every user sees theirs instead. The saving was six console clicks inside a setup that needs a Cloud project and an API key regardless. **The one untested residue is `x-goog-user-project`**, Google's documented quota-attribution header, which was never checked against the YouTube Data API; it is the only thing that could reopen this, and it would take two fresh projects and twenty minutes. What the own-client path needed instead was a reconnect button where users actually are — shipped, see CLAUDE.md.

  The original research, kept because it is what the refusal rests on: Google's OAuth policy forbids committing client credentials to a public repository, so the secret would live in a Cloudflare Worker like the Podcast Index key — one that sees every user's refresh token on every hourly refresh, a heavier claim than forwarding a search term. The sensitive scope needs Google's app verification (brand verification, then sensitive-scope review: a verified domain, a privacy policy on it, a demo video of the consent flow, a written scope justification; typically days to a few weeks), and until then only test users added by email can connect, with tokens expiring every 7 days. And YouTube charges quota to the client's project, so every user's captions would draw on one 10,000-unit pool — 40 videos a day across everyone — until a quota extension is granted after a compliance audit, which reviews how the app stores YouTube data against Developer Policy III.E.4's 30-day cap. Downlink's permanent local archive is the question that audit would put on the table. Build it only with verification and a grant in hand.
- **Creator edits and the auto-generated → creator upgrade.** A track corrected on YouTube, or a creator uploading a real track over the auto-generated one Downlink already ingested, is never noticed: re-checking costs 50 units a video and re-downloading 200, and a 500-video channel re-checked weekly would be 25,000 units a week. The shape it would take is the `transcript` review kind opened to YouTube feeds, with a per-feed "Re-check captions" button in the Reorganize/Relink mould that lists the auto-generated-only videos within the same budget and offers a found creator track as a diff. Needs a cheaper change signal first; `captions.list`'s `lastUpdated` is one, but reading it is the 50 units.
- **Several accounts, brand channels, and per-device connections.** One connected account per vault today. A manager of several channels — each a brand account, so each its own sign-in — connects them one at a time, and the connection lives on the device that made it (the record syncs, the token doesn't). A list of accounts keyed by channel id, and a "connect on this device" step per machine, would remove both limits. The per-device behaviour of the API key, the client secret and this token was pinned down by a manual pass on a vault shared over a network folder; the same cases over **Obsidian Sync** — sync lag, conflict copies instead of silent overwrite, a device that was open when a sync landed — are a deferred pass waiting on a Sync subscription or trial.
- **`onBehalfOfContentOwner`** for CMS users acting for a content owner. Both caption endpoints accept it; nothing here sends it.

### Filtering shorts out of a channel's library

`README.md` once advertised "choose to include shorts" and nothing implemented it. Half of it exists
now: nearly every video in a channel's library carries an accurate `is-short`, from the Atom feed's
`/shorts/` URL inside the feed's window and from the derived `UUSH…` playlist for the back catalogue
(see `fetchShortVideoIds`). What doesn't exist is a *choice* — a channel that is 40% shorts ingests
all of them.

**The exception, and it is the one that would trap a filter.** A video ingested from a podcast playlist
because a *collaborating* channel uploaded it carries no `is-short` at all: it is in neither the Atom
window nor this channel's `UUSH…`, and an empty shorts set means this channel has never posted one
rather than this video isn't one. So a filter here must file on `=== true` and treat undefined as
"include", the same direction the sweep already takes — a truthiness test would silently drop every
collaborator video along with the shorts.

**What it would be:** a per-feed setting with a vault default, absent meaning inherit, read through a
one-line resolver — the arrangement `embedsSourceXml` documents. The walk already has the shorts set
in hand before any note is created, so filtering costs nothing extra.

**Why it isn't built yet, and the trap in it:** the filter has to decide what to do about a video whose
`is-short` is **undefined**, which is the state a channel gets when the derivation stops resolving.
Excluding those would silently drop a whole channel's back catalogue the day YouTube changes the
scheme; including them would let shorts through for exactly the users who asked not to have them.
"Include unknown" is the safer default of the two, and the decision belongs with whoever asks for the
feature rather than being guessed at now. It also has to be **non-retroactive** like everything else
here: switching it on cannot delete notes that already exist, so it files new notes only and a
"Remove shorts" pass would be a separate, per-feed, explicitly-asked-for action of its own — the
argument the Reorganize button already makes.

**Some of the pressure came off it.** Shorts now get a `Shorts/` folder of their own inside the
channel's (see the Shorts section of `CLAUDE.md`), so a channel that is 40% shorts no longer
interleaves them with its episodes in one wall of siblings — which was most of what made "ingest all
of them" grate. What a filter would still buy is the disk and the API cost of ingesting them at all,
which is a real thing to want and a smaller one. That placement also **settled the `undefined`
question in the same direction from the other end**: `videoSubfolder` files an unknown at the channel
root rather than in `Shorts/`, so a filter reading "include unknown" would agree with where the note
already sits.

### Correcting `is-short` on notes that already exist

The library walk marks `is-short` from the derived `UUSH…` playlist as it creates each note, and that
is the only pass that ever sees those videos: `mergeUploads` drops every already-tracked video before
the item loop, which is what keeps a refresh from rewriting thousands of notes. So a video is marked
once, and **bumping `LIBRARY_WALK_VERSION` cannot fix it** — a re-walk adds videos the vault is
missing, it does not re-enrich the ones it has.

That matters for one case in particular: a channel walked while the `UUSH…` derivation was failing gets
no `is-short` on its whole back catalogue, permanently, even though the value is knowable later.

**`video-url` now rides the same repair.** `withShorts` gives a walked Short the `/shorts/` form an
Atom entry would have carried, so the two ingest paths agree from here on — but a Short walked before
that keeps its `watch?v=` URL for exactly the reason above, and whatever fixes `is-short` on existing
notes should rewrite the URL beside it. Both are one value derived from one per-channel set.

**What would fix it:** moving the marking onto the `VIDEO_DETAILS_VERSION` path, which exists precisely
to re-enrich tracked notes and already re-reads every video whose `detailsVersion` is behind. The
awkwardness is that the shorts set is per-*channel* and arrives from a playlist walk, where everything
else on that path arrives per-video from `videos.list` — so `withVideoDetails` would have to take the
set as an argument, and the shorts walk would run on any refresh with a stale note rather than once per
feed. At ceil(shorts/50) units that's cheap but no longer free, and it would break the current
guarantee that a steady-state refresh costs exactly one unit.

**This got more consequential, and it is now the strongest case in this section.** `is-short` used to be
a checkbox nothing read; it is now what decides where a video note is *filed*. So a channel walked while
the derivation was failing doesn't just carry an empty property — its shorts sit in the channel folder
forever, mixed in with its episodes, and nothing will ever move them. `syncShorts` reads the note's own
frontmatter, so the day the value is corrected the sweep files the note on the next refresh with no
further work: fixing the marking fixes the filing for free.

**Worth doing when:** someone reports a channel whose shorts aren't being filed, or the shorts filter
above gets built.

### Rebuild the list of feeds from the notes

Downlink picks its own notes back up when it has no record of them (`src/feeds/recover-notes.ts`), so losing `data.json` no longer doubles an archive. What it doesn't do is work out which feeds the vault was following. After a reinstall the dashboard is empty, and each show and channel has to be added again by hand before its notes are carried on with.

The notes hold what's needed: a show or channel note whose `feed-url` matches no registered feed could have its feed put back, with default settings. It should be offered, by "Repair note tracking" or an empty dashboard, rather than done unasked, because following a feed is the user's call.

**What can't come back.** Per-feed settings (pause, update modes, subfolders, downloads, refresh interval), and what only a record held: updates waiting in Review, an episode link the user had declined.

**What's built.** `src/data-file.ts` covers the ordinary way to get here, a damaged or missing file. It keeps a last-good `data.backup.json`, retaken at each load, and restores from it when `data.json` won't parse, or is missing while the copy still lists feeds (a sync service midway through replacing it, or iCloud evicting it).

**Worth doing when:** someone with a long list of feeds loses it. Adding them back one at a time is slow, but it loses nothing.

### Two computers open on one synced vault

The README's answer is to run Downlink on one computer per vault. This is what happens where two run it anyway, with Obsidian open on both and a sync service between them. Each has its own scheduler, and neither knows what the other has done:
- **Both refresh one feed at about the same time.** Each looks for the other's note before making its own, so it takes two refreshes inside the time sync needs to deliver a note. When it happens, one becomes `Title 2.md` or a sync conflict copy, and each computer's record points at a different note for the same episode.
- **Each writes its whole `data.json`.** Downlink reads the file once at startup and writes all of it on every save, so whichever computer saves last overwrites the other. The notes are picked back up by the next refresh, but a feed added or a setting changed on one computer can be lost. A computer without the YouTube key does this constantly: every channel's refresh fails there, stays due, and is tried and saved again on each scheduler tick.
- **Settings drift.** A feed paused on one computer keeps refreshing on the other until that one restarts.

Candidate fixes, not built:
1. **Merge rather than overwrite.** Obsidian has a hook for a `data.json` that sync has changed under a running plugin, `Plugin.onExternalSettingsChange`, which Downlink doesn't implement. Manifest records are keyed by `downlink-id`, so a union is well defined, and a feed record takes whichever copy was written later. It needs the same merge just before each save, for a sync that lands in between and for services that don't trigger the hook. A mistake here damages the very file it's protecting, so it wants testing against a real sync service first.
2. **A switch for which computer refreshes,** kept outside `data.json` because that file syncs. Nothing is merged, and the other computers only read. This would also give a second person the Preview panel without a second computer writing; see "Preview for the people a vault is shared with" below.
3. **Hold the first scheduled refresh for a few minutes** after Obsidian opens, so sync can deliver the other computer's notes first.

`scripts/sync-test.py` plays the sync service between test vaults on one computer, and "Repair note tracking" cleans up twins that are both on record.

**Worth doing when:** people report losing feeds or settings this way despite the README.

### Preview for the people a vault is shared with

One computer per vault means everyone else a vault syncs to goes without Downlink, and so without Preview: no HLS video, no seeking by chapter, no transcript that follows along. The notes can't make up for it, because Obsidian has no HLS player of its own. The README says so and points to the links in a note's properties.

The fix would be a **view-only mode**, set per computer: Downlink is installed and Preview works, but nothing is refreshed, downloaded or written. What it has to get right:
- **The setting can't live in `data.json`,** which syncs. `App.saveLocalStorage` keeps it on the one computer.
- **It has to be chosen before the first refresh.** Startup repairs, migrates and refreshes as soon as the layout is ready, so a second computer would already have written by the time anyone found a setting.
- **Every writer has to stop,** not only the scheduler: the startup passes, the rename handlers, the delete guard, Review, and every save of `data.json`.
- **Preview finds a note through the manifest,** which is read from `data.json` once at startup. A view-only computer would need that file synced and read again when it changes, or Preview would have to work from the note's own `downlink-id` and properties.

**Why not a separate Downlink Preview plugin.** It was considered, and it's more feasible than it sounds: Preview's own files need little from the rest of Downlink beyond the skip-button settings and the manifest and feed lookups, and a plugin with no writing code can't write by mistake. View-only mode won for two reasons:
- **A separate plugin doesn't help on iCloud, Dropbox or Syncthing.** The list of enabled plugins travels with the vault there, so a teammate's computer would turn on Downlink as well as Preview, and Restricted mode turns off both. The choice has to be per computer either way.
- **It costs more to keep.** The hard part, Preview working from the note alone, is the same for both. A second plugin adds its own listing, review, releases and support, and shared parsing code that has to stay in step with the notes Downlink writes.

What a separate plugin could do that view-only mode can't is run on phones and tablets: Downlink is `isDesktopOnly`, partly because downloads and the YouTube sign-in use Node. Reconsider it if mobile playback becomes the goal.

**Worth doing when:** teams need to watch or listen from a shared vault.

### Running Obsidian in the background

Obsidian doesn't run while it's closed, which is the whole reason the catch-up in `windowSlipped`
exists. The obvious other end of the problem is to stop it closing, and **that is buildable** — an
earlier reading of this codebase concluded it wasn't, and the mistake is worth recording so it isn't
made in either direction. Obsidian's main process really does carry
`app.on("window-all-closed", () => { R || app.quit() })`, and `obsidian.asar` holds no `Tray`, no
`setLoginItemSettings` and no `openAtLogin`. But that is **the wrong event to test**: a plugin can
intercept the *window's* own `close` and `hide()` instead, so the window is never destroyed and
`window-all-closed` is never reached. The quit path is real and unreachable.

`dragonwocky/obsidian-tray` (id `tray`, MIT, manually reviewed) and its fork
`gabrielbacha/Obsidian-Run-in-background` (id `run-in-background`, MIT, *not* manually reviewed) both
do this, via `window.require("electron").remote`: a `close` interceptor per window, `new remote.Tray`,
`remote.app.setLoginItemSettings({ openAtLogin, openAsHidden })`, and handlers on `before-quit`,
`activate`, `second-instance`, `browser-window-created` and `powerMonitor`'s `shutdown` so logout isn't
blocked. The piece that actually bears on Downlink is `setBackgroundThrottling(false)`: Chromium
throttles timers hard in a hidden window, so `registerInterval`'s five-minute tick is only dependable
in the background *because something else turned throttling off*. Downlink can neither assert that nor
rely on it — which is an independent reason the floor test has to exist regardless of how often a
refresh actually runs.

**Not built into Downlink, and not vendored.** Licensing isn't the obstacle (MIT into GPL-3.0 is
fine with the notice retained) and neither is difficulty. The four reasons: `electron.remote` via
`window.require` is a far larger undocumented surface than anything in CLAUDE.md's gotchas list, and
Electron upstream recommends disabling remote; the failure modes aren't Downlink's kind ("Obsidian
won't quit", "logout is blocked", "two instances of one vault", against "a note didn't get a
table"); two plugins intercepting window close is an unattributable conflict, and the catalogue
carries seven candidates a user may already have; and intercepting quit, setting login items,
spawning detached child processes and writing `~/.config/autostart` entries is a bigger
catalog-review surface than the `timedtext` scrape already refused, for a plugin whose remit doesn't
touch window management.

**What to do instead:** point users at `tray`, the manually-reviewed one. Downlink's scheduler then
benefits with no code at all. **If this is revisited**, note that background running would make a
24/7 scheduler real, so a YouTube feed at 15-minute intervals becomes ~192 units a day where an app
open a few hours a day costs a fraction of that. That is a pre-existing property of the scheduler
rather than something background running introduces, but it is what makes it reachable.

**None of this removes any part of the catch-up**, and that is the point: machines reboot, sleep and
update; laptops stay shut for a week; the plugin is opt-in, `isDesktopOnly`, and has no mobile
equivalent at all; a new machine or a restored vault starts from zero; and a channel that publishes
thirty videos inside one refresh interval overruns the window with Obsidian running the whole time.

### A bounded catch-up instead of a full re-walk

A refresh now walks the whole uploads playlist again whenever the Atom window's oldest entry is
untracked — the free, stateless floor test in `windowSlipped`, which is the only thing that can tell a
vault reopened after two months that two hundred videos published and fifteen of them are all its feed
still lists. The cheaper answer would be a bounded catch-up: page the uploads playlist newest-first
and stop at the first fully-tracked page, roughly 4 pages against 40 for a 2,000-video channel.

**Why it isn't built, and don't re-derive this.** The early-stop predicate is **stateless by
construction** — it reads one page against the manifest — and a partial catch-up *manufactures the
state that makes it lie*. Interrupted at page 2, the next refresh's page 1 is entirely tracked, so it
stops immediately and the gap below is never closed; and because the 50 rows it did ingest also cover
the Atom window's floor, the floor test stops firing too, so the hole **looks** closed. Page 1 becoming
fully tracked isn't bad luck, it is the guaranteed outcome of every catch-up that got past page 1 and
then stopped. The outage path breaks it with no interruption at all: `fetchRecentUploads` ingests the
50 newest, so a page-1 predicate reads "entirely tracked" and stops *above* the hole it was called to
close. The full re-walk has the mirror-image property, and that is the whole reason it wins —
`untracked` makes redoing an interrupted run free, so **the playlist itself is the cursor** and there
is nothing to persist.

**What it would take.** A persisted resume cursor, a two-clause predicate ("fully tracked *and* below
the cursor"), and an invalidation rule for a cursor whose video was deleted or went private — or,
equivalently, upgrading `libraryWalkVersion` to mean "the tracked set is a contiguous newest-first
prefix", which requires **every** out-of-order ingest path to clear it. Today that is
`fetchRecentUploads`; tomorrow it is whatever path is added next, and it is a standing invariant nobody
will remember. The saving is only the uploads pages — the shorts marking, `videos.list` and the
categories call cost the same either way, and `untracked` now runs before the shorts lookup so a
false-positive walk already costs nothing but pages — so ~36 units of a 10,000 daily grant, per
catch-up event.

**Two things not to reach for as cheap substitutes.** Don't add an early-stop predicate to
`listAllPages`; it is the same predicate with the same two bugs. And don't cap a forced walk with
`maxPages` — `'limit'` counts as complete, which records the version, and the window's floor is then
tracked, so the residual hole below the cap is unreachable for good. That is the bounded pager wearing
a hat.

**Where the arithmetic would change:** a vault of several channels above the page ceiling, where a
catch-up is 200 pages each rather than 40 — see the item below.

### Channels above the library walk's ceiling

`listAllPages` stops at `PAGE_LIMIT` (200 pages of 50), so a library walk reads at most **10,000
uploads**. That guard is not about channel size — it's there so a `nextPageToken` that failed to
terminate can't spend a whole day's quota — and 10,000 is far past anything but a news archive or a
label's back catalogue.

**What such a channel gets today:** its 10,000 most recent uploads, and the walk is recorded as
finished. The uploads playlist is newest-first, so what's missing is the oldest tail rather than an
arbitrary slice, and a `console.warn` plus the feed's own notice says so. Recording it as *unfinished*
was considered and refused: it would re-walk 200 pages on every single refresh, forever, and arrive at
exactly the same place — the bounded outcome is the only acceptable one.

**What changed with the catch-up:** such a channel now re-reads its 200 pages once per *gap* rather
than once per feed, since `windowSlipped` fires whenever its window has moved past the vault. At ~200
units that is 2% of a daily grant per catch-up, and it is the one place the bounded pager's arithmetic
above genuinely changes.

**If it ever needs doing properly:** `statistics.videoCount` is free and already in hand before the
walk starts, so a channel that large is knowable in advance. That's the natural place for either a
higher ceiling for the uploads playlist specifically, or a confirmation — though a confirmation
reintroduces the decision this feature exists to remove, so it should not be the first reach.

### The console's `Queries per day` is a request count, not the unit ledger

Measured 2026-09-09, and worth keeping because the obvious reading of that row is wrong and would
send the next person to audit the quota tile off a cliff.

**The reconciliation, exact.** Downlink's tile read 176 units. Cloud console → Quotas →
`Queries per day` read 83. Refreshing one already-walked channel — exactly two successful calls,
`channels.list` + `playlists.list`, no failures — moved the console to **85**, so it counts those two
at one apiece. Working the day backwards: 176 units − 100 for the day's single `search.list` (the
`Search Queries per day` row independently reported exactly 1) = 76 successful ingestion calls. And
76 + 1 search + 6 doomed 404s = **83**. Every request accounted for.

**So the row is metering requests.** The decisive point is the search: Downlink charges it 100 units
per Google's published pricing, and had `Queries per day` been denominated in units, that one call
would have put the day over 100 on its own. It sat at 83. A search costs that row **1**, and what
actually caps searches is the separate `Search Queries per day` row (value 100).

**Two consequences.** The console row cannot be used to audit Downlink's unit tally — they are not in
the same currency, and a tile reading roughly twice the console's number is the expected relationship
for any vault that has run a search, not a bug. And the six 404s *are* in that 83, which is how we
know they were served rather than rejected locally: see the `notFound` rule in CLAUDE.md for the bug
that was generating them.

**What is still unanswered, and is now nearly moot:** whether a served 404 costs a quota *unit* as
well as a request. This row can't say, because it isn't counting units. Downlink continues to follow
Google's **published** unit pricing rather than what this row implies — one console meter disagreeing
with the documented model is not grounds for rewriting `SEARCH_UNITS` or the tile. The `notFound`
rule removed the only failures Downlink was generating routinely, so what remains is exceptional and
worth at most a sentence if it ever proves otherwise.

### Choosing which playlists to ingest

Considered during the library-walk work and **deliberately not built.** Every playlist a channel
publishes is ingested, and one created later appears on the next refresh with no user action, which is
what Downlink has always done.

**Why:** most channels publish few enough playlists that the notes are not the problem, and a picker's
real cost is what it does to a playlist created *afterwards*. An allowlist silently ignores a new
podcast — the network-channel case, where a channel launches a new show as a new playlist — and tells nobody.
A denylist keeps re-adding whatever the user said no to as soon as the channel makes another one. The
third option, an allowlist plus a "3 new playlists not being ingested" count on the dashboard, is the
only one that's both exact and visible, and it is a lot of surface for a problem nobody has reported.
Note that the videos *inside* a playlist were the concern for exactly one kind of playlist, and that
part has since changed: a playlist the channel has **marked as a podcast** now ingests the videos in it
that the channel did not upload, because a collaborator's upload is in no uploads playlist and no Atom
feed and that is the only place it is visible — see CLAUDE.md, "A collaborator's upload lives on the
uploader's channel". For every other playlist the sentence still holds: only videos already in the vault
are recorded as members, so another creator's video in a curated playlist still produces no note.

**What that re-opens, scoped to podcast playlists only.** A creator who marks a curation playlist as a
podcast pulls other channels' videos in wholesale. No cap was added, and a cap is the wrong first reach:
The podcast that motivated it is *majority* collaborator-uploaded — seven of its nine episodes — so any cap
tuned to catch abuse breaks the motivating case. If this ever bites, the signal to reach for is the
podcast designation being the publisher's own claim about their own show, not a count.

### A per-item link/unlink door

The episode↔video pass links a video once, on evidence, and never re-scores it; a pair it declined
(titles that share nothing, a video published a month after its audio) stays unlinked until someone
writes the `episode` key by hand, and a link the user removes stays removed because the manifest
stamp says Downlink already had its turn. Both are the right defaults, and both want a door: link
this video to that episode, or unlink it and clear the stamp so the pass may try again. No surface
fits today — the feed settings modal is per feed, and Preview is a preview, not an editor. The
natural home is the per-feed view under Views, where a row per episode has room for a video column
and a picker beside it. Until then the video note's `episode` key is the door.

**That door now does more than write one key.** A hand-made link is a cut point for `alignBySequence`
(CLAUDE.md, "A video is linked to the episode it is"), so two of them establish a correspondence and
every video consistent with it is suggested. That turns this from a per-item chore into the way a
user teaches Downlink a show whose two sides share no text at all — which raises what the door is
worth building, and means it should sit next to whatever surfaces the resulting suggestions.

### Opening boilerplate is measured only over the in-window episodes

A video↔episode match on a shared opening run has to beat the longest opening two of the show's own
episodes share, so a standing intro sentence can't match every video to every episode (`openingBoilerplate`
in `episode-video-match.ts`). That guard reads `PreparedEpisode.words`, which `syncEpisodeLinks` fills
only for episodes inside some video's published window — so a show publishing less often than
fortnightly can present **fewer than two** of them, and then the guard is 0 and does nothing.

**Why it wasn't fixed here.** The case it leaves open is a show with one episode in a fourteen-day
window, where the uniqueness rule already leaves exactly one candidate and the outcome is a strength-1
suggestion a person reads in Downlink Review. The fix is to sample the newest `FOOTER_SAMPLE` episodes'
show notes the way `recurringVideoIds` samples their bodies, and hand the run in through
`MatchOptions` beside `footerVideoIds` — which costs ten `readSection` calls per pass (cheap, since
those bodies are in Obsidian's read cache by then) to guard a case that can't currently produce a wrong
*write*. Do it if a suggestion ever lands on the wrong episode of a monthly show.

### Two gaps in positional link inference

`alignBySequence` pairs the videos and episodes left between confirmed links. Two things it doesn't do:

**A declined suggestion blocks its segment.** Declining stamps the video keyless, which is the state a
hand-removed link leaves and which the pass skips — so that video is neither a cut point nor free, its
segment comes out with one fewer video than episodes, and the whole segment is refused. Safe, but one
decline holds up its neighbours. The fix is to treat a declined video as a cut point whose episode is
unknown, which means teaching the segment walk to tolerate a one-sided cut: the episode across from it
has to be consumed without being paired.

**Nothing re-examines a textual match that was wrong.** The alignment only ever sees videos that scored
nothing, which is what guarantees it can't overrule evidence — but it also means a prose or
contained-title match that landed on the wrong episode is never contradicted by a positional reading
that would have been right. Correcting one is still a hand edit. Reversing the precedence is not the
answer; surfacing the disagreement might be, if a review row could say "the sequence disagrees with
this".

### Item links for playlists not marked as podcasts

Every picker filters on `is-podcast: true`, so a channel that mirrors a show without ticking the
Studio checkbox — or one whose videos sit in the uploads playlist and no playlist at all — never
gets the item-level pass. The matching would work unchanged; what's missing is a way to say "this
playlist (or this whole channel) mirrors that show" without YouTube's flag. That is a container-level
choice first, and the item links follow from it exactly as they do today.

**The stakes rose when the same flag became an ingestion gate.** A channel that mirrors a show without
ticking the box now loses more than item links: any episode a collaborating channel uploaded is not
ingested at all, because the podcast designation is what authorises reading that playlist. The gate was
chosen because it is the publisher's own assertion and therefore defensible against the
uploads-playlist rule; a hand-made "this playlist mirrors that show" link would be an assertion too,
and arguably a stronger one. Wire that in here if this container-level choice is ever built.

### One video, two channels, two notes

A video published by two channels a user tracks gets a note under each — see CLAUDE.md, "A
collaborator's upload lives on the uploader's channel", for why that is the decision rather than an
oversight (a file has one parent folder; a shared note would leave one channel's archive incomplete;
first-come-wins would make the vault depend on add order). The two notes are unaware of each other.

**What could be built, and what it must not break.** Linking them the way a podcast and its YouTube
simulcast are linked would make the relationship legible, and `uploaded-by` already names the other
channel. What it needs first is a cross-feed identity for a source id: the manifest has `getByFeedUrl`
and a path index and nothing keyed by `sourceId`, and `dropDuplicateItems` deliberately keys on
`feedUrl + sourceId` because two records under one feed are Downlink's own doing while two under two
feeds are not. Any index added here must not quietly turn the second kind into a duplicate to be
trashed. The same question covers one podcast served by two RSS feeds, which Downlink already
duplicates today, so it should be answered once for both rather than for YouTube alone.

### Private, unlisted and members-only videos

Nothing here is built, and no user has asked for it yet. Recorded 2026-10-11 so a request starts from
what was checked rather than from the assumption that a signed-in account unlocks all three. It unlocks
two of them, and only on the user's own channel. **Build on demand.**

**Members-only videos, on any channel.** A viewer's OAuth cannot prove membership. `members.list`, the
only memberships endpoint, must be authorised by the channel's *owner* under
`youtube.channel-memberships.creator`, with access arranged through a Google representative; nothing
lets a viewer ask "am I a member of this channel?". It doesn't need to, because the gate is on playback,
not metadata. Checked against Linus Tech Tips: the derived playlist `UUMO` + the channel id's tail
answered `feeds/videos.xml?playlist_id=` with fifteen members-only videos and no credentials, and a
developer report (google-api-python-client #2648) has `videos.list` returning a members-only video's
full metadata to an API key while `search.list` omits them. The same check found the channel's Atom
feed **leaves them out**: six members-only uploads dated inside its window weren't in it. **The open
question is the library walk**: whether `playlistItems.list` on `UU…` includes them under a key is
untested, because no channel in the dev vault has any (every `UUMO…` there answers 404). One unit
against LTT's `UU…` settles it. No resource carries a members-only field (`snippet.publishedAt`'s
description mentions the case and nothing else), so `UUMO…` membership would be the only marking: a
derived id that has to earn its place the way `UUSH…` does, adding a marking only and degrading to an
absent answer. Captions stay out of reach, since `captions.download` needs ownership. And the product
question comes before the API one: a creator's paywalled catalogue listed in someone else's published
vault is public data, but it may not be what either party wants.

**Private and unlisted videos, on the user's own channel.** Only a request the owner authorised returns
a private video. Under the key, the uploads playlist lists a private upload as a placeholder, which
`playlistItemVideo` drops on `status.privacyStatus`, and `videos.list` returns nothing for it. An
unlisted video never appears in the Atom feed; `videos.list` returns one to a key when its id is known,
and the uploads playlist is believed to omit it unless the owner asks (unverified). The credential
already exists: the caption connection's `youtube.force-ssl` covers reads, and it is the user's own
client in the project that holds their key, so the quota pool is the same. What's missing is any
ingestion call made with the bearer, since every one goes through the key today. Google's docs don't say
outright that the owner's `playlistItems.list` on `UU…` returns private and unlisted items, so probe the
connected channel before building. Four things the design has to answer first:

- **Obsidian Publish.** Publishing a vault is a headline use case, and it would put the titles and
  descriptions of videos the owner deliberately hid on the public web. Opt-in per feed at minimum, and
  probably a folder of their own that a Publish configuration can exclude.
- **`privacy-status` is written once.** It comes from `withVideoDetails`, which looks a video up only
  until its `detailsVersion` is current, so a note ingested while private keeps saying `private`
  after the video goes public. Owner ingestion makes that key volatile for the first time, and the
  item-level "static facts only" rule has to be revisited for it.
- **Scheduled videos.** A scheduled upload is private until `publishAt`, so its note appears before
  release, which is useful for preparing show notes. But `snippet.publishedAt` moves to the moment a
  private video is made public, so the date a note was created with is not the one it ends up with
  (see `note-dates.md`).
- **The weekly reconnect.** At Testing status the connection lapses every seven days, so private
  ingestion stalls between reconnects. A video that went public in the meantime still arrives by the
  ordinary path, so the cost is the private ones only.

**Other channels' private and unlisted videos stay out.** A private video can be shared with named
accounts, but nothing in the API documents returning it to them, and another channel's unlisted video
is reachable only by an id the user already has.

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

### Hashtags in the two places that still leak them

A publisher's `#hashtag` in a YouTube description is now a link to YouTube's own hashtag page rather
than a tag in the user's vault — see CLAUDE.md's Tags section for why those two things are not the
same character doing the same job. A chapter title's is escaped, `\#hashtag`, since 1.0.2. Two other
paths can still put a bare `#token` into a note body, and each was left alone deliberately rather than
missed:

**A plain-text podcast `<description>`.** `descriptionBody` escapes nothing for podcasts, on the
reasoning that a `<description>` is HTML by convention and Obsidian renders embedded HTML natively.
Many are plain text, and a hashtag in one becomes a tag. **Linking out is the wrong fix here**: it is
not a YouTube hashtag, and there is no directory it points at that Downlink could name without
inventing one — so the answer is escaping, which reopens the question of whether a backslash reads
acceptably in the body. Worth doing when someone reports it; the volume is nothing like YouTube's,
where hashtags arrive twenty at a time.

**Transcript speech.** `escapeSpeech`'s `LINE_START_MARKER` matches `#{1,6}\s`, so it catches a
heading and not `#hashtag`, and a mid-speech `#` was never in scope — the one-line invariant makes
markdown *blocks* impossible, not inline tags. Rare in practice: a speaker says "hashtag blessed",
they don't pronounce the glyph, so this only bites on a transcript whose author typed one in.

Both waited on one question: what a neutralized hashtag should look like when there is no link to turn it
into. **Chapter titles settled it: a backslash**, which Obsidian doesn't show in reading view. `escapeHashtags`
in `src/utils/hashtags.ts` is what they use. What's left for each of these is its own: a podcast description
may be HTML, where a backslash inside a tag's own markup would be shown or break it, and a transcript's
reader has to take the backslash off again, as `parseChaptersTable` does.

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
and never was. Since 2026-10-07 it is also only ever a *play*: the player attaches nothing until a
gesture (see `.claude/rules/media-playback.md`), so a note opened and closed sends no request to be
counted at all. Before that, Chromium's default `preload` fetched metadata on every note open, which
a redirect prefix cannot tell from a download.

So the work is **asking OP3 to map the `obsidian/` token** in their app identification, which is a
conversation with an open-source project rather than a code change, and close to accurate for as
long as Downlink is the main thing streaming podcasts inside Obsidian.

One media request *does* carry Downlink's own User-Agent now: a **download** (opt-in, see
`.claude/rules/media-downloads.md`) is made by Downlink's own Node request rather than Chromium's
loader, so it arrives as `Downlink/<version> (…)`. That is also the one request that is honestly a
download — the whole file is fetched — so a prefix counting it as one is counting correctly.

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

### A "remove this feed" command — refused

Considered twice and refused twice, most recently 2026-10-07, when an opt-in "also move this feed's
notes to the trash" switch on the stop-monitoring confirmation was built and pulled the same day.
**Downlink does not delete notes, and does not offer to.** A feed's notes are the user's archive —
the product is the archive — and the one thing that removes them is the user, in Obsidian, where
deleting a note or a folder is core behaviour that needs no help from a plugin. A delete command,
however hedged, is a surface on which the wrong click empties a library; the identity proof `fileOf`
gives makes it *safe* to build, which is not the same as a reason to.

What a user actually wants when they ask for this is "stop polling it", and that has an answer that
isn't deletion: **Pause feed**, the last setting in a feed's settings, which the dashboard row
reports with a "Feed paused" button leading back to it. Stopping a feed outright is deleting its
show or channel note, which drops the registration and nothing else. The one file-trash in Downlink
remains `dropDuplicateItems`, for twins Downlink itself created; don't add a second.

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

### `<generator>` as a hosting-provider fallback

`hosting-provider` is read off the newest episode's enclosure URL against the opawg hosts list and
nothing else, so a show whose audio sits on an unlisted CDN gets no key even when its `<generator>`
says `Libsyn WebEngine 2.0`. The tag is tempting as a fallback and refused for now: its values are
freeform (`https://www.spreaker.com`, `Anchor Podcasts`, a WordPress plugin's name and version), so
using it means a second heuristic table, and once two sources feed one key nothing on the note says
which one produced the value. If it's ever built, it should write only where the enclosure matched
nothing, and the rule file should say so. See `.claude/rules/hosting-provider.md`.

### `<podcast:podping>`

Notify users when a podcast they follow goes live, and surface it in a dashboard health section.
The `podping` flag is already ingested onto show notes; the notification side is the work.

The dashboard's YouTube API tile is the first tenant of that idea — quota spent today plus the
outcome of the last call, from `src/feeds/youtube-api-health.ts`. A podping equivalent would be a
second tile rather than a second surface.

---

## Views

### Per-feed channel dashboard

A full-width view for one channel or show. The channel banner (`banner-url`) is **already ingested**,
and Preview now draws it as a header strip above the avatar on the channel card, with the crop
following the pane's width and the uncropped upload one keypress away in the artwork viewer (see
CLAUDE.md, YouTube ingestion). A dedicated view would carry the same strip at the desktop crop across
its top, over the listing of videos the panel refuses to show — the width this image was made for.

### Playlists view

A view of a channel's playlists modeled on YouTube's own Playlists tab. The browsing half is done: the
`Playlists` folder note carries a `base` block listing the playlists as cards (see CLAUDE.md, "A folder
note carries its own Base"). What a dedicated view would add over the block is the tab's own header —
the channel's banner and avatar over the grid.

### Playlist view

A view for a single playlist, showing its videos in playlist order. The playlist note's own `base`
block lists its videos, but only by date: a video note carries no position within the playlist.

**There is no longer an ordered list to fall back on.** Membership moved onto the video note as a
`playlists` key (see CLAUDE.md, YouTube ingestion), and a flat list of playlists cannot carry a
position within any one of them; the `videos` list that used to hold YouTube's own ordering is gone.
Index-aligned position lists were considered and refused — that is the `person-name`/`person-role`
shape, and it would re-grow the YAML the inversion existed to shrink, on thousands of video notes
instead of dozens of playlist notes. Nothing depended on the order when it went: all three readers
deduplicate into a `Map` or a `Set`.

So this view fetches order rather than reading it. `playlistItems.snippet.position` rides free on the
enumeration call `fetchPlaylistVideoIds` already makes, which is the cheapest source either way — and
unlike a stored position it cannot go stale against a playlist the creator has reordered since.

### Durations on a channel's page in the Add-feed picker

A search result opens to a page that lists the feed's episodes (see CLAUDE.md, feed search). A
channel's page lists its Atom feed — the ~15 newest videos, with no duration, because the feed
carries none — and it does so at zero quota, which is the whole reason it's the feed and not the
Data API: the list loads on a dwell, and a fetch triggered by looking at something for 300ms is a
cost nobody pressed a button for.

Durations would come from `videos.list` with `contentDetails` for the feed's ids — one call, one
unit, since the feed never exceeds the 50-id cap — and the uploads playlist could extend the window
past fifteen at a unit per page. Both are cheap; neither is free, and the YouTube search's own
`submitPrompt` exists precisely so a spend is stated before it's made. Deferred until the page has
been used enough to say whether a runtime column is what's missing from it, and if so, behind the
same kind of visible gesture (a "Load details" row, say) rather than on the dwell.

### Refinements to the update review

The review view (`src/ui/review-updates-view.ts`) covers what it needs to; four things were
considered during its design and deliberately left out.

**No "adopt or recreate" row for a disowned note.** When a record's path holds a note that can't
prove it's the record's — the user's own `index.md` made after deleting Downlink's, a note of theirs
sharing a tracked name — `DownlinkManifestStore.fileOf` leaves the note alone, drops the record, and
the next refresh recreates Downlink's note beside it as `Title 2.md`; "Repair note tracking" reports
the count. The alternative was a seventh review kind offering each such note as a choice: adopt it
(stamp the id, take it over) or recreate beside it. Left out because the case is rare, the
recreate-beside outcome is already the safe one, and a note that merely lost its `downlink-id` is
handled without asking (`carriesSource` re-stamps it off `guid` / `video-url` / `feed-url` /
`playlist-id`). If it's asked for, the shape is `PendingUpdate.apply` / `decline` as the links kind
uses, with adopt as the accept — and adopt must never be the default, since it writes frontmatter
into a note the user made.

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

### HLS audio as a track, and seamless switching inside one HLS playlist

Preview's audio/video toggle switches between the two sources an episode *publishes* — its
`<enclosure>` and its `<podcast:alternateEnclosure>` — by rebuilding the media element and carrying
the playhead and play state across. The switch is continuous to the listener, but it does rebuffer.

A master playlist usually carries an audio-only rendition beside its A/V variants (Buzzsprout's
does: `audio/index.m3u8`, AAC at 192 kbps, listed as an `EXT-X-MEDIA` group and as a variant of its
own). Playing it is easy — hls.js drives an `<audio>` element from a media playlist as readily as a
`<video>` from a master. **Decided against on 2026-10-08**, when the reference case in SPEC.md showed what
that rendition is: the HLS package is built from the video upload, so its audio is the *video's
soundtrack* — 1:56:38, like every video rendition, against the MP3's 1:52:06 — and the transcript
and chapters are timed to the MP3 (`SPEC.md` → "The video can be a different edit"). An HLS-audio
track would make the toggle self-consistent while both of its ends disagreed with the transcript,
and it would bypass the enclosure, which is the canonical file every podcast app and analytics
prefix counts. If it's ever built, `fromEnclosure` already says which track the timed sections
follow and `evaluateEditMismatch` would flag the new track the way it flags the video.

What's in the way of it, and of the genuinely seamless version (`hls.currentLevel` dropping the video
track without touching the timeline):

- **It can't be known in advance — except that Downlink now reads the master playlist at ingest.**
  Whether a manifest has an audio-only rendition is only visible after `MANIFEST_PARSED`, so the
  track would have to appear mid-playback on some episodes and not others — a control that
  materializes a second after the user hits play — or be discovered by a media-host fetch at ingest
  and written to the note. That fetch was refused as "one request per HLS episode on every refresh";
  since 2026-10-09 `syncHlsDurations` makes it **once per episode**, to measure the video's length
  (SPEC.md → "The video's own length is measured, once"), and the master it reads already lists the
  audio-only variant (`pickVariant` sees it and passes it over). So discovery would cost nothing new:
  record it from the same response. That removes this blocker and only this one. The two below,
  and the decision above against an HLS-audio track at all, stand.
- **hls.js drops the audio-only variant from `hls.levels` in a mixed master** (1.6.17,
  `level-controller.ts`, "remove audio-only and invalid video-range levels if we also have levels
  with video codecs"), so `currentLevel` can't reach it. It would have to be loaded as a source of
  its own, which is the rebuild-the-element switch the toggle already does.
- **The element problem got smaller, and is still a problem.** Staying seamless means staying in the
  same `<video>` element, which then has no video track to show. That used to be the harder half:
  collapsing a `<video>` element to its control bar depended on how Chromium sizes native media
  controls in a short element, which is undocumented and has no guarantee across Electron versions.
  The transport is now Downlink's own and lives outside the stage, so a video element with nothing to
  show could simply be covered by the episode's artwork the way an audio track already is. What's left
  is the discovery blocker above, plus the question of what an audio-only rendition does to hls.js's
  own recovery paths — enough that this still isn't a small change.

### Audio that differs from its own transcript

The edit-mismatch notice judges the alternate track against the enclosure. It deliberately doesn't
judge the enclosure against the note's `duration-seconds`: a wrong `<itunes:duration>` is common
enough that the notice would fire on feeds with nothing wrong. But dynamic ad insertion into the
enclosure itself — a pre-roll stitched into the MP3 a listener is served, after the transcript was
made from the clean master — shifts every timecode by the ad's length, and nothing in Downlink can
see it. What it would take is a reference that's trustworthy: a transcript's own last cue is one
candidate (the reference case's ends at 1:52:00 against a 1:52:06 file), a chapters file's last start another,
both only lower bounds. Until one is good enough to act on, the enclosure is taken as the thing the
transcript describes.

### Preview: a linked YouTube video as the episode's video track

An audio-only RSS episode with a `youtube-videos` link already has a picture: the video note's embed.
The audio/video switch could offer it as the episode's video track where the feed publishes none.
What's in the way is that the switch is built on `<video>`/hls.js elements (SPEC.md) with one
transport, one playhead and one play state carried across; a YouTube embed is an iframe with
YouTube's own controls, no playhead Downlink can read, and no way to resume at the audio's position
without driving the embed over the interface the panel already refuses to drive. So it would be a
third kind of track rather than a third source for the existing one, and a switch whose two ends
behave differently is worse than one that isn't drawn.

### Local downloads: what shipped, and what's left

Shipped 2026-10-09 on the `local-downloads` branch, podcasts only: two opt-in switches under
Settings → Advanced (episode files; artwork) with per-feed inherit dropdowns, a confirm modal on
turning either on from either door, a `Downlink Media` folder mirroring the feed folders (or
Obsidian's own attachment location), the note bound to its file by a `media-file` / `image-file`
frontmatter wikilink, a bounded pass at the end of each refresh for the episodes that refresh created
(never a show's first ingestion — that is its catalogue, and the button's), a per-show "Download back
catalogue" button with a size estimate, and Preview opening on the file when it is there, whichever
track it is, with the stream as its fallback. The design and every rule it rests on are in
`.claude/rules/media-downloads.md`.

What was deliberately left for later, each waiting on someone to want it:

- **Non-HLS `<podcast:alternateEnclosure>` files** — a plain `video/mp4` beside an audio enclosure. A
  third switch, the same pass; the enclosure is what shipped because it is the file the chapters and
  transcript are timed to and the one every podcast app receives.
- **Chapter art.** The URLs live in the `# Chapters` body table, which only an Accept-mode chapters
  update ever rewrites, and `httpUrl` drops vault paths from that column — so it needs a manifest-held
  URL→file map that Preview consults rather than a table rewrite. Dozens of files per episode, often
  the same image repeated. Until then a chapter's image is fetched from the publisher as it comes up,
  the one request playing a downloaded file still makes; PRIVACY.md says so.
- **`Range` resume** on a partial. Today a download cut short starts over; the partial lives under the
  plugin's own folder and is swept at startup.
- **A Review kind for `media.sourceMovedAt`.** An `enclosure-url` that changes after download is
  recorded and never re-fetched — the archive is the as-published file, and dynamic ad insertion means
  the bytes differ per request anyway. It would be a `links`-style comparison row, not a diff.
- **Re-downloading a show cover that changed upstream**, the same question one file over.
- **Proxies.** Node's `https` ignores the system proxy where Electron's `net` honours it, so a user
  behind a corporate proxy may see streaming work and downloads fail. `HTTPS_PROXY` support is the fix.
- **Moving a sibling file with its note** under the attachment-location mode's "same folder as current
  file" option. Reorganize moves no media today; the link still resolves, so nothing breaks.
- **YouTube artwork** — thumbnails, avatars, banners — is excluded by decision rather than by omission
  (2026-10-08): a channel's art can't "go down" the way a podcast host can, and it keeps the feature
  clear of YouTube's terms on downloading content. Video files are refused outright: no API path, and
  channel owners have YouTube Studio and Takeout.
- **The download pass outside the refresh loop.** `syncMediaDownloads` is awaited at the end of
  `refreshFeed`, and `refreshEach` awaits one feed after another, so several opted-in feeds due at
  once can each hold the next feed's metadata ingestion for up to the pass's ten-minute budget.
  Detaching it means the Notice clause and the `media-downloaded` activity record move into the pass,
  with the lane (`isBusy`) still keeping two from running at once. Waiting on a vault where the wait
  is felt: with only new episodes reaching the pass, it is usually empty or a file or two.

### Saving downloads without direct filesystem access

Intended for the release after 1.0.2. Obsidian's review of 1.0.2 has one warning left: "Direct
Filesystem Access: uses the Node.js `fs` module … Can read and write any file on the system." It's
accurate, and the README explains it, but it's an off-putting line for someone deciding whether to
install. Local downloads are the only thing in Downlink that uses `fs`.

`fs` is there because an episode can be over a gigabyte and has to reach the disk in pieces.
Obsidian's own `DataAdapter.appendBinary` (since 1.12.3, so in every version Downlink supports) does
that now. Everything downloads touch is inside the vault, the partials included, so the adapter can
reach all of it: `appendBinary` for the body, and `exists`, `stat`, `mkdir`, `rename`, `remove` and
`list` for the rest. The request itself stays on Node's `http` and `https`, which the review doesn't
warn about.

What to settle on the way:

- **The free-space check goes.** Nothing in Obsidian's API answers what `statfs` does, so a full disk
  is found partway through a download, not before it. The partial still has to be removed when it is.
- **Appends share a queue with the vault's other writes.** Both 1.13.4 and 1.16.2 run each append
  through the adapter's queue, so the response has to be gathered into pieces of a few megabytes
  rather than appended as it arrives, and paused while each is written, or a fast server fills memory.
- **Moving a finished file across disks.** `moveIntoVault` copies when a symlinked config folder puts
  the partial on another disk. Check what `adapter.rename` does there before dropping that.

Test it with a file over a gigabyte, a dropped connection, a cancel and a full disk, on 1.13.4 as well
as the current version. The review's two recommendations would stay (listing the vault's files, and the
clipboard for the copy buttons), and whether they hold the score below full is unknown.

---

## Docs

### Browsing with "Readable line length" on needs no advice

A note carrying a Bases block runs full width under that setting on its own — `downlink-base` in its
`cssclasses`, uncapping the four rules the setting works through (see styles.css). So a "turn Readable
line length off to browse your vault" best practice is not needed; the docs should instead say that the
class exists and that a user's own snippet can style those notes through it, the way `folder-note` is
offered.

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
  © 2026 Awdio LLC. Licensed under GPL-3.0.
</p>
