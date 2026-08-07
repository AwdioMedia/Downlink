# Project: Downlink
Downlink is a community plugin for the note taking app Obsidian. Downlink continuously ingests RSS feed metadata (podcasts, YouTube, blogs, etc.) into Obsidian, allowing users to build local knowledge management systems. Downlink parses RSS feed XML to populate YAML fields in Obsidian notes.

# Code
- You will write code in TypeScript and JavaScript.
- Use DOMParser and XPath to parse XML from RSS feeds.
- Users will supply their own secret API keys for YouTube and the Podcast Index. Users will keep keys in their Obsidian Keychains. You will use the secret keys to fetch metadata from YouTube and the Podcast Index. 

# Customers & Use Cases
Podcast Production Companies and YouTube Channel Managers:
- Create local archives and libraries of already published content.
- Using Obsidian Publish, Downlink users can publish vaults to the internet in order to build and foster community around a podcast or YouTube channel.
- Prioritize data sovereignty by breaking reliance on cloud-based Content Management Systems.

# Dependencies
- Core Plugins 
    - Bases: Use to create databases
    - Templates: Use to create new notes upon ingestion of new content (episodes, podcasts, YouTube videos, YouTube channels, etc.) with highly structured YAML frontmatter
- users will never be required to download any other community plugins in order for Downlink to operate
- Access Bases and Templates via `app.internalPlugins` (core plugins), not `app.plugins` (community plugins), to keep this guarantee true in practice

# Media Playback
- Default playback preference is streaming audio and video, not downloading to disc.
- Users can switch to downloading content locally via Downlink settings > Advanced settings.
- When users enable local downloads, flag that this will consume disc space.
- Audio streams natively in Obsidian. Standard RSS 2.0 `<enclosure>` mp4 video also streams natively.
- Video streaming source hierarchy: prefer HLS from the Podcasting 2.0 `<podcast:alternateEnclosure>` tag when present, falling back to standard mp4 `<enclosure>` when it is not.
- Settings toggle "Prefer standard video over HLS" lets users invert this hierarchy, defaulting to mp4 even when an HLS alternateEnclosure is available.
- Obsidian runs on Electron/Chromium, which has no native HLS (`.m3u8`) support (unlike Safari). HLS playback requires bundling a JS library (e.g. `hls.js`) that uses Media Source Extensions to feed segments into the `<video>` element.

# Related docs
See `AGENTS.md` for general Obsidian plugin engineering conventions (build tooling, file structure, manifest rules, coding conventions).
