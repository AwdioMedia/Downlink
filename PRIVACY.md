# Privacy Policy

**Effective 7 October 2026**

Downlink is an Obsidian plugin published by Awdio LLC under the GPL-3.0 licence. It runs
entirely on your own computer. There are no accounts, no servers holding your content, and no
analytics. Everything Downlink ingests is written to files in your own vault, on your own disk.

One optional feature sends a search term to a server Awdio operates, and retains nothing. That
feature is off until you switch it on, and it is described in full below.

This page also says what Downlink writes into your notes about *other* people — the hosts and
owners of the shows you follow — because once a note is in your vault, what happens to it is
yours to decide, and publishing a vault is a decision worth making with that in view.

---

## Your Google account data

This section covers the YouTube caption feature. Everything else Downlink does with YouTube —
channel details, video metadata, playlists — runs on a public API key and involves no account
access at all.

### The permission Downlink asks for

One scope:

    https://www.googleapis.com/auth/youtube.force-ssl

Google's consent screen describes this as *"See, edit, and permanently delete your YouTube
videos, ratings, comments and captions."* That wording is Google's, and it covers every use the
scope permits rather than the use Downlink makes of it. **Downlink only ever reads.** With your
authorization it makes three kinds of request and no others:

- `channels.list` — once, when you connect, to learn which channel you connected.
- `captions.list` — to see which caption tracks one of your videos has.
- `captions.download` — to fetch the text of one of them.

There is no code path in Downlink that creates, edits or deletes anything on YouTube. The source
is public at <https://github.com/AwdioMedia/Downlink> and every request it makes is visible in it.

`captions.download` serves a video's caption text only to the account that manages that video, so
this feature works for channels you run and cannot reach anyone else's.

### The OAuth client is yours, not Downlink's

Downlink ships no OAuth client of its own. If you use caption ingestion you create a client in
your own Google Cloud project, which means the client ID, the client secret and the daily API
quota are yours. The application name shown on the Google consent screen is the one whoever
configured that client chose.

### Where the credentials are kept

- **The refresh token** goes into your operating system's keychain — Keychain Access on macOS,
  Credential Manager on Windows, the system secret service on Linux — through Obsidian's secret
  storage. It is written there once, on a connection you initiate. It is never written into your
  vault, never included in a log line, notice or error message, and never sent anywhere except
  Google's token endpoint at `oauth2.googleapis.com`.
- **Access tokens** live in memory for the hour they last and are never written to disk.
- **Your OAuth client secret and your YouTube API key** are kept in the same keychain. Downlink's
  settings store only the *name* of the keychain entry, never the value.
- **The connection record** — channel ID, channel title, handle, the keychain entry's name, and
  the date you connected — is stored in `data.json` inside your vault. That file is not encrypted
  and travels with your vault if you sync it. No token or secret is in it.

### Where the caption text goes

Into markdown notes in your vault, under a `# Transcript` heading, on your own disk. It is not
transmitted anywhere. There is no Downlink server that receives it and no copy of it outside your
vault.

### Who it is shared with

Nobody. Data obtained through Google APIs is not sold, not transferred to third parties, not used
for advertising, not used to build a profile of you, and not used to train any machine-learning
model. Nobody reads it but you.

> Downlink's use and transfer of information received from Google APIs to any other app will
> adhere to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy),
> including the Limited Use requirements.

### YouTube API Services

Downlink uses YouTube API Services. By using the features that call them you also agree to the
[YouTube Terms of Service](https://www.youtube.com/t/terms), and Google's
[Privacy Policy](https://policies.google.com/privacy) governs data Google itself holds.

You can review and revoke Downlink's access to your Google account at any time at
<https://security.google.com/settings/security/permissions>.

### Keeping and deleting it

There is nothing on a server to delete. Disconnecting the account in Downlink's settings removes
the keychain entry holding the refresh token. Revoking at the link above invalidates it from
Google's side. Deleting the notes deletes the caption text. Deleting `data.json` and its backup
(see below), or the vault, removes the connection record.

---

## Everything else Downlink connects to

Every request below goes from your computer to its destination directly. Nothing is proxied
through Awdio and nothing is reported back to Awdio, with the single exception noted in the next
section.

| What | Where it goes | When | What Awdio keeps |
| --- | --- | --- | --- |
| Podcast and YouTube feed polling | The publisher's own server | On each refresh | Nothing |
| Chapter and transcript files | Wherever the feed points | On each refresh, for shows that publish them | Nothing |
| HLS video playlists | The publisher's server | Once per episode that publishes an HLS video, at refresh time | Nothing |
| YouTube metadata and captions | `googleapis.com`, with your own key or token | On each refresh | Nothing |
| Apple Podcasts search terms | Apple's iTunes Search API | As you type in the add-feed field, on a short delay | Nothing |
| YouTube channel search terms | `googleapis.com`, with your own key | When you press Enter in the add-feed field | Nothing |
| Podcast Index search terms *(off by default)* | `search.downlink.io`, a server Awdio operates | As you type, on a short delay, once switched on | Nothing |
| Artwork | The publisher's server, Apple's image servers, YouTube's image servers | When a note or a search result is shown | Nothing |
| Audio and video, streamed | The publisher's server, and any analytics service it routes through | **Only when you press play** | Nothing |
| Audio, video and artwork, downloaded *(off by default)* | The publisher's server, and any analytics service it routes through | At refresh time, for new episodes of a show you have switched downloads on for (and each show's cover, once); the back catalogue only when you press the button. The file lands in your vault | Nothing |
| YouTube's player | `youtube-nocookie.com`, Google's privacy-enhanced embed | When a video note is shown | Nothing |

### Opening a note is not a request

The Preview panel follows whichever note you have open. For an episode it draws the transport and
the artwork, and stops there: no byte of the audio or video is requested until you press play,
seek, or scrub. Podcast media URLs routinely pass through analytics services (OP3, Podtrac,
Chartable and others) that count every request as a listener, so a panel that loaded media on
every note you glanced at would be telling those services, in your name, that you listened. It
doesn't. The video's length, which the panel shows before you press play, was read when the
episode was ingested — see below. For a YouTube video the panel embeds YouTube's own player, as any page embedding a video
does, from Google's privacy-enhanced `youtube-nocookie.com` host — under which YouTube stores
nothing about you until you play.

### HLS video playlists

Some shows publish a video version of each episode as an HLS stream beside the audio file. The video
is often a different edit from the audio, minutes longer or shorter, and the feed only states the
audio's length. To record the video's own length on the note, Downlink reads the stream's
**playlist**: a short text file listing the video's segments and how long each runs, typically a few
kilobytes up to a few dozen. It reads the master playlist and one of the variants it lists, and
nothing else. No byte of the video itself is requested.

Each episode is asked once, when it is ingested. A show already in your vault is filled in a few
episodes per refresh. An episode is asked again only if its stream's address changes, or if the
host couldn't be reached (up to three tries). The requests carry Downlink's own User-Agent (below).
The host sees each request as it sees any other, and may log it. A publisher who routes the
stream's address through an analytics redirect (OP3, Podtrac and others count every request that
passes through theirs) may see it counted there, and under Downlink's name rather than as a play.

### Downloads

Switching on **Download episode files** or **Download artwork** (Settings → Downloads, or a show's
own settings — you confirm first either way) is the one way Downlink fetches a media file without
you pressing play. It then downloads each *new* episode's file as the episode is ingested, a few per
refresh, and the back catalogue only when you press the button for it — never on its own, though a
back-catalogue run cut short by quitting Obsidian is finished by the refreshes that follow, a few
files each. With artwork on, every show you follow also gets its cover, once. Each download is a
request to the publisher's server, through whatever analytics services sit in front of it, and those
services count it exactly as they count a download by any podcast app. The request carries
Downlink's own User-Agent (below). Nothing about it reaches Awdio. Once the file is in your vault,
playing it sends nothing anywhere — with one exception: an episode's chapter art stays on the
publisher's server and is fetched as each chapter comes up, exactly as it is when streaming.

### Artwork

Cover art, thumbnails and channel banners are ordinary images, fetched from wherever the feed or
the API says they are — the publisher's own server, Apple's image servers for search results, and
YouTube's image servers for channels and videos. Loading an image tells that server your IP
address, as loading any image on any web page does. Downlink adds nothing to the request and sets
no cookie.

### User-Agent

Each request Downlink makes itself carries a User-Agent identifying the plugin and its version —
`Downlink/<version> (Obsidian plugin; +https://downlink.io)`, with the installed version in place of
`<version>`. That exists so a publisher reading their
own server logs can see what has been polling them, which is the same courtesy any podcast app
extends. It travels one way. Nothing is sent back to Awdio.

Streamed media, images shown on screen and the YouTube player are loaded by Obsidian's browser
engine rather than by Downlink's own code, and carry its User-Agent instead — a string naming
Obsidian, Chromium and Electron and their versions. Downlink cannot change that header on those
requests, and does not try to. A file Downlink *downloads* is the exception: that request is
Downlink's own, and carries Downlink's string.

Downlink has no telemetry, no crash reporting, no usage statistics and no update pings of its
own. There is no mechanism by which Awdio learns that you installed it, what you follow, or whether
you use it at all. Downlink does not respond to Do Not Track signals, because it tracks nothing
for the signal to switch off.

### The one server Awdio operates

Podcast Index search is **off until you turn it on**. When it is on, the term you type is sent to
`search.downlink.io`, a Cloudflare Worker that passes it to the Podcast Index and returns the
results. It exists because the Podcast Index's terms forbid embedding developer credentials in
open-source projects, so the alternative was asking every user to register for a key of their own.

The term travels in the request body rather than the URL, specifically because Cloudflare's
platform logs record URLs and not bodies. The Worker contains no logging code, reads no IP
address, attaches no identifier and stores nothing. Its full source is published alongside the
plugin's, so this is checkable rather than a claim you have to take on trust.

Cloudflare runs the server on Awdio's behalf and, like every host, sees the connection that reaches it:
the IP address it came from and the request's headers, held for its own operational purposes
under its [privacy policy](https://www.cloudflare.com/privacypolicy/) and processed on Awdio's
instructions under its data processing addendum. The Worker itself never reads the address, and
nothing at Cloudflare is configured to keep request logs for Awdio.

What Awdio will not claim is that the term is invisible to it. Any proxy that works can see what
passes through it. The claim is that nothing is retained. If that distinction matters to you,
leave the setting off — Apple Podcasts search and pasted feed URLs both work without it.

---

## What Downlink writes about other people

A feed is a public document, and Downlink's job is to keep what it says. Some of what it says is
about people. The frontmatter of a **show's note** carries, where the feed publishes them:

- `author` and `owner-name` — the names the hosting platform publishes for the show;
- `owner-email` — the contact address from `<itunes:owner>`, which every podcast feed publishes
  because Apple requires it;
- `person-name` and `person-role` — the hosts and guests credited in `<podcast:person>`.

A **video's note** can carry `uploaded-by`, the name of a collaborating channel. A **transcript**
keeps the speaker names the publisher wrote into it. And every podcast note's `# XML` section holds
the publisher's own feed markup verbatim — the show note the channel header, each episode its own
entry — which contains all of the above and anything else the publisher put there: an editor's or
webmaster's address, payment recipients, a comments URL. That block is the archive, and Downlink
does not edit it. You can turn it off for the vault or for one show (**Embed source XML**), which
stops new sections and leaves existing ones alone.

None of this leaves your machine. In a private vault it is a contact sheet for the shows you
follow, and nothing more.

### Before you publish a vault

Obsidian Publish, Quartz, Kiln, Digital Garden and every other way of putting a vault on the web
publish what is in the notes, frontmatter included, and some of them index it. A podcast owner
who put an email address in a feed for directory verification did not thereby put it on your fan
site. If you publish, the keys above and the `# XML` block are the things to look at first:
exclude the show note, strip the keys, or turn the XML section off for that show before it goes
up. What you publish is yours to decide and yours to answer for; Downlink's part is to tell you
plainly what is there.

---

## What is stored on your computer

- **Your notes** — markdown files in your vault.
- **`data.json`** in the plugin's folder in your vault: your settings, the feeds you follow, and
  Downlink's record of the notes it created — each note's path, its episode or video ID, and the
  bookkeeping a refresh needs. It is not encrypted. Together these say what you subscribe to.
- **`data.backup.json`**, beside it: a copy of `data.json` taken each time Downlink starts, so a
  file damaged by a crash or a sync conflict, or removed by a sync service, can be restored
  automatically. Same contents, same folder, not encrypted. To reset Downlink, delete both files:
  deleting `data.json` alone brings the copy back. A damaged `data.json` is never overwritten; it is
  kept beside them as `data.damaged-<date>.json` until you delete it.
- **Your operating system's keychain** — API keys, the OAuth client secret, the refresh token.
  These are device-local; Obsidian's secret storage does not sync them.
- **Downloaded media and artwork**, if you switched downloads on — in a `Downlink Media` folder at
  the root of your vault, or wherever your Obsidian attachment setting points. An hour of audio is
  tens of megabytes and a video episode can be a gigabyte; the dashboard's "On disk" tile keeps
  count. A download in progress sits under the plugin's own folder until it is complete.

If you sync your vault — Obsidian Sync, iCloud, Dropbox, git, anything else — your notes,
`data.json` and any downloaded files go wherever that provider takes them, under that provider's
terms. Downlink plays no part in that and has no visibility into it.

### Pausing a feed, and removing what it made

**Downlink never deletes your notes and never offers to.** A feed's notes are your archive, and the
only thing that removes them is you, in Obsidian. To stop following a feed, switch on **Pause
feed** at the bottom of its settings: automatic refreshes stop, the feed stays in your dashboard,
and its notes stay where they are. Deleting a show's or channel's own note (or its folder) also
stops it; Downlink asks you to confirm, then drops the feed from its list, and leaves every other
note alone.

Downloaded files are the same: turning a download switch off stops new downloads and removes
nothing, and deleting a note leaves its file where it is — a note the next refresh re-creates binds
back to that file rather than fetching it again. The one way a file that has gone missing is ever
fetched again is the back-catalogue button.

To remove everything: delete the notes and the media folder yourself (`Downlink Media` at the root
of your vault unless you renamed it in settings, or the downloaded files in your attachment folder if
you chose that location), disconnect any YouTube
account in settings, and uninstall the plugin, which removes the plugin's folder and `data.json` and its copies with it. Keychain entries you created yourself are yours to
delete under **Settings → Keychain**.

---

## Changes

If this policy changes, this page is updated and the date at the top changes with it. Anything
material is also noted in the plugin's release notes.

## Contact

<inbox@downlink.io>
