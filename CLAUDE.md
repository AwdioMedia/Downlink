# Project: Downlink
Downlink is a community plugin for the note taking app Obsidian. Downlink continuously ingests RSS feed metadata (podcasts, YouTube, blogs, etc.) into Obsidian, allowing users to build local knowledge management systems. Downlink parses RSS feed XML to populate YAML fields in Obsidian notes.

# Code
- You will write code in TypeScript and JavaScript.
- Use DOMParser and XPath to parse XML from RSS feeds.
- Users will supply their own secret API key for YouTube, kept in their Obsidian Keychain; you will use it to fetch metadata from YouTube. Podcast Index search goes through a proxy Downlink operates (`search.downlink.io`, source in `worker/`) and needs no user key. 

# Tags
- **Downlink does not use tags.** Obsidian users hold strong opinions on how best to implement tags in their vaults and we don't want to muddy up your systems. We use folders out of necessity, but won't complicate your vaults much more than that.
- Concretely: never write the `tags` (or `tag`) frontmatter key, and never emit a bare `#hashtag` into a note body. Both are reserved by Obsidian and feed the vault's global tag namespace — the user's namespace, not a feed's.
- Source-supplied keywords aren't ingested at all — not as `tags`, and not renamed to `keywords` either. They're hidden SEO metadata no viewer ever sees, YouTube's own guidance is that they play a minimal role in discovery, they're routinely keyword-stuffed with near-duplicates, and nothing in Downlink reads them. Sixty strings per note is exactly the vault complication this section exists to refuse.
- **"It's free" is not a reason to ingest a field.** Quota being per-call rather than per-part makes extra data cheap to *fetch*, which is a reason not to worry about cost — never a reason to put it in a user's note. Every field has to earn its place on its own.

# Note Content Safety
- Never delete or overwrite a user's markdown body content, **except where the user has asked you to, for that kind of section, on that feed**. Once a note exists, its body belongs to the user to edit, annotate, and extend — Downlink must never assume on its own that it can safely regenerate or resync it. The one exception is the `accept` update mode below, which is off by default, chosen per kind and per feed, and is the only thing in Downlink that rewrites body copy without asking each time. Everything else in this section holds unconditionally.
- YAML frontmatter is fair game to update on refresh — it's structured metadata Downlink itself is tracking (mirroring the source feed's XML), not user prose.
- **Downlink never deletes a user's notes, and never offers to.** No "delete feed", no "trash this feed's notes", no purge command — however well-guarded. A feed's notes are the user's archive, and removing them is the user's own act in Obsidian, where deleting a note or folder is core behaviour. The way to stop following a feed is **Pause feed** in its settings; deleting its show/channel note drops the registration and touches nothing else. The one file-trash in Downlink is `dropDuplicateItems`, for twins Downlink itself created, and it is the exception that stays singular. Decided 2026-10-07 after a trash-on-stop option was built and withdrawn; see ROADMAP.md.
- **Downlink writes only to notes it made**, and a note proves that with the `downlink-id` its manifest record was keyed on — never by being at the path the record remembers. `DownlinkManifestStore.fileOf` is the one way a writer resolves a tracked note; a file that can't prove it's the record's is left untouched and its record dropped. A note with no record at all is picked back up only if it carries a `downlink-id` and names its own source, and picking it up changes none of its text (`src/feeds/recover-notes.ts`). See `.claude/rules/titles-and-identity.md`.
- A **container** note is the one case where body copy is written outside note creation, because it's created empty and populated by the refresh that follows. `seedEmptyBody` keeps that within the rule rather than bending it: an empty body has nothing to overwrite. See `.claude/rules/descriptions.md`.
- Concretely: an episode/video note's body (e.g. the `# Show Notes` section written from the feed's `<description>` on ingestion) is written once, at creation, and never rewritten by a later refresh — even if the source feed's description changes upstream after publish. If a user wants an episode's note to pick up a fresh edit made at the source, they either accept it from the review, switch that kind to `accept` for that feed, or delete the note themselves; `refreshFeed` then recreates it from scratch (see `src/feeds/refresh-feed.ts`'s missing-entry handling), which is safe precisely because there's no existing user content to lose at that point.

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

# Releasing
- **Never push a version number to `main` before the GitHub release with that number is published.** `manifest.json` on `main` is live: Obsidian reads the version from it, then downloads the release whose tag matches. With no such release, installing or updating Downlink from the plugin browser can fail for everyone until one is published. Pushing `main` is never "users get nothing yet" when `manifest.json` changed.
- What happened, 2026-12-30: the 1.0.1 version change was pushed to `main` ahead of a preview scan, with the tag and release left for afterwards. `main` advertised a version that didn't exist until 1.0.1 was hurried out that night.
- The order for every release:
  1. On a branch that already contains everything on `main`, commit the fixes and the version change (`npm version x.y.z --no-git-tag-version`, which updates `manifest.json`, `versions.json`, `package.json` and `package-lock.json`). Run the build, lint and `npm test`, then push the branch.
  2. Josh runs **Review branch** on that branch in Obsidian's dashboard. Fix what it finds now, because a published version can only be corrected by a new one.
  3. Tag the branch's last commit `x.y.z` (no `v`) and push the tag. The release workflow builds a **draft** release; check it has `main.js`, `manifest.json` and `styles.css`.
  4. Josh publishes the draft.
  5. Only then fast-forward `main` to the tagged commit and push it. Josh presses **Check for new releases** in the dashboard.
- Never give a branch the same name as a version. The tag needs that name, and Git can't tell the two apart; use something like `fixes-1.0.2`.
- README-only changes can go to `main` without a release.

# Topic rules
Design rationale for each subsystem lives in `.claude/rules/`, one file per topic. Each loads automatically when you read a source file it is scoped to (its `paths:` frontmatter). For a cross-cutting change, or a file no rule is scoped to, read the relevant rule file directly before editing.
- `vault-layout.md` — Vault layout: one folder per feed, folder notes, explorer badges, titles, graph labels
- `episode-subfolders.md` — Episode subfolders (Season/Year/None, Reorganize, folder renames, delete guard)
- `youtube-shorts-folder.md` — A channel's Shorts folder
- `youtube-year-folders.md` — A channel's videos filed by year
- `folder-note-base.md` — A folder note carries its own Base
- `feed-search.md` — Finding a feed by name: Apple / Podcast Index / YouTube search, RSS tab, artwork lightbox, Worker
- `youtube-search-cost.md` — YouTube search quota cost
- `podcast-networks.md` — Podcast networks
- `youtube-ingestion.md` — YouTube ingestion: Atom feed, Data API, library walk, playlists, API key
- `youtube-captions.md` — YouTube captions and the OAuth account
- `youtube-collaborators.md` — Collaborator uploads
- `youtube-podcast-playlists.md` — YouTube podcast playlists linked to RSS shows
- `episode-video-links.md` — Video ↔ episode links
- `titles-and-identity.md` — Titles change; identity must not
- `filenames.md` — Cross-platform filenames
- `note-dates.md` — Note dates match publication dates
- `descriptions.md` — Descriptions in the body, and description drift
- `podcasting-2-channel-tags.md` — Podcasting 2.0 channel tags
- `hosting-provider.md` — Who hosts a show and who measures it: `hosting-provider`, `analytics-providers`, the opawg lists
- `chapters.md` — Chapters
- `transcripts.md` — Transcripts
- `raw-xml.md` — Raw XML lives in the note
- `review-updates.md` — Downlink Review, and review-or-accept modes
- `youtube-hashtags.md` — Tags, continued: YouTube hashtags and description rendering
- `media-playback.md` — Media playback: tracks, HLS, transport, fullscreen
- `media-downloads.md` — Local downloads: the opt-in archive of enclosures and artwork, where files go, how a note binds to one
- `preview-panel.md` — The Preview panel, and its kind line
- `dashboard.md` — The dashboard: feeds list and stat tiles
- `links.md` — Links Downlink draws itself
- `user-agent.md` — User-Agent and feed-fetch retries
- `view-placement.md` — Where each view lives: Dashboard and Review in the main area, Preview in a sidebar
- `settings-tabs.md` — How Downlink Settings and a feed's settings are split into tabs, and the About tab
- `obsidian-internals.md` — Obsidian internals gotchas

# Related docs
See `AGENTS.md` for general Obsidian plugin engineering conventions (build tooling, file structure, manifest rules, coding conventions).

See `SPEC.md` for the HLS implementation in full — ingestion of `<podcast:alternateEnclosure>`, the audio/video track model and selection rules, hls.js playback and error handling, the audio/video toggle, what's deliberately out of scope, and the Podcast Standards Project reference feed used to test it (`https://podcast-standards-project.github.io/hls-video/feed.xml`), including what that feed does *not* cover. Read it before changing anything in `src/utils/enclosure-selection.ts` or `src/ui/media-player.ts`.

See `ROADMAP.md` for planned work and what each item is waiting on — check it before starting anything that looks like a new feature, and record deferred work there rather than only in a code comment. It's also where the reasoning lives for things deliberately *not* built yet (YouTube Shows, `<podcast:publisher>`, local downloads), so a future decision doesn't re-derive it.
