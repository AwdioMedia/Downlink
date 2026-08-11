# Project: Downlink
Downlink is a community plugin for the note taking app Obsidian. Downlink continuously ingests RSS feed metadata (podcasts, YouTube, blogs, etc.) into Obsidian, allowing users to build local knowledge management systems. Downlink parses RSS feed XML to populate YAML fields in Obsidian notes.

# Code
- You will write code in TypeScript and JavaScript.
- Use DOMParser and XPath to parse XML from RSS feeds.
- Users will supply their own secret API keys for YouTube and the Podcast Index. Users will keep keys in their Obsidian Keychains. You will use the secret keys to fetch metadata from YouTube and the Podcast Index. 

# YouTube ingestion
- A user-supplied YouTube Data API v3 key is **required** for all YouTube ingestion. `addFeed` refuses to register a YouTube feed without one (before creating any note, folder, or registry entry), and `refreshFeed` fails the refresh with an actionable error. See `requireYouTubeApiKey` in `src/feeds/youtube-api.ts`.
- Division of labor: the public Atom feed (`youtube.com/feeds/videos.xml?channel_id=…`) is the **polling signal** — it's what cheaply answers "are there new videos?", and it remains the source of per-video entries. The Data API is the **metadata source** — everything written to a channel note (avatar, handle, description, country, created, subscriber/video/view counts, channel ID) comes from `channels.list`, because the feed carries none of it.
- `channels.list` quota is charged **per call (1 unit), not per part** — so request every part the channel note needs (`snippet`, `statistics`, `brandingSettings`) in one request rather than splitting them.
- The channel banner is `brandingSettings.image.bannerExternalUrl`. It comes back as a bare googleusercontent base URL with **no size suffix and is not usable as an `<img>` src until one is appended** (`=w2560`) — see `sizeBannerUrl`. The older `bannerImageUrl`/`bannerMobileImageUrl` fields are long removed from the API; don't reach for them. Many channels have no banner at all, so it's always optional.
- The banner is **ingested but deliberately not rendered** in the media player sidebar: it's written to the channel note's `banner-url` frontmatter and stops there. A banner is a wide header image and reads badly as a strip in a narrow sidebar, where the avatar is the identifying image. It's collected for a future per-feed channel dashboard, which has the width to use it properly — don't add it back to `showChannelInfo` without that being the actual ask.
- Handle → channel ID resolution goes through the API (`channels.list` `forHandle`/`forUsername`). Scraping the channel page HTML survives only as a last-resort fallback for legacy `/c/` vanity URLs — it breaks whenever YouTube reshuffles its markup or serves a consent interstitial.
- **The key lives in Obsidian's native keychain, never in Downlink's settings.** Users store it under **Settings → Keychain**; Downlink's settings pane only *links* to it, persisting the secret's ID (`youtubeApiKeySecretId`) and nothing else. Never write an API key into `data.json` — that file is unencrypted and syncs with the vault. Resolve the secret at the point of use via `app.secretStorage.getSecret(id)` (see `requireYouTubeApiKey`) rather than caching it, so deleting the secret takes effect immediately.
- The settings control is Obsidian's own `SecretComponent`, attached with `Setting.addComponent()` (there is no `addSecret()` builder). Three things to know, verified against `obsidian-1.13.6.asar`: its value is the secret **ID**, not the secret; `onChange` passes **`null`** when the user unlinks via the X, despite being declared `(value: string) => unknown`; and its button branches on `listSecrets().length` — a picker when the keychain has secrets, but Obsidian's **"Add secret" create dialog when it's empty**.
- That empty-keychain jump-to-create is why the setting only renders a `SecretComponent` when `listSecrets()` is non-empty. With an empty keychain it renders an "Open keychain" button instead (`app.setting.openTabById('keychain')` — an undocumented internal, so it falls back to a `Notice`), plus a `.downlink-setting-warning` line reading "No API keys found in your keychain." Linking should be a choice among keys the user already holds, never a create form they didn't ask for.
- Obsidian's button label is the literal `"Link..."`. Downlink strips the trailing ellipsis by rewriting `buttonEl.textContent` — `SecretComponent` exposes no way to relabel it. Match on the trailing ellipsis only, never the whole label, so the `"Change"` state and non-English locales pass through untouched.
- `app.secretStorage` requires Obsidian 1.11.4 — `manifest.json`'s `minAppVersion` is pinned there because of it. `setSecret`/`getSecret`/`listSecrets` are public API; `peekSecret`, `deleteSecret`, `isEncryptionAvailable`, `getLastAccess`, and the `'changed'` event exist at runtime but are **not** in `obsidian.d.ts` — don't depend on them.
- The API key is a secret interpolated into request URLs. It must never appear in an error message, `Notice`, or console log — error text reports only the API's own `error.message`/`error.reason`, never the URL that produced it.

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
