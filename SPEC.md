<p align="center">
  <img src="./media/logo.png" alt="Downlink" width="300">
</p>

# HLS specification

How Downlink ingests, selects, and plays HLS video published through the Podcasting 2.0
`<podcast:alternateEnclosure>` tag — and what it deliberately doesn't do.

This is the contract, not a tour of the code. Where a rule exists because of something specific about
HLS, Chromium, or the tag, the reason is stated: a rule whose reason is lost gets "simplified" away by
the next person to read it.

---

## Why HLS is here at all

A podcast's `<enclosure>` is one file at one bitrate. That is fine for audio and bad for video, where
the same episode has to serve a phone on cellular and a desktop on fibre. HLS solves it by publishing
a **master playlist** (`.m3u8`) listing several renditions, and letting the player move between them
as conditions change.

Podcasting 2.0 carries it in `<podcast:alternateEnclosure>`: an episode keeps its standard
`<enclosure>` — because that's what every podcast app in the world can play — and hangs the richer
sources off it as alternates. **One episode, two shapes.** That is the fact the whole implementation
is organized around.

---

## Ingestion

### What is read from the feed

`parseAlternateEnclosures` in `src/feeds/podcast-rss-parser.ts` reads every
`<podcast:alternateEnclosure>` under an `<item>` into `PodcastAlternateEnclosure`:

| Field | Source | Notes |
|---|---|---|
| `type` | `@type` | **Required.** An alternate with no type is dropped — it can't be classified, and guessing would be worse than skipping. |
| `sources` | `podcast:source/@uri` | Every source, in document order. |
| `length` | `@length` | Ingested; not read by playback. |
| `bitrate` | `@bitrate` | Ingested; not read by playback. |
| `title` | `@title` | Ingested; not read by playback. |

`@height`, `@lang`, `@rel`, `@codecs`, `@default` and `<podcast:integrity>` are **not** read. Nothing
in Downlink acts on them today, and per the Tags section of `CLAUDE.md`, a field earns its place on
its own merits rather than because it was free to parse.

### Namespace matching is exact

XPath resolution goes through the `NAMESPACES` map in `src/feeds/xpath-utils.ts`, where `podcast` is
bound to `https://podcastindex.org/namespace/1.0` — matched as a literal string. A feed declaring the
namespace at any other URI (an `http://` variant, a trailing slash) parses as valid XML whose
`podcast:*` tags Downlink then finds none of.

**This is the first thing to check when a feed's alternates come back empty**, before suspecting the
selection logic. It is a silent, total failure: no error, no warning, just an episode that looks like
it has no HLS.

### What is written to the note

`refresh-feed.ts` flattens the alternates into two **index-aligned lists** in the episode note's
frontmatter, keeping only the first source URI per alternate:

```yaml
alternate-enclosure-type:
  - application/x-mpegURL
alternate-enclosure-url:
  - https://…/manifest/video.m3u8
```

Flat lists rather than an array of objects because Obsidian's property type inference doesn't
understand the latter — the same reasoning as categories and funding on channel notes. Only the first
source is kept because it's the only one selection ever reads; the rest are mirrors of the same
stream.

### Playback reads the note, never the feed

This is the consequence that catches people. `active-note-sync.ts` rebuilds a `PodcastEpisode` from
the **note's frontmatter** and hands it to Preview — the panel never touches the network and never
re-parses the feed. So:

- An episode ingested before Downlink wrote these keys has no HLS until the feed is refreshed.
- Hand-editing the frontmatter changes what plays. That's the user's note and their call.
- The two lists are read back by index (`parseAlternateEnclosures` in `active-note-sync.ts`), so an
  edit that removes an entry from one list and not the other misaligns the pair. Entries whose type
  or URL is missing or non-string are dropped rather than paired up wrongly.

---

## Selection

`selectPlaybackTracks` in `src/utils/enclosure-selection.ts` is the single answer to "what can this
episode play". It is a pure function: no DOM, no network.

### An episode is two tracks, not one source

Everything an episode publishes is sorted into an `audio` slot and a `video` slot:

1. The standard `<enclosure>` claims whichever slot **its own mime type** names. It's the canonical
   source — the one every podcast client plays — so it gets first refusal.
2. The alternates fill what's left: an `application/vnd.apple.mpegurl` or `application/x-mpegurl`
   alternate into video, a typed `audio/*` alternate into audio.

Either slot may be empty. Both empty means nothing is playable, and Preview says so.

**HLS is classified as video.** The mime type says nothing either way — HLS carries audio-only streams
perfectly well — but a publisher who goes to the trouble of shipping an adaptive stream beside their
enclosure is shipping the picture. If that assumption ever needs revisiting, it's this rule.

**Alternates are matched on their mime type's own prefix** (`audio/`, `video/`), not through the
`classifyKind` helper, which answers "audio or not" and so reads anything unrecognized as video. That
default is right for the standard `<enclosure>`, where a missing type is a malformed feed; it is wrong
for a list being searched, where it would match a subtitle file and offer the reader a toggle to it.

### The video hierarchy

Two video sources can compete — an HLS alternate and a standard mp4. HLS wins by default; the
**Settings → Prefer standard video over HLS** toggle inverts it.

The setting decides only *which of two video sources* wins. It never decides whether video is chosen
at all, and it has no effect on an episode with only one video source.

### Fallback

The losing video source becomes the winner's `fallback` — but **only when the winner is HLS**. hls.js
giving up is the only code path that ever reaches a fallback; a plain mp4 that fails to load fails
inside the media element with nothing to hand off to. Attaching a fallback the other way round would
be a promise nothing can keep.

The fallback is always the **same kind** as the source it backs. A failed HLS video falls back to
video, never sideways into the audio track — silently swapping what the user is watching for
something else is worse than the failure.

---

## Playback

### Chromium has no HLS

Obsidian runs on Electron/Chromium, which — unlike Safari — cannot play `.m3u8` natively. HLS
therefore requires **hls.js**, which uses Media Source Extensions to feed segments into the element.
`MediaPlayer.attach` tries three things in order:

1. `canPlayType('application/vnd.apple.mpegurl')` — honored if Downlink ever runs somewhere with
   native support. Not expected on desktop.
2. `Hls.isSupported()` → attach hls.js.
3. Neither → treat it as unrecoverable and take the fallback.

### Error handling

Non-fatal hls.js errors are ignored; the library recovers on its own. Fatal ones get **two** retries
(`MAX_FATAL_RETRIES`), by type: `NETWORK_ERROR` → `startLoad()`, `MEDIA_ERROR` →
`recoverMediaError()`. Past that, or for any other fatal type, playback falls back and the user gets a
`Notice` saying so — a stream that dies silently reads as Downlink being broken.

---

## One stage, one transport

Everything playable fills the same fixed 16:9 stage (`.downlink-preview-stage`): a podcast video, an
audio track's cover art, a YouTube embed. `object-fit: contain`, letterboxed against the stage's own
background, so a square podcast cover centers in it rather than being cropped to fill it.

This is what stops the panel changing height with whatever a given episode publishes. A native
`<audio>` widget is a ~54px strip; a `<video>` element is a 16:9 rectangle; the two together made an
audio episode and a video episode look like two different panels.

The stage is a **grid with every child in the same cell**, not a flow. The media element and the
poster stack rather than following each other, so an audio track's `<audio>` element — which has no
`controls` attribute and is `display: none` — takes no space, and the artwork fills the box.

### The controls are Downlink's

`MediaPlayer` draws its own transport rather than setting `controls` on the element. Two reasons, and
the first is the one above: the native audio widget and the native video overlay are different shapes
and different heights. The second is that neither can be themed, so a vault's accent color stopped at
the edge of the player.

| Control | Icon | Notes |
|---|---|---|
| Scrubber | — | `accent-color` fills a native range's track up to the thumb, which is the filled-progress look, themed, without restyling a control core also uses |
| Elapsed / remaining | — | Tabular figures. The right-hand readout is click-to-swap between time remaining and total length |
| Skip back | `rotate-ccw` | Interval drawn inside the arrow |
| Play / pause | `play` / `pause` | Larger than the rest — the one control anybody reaches for without looking |
| Skip forward | `rotate-cw` | Interval drawn inside the arrow |
| Speed | `gauge` | Obsidian `Menu`, 0.5x–2x, current rate checked and printed beside the glyph |
| Volume | `volume-2` / `volume-off` | Button mutes; slider beside it sets the level, and moving it off zero unmutes |
| Fullscreen | `maximize` / `minimize` | Video only |

The scrubber seeks on **release**, not on `input`: seeking once per pixel dragged makes an HLS stream
fetch segments it is about to be asked to throw away. The labels still track the thumb while it moves,
so the drag reads as live.

Fullscreen takes the **whole player**, transport included. Fullscreening the `<video>` element alone
hands the viewer Chromium's own overlay and none of these controls.

Playback rate, volume and mute live on the player rather than on the element, so they survive the
element being rebuilt (see below). Chromium resets `playbackRate` when a new source loads, which is
why it is re-asserted on `loadedmetadata` and not only at mount.

### Skip intervals are settings

`skipBackSeconds` (default **10**) and `skipForwardSeconds` (default **30**), each offering 5/10/15/30
under Settings → Playback. The asymmetry is the podcast-app convention: back is for catching a
sentence you missed, forward is for clearing an ad read.

The player reads them through a callback (`MediaPlayerOptions.skipIntervals`) at click time rather
than capturing them at load, and a change is pushed into an open panel by
`plugin.refreshPreviewSkipIntervals()`. Both exist because the interval is drawn *inside* the button:
a player still reading "30" while it jumps 10 reads as the setting not having taken.

### YouTube keeps YouTube's controls

A YouTube video is an iframe embed, and it fills the same stage — so the frame matches everything
else. Nothing is drawn beneath it. Driving an embed from Downlink's transport means talking to it over
an interface YouTube doesn't guarantee, and the failure mode is a player that goes dead the day they
change it.

---

## The audio/video toggle

When an episode has **both** tracks, Preview draws a switch under the player and the artwork: an `ear`
glyph on the left for audio, Obsidian's own `ToggleComponent` in the middle, an `eye` glyph on the
right for video. Off is audio, on is video. The playing end's icon is drawn in `--text-accent`,
matching the color the switch's knob carries when it's on.

It is core's component rather than a hand-rolled switch so that it inherits the vault's theme —
including whatever a user's snippet does to toggles app-wide. Nothing in `styles.css` touches
`.checkbox-container`; restyling it is how a plugin ends up fighting the user's theme.

The flanking icons are the switch's label, and they're clickable: an icon that names one end of a
switch and does nothing when pressed is a dead target sitting beside a live one.

The control is never drawn for a single track. A control with one reachable state says nothing about
the episode except that it isn't the other kind, which the player above it already shows.

It has the band to itself. The panel's **lock** — which pins Preview to the current note so writing
notes on an episode doesn't tear the player down — is an icon button in the panel's top-right corner
instead: it governs the panel rather than playback, it's drawn in every mode, and it isn't
HLS-specific. See `CLAUDE.md` → The Preview panel is a preview. The `renderSwitch` helper that builds
the toggle stays shared, so the next switch matches this one rather than being invented again.

> **`ToggleComponent.setValue` fires `onChange`.** Verified against the installed `obsidian.asar`: it
> is guarded by `this.on !== e` and then calls `changeCallback`. So the handler carries its own
> `current` guard and returns on a no-op — without it, an icon click would re-enter the handler
> through the switch it just moved. And the switch must be seeded with `setValue` *before* `onChange`
> is registered, or seeding fires the callback.

### Defaults

| Episode publishes | Opens on | Toggle |
|---|---|---|
| Audio + video | **Video** | Yes |
| Audio only | Audio | No |
| Video only | Video | No |

`DEFAULT_TRACK` is **video**, flat — not derived from the episode's `<enclosure>` type. A publisher
shipping an HLS alternate beside an audio enclosure is shipping a show meant to be watched; the
enclosure is audio because that's the constraint every podcast app imposes, and Preview doesn't have
it. An earlier build read the enclosure type instead, which made an audio-first feed with video
alternates open on audio forever — precisely the case the toggle exists to serve.

`resolveTrackKind` corrects the default down to whatever the episode actually publishes, so the
default is a preference rather than an assertion.

### The choice is remembered on the view, not in settings

`preferredTrack` lives on `PreviewView`. Someone who switches a show to video means it about the show,
not about the one episode, and a toggle that snapped back on every navigation would have to be
re-flipped down the whole feed. It's a viewing mode for the session — not a preference worth writing
to `data.json` and syncing across the user's devices.

A remembered preference outlives the episodes that can't honor it: choosing video and then hitting an
audio-only episode plays the audio without forgetting the choice.

### Switching rebuilds the element, not the transport

A `<video>` element fed an audio-only stream is a blank rectangle, and Chromium offers no way to make
one element be both. So `MediaPlayer` owns the element — it takes a **host** element, not a media
element, because the element type is part of what a track *is* — and rebuilds it on every switch.

The stage and the transport around it are built once and stay put, which is part of what makes the
switch read as continuous: the controls don't flicker out and back, and the only thing that changes is
what's inside the stage.

Continuity is delivered where a listener actually perceives it:

- The **playhead** carries across, with half a second of slack so hls.js starting on a segment
  boundary doesn't trigger a pointless corrective seek.
- The **play state** carries across. Resuming is allowed under Chromium's autoplay policy because the
  switch comes out of the user's click, but the `play()` promise is still guarded — the fallback path
  reaches the same code with no gesture behind it.
- HLS resumes via hls.js's `startPosition` rather than buffering from the top of the stream and
  seeking, which would download segments nobody is going to hear.

It does rebuffer. It is continuous, not gapless.

### Artwork follows the track

Switching also redraws the episode's artwork, because the two tracks want different things in the
stage:

- **Video** — the picture is in the stage, so the episode art is demoted to a 64px thumbnail stacked
  above the show cover in the details band. A large still of the same episode would be showing the
  reader what they're already watching. Both levels stay reachable, and both still open the lightbox
  at full size.
- **Audio** — the most specific artwork level *is* the stage. It's the only thing on screen
  identifying what's playing, which is the job artwork does in every podcast app, and putting it where
  the picture would be is what makes the two tracks the same size.

`renderArtwork` does both: `thumbnailsOnly` drops the promoted image for video, and `primary`
redirects it into `MediaPlayer.posterHostEl` for audio. `renderEpisodeArtwork` picks per track. The
episode's artwork candidates are therefore held on the view (`episodeArtwork`) rather than being
consumed at load — a track switch has to be able to redraw them.

---

## Out of scope

**Seamless switching inside one HLS playlist.** Dropping the video track via `hls.currentLevel` onto
an audio-only rendition of the *same* master playlist is the genuinely gapless version, and it is
deliberately not built — see `ROADMAP.md` → Playback for the two blockers (it can't be known before
`MANIFEST_PARSED`, and staying in one `<video>` element leaves nothing to render). Don't reach for it
without reading that first.

**DRM / encrypted streams.** No EME, no key handling.

**Live streams.** `<podcast:liveItem>` isn't ingested; nothing here assumes a live playlist.

**Local downloads.** Streaming is the default and currently the only mode — see `ROADMAP.md`.

---

## Testing

### The reference feed

The Podcast Standards Project maintains a feed built specifically to exercise HLS video delivered
through `<podcast:alternateEnclosure>`. **This is Downlink's HLS test fixture:**

```
https://podcast-standards-project.github.io/hls-video/feed.xml
```

Add it through the dashboard as a normal podcast feed. Its shape, as published:

```xml
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" …>
  <channel>
    <title>HLS Video Podcast</title>
    <item>
      <title>"I've changed my mind on AI coding"</title>
      <enclosure url="https://media.transistor.fm/…/8ba0f3fb.mp3"
                 length="27892766" type="audio/mpeg"/>
      <podcast:alternateEnclosure type="application/x-mpegURL" length="0"
                                  bitrate="2500000" height="1080" lang="en"
                                  title="HD Video Stream" rel="alternate">
        <podcast:source uri="https://customer-….cloudflarestream.com/…/manifest/video.m3u8"/>
      </podcast:alternateEnclosure>
    </item>
  </channel>
</rss>
```

It is worth being precise about what this does and doesn't cover, because it is a single hand-built
episode rather than a survey of the ecosystem.

**What it exercises** — and it happens to be the exact case the toggle was built for:

- The canonical shape: an `audio/mpeg` enclosure with one HLS alternate. Audio and video tracks both
  populated, so the toggle renders.
- `type="application/x-mpegURL"` in **mixed case**, which is the real-world spelling and the reason
  `isHlsMimeType` lowercases before comparing. A case-sensitive match would classify this as an
  unknown alternate and silently lose the video.
- The `https://podcastindex.org/namespace/1.0` namespace URI, matching the `NAMESPACES` map exactly.
- `length="0"` on the alternate — ingested, ignored by selection, and must not be mistaken for a
  missing or zero-length stream.
- A real Cloudflare Stream manifest, so hls.js is doing genuine adaptive playback rather than serving
  a single canned rendition.

**What it does not cover.** These need a hand-built fixture or a second feed:

- More than one `<podcast:alternateEnclosure>` on an item.
- More than one `<podcast:source>` inside an alternate (Downlink keeps only the first).
- An `audio/*` alternate — so the "audio track came from an alternate rather than the enclosure" path
  is untested by this feed.
- A `video/mp4` enclosure alongside HLS, which is what actually exercises the fallback and the
  **Prefer standard video over HLS** setting. This feed's enclosure is audio, so its HLS alternate has
  no fallback attached at all — correctly, since there is no other video source to fall back to.
- Any failure path: a dead manifest, a 403, a mid-stream network drop.

The `[Dev] Load test episode (…)` commands cover several of these gaps against public-domain assets —
including `[Dev] Load test episode (Audio + video)`, which mirrors this feed's shape without needing
the network round-trip through ingestion.

### Manual checklist

Against the reference feed, after adding it and letting the refresh land:

1. The episode note's frontmatter carries `alternate-enclosure-type` and `alternate-enclosure-url` as
   one-entry lists. **If these are missing, stop here** — it's an ingestion or namespace problem, and
   nothing downstream can be right.
2. Opening the note shows the switch thrown right, the `eye` icon accented, and the episode art
   stacked as a thumbnail above the cover rather than filling the stage.
3. Video plays through hls.js. The Chromium devtools network panel should show `.m3u8` and segment
   requests, not one long media request.
4. Play to ~30s, then click `ear` (or throw the switch left — both paths must work, and must not
   double-fire). Playback continues from roughly where it was, still playing, and the episode art
   takes the stage the picture was in. **The panel must not change height.**
5. Click `eye` again. Same, in reverse.
6. Set the speed to 1.5x and drag the volume down, then switch tracks. Both survive the switch.
7. Navigate to another episode and back. The switch honors the last choice rather than resetting.
8. Change **Skip forward** in Settings → Playback while the panel is open. The number inside the
   forward arrow changes with it, without reloading the episode.
9. With video playing, click the **lock** in the panel's top-right corner, then open an unrelated
   tracked note. The panel must not change — same player, same playhead, same metadata. Click it
   again: the panel catches up to the active note immediately, without needing another navigation.
10. Toggle **Prefer standard video over HLS** on. This feed has no standard video, so nothing should
    change — the setting picks between video sources, it doesn't turn video off.

---

<p align="center">
  <img src="./media/logo.png" alt="logo" width="300"><br>
  Pull down, link up.<br>
  © Awdio LLC. All rights reserved.
</p>
