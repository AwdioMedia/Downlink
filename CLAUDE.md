# Project: Downlink
Downlink is a community plugin for the note taking app Obsidian. Downlink continuously ingests RSS feed metadata (podcasts, YouTube, blogs, etc.) into Obsidian, allowing users to build local knowledge management systems. Downlink parses RSS feed XML to populate YAML fields in Obsidian notes.

# Code
- You will write code in TypeScript and JavaScript.
- Use DOMParser and XPath to parse XML from RSS feeds.
- Users will supply their own secret API keys for YouTube and the Podcast Index. Users will keep keys in their Obsidian Keychains. You will use the secret keys to fetch metadata from YouTube and the Podcast Index. 

# Note Content Safety
- Never delete or overwrite a user's markdown body content, under any circumstances. Once a note exists, its body belongs to the user to edit, annotate, and extend — Downlink must never assume it can safely regenerate or resync it.
- YAML frontmatter is fair game to update on refresh — it's structured metadata Downlink itself is tracking (mirroring the source feed's XML), not user prose.
- Concretely: an episode/video note's body (e.g. the `# Show Notes` section written from the feed's `<description>` on ingestion) is written once, at creation, and never rewritten by a later refresh — even if the source feed's description changes upstream after publish. If a user wants an episode's note to pick up a fresh edit made at the source, they must delete the note themselves; `refreshFeed` then recreates it from scratch (see `src/feeds/refresh-feed.ts`'s missing-entry handling), which is safe precisely because there's no existing user content to lose at that point.

# Customers & Use Cases
Podcast Production Companies and YouTube Channel Managers:
- Create local archives and libraries of already published content.
- Using Obsidian Publish, Downlink users can publish vaults to the internet in order to build and foster community around a podcast or YouTube channel.
- Prioritize data sovereignty by breaking reliance on cloud-based Content Management Systems.

# Dependencies
- Core Plugins 
    - Bases: Use to create databases
- Downlink writes structured YAML frontmatter directly when creating notes on ingestion (episodes, podcasts, YouTube videos, YouTube channels, etc.), rather than depending on the Templates core plugin — Templates has no public API for applying a template outside an open editor, so it isn't a viable ingestion dependency
- users will never be required to download any other community plugins in order for Downlink to operate
- Access Bases via `app.internalPlugins` (core plugins), not `app.plugins` (community plugins), to keep this guarantee true in practice

# Media Playback
- Default playback preference is streaming audio and video, not downloading to disc.
- Users can switch to downloading content locally via Downlink settings > Advanced settings.
- When users enable local downloads, flag that this will consume disc space.
- Audio streams natively in Obsidian. Standard RSS 2.0 `<enclosure>` mp4 video also streams natively.
- Video streaming source hierarchy: prefer HLS from the Podcasting 2.0 `<podcast:alternateEnclosure>` tag when present, falling back to standard mp4 `<enclosure>` when it is not.
- Settings toggle "Prefer standard video over HLS" lets users invert this hierarchy, defaulting to mp4 even when an HLS alternateEnclosure is available.
- Obsidian runs on Electron/Chromium, which has no native HLS (`.m3u8`) support (unlike Safari). HLS playback requires bundling a JS library (e.g. `hls.js`) that uses Media Source Extensions to feed segments into the `<video>` element.

# Obsidian internals gotchas
Undocumented Obsidian internals Downlink relies on (verified against the installed Obsidian build's `obsidian.asar` — re-verify against a current build if behavior seems off after an Obsidian update):
- **Tab icons are CSS-hidden for plain note tabs.** Obsidian ships a global rule — `.mod-root .workspace-tab-header[data-type="markdown"] .workspace-tab-header-inner-icon { display: none; }` — that hides the icon element for every ordinary note tab, regardless of what `leaf.view.getIcon()` returns. Writing icon content into that element does nothing until something overrides this rule for the specific tab (Downlink does this by adding a marker class to `tabHeaderEl` and overriding with `display: flex !important` scoped to that class — see `src/ui/channel-note-tab-icon.ts` and `styles.css`). Custom `ItemView`s (not `data-type="markdown"`) aren't affected and show icons normally.
- **`WorkspaceLeaf.updateHeader()` always redraws the tab icon from `leaf.view.getIcon()`, after whatever triggered it.** It fires on title changes, focus changes, tab reorder, etc. Any attempt to set a per-note tab icon by patching the DOM icon element directly, or by patching `view.getIcon()` and waiting for the next natural redraw, loses the race against this redraw. The reliable approach is wrapping `WorkspaceLeaf.prototype.updateHeader` itself (call the original, then apply the override after), so there's nothing left to race.
- Both `updateHeader` and the `tabHeaderEl`/`tabHeaderInnerIconEl` properties it uses are undocumented internals, not in `obsidian.d.ts`. Code depending on them should degrade silently (no-op) rather than throw if they're ever missing/renamed in a future Obsidian version.

# Related docs
See `AGENTS.md` for general Obsidian plugin engineering conventions (build tooling, file structure, manifest rules, coding conventions).
