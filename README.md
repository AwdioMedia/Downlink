![logo](./media/logo.png)
# Downlink
**Knowledge Management System for Podcasts and YouTube**

Downlink is a community plugin for the note taking app [Obsidian](https://obsidian.md). Downlink is a content metadata knowledge management system (KMS). We transform your already published content into easily searchable databases. Simply add your feeds and we do the rest.

# 1 A complete vault out-of-the-box
Downlink takes your already published content and with it creates a comprehensive KMS that updates automatically.
## 1.1 Downlink Dashboard
- Add New Feeds
- Manage Feeds
- Metrics
- Activity Stream
![dashboard](./media/dashboard.png)

## 1.2 Prebuilt Bases
- Pre-configured tables for easy visual search
- YAML frontmatter optimized for podcasts & YouTube channels
![yaml](./media/yaml.gif)

## 1.3 Podcasting 2.0
- Stream HLS video with Downlink's built-in Preview player
- Full support for Chapters, Transcripts, Funding, and more
![podcasting2](./media/podcasting2.gif)

## 1.4 More Features
- "Folder notes" for podcasts and YouTube (channels, playlists, and shorts)
- Deduplication monitoring
- Overwriting data requires user authorization
- Stream by default. Download only what you want to keep.

# 2 Solutions
## 2.1 Podcast Production
Build an easily searchable, local KMS of your already published content
- Support for Podcasting 2.0 tags and features
- Publish your vault to the web for fans to interact with. Build and foster community around your podcast(s).
- Stream or download media
- Add feeds from both the Podcast Index and Apple Podcasts
- Link a podcast RSS feed to its YouTube playlist counterpart
- Link individual podcast episodes to their YouTube video counterparts

## 2.2 YouTube
Exhaustive search without the algorithm. Instantly reference all your channels, including transcripts.
- Easily search your channel outside of YouTube and YouTube Studio
- Ingest a channel's entire library, not just the 15 most recent videos in its RSS feed
- Ingest transcripts/captions from the channels you own/manage
- Link a YouTube channel's podcasts to their RSS feed counterparts
- Bring your own API key. API keys are safely stored in Obsidian's native keychain.
- `Shorts` get their own folder

# 3 Support Downlink
Downlink is free and open source under [GPL-3.0](./LICENSE) for personal, commercial, and non-profit use. We plan to offer <ins>optional</ins> licenses to support ongoing development.

## 3.1 Merch
We also have [merch](https://merch.downlink.io)
- [Shirts](https://merch.downlink.io/products/downlink-shirt)
- [Stickers](https://merch.downlink.io/products/downlink-sticker)

# 4 Dependencies

Downlink requires only the Obsidian Bases core plugin to function. Nothing else. If Downlink is active AND you turn off Bases, then you will receive a notification to turn Bases back on. Once Bases is back on, you may need to restart Obsidian for Downlink to properly function again.

# 5 FAQ
**Is this an RSS reader?**
> No, RSS readers are ephemeral in nature; you read something, then mark it as "read." Downlink on the other hand creates a permanent KMS using XML metadata.

**How does Downlink compare to RSS Dashboard?**
> [RSS Dashboard](https://community.obsidian.md/plugins/rss-dashboard) is a popular RSS reader for Obsidian. Downlink prioritizes knowledge management, whereas RSS Dashboard prioritizes consumption; you _can_ save items to your vault using RSS Dashboard, but that is not the priority.
> Downlink was created with a commercial audience in mind, especially podcast production companies. We seek to provide a local, permanent store of XML metadata. That said, you are free to use Downlink however you'd like.

**How does Downlink handle podcast show notes?**
> Show notes live in the body of a note as markdown.

**Does Downlink support podcast transcripts?**
> Yes. Podcast transcripts live in the body of a note, under `# Transcript`, as paragraphs stamped with the time each one starts. Downlink reads WebVTT, SubRip (`.srt`), the Podcast Index's JSON transcript format, HTML, and plain text itself. In the Preview panel a transcript follows along with playback and seeks when you click a paragraph.

**Does Downlink support podcast chapters? Chapter artwork?**
> Yes, Downlink supports Podcasting 2.0's `<podcast:chapters>` and **Podlove Simple Chapters** (`psc:`). If a show publishes both, the Podcasting 2.0 file is used. Downlink does not support embedded ID3 tags for chapters or chapter artwork.
> Chapters become a `# Chapters` table in the note body.
> Episodes with chapters get a **Chapters** tab in the Preview panel beside their show notes. Selecting a chapter in Preview will move the playhead and the appropriate chapter artwork will appear.

**What if a creator edits their podcast chapters after the episode published?**
> Downlink monitors for this and will update notes accordingly. Users must authorize changes for any data to be overwritten.

**Does Downlink use tags?**
> No. Obsidian users hold strong opinions on how best to implement tags in their vaults and we don't want to muddy up your systems. We use folders out of necessity, but won't complicate your vaults much more than that.

**Are media files going to eat up all my disk space?**
> Downlink streams by default. You can opt to download podcast audio and artwork (cover, episode, chapter, etc.) in settings. Downlink does not download YouTube videos.

**Why does Obsidian say Downlink has direct filesystem access?**
> Because of podcast downloads, which are off by default. Episodes can be very large, so Downlink saves them straight to disk instead of loading the whole file into memory first. Downloads are saved inside your vault. Downlink also copies to your clipboard when you click to copy something, but never reads from it.

**Telemetry?**
> No. None. No telemetry. No tracking. See [PRIVACY.md](./PRIVACY.md) for more.

**What does Downlink connect to and why?**
> Downlink needs an internet connection to read your feeds. It connects to:
> - **Feeds' servers:** to check for new content and to load the artwork, chapters, transcripts, and media a feed points to. Audio and video load only when you press play, unless you turn on downloads. Podcast media often passes through the publisher's analytics services, as it does in any podcast app.
> - **Apple Podcasts:** receives your search terms when you search for a podcast to add.
> - **Podcast Index _(off by default)_:** search terms go through `search.downlink.io`, a small server we run, because the Podcast Index doesn't allow API keys to be included in open source plugins. We don't store or log your searches, and the [server's code](./worker) is public.
> - **YouTube and Google:** the YouTube Data API provides channel, video, and playlist details, using your own API key. Video notes load YouTube's player. If you choose to import captions, you also sign in with your Google account.
>
> See [PRIVACY.md](./PRIVACY.md) for more.

**Does opening a note count as a listen?**
> No. The Preview panel fetches nothing from a podcast host until you press play, seek or scrub. A YouTube note embeds YouTube's player from its privacy-enhanced `youtube-nocookie.com` host, under which YouTube stores nothing about you until you play. Artwork is still loaded when a note is shown, as on any web page.

**Why do I need to provide my own YouTube API key?**
> A YouTube Data API v3 key is required to add or refresh any YouTube channel. YouTube channels' RSS feeds have little useful data. Downlink uses channels' RSS feeds as a cheap signal for when new videos are published. 
> Your key is stored in Obsidian's native encrypted keychain (**Settings → Keychain**), not by Downlink. Downlink's settings pane only links to a user's keychain, so the key never lands in a plugin config file or syncs with your vault.

**Can Downlink ingest my YouTube channel's captions?**
> Yes, but only for channels you own/manage. Caption ingest requires valid Google Cloud OAuth credentials.

**Do I need a Podcast Index API key?**
> No. Further, Podcast Index search is opt-in; you must turn it on in settings. By contrast, Apple Podcasts is on by default. That said, both are optional. You can always add podcasts by pasting an RSS feed URL.

**Mobile support?**
> We are desktop only for now.

**Can I use Downlink on more than one computer?**
> Run Downlink on one computer per vault. You can still sync the vault to other computers and people, but they get the notes only, not Downlink's features (see the next question). If two computers both run Downlink, they can create duplicate notes and undo each other's settings.
> - **Obsidian Sync:** leave the two community plugin options off (the default), and don't install Downlink on the other computers.
> - **iCloud, Dropbox, Syncthing and similar:** the plugin travels with the vault. On the other computers, turn on Restricted mode under **Settings → Community plugins**. This turns off every community plugin there.
>
> **Teams:** pick one person to manage the vault. Only they need the YouTube key. Everyone else can read and search the notes, but can't use the Preview panel.

**What works on a synced device that doesn't run Downlink?**
> Everything Downlink writes is an ordinary note, so you can read, search, and edit show notes, chapters, transcripts, and properties. The tables in folder notes work too, as long as the Bases core plugin is on.
>
> These need Downlink running on that device:
> - **The Preview panel:** no HLS video, no built-in player, no jumping to a chapter, and no transcript that follows along.
> - **The Dashboard and Downlink Review:** no adding feeds, refreshing them, or approving updates.
> - **Folder notes:** clicking a folder doesn't open its note, which shows up in the folder as `index`.
>
> To play something there, use the links in the note's properties. `video-url` opens a video on YouTube, and `enclosure-url` opens a podcast episode's standard audio or video file. If an episode has HLS video, its address is under `alternate-enclosure-url`; paste it into an app that plays HLS, such as Safari or VLC.
>
> Preview doesn't run on phones, tablets, or Obsidian Publish sites either.

**Found a bug or have a question?**
> Post in [Discussions](https://github.com/AwdioMedia/Downlink/discussions) or email us at [inbox@downlink.io](mailto:inbox@downlink.io). GitHub Issues are limited to maintainers.

# 6 Help
## 6.1 Documentation
https://docs.downlink.io is coming soon.

## 6.2 Video Tutorials
Subscribe to our [YouTube channel (@down-link)](https://youtube.com/@down-link). We will soon be publishing tutorials on a rolling basis. Stay tuned.

## 6.3 Reddit
We lurk and occasionally post on [r/ObsidianMD](https://www.reddit.com/r/ObsidianMD/) and [r/podcasting](https://www.reddit.com/r/podcasting/).

Follow us: [u/down-link](https://www.reddit.com/user/down-link/)

# 7 Road Map
See [ROADMAP.md](./ROADMAP.md) for what's planned and what each item is waiting on.

Highlights:
- **Podcasting** — `<podcast:podping>` live notifications, ingest whole networks with `<podcast:publisher>` tag
- **YouTube** — Detect `seasons` and `episodes` from "shows" once YouTube exposes those data via the API
- **Views** — per-channel dashboards, a playlists view
- **Additional feed types** — Ghost, Substack, beehiiv, Twitch, Vimeo, PeerTube, press releases, Federal Register, academic journals

# 8 More from Awdio
- [Awdio Media Group](https://awdio.org)
- [Fart FM®](https://fart.fm)
- [The Governed](https://governed.org)
- [The Show Notes](https://theshownotes.net)
----
<p align="center">
  <img src="./media/logo.png" alt="logo" width="300"><br>
  Pull down, link up.<br>
  © 2026 Awdio LLC. Licensed under GPL-3.0.
</p>
