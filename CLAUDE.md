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

# Related docs
See `AGENTS.md` for general Obsidian plugin engineering conventions (build tooling, file structure, manifest rules, coding conventions).
