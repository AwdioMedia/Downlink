![logo](./media/logo.png)
# Downlink for Obsidian
Downlink transforms RSS feeds (podcasts, YouTube, blogs, etc.) into a local knowledge management system (KMS) inside [Obsidian](https://obsidian.md). In conjunction with the Bases core plugin, Downlink's highly structured YAML frontmatter turns raw feed metadata into dynamic databases.

# 1 Features
## 1.1 Highly Structured Templates
- YAML frontmatter optimized to ingest podcasts, YouTube, and more
- Every folder note opens on a Bases view of what's in it — a show's episodes grouped by season or year, a channel's videos grouped by year, its playlists, its shorts, a network's shows

## 1.2 Feed Diversity
- Podcasts (including [Podcasting 2.0](https://podcasting2.org) tags)
- YouTube channels
- Blogs (Substack, Ghost, etc.)

## 1.3 Downlink Dashboard
- Feed List
- Metrics
- Activity Stream

# Podcasts
- podcasting 2.0
- stream or download media
- file a long-running show into subfolders — by season, by year, or not at all
- link a show to the YouTube playlists that carry its video version, from the show's own settings
- know who hosts a show and who measures it: `hosting-provider` (Libsyn, Megaphone, Acast…) and
  `analytics-providers` (Podtrac, Chartable, OP3…) are read off the newest episode's audio URL, using the
  Open Podcast Analytics Working Group's [podcast-hosts](https://github.com/opawg/podcast-hosts) and
  [podcast-prefixes](https://github.com/opawg/podcast-prefixes) lists (MIT; see `THIRD_PARTY_LICENSES.md`)
- link each episode to the YouTube video that is the same episode, once the show and its playlist are linked —
  matched on the evidence already in the notes, written once, never overwritten

# YouTube
- bring your own API key
- the channel's whole library, not just the fifteen videos its RSS feed carries
- shorts marked as shorts and filed into a `Shorts` folder of their own — which the Data API itself will not tell you
- file a channel's library into subfolders — by year, or not at all. Shorts stay in their own folder either way
- link a channel's YouTube podcasts to the RSS feeds they mirror, from either end — suggested for you
  where your episodes already point at the videos
- a video in a linked podcast playlist links to the episode it is, so the pair shares one edge in the graph
  and one row in Bases
- the caption tracks of channels you manage, ingested as transcripts — connected through your own Google
  Cloud OAuth client, so your quota and your credentials stay yours

# Open Podcasting
Downlink is built for the open podcast ecosystem: an RSS URL is all it ever needs, no account is
required, and nothing about your listening leaves your machine.

## PSP Certification
The [Podcast Standards Project](https://podstandards.org) certifies apps that prioritize open
podcasting. Its
[requirements for podcast listening apps](https://github.com/Podcast-Standards-Project/Certification)
are two Podcasting 2.0 elements:

| Requirement | Status |
| --- | --- |
| `<podcast:funding>` | **Supported** |
| `<podcast:transcript>` | **Supported** |

**`<podcast:funding>`** — parsed from the feed, written to the show note as `funding-url` and
`funding-text`, and rendered as a Support button per funding target in the Downlink panel — on the
show, and on every one of its episodes, since an episode is where a listener actually meets a
podcast. The tag is repeatable, so a show listing a membership, a merch store, and a one-off
fundraiser gets all three, and a target whose text the publisher left empty still gets a labelled
button rather than a bare URL. Creator funding links reach the listener the way the publisher wrote
them.

**`<podcast:transcript>`** — read from the feed and written into the episode note as a `# Transcript`
section, in whichever of five formats the publisher offers: WebVTT, SubRip, the Podcast Index's JSON
transcript format, HTML, or plain text. The tag is repeatable, so an episode publishing several is
ranked by language first and then by format, preferring the timed ones. In the Downlink panel the
transcript is a tab that follows the playhead, scrolls itself to keep up, and seeks when you click a
paragraph.

**Searching transcripts** — Obsidian's search matches a quoted phrase as whole words only, so
`content:"sam rob"` won't find "Sam Robertson". To search for a phrase you've only partly typed, or
whose spelling you aren't sure of (automated transcripts misspell names all the time), use a regex:
`content:/sam rob/`. Leaving the quotes off doesn't do the same job: `content:sam content:rob`
finds every note with both words *anywhere* in it, including inside other words like "robot". Each
transcript paragraph is one line, so a phrase won't match across two.

## Beyond the requirements
Not certification criteria — just how Downlink is built:

- **No telemetry.** No tracking, no analytics, no reporting to any server we run. The only outbound
  requests are the feeds you subscribe to and the optional APIs you supply your own keys for — and
  nothing plays until you press play, so opening a note never registers as a listen with anyone.
  [PRIVACY.md](./PRIVACY.md) lists every connection Downlink makes and everything it stores.
- **Your data stays yours.** Every episode becomes a plain Markdown file with YAML frontmatter in
  your own vault. Uninstall Downlink and your archive is still there, still readable, still yours.
- **No lock-in and no gatekeeping.** Any valid RSS URL works. There's no directory to be listed in,
  no approval, and no catalog we curate. Paste one and Downlink reads the feed itself to show you
  the cover, title and publisher before you add it — a URL you found on a website is hard to
  recognize as the right show, and its artwork isn't.
- **Publisher intent is recorded, not overridden.** `<podcast:locked>`, `<itunes:block>`,
  `<itunes:complete>`, `<podcast:guid>`, and `<itunes:new-feed-url>` are all ingested and surfaced
  rather than quietly ignored.
- **Podcasting 2.0 throughout.** `<podcast:alternateEnclosure>` drives HLS playback,
  `<podcast:chapters>` becomes a table in the episode note and a chapters tab in Preview — as do
  Podlove Simple Chapters, for the shows still publishing those — `<podcast:podroll>` is parsed, and
  namespaces declared by the feed are recorded on the show note.
- **Your keys, your keychain.** API keys live in Obsidian's encrypted keychain, never in a synced
  config file, and are read at the moment of use so revoking one takes effect immediately.

# 2 Audience
Create a local repository of content metadata.

## 2.1 Podcast Production Companies
- Build easily searchable local KMS of your already published content
- Publish your vault to the web for fans to interact with. Build and foster community around your podcast(s)

## 2.2 YouTube Channel Managers
- Easily search your channel outside of YouTube and YouTube Studio
- Build easily searchable local KMS of your already published content
- Ingest your videos' caption tracks as searchable transcripts

## 2.3 Individuals
- Take notes on podcasts, YouTube videos, and more.
- Publish your vaults to the web to build fandoms around your favorite creators

# 3 Support Downlink
Downlink is free for personal, commercial, and non-profit use. We encourage you to purchase an <ins>optional</ins> license to support ongoing development.

Licenses are not refundable. See our refund policy (DRAFT AND LINK REFUND POLICY).

## 3.1 Institutional — Standard
$100, one-time. For production companies and other for-profit organizations.

Purchase of a commercial license is redeemable as a credit toward a custom vault setup. (LINK TO PROTON CALENDAR SCHEDULING). 

## 3.3 Institutional — Education & Non-profit (40% off)
$60, one-time. For educational institutions and registered non-profit organizations.

## 3.3 Supporter License (Individuals)
Pay what you want, one-time or recurring. We suggest $60 per year.

## 3.4 Merch
We also have [merch](https://merch.downlink.io)
- [Shirts](https://merch.downlink.io/products/downlink-shirt)
- [Stickers](https://merch.downlink.io/products/downlink-sticker)

# 4 Dependencies
Downlink requires one Obsidian core plugin: Bases. Nothing else — no other community plugin is ever needed. If Bases is turned off, Downlink tells you, when you turn it off and each time Obsidian starts, and asks you to turn it back on and restart Obsidian.

## 4.1 Templates
Downlink includes numerous templates with highly structured YAML frontmatter.

### 4.1.1 Podcasts
Channel-level
### 4.1.2 Podcast Episodes
Episode-level
### 4.1.3 YouTube Channels
Channel-level
### 4.1.4 YouTube Videos
Video-level
## 4.2 Bases
Every folder note Downlink writes — a network's, a show's, a channel's, its `Playlists` and `Shorts` folders' — carries a `base` code block under its own heading, and each playlist note carries one listing its videos. They're cards views over the notes in that folder: a show's episodes and a channel's videos each grouped by the season or year folder they sit in, with a channel's shorts left to their own folder. The block is plain text in the note, so it syncs and publishes with it and needs no `.base` file. With Bases switched off it shows as a code block. Switch it back on, quit Obsidian and open it again, and every folder note renders. Those notes run full width whatever your "Readable line length" setting says (they carry `downlink-base` in `cssclasses`, which your own CSS snippet can also hook), and when a Downlink release changes the block, notes still holding what Downlink wrote show up under "Update Bases blocks" in Review — a block you have changed in the Bases view is left alone.

# FAQ
**Is this an RSS reader?**
> No, RSS readers are ephemeral in nature; you read something, then mark it as "read. Downlink on the other hand creates a permanent KMS using XML metadata.

**How does Downlink compare to RSS Dashboard?**
> [RSS Dashboard](https://community.obsidian.md/plugins/rss-dashboard) is a popular RSS reader for Obsidian. Downlink prioritizes knowledge management, whereas RSS Dashboard prioritizes consumption; you _can_ save items to your vault using RSS Dashboard, but that is not the priority.
> Downlink was created with a commercial audience in mind, especially podcast production companies. We seek to provide a local, permanent store of XML metadata. That said, you are free to use Downlink however you'd like.

**Does Downlink use tags?**
> No. Obsidian users hold strong opinions on how best to implement tags in their vaults and we don't want to muddy up your systems. We use folders out of necessity, but won't complicate your vaults much more than that.
> Publisher hashtags are the one thing that could sneak past that. A YouTube description often ends in twenty or more of them, and a `#podcasts` sitting in a note body is an Obsidian tag — in *your* vault-wide namespace, not YouTube's. So Downlink writes them as links to YouTube's own hashtag pages instead: they read as `#podcasts`, they click through to where the creator pointed them, and your tag pane stays yours.

**Are media files going to eat up all my disc space?**
> Not unless you ask. Downlink streams by default and downloads nothing. Two switches on the Downloads tab of Downlink's settings — **Download episode files** and **Download artwork** — save a podcast's audio or video and its art into your vault as new episodes are ingested, so the archive outlives the feed and plays offline. They reach new episodes only — a show you add while they're on waits too — and each show's own settings have a **Download back catalogue** button for what's already there, with a size estimate before it starts. Artwork is the one exception: every show you follow gets its cover on its next refresh. Files go into a `Downlink Media` folder at the root of your vault (the name is a setting), one folder per show, or wherever Obsidian's own *Default location for new attachments* setting points. Each note links to its file in a `media-file` (or `image-file`) property, which you can show as a Bases column; Preview plays from the file when it's there and streams when it isn't. The dashboard's "On disk" tile counts what it all weighs. Turning a switch off stops new downloads and removes nothing — Downlink never deletes a file it downloaded, and a note you delete and let a refresh re-create binds back to the file it had. YouTube isn't covered: there is no file to fetch through the Data API, and YouTube's terms forbid getting one any other way.

**Telemetry?**
> No. None. No telemetry. No tracking. Downlink never reports on you, and never phones home to say what you have in your vault or what you're doing with it. Outbound traffic is the feeds you subscribe to, the chapter and transcript files they point at, the artwork they name, plus API calls to Apple Podcasts, the Podcast Index, YouTube, etc. — every one of them listed in [PRIVACY.md](./PRIVACY.md).
> Searching sends the term you type and nothing else — no vault contents, no note titles, no list of what you're subscribed to — and every search can be turned off on the Search tab of Downlink's settings.
> One search is worth spelling out. **Searching the Podcast Index** (off by default) sends your search term to a small server we run at Cloudflare, which forwards it to the Podcast Index and hands back the results. It exists because the Podcast Index requires an API key and its terms forbid shipping one inside an open-source project — so this is what saves you from having to register for a key of your own. **Nothing is kept there**: the server has no logging code, reads no IP address and stores nothing — not the term, not the fact that you searched. Your term travels in the request body rather than the URL specifically so that it never lands in Cloudflare's own request logs, which record URLs. Cloudflare, like any host, still sees the connection reach it; the honest claim is that nothing is retained, not that nothing is seen. The whole thing is about eighty lines and its source is published with Downlink in `worker/`, so you can read exactly what it does rather than take our word for it. If you'd rather it didn't happen at all, leave the setting off: the Podcast Index tab isn't drawn, and adding a feed goes through Apple Podcasts or a pasted URL as before.

**Does opening a note count as a listen?**
> No. The Preview panel draws the player and the artwork and fetches nothing from the media host until you press play, seek or scrub. Podcast media URLs usually pass through analytics services (OP3, Podtrac, Chartable…) that count every request, so a panel that loaded audio for every note you glanced at would be reporting you as a listener to each of them. A YouTube note embeds YouTube's player from its privacy-enhanced `youtube-nocookie.com` host, under which YouTube stores nothing about you until you play. Artwork is still loaded when a note is shown, as on any web page.

**What does Downlink write about other people?**
> What the feed publishes about them. A show note carries `author`, `owner-name`, the `owner-email` Apple requires every feed to publish, and the hosts and guests in `person-name`/`person-role`; a transcript keeps its speaker names; and every podcast note's `# XML` section holds the publisher's feed markup verbatim, email and all. In your own vault that's a contact sheet. **If you publish your vault** — Obsidian Publish, Quartz, Kiln, Digital Garden — those keys and that block go up with it, so look at them first: exclude the show note, strip the keys, or turn **Embed source XML** off for that show. [PRIVACY.md](./PRIVACY.md) has the full list.

**How do I stop following a feed?**
> Pause it: **Pause feed** is the last setting on the Feed tab of the feed's own settings (the gear on its dashboard row). Automatic refreshes stop, the row says **Feed paused** instead of a next-refresh time (anything pending review stays), and nothing is removed — the feed stays listed and its notes stay put. Its refresh button still works if you want a one-off check, and switching the toggle off resumes the schedule.
> Downlink never deletes notes and never offers to; your archive is yours to keep or clear in Obsidian. Deleting a show's or channel's own note (or its folder) also stops the feed — Downlink asks you to confirm, then drops it from the list and leaves every other note alone.

**How does Downlink handle duplicate entries?**
> Every episode and video is tracked by its source ID — the episode's GUID, the video's ID — so a refresh doesn't create a second note for something already in your vault, even if the feed lists it twice or you've moved the note somewhere else. If you ever reinstall Downlink, add your shows and channels again: it finds the folders it made before and carries on with the notes in them.
> The exception is two computers both running Downlink on one vault. If they refresh at the same time, each can make its own note for the same episode. See "Can I use Downlink on more than one computer?" below.

**Will Downlink ever write to a note I made myself?**
> No. Every note Downlink creates carries a `downlink-id` property, and Downlink only ever updates, moves or trashes a note that carries the id it's looking for. A note of your own that happens to sit where a Downlink note used to be is left exactly as it is. The property is hidden from the Properties panel so it stays out of your way; if you delete it anyway, Downlink puts it back on the next refresh, as long as the note still carries its episode or video ID.

**Advanced settings?**
> See our documentation for a detailed breakdown of advanced settings: https://docs.downlink.io/advanced-settings

**Commercial use?**
> Downlink is 100% free to use. We offer [optional licenses](#3-Support-Downlink) (commercial and supporter) for those wishing to support ongoing development.
> Purchase of a Commercial License include a $100 credit toward the cost of a one hour strategy call with the developer.

**Do you support Podcasting 2.0?**
> Yes. We parse: Alternate Enclosure, Chapters, Transcript, Funding, GUID, Podping, Podroll, Remote Item, Season, Person, and Location.

**Why do I need to provide my own YouTube API key?**
> A YouTube Data API v3 key is required to add or refresh any YouTube channel. YouTube's public RSS feed carries almost nothing — a title, a channel URL, and the 15 most recent videos — with no avatar, handle, description, country, or subscriber/video/view counts. Downlink reads all of that from the Data API, keeps using the RSS feed as the cheap signal for when new videos appear, and reads the channel's whole uploads list, so your vault holds the back catalogue rather than just the last fortnight. That happens when you add the channel, and again only if Downlink notices that the RSS feed has moved on past what your vault has — a channel that published more than about fifteen videos while your vault was closed, which the 15-entry feed can no longer account for. It costs about 90 units of a 10,000-unit daily quota for a 2,000-video channel; every refresh afterwards costs 2 — and once a week a refresh re-reads the channel's older descriptions at 1 unit per 50 videos, so an edit to a video the RSS feed no longer carries still shows up in Downlink Review.
> Your key is stored in Obsidian's own encrypted keychain (**Settings → Keychain**), not by Downlink. Downlink's settings pane only links to it, so the key never lands in a plugin config file or syncs with your vault.
> Refer to https://docs.downlink.io for setup help.

**Can Downlink ingest my channel's captions?**
> Yes, for channels you manage. YouTube serves a video's caption tracks only to the account that manages it, and only over OAuth, so this needs a sign-in rather than a key. Downlink connects through **your own** OAuth client: in the Google Cloud project that already holds your API key, create an OAuth client of type "Desktop app", paste its client ID into **Settings → Downlink → YouTube**, store its client secret under **Settings → Keychain** and link it, then press **Connect** and sign in as the account (or brand account) that owns the channel. The step-by-step is at https://docs.downlink.io. Your client, your quota, your credentials: the refresh token Google issues is written to your keychain on that device — the one thing Downlink ever puts there, see below — and Downlink runs no server in the middle.
> Then switch **Captions** on in the channel's own settings. Each refresh ingests the caption tracks of up to 20 videos, newest first, into a `# Transcript` section on the video's note — a track the creator uploaded first, YouTube's auto-generated one as a fallback you can turn off — and picks up where it left off next time. It costs 250 units of your daily quota per video (50 to list a video's tracks, 200 to download one), which is why it's bounded; a 300-video channel takes about fifteen refreshes.
> Two things to know. While your Google consent screen is in "Testing", Google expires the connection every 7 days and Downlink asks you to reconnect; publishing the consent screen stops that and needs no verification for your own use. And a caption is downloaded once and never re-checked, so a track you edit on YouTube afterwards stays as it was ingested — the note is the record.

**Does Downlink put anything in my keychain?**
> One entry, and only if you connect a YouTube account for captions. Everything else Downlink asks for — your YouTube Data API key, your OAuth client secret — it only *links* to. You create those entries yourself under **Settings → Keychain**, and all Downlink keeps is the name you filed them under. That name is the one thing that travels with the vault, so if you move Downlink to a different computer, file the key and the client secret there under the **same names** — it looks up the names you linked on the first one, and an entry filed as anything else reads as missing.
> Connecting an account is the exception, because that credential doesn't exist until Google issues it. When you press **Connect** and finish signing in, Downlink writes the refresh token Google hands back to a **new** keychain entry, named `downlink-youtube-` followed by your channel's ID — so a row you didn't create appears in the Keychain tab. That is the whole of it: one entry, holding one token, written at that moment and at no other. Nothing else in Downlink ever writes to your keychain.
> It goes to the keychain rather than into Downlink's own settings file because that file is plain text and syncs with your vault; a Google refresh token has no business in either. The token stays on the machine you signed in on, which is also why connecting is per device — a second machine reads "This device's keychain has no entry…" and needs its own **Connect**.
> **Disconnect**, in the same settings row, is the way to remove it: it revokes the connection at Google first, then deletes the entry. Deleting the row by hand in the Keychain tab works too, but it only takes the token off this device — the connection stays live at Google until something revokes it, so prefer Disconnect.

**My keychain is suddenly empty, and Obsidian asked me to trust the vault's plugins again. What happened?**
> Obsidian registered your vault as a new one. It keeps keychain entries on each device, filed under an ID it gives the vault, not in the vault itself. If it registers the vault again, the vault gets a new ID and the entries made under the old one stop being shown. That can happen when the vault is removed from Obsidian's vault list and opened again, or opened from a different folder path: after moving the vault, say, or when a network drive mounts somewhere new. Asking "Trust author and enable plugins?" again for a vault you already trusted is the sign. Your notes and Downlink's settings are untouched; YouTube feeds report that "this device's keychain has no secret named…" until the key is back.
> The quickest fix is to add the key and the client secret under **Settings → Keychain** again, under the same names as before, and to press **Connect** again if you ingest captions. Nothing in Downlink needs re-linking. The old entries are still on your disk, so if you'd rather bring them back, restore the vault's previous ID in Obsidian's own `obsidian.json` with Obsidian quit (outside Downlink's scope, and only if you're comfortable editing that file).

**Do I need a Podcast Index API key?**
> No. You used to, and now you don't.
> By default Downlink searches Apple Podcasts, which needs no account and no key, but the data Apple gives back is thin — a title, an author, cover art, a genre, an episode count. The Podcast Index knows more: whether a feed is still being crawled, whether its publisher has locked it against imports, how many episodes it has published across its whole history rather than just the ones currently in the feed, and a description of the show, which Apple doesn't publish at all.
> The Podcast Index requires an API key, and its terms of service forbid embedding credentials in an open-source project. Rather than make every user register for one, we run a small proxy at Cloudflare that holds a single key. Turn on **Search the Podcast Index** in Advanced settings and it joins Apple Podcasts as a tab over the add-feed field — the same term, tried in either directory, with an **RSS** tab beside them for a feed URL you already have — paste one on any of the three and Downlink reads the feed to show you what's at the end of it before you add it. See the Telemetry answer above for exactly what that sends and what is kept (nothing), or read `worker/` for the source.
> Both searches are optional. With both off, you add podcasts by pasting an RSS feed URL, which the field accepts either way.

**Mobile support?**
> We are desktop only for now.

**Can I use Downlink on more than one computer?**
> Run Downlink on one computer per vault. You can still sync the vault to other computers and people, because everything Downlink writes is an ordinary note that opens without the plugin. If two computers both run Downlink, they can create duplicate notes and undo each other's settings.
> - **Obsidian Sync:** leave the two community plugin options off (the default), and don't install Downlink on the other computers.
> - **iCloud, Dropbox, Syncthing and similar:** the plugin travels with the vault. On the other computers, turn on Restricted mode under **Settings → Community plugins**. This turns off every community plugin there.
>
> **Teams:** pick one person to manage the vault. Only they need the YouTube key.

**How does Downlink handle podcast show notes?**
> Show notes live in the body of a note as markdown.

**Do you support transcripts?**
> Yes. Transcripts live in the body of a note, under `# Transcript`, as paragraphs stamped with the time each one starts. Downlink reads WebVTT, SubRip (`.srt`), the Podcast Index's JSON transcript format, HTML and plain text itself — no other plugin required. In the Downlink panel a transcript follows along with playback and seeks when you click a paragraph. You can turn transcripts off for a whole vault or for one show, in settings.

**Do you support chapters? Chapter artwork?**
> Yes, in both formats publishers use: Podcasting 2.0's `<podcast:chapters>`, and the older **Podlove Simple Chapters** (`psc:`) that predates it and is still what Podlove Publisher emits. If a show publishes both, the Podcasting 2.0 file is used. Downlink does not support embedded ID3 tags for chapters or chapter artwork — reading those means downloading and demuxing the audio file itself.
> Either way the chapters become a `# Chapters` table in the note body — number, title and start time, plus a link and an image URL where the chapters carry them — and the note is then the record. Editing a title or deleting a row in that table changes what Downlink shows you.
> Episodes with chapters get a **Chapters** tab in the Preview panel beside their show notes. Selecting a chapter jumps the player to it (it won't start playback on its own), the chapter you're in is highlighted, and chapter artwork appears on the player while that chapter plays.
> Episodes ingested before chapters existed pick them up on the next refresh, as long as they're still inside the feed's window — anything older than that has nothing left in the feed for Downlink to follow.

**What if a publisher edits their chapters after the episode is out?**
> That's the main thing a chapters file can do that chapters baked into an mp3 can't, so Downlink watches for it. Every refresh re-checks the file (conditionally, so an unchanged one costs almost nothing), and when a publisher adds chapters, corrects a title, or fixes a start time, the feed's row in the dashboard grows an **Update chapters** button. Podlove chapters written straight into the feed are watched the same way, and cost nothing to re-check at all — they arrive with the feed.
> It waits for that click rather than rewriting the table on a schedule. The table is in your note body, which is yours — you may have corrected a title yourself — and Downlink doesn't overwrite your notes without being asked. It's the same arrangement as **Update show notes**.
> Applying an update replaces only the table under `# Chapters`; your show notes and anything else you've written are untouched. A publisher who *removes* their chapters doesn't blank the table — your note keeps the record.

# 5 Help
## 5.1 Documentation
https://docs.downlink.io

## 5.2 Video Tutorials
Subscribe to our [YouTube channel (@down-link)](https://youtube.com/@down-link). We will be publishing tutorials on a rolling basis. Stay tuned.

## 5.3 Reddit
We lurk and occasionally post on [r/ObsidianMD](https://www.reddit.com/r/ObsidianMD/) and [r/podcasting](https://www.reddit.com/r/podcasting/).

Follow us: [u/down-link](https://www.reddit.com/user/down-link/)

# Specifications
See [SPEC.md](./SPEC.md) for the HLS implementation — how `<podcast:alternateEnclosure>` is ingested,
how Downlink picks between an episode's audio and its video, and how the Preview panel's audio/video
toggle behaves. It's tested against the Podcast Standards Project's
[HLS reference feed](https://podcast-standards-project.github.io/hls-video/feed.xml).

# Road Map
See [ROADMAP.md](./ROADMAP.md) for what's planned and what each item is waiting on.

Highlights:
- **Podcasting** — `<podcast:podping>` live notifications, `<podcast:publisher>` networks (including subscribing to a whole network from one publisher feed)
- **YouTube** — Shows with seasons and episodes, once the Data API exposes them
- **Views** — per-channel dashboards, a playlists view
- **Playback** — Preview playing a linked YouTube video as an episode's video track; downloads of chapter art and of non-HLS video alternates
- **More feed types** — Twitch, Vimeo, PeerTube, Ghost, Substack, beehiiv, press releases, the Federal Register, academic journals

# 8 More from Awdio
- [Awdio Media Group](https://awdio.org)
- [Fart FM®](https://fart.fm)
- [The Governed](https://governed.org)
- [The Show Notes](https://theshownotes.net)
----
<p align="center">
  <img src="./media/logo.png" alt="logo" width="300"><br>
  Pull down, link up.<br>
  © Awdio LLC. All rights reserved.
</p>
