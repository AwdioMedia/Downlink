// Sidebar view for Downlink-tracked notes. Podcast/YouTube episodes get a real player
// (HLS/mp4 via MediaPlayer, or a YouTube iframe embed); podcast-show/youtube-channel notes
// get a non-playable info card. active-note-sync.ts drives which mode is shown.

import { Component, ItemView, Keymap, MarkdownRenderer, Notice, WorkspaceLeaf } from 'obsidian';
import DownlinkPlugin from '../main';
import { PodcastEpisode } from '../types';
import { selectPlaybackSource } from '../utils/enclosure-selection';
import { ImageLightboxModal } from './image-lightbox';
import { MediaPlayer } from './media-player';

export const MEDIA_PLAYER_VIEW_TYPE = 'downlink-media-player';

export interface YouTubeVideoDisplay {
	videoId: string;
	title: string;
}

/** One candidate image for the player's artwork area. `url` is optional so callers can pass the
 *  full set of levels positionally and let renderArtwork() drop whatever a given episode lacks. */
interface ArtworkCandidate {
	url?: string;
	/** Shown under the image when it renders as a thumbnail, and as its tooltip either way. */
	label: string;
}

/** One label/value line in the panel's detail list, used by both the episode player and the
 *  non-playable channel/show card. */
export interface PlayerMetaRow {
	label: string;
	value: string;
	/** Renders the value as a clickable internal vault link instead of plain text. `target` is the
	 *  raw wikilink target (what sits inside `[[…]]`, minus any alias), resolved relative to
	 *  `sourcePath` the same way Obsidian resolves a link written in that note. */
	link?: { target: string; sourcePath: string };
}

/**
 * Fields for the non-playable channel/show info card, in render order: image, title, subtitle,
 * description, then `rows`.
 *
 * Which details appear — and in what order — is the caller's call, not this view's: a podcast show
 * and a YouTube channel expose different facts and want them ranked differently. active-note-sync
 * builds `rows` from each note's frontmatter, so adding a field there needs no change here.
 */
export interface ChannelInfoDisplay {
	title: string;
	imageUrl?: string;
	/** Round-crops the image and labels it "Avatar" — YouTube channel avatars are circular. */
	avatar?: boolean;
	/** Rendered directly under the title, above the description (YouTube's @handle). */
	subtitle?: string;
	/** Makes the subtitle a link to this URL (the channel's own page). Ignored without a subtitle. */
	subtitleUrl?: string;
	description?: string;
	rows?: PlayerMetaRow[];
}

export class MediaPlayerView extends ItemView {
	private mediaPlayer?: MediaPlayer;
	private artEl!: HTMLElement;
	private mediaHostEl!: HTMLElement;
	private thumbsHostEl!: HTMLElement;
	private metaEl!: HTMLElement;
	private notesEl!: HTMLElement;
	/** Bumped by every resetView(). Async work started by one load compares against this before
	 *  touching the DOM, so a slow read can't render into the panel after the user has moved on. */
	private renderGeneration = 0;
	/** Owns the lifecycle of the current show-notes markdown render. Rendered markdown can register
	 *  child components (embeds, callouts), so each render gets its own component to unload rather
	 *  than piling children onto the view for as long as the sidebar stays open. */
	private showNotesComponent?: Component;

	constructor(leaf: WorkspaceLeaf, private plugin: DownlinkPlugin) {
		super(leaf);
		this.navigation = false;
	}

	getViewType(): string {
		return MEDIA_PLAYER_VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Downlink player';
	}

	getIcon(): string {
		return 'play-circle';
	}

	async onOpen(): Promise<void> {
		const container = this.contentEl;
		container.empty();
		container.addClass('downlink-player-view');

		// Media host comes first in the flow deliberately: it's sticky-pinned to the top of the pane
		// (see .downlink-player-media in styles.css) so the transport controls stay reachable however
		// short the pane gets. Sticky can only hold an element within its own place in the flow, so
		// anything created before it here would push the controls below the fold at scroll-top.
		this.mediaHostEl = container.createDiv({ cls: 'downlink-player-media' });

		// Holds the primary artwork — the most specific image available (see renderArtwork). Scrolls
		// under the pinned player above it.
		this.artEl = container.createDiv({ cls: 'downlink-player-art' });

		// The broader artwork levels and the detail rows share one horizontal band: thumbnails in a
		// narrow left column, facts filling the width to their right. Stacked vertically (as they
		// were) the thumbnails left the whole right half of the pane empty.
		const detailsEl = container.createDiv({ cls: 'downlink-player-details' });
		this.thumbsHostEl = detailsEl.createDiv({ cls: 'downlink-player-details-thumbs' });
		this.metaEl = detailsEl.createDiv({ cls: 'downlink-player-meta' });

		// Show notes stay out of that band and run the full pane width — prose in a column narrowed
		// by a 64px thumbnail beside it would trade the whitespace above for worse line lengths.
		this.notesEl = container.createDiv({ cls: 'downlink-player-notes' });

		this.renderEmptyState();

		// Registered once: the closure reads this.mediaPlayer by reference at unload time,
		// so it correctly tears down whichever player is current even after multiple
		// loadEpisode() calls, without stacking a destroy callback per load.
		this.register(() => this.mediaPlayer?.destroy());
	}

	async onClose(): Promise<void> {
		// Teardown is handled by the register() callback from onOpen().
	}

	/**
	 * Loads an episode into the player.
	 *
	 * All three artwork levels are shown when present, broadest to most specific: channelImageUrl
	 * (the show's itunes:image), the episode's own image, and the current chapter's image. Whatever
	 * is missing is simply skipped, so an episode with no art of its own still shows the show cover.
	 *
	 * chapterImageUrl has no producer yet — PodcastChapters currently captures only the chapters
	 * file's URL, not its fetched/parsed contents — so it stays undefined until podcast:chapters
	 * support lands.
	 *
	 * `rows` are the detail lines shown under the title. As with the channel card, which facts appear
	 * and in what order is the caller's call (see active-note-sync's episodeRows) — this view only
	 * renders what it's handed, so adding a field there needs no change here.
	 *
	 * `showNotes` is a promise because the note's body has to be read off disk, unlike frontmatter.
	 * Everything else renders synchronously and the notes are appended whenever the read lands — the
	 * player must never wait on file I/O to become playable.
	 */
	loadEpisode(
		episode: PodcastEpisode,
		options?: {
			channelImageUrl?: string;
			chapterImageUrl?: string;
			rows?: PlayerMetaRow[];
			notes?: { markdown: Promise<string | undefined>; sourcePath: string; label: string };
		},
	): void {
		const source = selectPlaybackSource(episode, {
			preferStandardVideoOverHls: this.plugin.settings.preferStandardVideoOverHls,
		});

		if (!source) {
			this.renderEmptyState('No playable source found for this episode.');
			return;
		}

		this.resetView();

		const mediaEl =
			source.kind === 'video'
				? this.mediaHostEl.createEl('video', { attr: { controls: true, playsinline: true } })
				: this.mediaHostEl.createEl('audio', { attr: { controls: true } });

		this.mediaPlayer = new MediaPlayer(mediaEl, {
			onFallback: (reason) => new Notice(`Downlink: ${reason}`),
		});

		const mp4Fallback =
			source.isHls && episode.enclosureUrl
				? { url: episode.enclosureUrl, mimeType: episode.enclosureType ?? 'video/mp4' }
				: undefined;

		this.mediaPlayer.load(source, mp4Fallback);

		this.renderArtwork(
			[
				{ url: options?.channelImageUrl, label: 'Cover' },
				{ url: episode.imageUrl, label: 'Episode' },
				{ url: options?.chapterImageUrl, label: 'Chapter' },
			],
			episode.title,
		);

		this.metaEl.createDiv({ text: episode.title, cls: 'downlink-player-meta-title' });
		for (const row of options?.rows ?? []) this.renderMetaRow(row);

		this.renderNotesWhenReady(options?.notes);
	}

	/**
	 * Appends a body section once its read lands, dropping it if the user navigated on first.
	 *
	 * The read is a promise because a note's body has to come off disk, unlike its frontmatter.
	 * Everything else renders synchronously and this lands whenever it lands — the player must never
	 * wait on file I/O to become playable.
	 */
	private renderNotesWhenReady(
		notes: { markdown: Promise<string | undefined>; sourcePath: string; label: string } | undefined,
	): void {
		if (!notes) return;

		const { markdown, sourcePath, label } = notes;
		// Captured before awaiting: resetView() bumps the generation on every load, so a read that
		// lands after the user has already moved on is dropped instead of appending an old item's
		// notes under the new one's title.
		const generation = this.renderGeneration;
		void markdown.then((md) => {
			if (generation !== this.renderGeneration || !md) return;
			void this.renderNotes(md, sourcePath, label);
		});
	}

	/**
	 * Embeds YouTube's own iframe player — the public feed exposes only a videoId, no direct media
	 * file, so there's no route through MediaPlayer/hls.js for YouTube content.
	 *
	 * `rows` follows the same contract as the episode and channel cards: the caller decides which
	 * facts appear and in what order (see active-note-sync's youTubeVideoRows).
	 */
	loadYouTubeVideo(
		video: YouTubeVideoDisplay,
		options?: {
			rows?: PlayerMetaRow[];
			notes?: { markdown: Promise<string | undefined>; sourcePath: string; label: string };
		},
	): void {
		this.resetView();

		this.mediaHostEl.createEl('iframe', {
			cls: 'downlink-player-youtube-embed',
			attr: {
				src: `https://www.youtube.com/embed/${video.videoId}`,
				allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share',
				allowfullscreen: 'true',
				frameborder: '0',
			},
		});

		// A styled title element rather than setText on the container: the plain text node this
		// replaced couldn't carry the title styling the other two cards use, and left nothing for the
		// detail rows below it to sit against.
		this.metaEl.createDiv({ text: video.title, cls: 'downlink-player-meta-title' });
		for (const row of options?.rows ?? []) this.renderMetaRow(row);

		this.renderNotesWhenReady(options?.notes);
	}

	/** Non-playable info card for a podcast-show or youtube-channel note. */
	showChannelInfo(info: ChannelInfoDisplay): void {
		this.resetView();

		if (info.avatar) this.artEl.addClass('downlink-player-art-avatar');

		this.renderArtwork([{ url: info.imageUrl, label: info.avatar ? 'Avatar' : 'Cover' }], info.title);

		this.metaEl.createDiv({ text: info.title, cls: 'downlink-player-meta-title' });

		if (info.subtitle) {
			// An anchor only when there's somewhere to go: a handle with no resolvable channel URL
			// would otherwise render as link-colored text that does nothing when clicked.
			if (info.subtitleUrl) {
				this.metaEl.createEl('a', {
					cls: 'downlink-player-meta-subtitle',
					text: info.subtitle,
					href: info.subtitleUrl,
					attr: { target: '_blank', rel: 'noopener' },
				});
			} else {
				this.metaEl.createDiv({ cls: 'downlink-player-meta-subtitle', text: info.subtitle });
			}
		}

		if (info.description) this.renderDescription(info.description);

		for (const row of info.rows ?? []) this.renderMetaRow(row);
	}

	/**
	 * Appends a body section — an episode's show notes, a video's description — rendered through
	 * Obsidian's own markdown pipeline so it reads exactly as it does in the note. That pipeline is
	 * doing real work here: a podcast description arrives as raw HTML (refresh-feed.ts writes it into
	 * the body verbatim), a YouTube one as plain text, and the user may have since added markdown of
	 * their own — MarkdownRenderer handles all three, where assigning text content would print the
	 * tags and innerHTML would hand untrusted feed markup a direct route into the DOM.
	 *
	 * Collapsed by default and toggled open, per the properties panel: a full set of show notes runs
	 * to link lists and credits, long enough to bury the artwork and detail rows above it.
	 */
	private async renderNotes(markdown: string, sourcePath: string, label: string): Promise<void> {
		const generation = this.renderGeneration;

		const section = this.notesEl.createDiv({ cls: 'downlink-player-show-notes is-collapsed' });
		section.createDiv({ cls: 'downlink-player-show-notes-label', text: label });

		// `markdown-rendered` earns the output the vault's own reading-view typography, so notes look
		// the same here as in the note itself.
		const bodyEl = section.createDiv({ cls: 'downlink-player-show-notes-body markdown-rendered' });

		const component = new Component();
		this.addChild(component);
		this.showNotesComponent = component;

		await MarkdownRenderer.render(this.app, markdown, bodyEl, sourcePath, component);

		// Rendering is async, so the same staleness check as the caller's applies again here.
		if (generation !== this.renderGeneration) return;

		// MarkdownRenderer's output is plain DOM in a plugin view, outside the containers core's
		// delegated link handler covers — same situation as renderMetaRow's link.
		bodyEl.addEventListener('click', (evt) => {
			const anchor = (evt.target as HTMLElement).closest('a.internal-link');
			if (!anchor) return;
			evt.preventDefault();
			const target = anchor.getAttribute('data-href') ?? anchor.getAttribute('href');
			if (target) void this.app.workspace.openLinkText(target, sourcePath, Keymap.isModEvent(evt));
		});

		// Nothing hidden means no toggle: short notes shouldn't grow a control that does nothing.
		// Two cases deliberately count as "might overflow" rather than "fits": unloaded images, whose
		// height isn't in scrollHeight yet, and a zero-height measurement, which means the pane isn't
		// laid out (a background sidebar tab) and the numbers can't be trusted. Both keep the toggle,
		// so the worst case is an unnecessary control rather than content clipped out of reach.
		const measured = bodyEl.clientHeight > 0;
		const fits = measured && bodyEl.scrollHeight <= bodyEl.clientHeight + 1 && !bodyEl.querySelector('img');
		if (fits) {
			section.removeClass('is-collapsed');
			return;
		}

		const toggle = section.createEl('button', {
			cls: 'downlink-player-show-notes-toggle',
			text: 'Show more',
		});
		toggle.addEventListener('click', () => {
			const collapsed = section.classList.toggle('is-collapsed');
			toggle.setText(collapsed ? 'Show more' : 'Show less');
		});

		// Clicking the clamped text opens it too, matching the properties panel. Expand-only: the
		// button handles collapsing, so a stray click while reading can't shut the notes again.
		// Anchors are exempt so following a link doesn't double as a toggle.
		bodyEl.addEventListener('click', (evt) => {
			if (!section.hasClass('is-collapsed')) return;
			if ((evt.target as HTMLElement).closest('a')) return;
			section.removeClass('is-collapsed');
			toggle.setText('Show less');
		});
	}

	/**
	 * Descriptions are clamped to a few lines and expand on click. A YouTube channel description
	 * runs to 1000 characters and a show's <description> can be longer still — unclamped, either
	 * pushes every detail row below the fold in a sidebar-width pane, which is where the facts the
	 * card exists to show actually live.
	 */
	private renderDescription(description: string): void {
		const el = this.metaEl.createEl('p', {
			cls: 'downlink-player-meta-description',
			text: description,
			attr: { title: 'Select to expand or collapse' },
		});
		el.addEventListener('click', () => el.classList.toggle('is-expanded'));
	}

	/**
	 * Renders the artwork stack. Candidates are passed broadest → most specific; the most specific one
	 * that actually has a URL becomes the large primary image in artEl, and the remaining (broader)
	 * ones render as labelled thumbnails in thumbsHostEl, the left column of the details band. Every
	 * image is click-to-zoom into the lightbox. Renders nothing at all when no candidate has a URL,
	 * which lets the `:empty` rules on both hosts collapse them (e.g. for YouTube videos).
	 *
	 * Precedence is what a level's absence means here, not a special case: with chapter art playing,
	 * the episode's art and the cover become thumbnails; with no chapter art, the episode's art plays
	 * large above a lone cover thumbnail; with neither, the cover itself plays large and there are no
	 * thumbnails to show.
	 */
	private renderArtwork(candidates: ArtworkCandidate[], alt: string): void {
		// Dropping duplicates keeps an episode that simply reuses the show's cover from rendering
		// the same image twice. Walking most-specific-first means the survivor of a duplicate pair
		// is the more specific level, so it's the one that gets promoted to primary below.
		const seenUrls = new Set<string>();
		const artwork: { url: string; label: string }[] = [];
		for (const { url, label } of [...candidates].reverse()) {
			if (!url || seenUrls.has(url)) continue;
			seenUrls.add(url);
			artwork.unshift({ url, label });
		}

		// Leaves `artwork` holding just the broader levels to render as thumbnails.
		const primary = artwork.pop();
		if (!primary) return;

		this.createArtImage(this.artEl, primary, alt, 'downlink-player-art-primary');
		if (artwork.length === 0) return;

		// Thumbnails run most specific → broadest, the reverse of the order the candidates arrive in,
		// so they read as a zoom out from the primary image: with a chapter image playing large, the
		// episode's own art sits nearest it and the show cover furthest. "Nearest" is directional and
		// the CSS handles both directions — first means topmost in the stacked column of a wide pane,
		// and leftmost in the row it becomes when the pane is narrow (see the container query in
		// styles.css). Every level renders at the same 64px, whichever position it lands in.
		const thumbsEl = this.thumbsHostEl.createDiv({ cls: 'downlink-player-art-thumbs' });
		for (const art of artwork.reverse()) {
			const thumbEl = thumbsEl.createDiv({ cls: 'downlink-player-art-thumb' });
			this.createArtImage(thumbEl, art, alt);
			thumbEl.createSpan({ cls: 'downlink-player-art-thumb-label', text: art.label });
		}
	}

	private createArtImage(
		parentEl: HTMLElement,
		art: { url: string; label: string },
		alt: string,
		cls?: string,
	): void {
		const img = parentEl.createEl('img', {
			cls,
			attr: { src: art.url, alt: `${art.label}: ${alt}`, title: art.label },
		});
		img.addEventListener('click', () => new ImageLightboxModal(this.app, art.url, alt).open());
	}

	private renderMetaRow({ label, value, link }: PlayerMetaRow): void {
		const row = this.metaEl.createDiv({ cls: 'downlink-player-meta-row' });
		row.createSpan({ cls: 'downlink-player-meta-label', text: label });

		if (!link) {
			row.createSpan({ cls: 'downlink-player-meta-value', text: value });
			return;
		}

		// The `internal-link` class is what earns Obsidian's own link styling and hover-preview
		// treatment. The click has to be handled here regardless: core's delegated link handler runs
		// on rendered-markdown containers, not on arbitrary plugin view DOM, so an anchor left to
		// itself would look like a link and do nothing.
		const anchor = row.createEl('a', {
			cls: 'internal-link downlink-player-meta-value',
			text: value,
			href: link.target,
		});
		anchor.addEventListener('click', (evt) => {
			evt.preventDefault();
			// Mod-click (or middle-click) opens in a new tab, matching link behavior everywhere else
			// in Obsidian — the player is a sidebar, so following a link in place isn't always wanted.
			void this.app.workspace.openLinkText(link.target, link.sourcePath, Keymap.isModEvent(evt));
		});
	}

	/** Tears down whatever mode was previously showing (player or info card) before rendering the next. */
	private resetView(): void {
		this.renderGeneration++;
		this.mediaPlayer?.destroy();
		this.mediaPlayer = undefined;

		if (this.showNotesComponent) {
			// removeChild unloads it, tearing down anything the rendered markdown registered.
			this.removeChild(this.showNotesComponent);
			this.showNotesComponent = undefined;
		}

		this.mediaHostEl.empty();
		this.artEl.empty();
		// empty() clears children, not classes — without this an avatar's round crop would stick to
		// the next episode's square cover art.
		this.artEl.removeClass('downlink-player-art-avatar');
		this.thumbsHostEl.empty();
		this.metaEl.empty();
		this.notesEl.empty();
	}

	private renderEmptyState(message = 'No episode loaded.'): void {
		this.resetView();
		this.metaEl.setText(message);
	}
}
