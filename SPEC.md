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

### The video's own length is measured, once

The feed states one length, `<itunes:duration>`, and it describes the enclosure. The HLS video can be
a different edit (see "The video can be a different edit" below), and the player learns its length
only once hls.js has read the playlist, which is after a press of play. But a VOD playlist *is* the
length: a text file listing every segment with its `#EXTINF` duration. So `syncHlsDurations` in
`src/feeds/hls-duration.ts` reads it at ingest and writes the result beside the enclosure's pair:

```yaml
duration-seconds: 3304
duration: "55:04"
video-duration-seconds: 3530
video-duration: "58:50"
```

Written on every episode it measures, matching or not. A missing key means "not measured" and never
"same as the audio". Both keys are written by `writeDuration` with a `video-` prefix, so they can't
drift apart. They are whole seconds, like `duration-seconds`, so a Bases view can sort on them or
compare the two.

- **Two requests, no media.** It fetches the master playlist, then one variant: the
  lowest-`BANDWIDTH` variant carrying a picture (`RESOLUTION`, or a video codec in `CODECS`), or the
  first variant if none says it does. Every rendition of one package runs the same length to within
  a frame, so the smallest playlist is as good as any. A URL that points straight at a media playlist
  is summed directly. For one hour-long episode tested that is ~1 KB and ~27 KB, and 442 segments of 8 s.
- **Only a finished playlist is summed.** No `#EXT-X-ENDLIST` means a live stream or one still being
  written, and its segments so far are not the episode's length. The answer is `unmeasurable`.
- **Node, not `requestUrl`.** Variants are named by relative path, and Buzzsprout's master answers
  from `hls.audio.buzzsprout.com` after a redirect from `www.buzzsprout.com`. `requestUrl` doesn't
  report where it ended up, so `fetchText` in `src/utils/download-to-file.ts` follows redirects by
  hand. It shares the redirect loop with `downloadToFile` and caps the body at 2 MB, so a
  mislabelled video file is refused rather than buffered.
- **Once per episode, settled by a stamp.** `entry.videoDuration` on the manifest records the URL
  asked and the outcome. `measured` and `unmeasurable` (a 4xx, not a playlist, no `ENDLIST`) are
  never asked again. `unreachable` (a 5xx, a 429, the network) is asked again up to
  `MAX_VIDEO_DURATION_ATTEMPTS` (3). A note whose HLS URL changes is asked again. The note's key is
  not the gate, so a value deleted by hand stays deleted. This is the downloads rule ("Candidacy is a
  stamp").
- **A few per refresh, newest first.** `HLS_DURATIONS_PER_REFRESH` (10) episodes a refresh. A
  refresh's new episodes sort first and are measured in that refresh; a back catalogue fills in over
  the refreshes that follow. A network failure ends the pass, since every episode after it would hit
  the same wall. The scan reads frontmatter from the metadata cache, so a refresh with nothing to
  measure sends no request.
- **The stream measured is the one selection would play**: `hlsStreamUrl`, the same `findHlsSource`
  pick `selectPlaybackTracks` makes. It is measured even when a downloaded video means Preview won't
  play it, because the length is a fact about the episode, not about which source plays.
- Podcast episodes only. A YouTube video's length comes from the Data API.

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

Two video sources can compete — an HLS alternate and a standard mp4. HLS wins, with the mp4 as its
fallback. The one thing that outranks it is a standard video enclosure that has been **downloaded**
into the vault (`local` on the source — see `.claude/rules/media-downloads.md`): the file is what the
download was for, and the HLS stream is dropped rather than kept behind it.

This only ever decides *which of two video sources* wins. It never decides whether video is chosen at
all, and it has no effect on an episode with only one video source.

**There is no setting for it.** A "Prefer standard video over HLS" toggle shipped with the first HLS
build and was removed on 2026-10-11, once downloads covered the reasons for it:

- *HLS fails to play.* hls.js giving up already falls back to the mp4.
- *The enclosure is the file chapters and transcripts are timed to*, and an HLS stream can be a
  different edit. Downloading the episode puts that file first, and makes it playable offline too.
- What was left was streaming the mp4 instead of HLS without saving it, for an episode that publishes
  both — a pair even the reference feed doesn't carry — behind a label that asked the reader to know
  what HLS is. A new case for it needs a new reason, not this list again.

### Fallback

A `fallback` is attached only where the player has a route to one, and there are two. The losing
video source sits behind an **HLS** winner, reached when hls.js gives up. The publisher's URL sits
behind a **downloaded file**, reached through the media element's own `error` event when the file
turns out to be unplayable — gone, most likely — so playback resumes as the stream at the same
position. A plain remote mp4 that fails to load fails inside the media element with nothing to hand
off to, and carries none: attaching one there would be a promise nothing can keep.

The fallback is always the **same kind** as the source it backs. A failed HLS video falls back to
video, never sideways into the audio track — silently swapping what the user is watching for
something else is worse than the failure.

---

## Playback

### Nothing loads until play

`MediaPlayer.load` mounts the element with its source **held back**: no `src`, no hls.js instance,
`preload="none"`. The first gesture that needs media — play, a chapter or transcript seek, a scrub
release — goes through `ensureAttached`, which attaches the source and *arms* the player so every
later mount (a mid-episode track switch, an HLS fallback) attaches immediately. A track switch
thrown before anything has played stays deferred.

Why: Chromium's default `preload` is `metadata`, so an element given a `src` sends an open-ended
`Range: bytes=0-` request at once — to the enclosure host and through every analytics prefix in
front of it. A redirect prefix never sees how many bytes the host later served and counts that as a
download, and the Preview panel follows the active note, so opening notes was reporting listens. The
transport stays usable in the meantime because `load` takes the note's `duration-seconds`
(`playbackEpisodeFromFrontmatter` reads it) and `duration()` uses it until the element has measured
its own; a pre-attach seek becomes the element's default playback start position, which
`ensureAttached` reads back to start hls.js at that second.

A YouTube video on the same stage is YouTube's own iframe, loaded when the note is shown, from
Google's privacy-enhanced `youtube-nocookie.com` host.

### Chromium has no HLS

Obsidian runs on Electron/Chromium, which — unlike Safari — cannot play `.m3u8` natively. HLS
therefore requires **hls.js**, which uses Media Source Extensions to feed segments into the element.
`MediaPlayer.attach` tries three things in order:

1. `Hls.isSupported()` → attach hls.js.
2. Otherwise `canPlayType('application/vnd.apple.mpegurl')` → set `src` natively. A last resort for
   an environment with no MSE at all.
3. Neither → treat it as unrecoverable and take the fallback.

**hls.js goes first regardless of what `canPlayType` answers.** That answer comes with the Chromium
build inside the Obsidian installer, not with Downlink, and it differs by platform: Obsidian on
Windows answers `""`, Obsidian on macOS answers `"maybe"` (verified 2026-10-01 on Apple Silicon)
and then plays nothing, because Chromium has no HLS demuxer on either. An earlier build asked it
first, so on the Mac the stream was routed onto the native path — which has no retries, no
fallback and (until the `error` listener below) no error handling, so a failing stream was a
blank stage with nothing to say for itself. hls.js is the path the
checklist tests and the only one whose failures are observable, so it is the one that gets the
stream whenever it can run. A `console.debug` line at attach records `Hls.version`, the
`canPlayType` answer and the URL, so a report carries the environment without a devtools session.

### Error handling

Non-fatal hls.js errors are ignored; the library recovers on its own. Fatal ones get **two** retries
(`MAX_FATAL_RETRIES`), by type: `NETWORK_ERROR` → `startLoad()`, `MEDIA_ERROR` →
`recoverMediaError()`. Every fatal error is logged (`[Downlink] HLS error`, with its type, details,
HTTP status and URL) **before** the retry, so the first failure is in the console rather than only
the third. Past the retries, or for any other fatal type, playback falls back and the user gets a
`Notice` saying so — a stream that dies silently reads as Downlink being broken. The Notice names the
error's kind and hls.js's own `details` (`HLS network error (manifestLoadError)`), and says whether
a fallback is coming or the episode has no other video source: on the reference feed below there
is none, and a message promising one would be wrong.

The media element itself also gets an `error` listener (`bindMedia`), covering the two paths hls.js
doesn't own: a native HLS `src`, and a plain enclosure URL Chromium can't play. It logs the
`MediaError` code by name and raises the same `Notice`, skipping `MEDIA_ERR_ABORTED` (a cancelled
load, not a broken stream). It stands down while hls.js is attached, so a decode error has one
owner, and ignores an element being torn down.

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
| Scrubber | — | Obsidian's own range styling, spanning the width of the media above it; the played portion is a gradient fill (see below) |
| Elapsed / remaining | — | Tabular figures. The right-hand readout is click-to-swap between time remaining and total length |
| Skip back | `rotate-ccw` | Interval drawn inside the arrow; right-click to change it |
| Play / pause | `play` / `pause` | Larger than the rest — the one control anybody reaches for without looking |
| Skip forward | `rotate-cw` | Interval drawn inside the arrow; right-click to change it |
| Speed | `gauge` | Obsidian `Menu`, 0.5x–2x, current rate checked and printed beside the glyph. Parked midway between the forward arrow and the fullscreen button (paired auto margins), out where a setting belongs — everything to its left moves the playhead |
| Volume | `volume-off` / `volume-1` / `volume-2` | Three levels: silent, under half, half and up. Button mutes; slider beside it sets the level, and moving it off zero unmutes. Sits flush left with the stage |
| Fullscreen | `maximize-2` / `minimize-2` | Video only. The diagonal arrows, as YouTube's player uses — not the corner brackets of `maximize`/`minimize` |

The scrubber seeks on **release**, not on `input`: seeking once per pixel dragged makes an HLS stream
fetch segments it is about to be asked to throw away. The labels still track the thumb while it moves,
so the drag reads as live.

Three thresholds keep the row usable as the pane narrows: under **380px** everything steps down a
size, under **320px** the volume slider goes (the mute button stays), and under **300px** both rows
wrap instead of running off the edge — which costs the play button its centering, worth less than a
reachable fullscreen button. Only the last matters in a sidebar rarely: Obsidian clamps a sidebar drag
to 200px. A **popped-out window** has no floor at all, and that's what these serve.

The controls are **one size everywhere** — 24px buttons, 30px jump arrows, 36px play, from
`--downlink-button-size`/`--downlink-skip-size`/`--downlink-play-size` on the transport. A player only
comfortable in fullscreen is the wrong way round; the panel is where it's used. They step down once, in
a pane under 380px, because a grid row can't wrap and the alternative is the row running off the edge.
Fullscreen puts the full-size values back, since that container query measures the sidebar the player
came from rather than the screen it's now filling.

The button row is three grid columns — `1fr auto 1fr`, with play alone in the middle. That's what
centers the **play button** on the media, rather than centering the group it belongs to: as one flex
row, the rate button on the end pulled play left of center by half its own width. The jump arrows hug
play from either side; volume sits flush left with the stage and fullscreen flush right, the two
controls that are about how you're watching framing the ones that act on the episode.

The transport takes the **stage's width** (a shared `--downlink-stage-width` on the player), so the
scrubber is exactly as long as the media it maps and the buttons stay tight underneath instead of
spreading across a wide pane. Its own floor — `max(…, min(100%, 260px))` — keeps the controls usable
when a short pane has squeezed the stage.

> **Both sliders are Obsidian's `input[type='range']`**, which it styles app-wide, so they carry the
> vault's theme rather than being the one control in the panel that doesn't. Three things follow, and
> all three have bitten:
>
> 1. The rule is `input[type='range']` — **specificity (0,1,1), which beats a bare class**. Its
>    `width: 100px` silently won until the override became `.downlink-preview-transport input.…`.
> 2. It sets `-webkit-appearance: none`, so **`accent-color` does nothing** — that only applies to a
>    natively-rendered control. The played portion is a gradient hard-stopped at
>    `--downlink-track-fill`, which `MediaPlayer.paintTrack` sets from the playhead and the volume.
> 3. The element is `--slider-track-height` (**3px**) tall while the thumb is `--slider-thumb-height`
>    (**18px**), so the thumb overhangs its own box by ~7px top and bottom. Every gap around a slider
>    pays that before it reads as a gap at all.

### Keys, in fullscreen only

| Key | Does |
|---|---|
| Space | Play / pause |
| ← / → | Skip back / forward, by the **configured intervals** |
| ↑ / ↓ | Volume, in 0.05 steps (the slider's own step) |
| `m` | Mute / unmute |

Fullscreen is the only state that binds them. It's the one where the player is the whole screen and
there's nothing else the keys could mean — in the sidebar they belong to the note you're writing in,
and a space bar that paused an episode instead of typing a space would be a bug, not a shortcut.

The listener sits on `document` in the **capture** phase and stops the event there, so Obsidian's own
hotkeys never see the keys it handles. `preventDefault` alone wouldn't be enough: core's handler is a
separate listener on a shared target, not a default action. A modified arrow (Ctrl/Alt/Meta) is left
alone as somebody else's shortcut, and Escape is never touched — exiting fullscreen is the browser's.

Holding a key repeats for volume and seeking, which is how you fade or scrub. Play and mute are states,
so a repeat is swallowed without acting rather than flapping them. Raising the volume from silence
returns to the level the listener had, exactly as unmuting does; lowering from silence does nothing.

Fullscreen takes the **whole player**, transport included. Fullscreening the `<video>` element alone
hands the viewer Chromium's own overlay and none of these controls. The controls scale up there — the
same transport at the size a full display asks for, sized in **real pixels**: `--icon-m` and `--icon-l`
are both 18px in Obsidian, so stepping between them scaled nothing and left the skip labels crammed
into arrows that hadn't grown with them. The labels themselves are `calc(var(--icon-size) * 0.46)`, so
they stay in proportion wherever the button is scaled.

> **A fullscreen element renders in the browser's top layer**, which covers everything in the normal
> layers. Core's `Menu` appends itself to `document.body` (verified against the installed
> `obsidian.asar`: `showAtPosition` does `body.appendChild(this.dom)`), so in fullscreen the speed menu
> opened correctly, positioned correctly, and drawn behind the player. `keepMenuVisible` re-parents
> `menu.dom` into the fullscreen element, where its viewport-coordinate `left`/`top` still hold.
> `dom`/`bgEl` are undocumented, so a future rename degrades to the old behavior rather than throwing.
> **Tooltips and Notices have the same problem and no such hook** — core decides where those render —
> so fullscreen loses hover text. Every control is labelled by its own glyph, so that's all it loses.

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

**Right-clicking a jump button** opens the same four values as a menu, and choosing one writes the
setting — not a per-episode override, since it's the same number the settings tab holds and a jump
distance that reverted on the next episode would be a preference that didn't take. The player doesn't
write settings itself: `setSkipInterval` is the caller's, and optional, so a player mounted without
settings behind it offers no menu at all. `SKIP_INTERVAL_OPTIONS` lives in `media-player.ts` and
`settings.ts` imports it, so the dropdown and the menu are the same list.

### YouTube keeps YouTube's controls

A YouTube video is an iframe embed, and it fills the same stage — so the frame matches everything
else. Nothing is drawn beneath it. Driving an embed from Downlink's transport means talking to it over
an interface YouTube doesn't guarantee, and the failure mode is a player that goes dead the day they
change it.

---

## The audio/video toggle

When an episode has **both** tracks, Preview draws a switch at the left of the panel's top row, opposite
the lock: an `ear` glyph on the left for audio, Obsidian's own `ToggleComponent` in the middle, an
`eye` glyph on the right for video. Off is audio, on is video. The playing end's icon is drawn in
`--text-accent`, matching the color the switch's knob carries when it's on.

It's inset to start where the stage below it starts, so it reads as belonging to the media rather than
floating in the corner of the pane.

It is core's component rather than a hand-rolled switch so that it inherits the vault's theme —
including whatever a user's snippet does to toggles app-wide. Nothing in `styles.css` touches
`.checkbox-container`; restyling it is how a plugin ends up fighting the user's theme.

The flanking icons are the switch's label, and they're clickable: an icon that names one end of a
switch and does nothing when pressed is a dead target sitting beside a live one.

The control is never drawn for a single track. A control with one reachable state says nothing about
the episode except that it isn't the other kind, which the player above it already shows.

It shares that row with the panel's **lock** — an identical switch holding the right-hand corner, which
pins Preview to the current note so writing notes on an episode doesn't tear the player down. The two
belong together because they're the same kind of control: they govern what the panel does, where the
transport acts on the episode in front of you. Both are built by `renderSwitch`, so they can't drift
apart in shape or behavior. The lock is drawn in every mode and isn't HLS-specific; see `CLAUDE.md` →
The Preview panel is a preview.

> **`ToggleComponent.setValue` fires `onChange`.** Verified against the installed `obsidian.asar`: it
> is guarded by `this.on !== e` and then calls `changeCallback`. So the handler carries its own
> `current` guard and returns on a no-op — without it, an icon click would re-enter the handler
> through the switch it just moved. And the switch must be seeded with `setValue` *before* `onChange`
> is registered, or seeding fires the callback.

### Defaults

| Episode publishes | Opens on | Toggle |
|---|---|---|
| Audio + video | **Video** | Yes |
| Audio + video, audio downloaded | **Audio** — the file | Yes |
| Audio only | Audio | No |
| Video only | Video | No |

`DEFAULT_TRACK` is **video**, flat — not derived from the episode's `<enclosure>` type. A publisher
shipping an HLS alternate beside an audio enclosure is shipping a show meant to be watched; the
enclosure is audio because that's the constraint every podcast app imposes, and Preview doesn't have
it. An earlier build read the enclosure type instead, which made an audio-first feed with video
alternates open on audio forever — precisely the case the toggle exists to serve.

A downloaded file is the one thing that displaces that default: when the episode's audio is in the
vault and its video is only streamed, Preview opens on the audio (`defaultTrackFor`), because the
file is what the download was for. A track chosen during the session still wins over it.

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

### The video can be a different edit

The two tracks are two files a host produced separately, and nothing in the feed promises they are
the same cut. A two-hour interview episode of one Buzzsprout-hosted weekly show (October 2026) is
the reference case: the MP3 `<enclosure>` runs 1:52:06 and matches `<itunes:duration>`
and the VTT transcript to the second; the HLS `<podcast:alternateEnclosure>` runs 1:56:38 — about 84
seconds of extra material before the half-hour mark and three minutes more after it. Its audio-only
rendition is 1:56:38 too: an HLS package is built from the video upload, so its audio is the video's
soundtrack rather than the MP3. Dynamic ad insertion applied to one file and not the other has the
same effect with a smaller number.

**The transcript and the chapters are timed to the enclosure.** A host transcribes the file it
serves as the enclosure, and `<itunes:duration>` describes it. On a video four minutes longer, every
timecode they hold points at a different moment, and no mapping between the two edits can be built
from what Downlink has — the difference isn't a constant offset.

So `MediaPlayer` measures each track as its element loads (`loadedmetadata` and `durationchange`;
hls.js sets the element's duration from the playlist) and judges the **alternate** against the
**enclosure's** track, which `selectPlaybackTracks` marks with `fromEnclosure`. The reference is the
enclosure's measured length once that track has loaded this session, and the note's
`duration-seconds` until then — which is what lets a video that opens first be judged without the
audio ever playing. The alternate is judged on its own measured length, or on the note's
`video-duration-seconds` until then (see "The video's own length is measured, once"). Where the note
has one, the answer is known when the episode loads: `load` judges it a microtask later, once the
caller has drawn the episode, so the notice is up before anything plays. The same figure is what the
deferred HLS track's transport reads (`knownLength`), so it shows the video's length rather than the
audio's. Preview's details band adds a `Video` row under `Length` only past the same tolerance
(`EDIT_MISMATCH_TOLERANCE_SECONDS`, now in `src/utils/duration.ts` for both). More than
`EDIT_MISMATCH_TOLERANCE_SECONDS` (5 s: `<itunes:duration>` is whole
seconds and sometimes estimated; a pre-roll is fifteen or more) apart, and `onEditMismatch` fires,
on change only. The enclosure against `duration-seconds` is deliberately *not* judged: a wrong
duration tag is common, and it isn't a timing problem for a transcript made from that very file.

Preview then does three things:

- **Says so**, under the transport, for as long as the episode is loaded on either track: "Video is
  4:33 longer than the audio." — with "Chapter and transcript tracking disabled." appended while the
  odd track is the one playing, since on the enclosure's track it isn't. And at the top of the
  Chapters and Transcript panes, for the same stretch: "Tracking disabled while the video plays."
- **Stops following while the odd track plays.** No row highlight, no auto-scroll, no "Jump to
  playhead" pill, and the stage shows the episode's art rather than a chapter's. A highlight that
  looks synced and isn't is the bug. Switching to the enclosure's track restores all of it at the
  playhead.
- **Leaves the rows clickable.** A click is the reader's own act, and under a constant offset (a
  pre-roll) it lands near the moment. Only the implicit following is withdrawn.

The switch still carries the playhead across as raw seconds. Any mapping would be a guess, and the
notice is what tells the listener the two don't line up.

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

**Local downloads.** Streaming is the default. A downloaded enclosure (`.claude/rules/media-downloads.md`)
takes the enclosure's slot in `selectPlaybackTracks` through `localEnclosureUrl`, with the publisher's URL
as its fallback — the second source after HLS to carry one, reached through the element's own `error`
rather than hls.js. A downloaded video wins its slot over HLS, and a downloaded
audio beside a streamed video is the track the episode opens on (see Defaults). Nothing here downloads
HLS: a manifest of segments is not a file.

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
- A `video/mp4` enclosure alongside HLS, which is what actually exercises the fallback, and a
  downloaded mp4 beating HLS. This feed's enclosure is audio, so its HLS alternate has
  no fallback attached at all — correctly, since there is no other video source to fall back to.
- Any failure path: a dead manifest, a 403, a mid-stream network drop.

### Manual checklist

Against the reference feed, after adding it and letting the refresh land:

1. The episode note's frontmatter carries `alternate-enclosure-type` and `alternate-enclosure-url` as
   one-entry lists. **If these are missing, stop here** — it's an ingestion or namespace problem, and
   nothing downstream can be right.
2. Opening the note shows the switch thrown right, the `eye` icon accented, and the episode art
   stacked as a thumbnail above the cover rather than filling the stage. **The devtools network
   panel shows no request to the media host**: no `.m3u8`, no segments. The transport already
   reads the episode's length and the scrubber is live.
3. Press play. Video plays through hls.js. The network panel should now show `.m3u8` and segment
   requests, not one long media request.
4. Play to ~30s, then click `ear` (or throw the switch left — both paths must work, and must not
   double-fire). Playback continues from roughly where it was, still playing, and the episode art
   takes the stage the picture was in. **The panel must not change height.**
5. Click `eye` again. Same, in reverse.
6. Set the speed to 1.5x and drag the volume down, then switch tracks. Both survive the switch.
7. Navigate to another episode and back. The switch honors the last choice rather than resetting.
8. Change **Skip forward** in Settings → Playback while the panel is open. The number inside the
   forward arrow changes with it, without reloading the episode. Then right-click the back arrow and
   pick a different interval: the number in *that* arrow changes, and Settings → Playback now shows
   the value you picked.
9. Expand a long set of show notes and scroll to the bottom of them. The player, the artwork, the
   title and every metadata row stay on screen, and the `SHOW NOTES` heading stays pinned above the
   prose scrolling under it.
10. Fullscreen the video. The controls scale up, and the speed menu opens **in front of** the player
   rather than behind it.
11. In fullscreen, press space, the arrows, and `m`. Play/pause, seek by the intervals printed in the
    arrows, volume, and mute all respond, and none of them also fires an Obsidian hotkey. Leave
    fullscreen: the same keys now do nothing to the player.
11a. In fullscreen the picture runs the full width, the play button is centred on it, and an `info`
    button sits beside the minimize one. Nothing else is on screen. Go fullscreen *before* pressing
    play: the poster standing in for the video is as large as the display allows, not a stamp in the
    middle of it.
11b. Press `info`. A panel opens down the right. At its top is the episode's header as the sidebar
    shows it — the same thumbnails (Episode and Cover on video; Cover alone on audio, whose episode art
    is in the stage), `EPISODE`, the title and the same rows (Podcast, Published, Length, …). None of
    it does anything when clicked: no lightbox, no link. Under it, `SHOW NOTES | CHAPTERS | TRANSCRIPT`
    with the active tab in the accent colour, and the picture narrows to make room. Open Transcript
    while playing: the current line is lit and centred and keeps up. Scroll to the end of it: the
    header stays put above the tabs the whole way, as it does in the sidebar. Scroll by hand: a
    **blue** "Jump to playhead" pill appears at the foot of the panel — blue as soon as it appears, not
    only under the pointer; press it and the line re-centres. Click
    a line: playback seeks there. Drag the scrubber: the highlight follows the drag. Space with a
    transcript row focused seeks on that row rather than pausing. On an episode with chapter images,
    let a chapter change: a `Chapter` thumbnail appears in the header, as it does in the sidebar.
11c. Press `info` again: the panel closes and the picture takes the full width. Leave fullscreen: the
    tabs are back at the bottom of the sidebar with the same tab selected and the same line lit, and
    following still works; the same blue pill appears there when you scroll. Re-enter: the panel
    starts closed. Go fullscreen *immediately* after opening a note, before its sections have
    rendered: the panel shows the header at once and the tabs appear under it once they land.
12. With video playing, throw the **lock** switch in the panel's top-right corner, then open an unrelated
   tracked note. The panel must not change — same player, same playhead, same metadata. Click it
   again: the panel catches up to the active note immediately, without needing another navigation.
13. Against a different feed — one whose HLS video is a longer edit than its MP3, like the reference
    case under "The video can be a different edit" — open an episode's note on video and the Transcript
    tab. Before play: no notice. Press play: within a second or two a line appears under the
    transport reading "Video is M:SS longer than the audio. Chapter and transcript tracking
    disabled." (M:SS being the gap between the two edits), the pane says tracking is disabled, no
    row is lit, and scrolling the pane raises no pill. Click a row: it seeks, nothing lights. Throw the switch to audio: the pane's line goes, the
    row at the playhead lights, the pill behaves as usual, and the line under the transport stays —
    now its first sentence alone. Back to video: off again.
    Navigate to another episode: the line is gone. The reference feed above shows none of this.

---

<p align="center">
  <img src="./media/logo.png" alt="logo" width="300"><br>
  Pull down, link up.<br>
  © 2026 Awdio LLC. Licensed under GPL-3.0.
</p>
