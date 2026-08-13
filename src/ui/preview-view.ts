// The Preview sidebar: what a Downlink-tracked note looks like at its source. Podcast/YouTube
// episodes get a real player (HLS/mp4 via MediaPlayer, or a YouTube iframe embed); shows, channels,
// and playlists get a non-playable info card. active-note-sync.ts drives which mode is shown.
//
// Named for what it does rather than for playback: the roadmap's feed types run to newsletters,
// press releases and journals, and a Federal Register entry has nothing to play.

import { Component, ItemView, Keymap, MarkdownRenderer, Notice, WorkspaceLeaf, setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { PodcastEpisode } from '../types';
import { selectPlaybackSource } from '../utils/enclosure-selection';
import { ImageLightboxModal } from './image-lightbox';
import { MediaPlayer } from './media-player';

export const PREVIEW_VIEW_TYPE = 'downlink-preview';

/** What this view's type id was before the rename, so a workspace saved by an older build doesn't
 *  restore a leaf Obsidian can no longer build — see main.ts's closeLegacyPlayerLeaves. */
export const LEGACY_MEDIA_PLAYER_VIEW_TYPE = 'downlink-media-player';

export interface YouTubeVideoDisplay {
	videoId: string;
	title: string;
}

/** One candidate image for the player's artwork area. `url` is optional so callers can pass the
 *  full set of levels positionally and let renderArtwork() drop whatever a given episode lacks. */
export interface ArtworkCandidate {
	url?: string;
	/** Shown under the image when it renders as a thumbnail, and as its tooltip either way. */
	label: string;
	/**
	 * How the image is cropped. Square is the default because most of what Downlink shows is square
	 * (podcast covers, episode art). The exceptions are the source's doing, not a style choice:
	 * YouTube delivers channel avatars as squares with the circle left to the client, so an uncropped
	 * one reads as the wrong image, and a playlist's cover is a video thumbnail, so squaring it cuts
	 * the sides off the frame.
	 */
	shape?: 'round' | 'wide';
}

/** A candidate that survived renderArtwork's "does it actually have a URL" pass. */
type ResolvedArtwork = ArtworkCandidate & { url: string };

/** One label/value line in the panel's detail list, used by the players and the info card alike. */
export interface PreviewMetaRow {
	label: string;
	value: string;
	/** Renders the value as a clickable internal vault link instead of plain text. `target` is the
	 *  raw wikilink target (what sits inside `[[…]]`, minus any alias), resolved relative to
	 *  `sourcePath` the same way Obsidian resolves a link written in that note. */
	link?: { target: string; sourcePath: string };
}

/**
 * A call-to-action link rendered below the detail rows, styled as a button. The card's only current
 * use is a podcast's `<podcast:funding>` targets, but nothing here is funding-specific — like
 * `rows`, what appears is the caller's call.
 */
export interface PreviewActionLink {
	label: string;
	/** Where the button goes. Callers are responsible for it being a real http(s) URL — this is
	 *  publisher-supplied text, and the view puts it straight into an href. */
	url: string;
	/** Lucide icon id, rendered ahead of the label. */
	icon: string;
}

/**
 * Fields for the non-playable info card, in render order: artwork, title, subtitle, description,
 * `rows`, `actions`, then `notes`.
 *
 * Used by every note that isn't playable — a podcast show, a YouTube channel, the channel's
 * playlists hub, and an individual playlist. Which details appear, and in what order, is the
 * caller's call rather than this view's: each of those exposes different facts and ranks them
 * differently. active-note-sync builds `rows` from each note's frontmatter, so adding a field there
 * needs no change here.
 */
export interface PreviewCardDisplay {
	title: string;
	/** Broadest → most specific, exactly as loadEpisode's levels: the most specific one with a URL
	 *  becomes the large image and the rest become labelled thumbnails (see renderArtwork). A
	 *  playlist uses both levels — its cover, over the avatar of the channel that owns it. */
	artwork?: ArtworkCandidate[];
	/** Rendered directly under the title, above the description (YouTube's @handle). */
	subtitle?: string;
	/** Makes the subtitle a link to this URL (the channel's own page). Ignored without a subtitle. */
	subtitleUrl?: string;
	/** Prose held in the note's *frontmatter* (a show's or channel's `description`). A description
	 *  that lives in the note body goes through `notes` instead, so it renders as markdown. */
	description?: string;
	rows?: PreviewMetaRow[];
	actions?: PreviewActionLink[];
	notes?: { markdown: Promise<string | undefined>; sourcePath: string; label: string };
}

export class PreviewView extends ItemView {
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
		return PREVIEW_VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Downlink preview';
	}

	getIcon(): string {
		return 'view';
	}

	async onOpen(): Promise<void> {
		const container = this.contentEl;
		container.empty();
		container.addClass('downlink-preview-view');

		// Media host comes first in the flow deliberately: it's sticky-pinned to the top of the pane
		// (see .downlink-preview-media in styles.css) so the transport controls stay reachable however
		// short the pane gets. Sticky can only hold an element within its own place in the flow, so
		// anything created before it here would push the controls below the fold at scroll-top.
		this.mediaHostEl = container.createDiv({ cls: 'downlink-preview-media' });

		// Holds the primary artwork — the most specific image available (see renderArtwork). Scrolls
		// under the pinned player above it.
		this.artEl = container.createDiv({ cls: 'downlink-preview-art' });

		// The broader artwork levels and the detail rows share one horizontal band: thumbnails in a
		// narrow left column, facts filling the width to their right. Stacked vertically (as they
		// were) the thumbnails left the whole right half of the pane empty.
		const detailsEl = container.createDiv({ cls: 'downlink-preview-details' });
		this.thumbsHostEl = detailsEl.createDiv({ cls: 'downlink-preview-details-thumbs' });
		this.metaEl = detailsEl.createDiv({ cls: 'downlink-preview-meta' });

		// Show notes stay out of that band and run the full pane width — prose in a column narrowed
		// by a 64px thumbnail beside it would trade the whitespace above for worse line lengths.
		this.notesEl = container.createDiv({ cls: 'downlink-preview-notes' });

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
			rows?: PreviewMetaRow[];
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

		this.metaEl.createDiv({ text: episode.title, cls: 'downlink-preview-meta-title' });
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
	 * `rows` follows the same contract as every other mode here: the caller decides which facts
	 * appear and in what order (see active-note-sync's youTubeVideoRows).
	 *
	 * `channelImageUrl` is the channel's avatar, and it's the video's counterpart to the show cover an
	 * episode carries: the one image on the card that says whose this is. It renders as a thumbnail
	 * beside the details rather than above them — the embed is already showing the video's own
	 * thumbnail at full width, so a second large image would just push the facts below the fold.
	 */
	loadYouTubeVideo(
		video: YouTubeVideoDisplay,
		options?: {
			channelImageUrl?: string;
			rows?: PreviewMetaRow[];
			notes?: { markdown: Promise<string | undefined>; sourcePath: string; label: string };
		},
	): void {
		this.resetView();

		this.mediaHostEl.createEl('iframe', {
			cls: 'downlink-preview-youtube-embed',
			attr: {
				src: `https://www.youtube.com/embed/${video.videoId}`,
				allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share',
				allowfullscreen: 'true',
				frameborder: '0',
			},
		});

		if (options?.channelImageUrl) {
			this.renderThumbnails([{ url: options.channelImageUrl, label: 'Channel', shape: 'round' }], video.title);
		}

		// A styled title element rather than setText on the container: the plain text node this
		// replaced couldn't carry the title styling the other two cards use, and left nothing for the
		// detail rows below it to sit against.
		this.metaEl.createDiv({ text: video.title, cls: 'downlink-preview-meta-title' });
		for (const row of options?.rows ?? []) this.renderMetaRow(row);

		this.renderNotesWhenReady(options?.notes);
	}

	/** Non-playable info card: a podcast show, a YouTube channel, its playlists hub, or one playlist. */
	showInfoCard(info: PreviewCardDisplay): void {
		this.resetView();

		this.renderArtwork(info.artwork ?? [], info.title);

		this.metaEl.createDiv({ text: info.title, cls: 'downlink-preview-meta-title' });

		if (info.subtitle) {
			// An anchor only when there's somewhere to go: a handle with no resolvable channel URL
			// would otherwise render as link-colored text that does nothing when clicked.
			if (info.subtitleUrl) {
				this.metaEl.createEl('a', {
					cls: 'downlink-preview-meta-subtitle',
					text: info.subtitle,
					href: info.subtitleUrl,
					attr: { target: '_blank', rel: 'noopener' },
				});
			} else {
				this.metaEl.createDiv({ cls: 'downlink-preview-meta-subtitle', text: info.subtitle });
			}
		}

		if (info.description) this.renderDescription(info.description);

		for (const row of info.rows ?? []) this.renderMetaRow(row);

		this.renderActions(info.actions);
		// A playlist's description lives in its note body, not its frontmatter, so it arrives the same
		// way an episode's show notes do — read off disk and appended whenever it lands.
		this.renderNotesWhenReady(info.notes);
	}

	/**
	 * The card's action buttons, below the facts they're asking the reader to act on.
	 *
	 * Anchors styled as buttons rather than real `<button>`s: these go somewhere external, so this
	 * keeps middle-click-to-new-window, "copy link address", and the hover URL preview — all of which
	 * a button with a click handler would throw away. `target=_blank` sends them to the system
	 * browser rather than replacing the sidebar's contents with a payment page.
	 */
	private renderActions(actions: PreviewActionLink[] | undefined): void {
		if (!actions || actions.length === 0) return;

		const actionsEl = this.metaEl.createDiv({ cls: 'downlink-preview-actions' });
		for (const action of actions) {
			const anchor = actionsEl.createEl('a', {
				cls: 'downlink-preview-action',
				href: action.url,
				// The URL as tooltip because the label is the publisher's own words ("Support the show"),
				// which says nothing about where the click actually lands.
				attr: { target: '_blank', rel: 'noopener', title: action.url },
			});
			// setIcon replaces its element's contents, so the icon gets a span of its own and the label
			// is created after it.
			setIcon(anchor.createSpan({ cls: 'downlink-preview-action-icon' }), action.icon);
			anchor.createSpan({ text: action.label });
		}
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

		const section = this.notesEl.createDiv({ cls: 'downlink-preview-show-notes is-collapsed' });
		section.createDiv({ cls: 'downlink-preview-show-notes-label', text: label });

		// `markdown-rendered` earns the output the vault's own reading-view typography, so notes look
		// the same here as in the note itself.
		const bodyEl = section.createDiv({ cls: 'downlink-preview-show-notes-body markdown-rendered' });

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
			cls: 'downlink-preview-show-notes-toggle',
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
			cls: 'downlink-preview-meta-description',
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
		const artwork: ResolvedArtwork[] = [];
		for (const { url, label, shape } of [...candidates].reverse()) {
			if (!url || seenUrls.has(url)) continue;
			seenUrls.add(url);
			artwork.unshift({ url, label, shape });
		}

		// Leaves `artwork` holding just the broader levels to render as thumbnails.
		const primary = artwork.pop();
		if (!primary) return;

		this.createArtImage(this.artEl, primary, alt, 'downlink-preview-art-primary');

		// Thumbnails run most specific → broadest, the reverse of the order the candidates arrive in,
		// so they read as a zoom out from the primary image: with a chapter image playing large, the
		// episode's own art sits nearest it and the show cover furthest.
		this.renderThumbnails(artwork.reverse(), alt);
	}

	/**
	 * Fills the details band's left column: labelled 64px images beside the title and detail rows.
	 *
	 * Split out of renderArtwork because not every mode has a primary image to be broader *than*. A
	 * YouTube video's embed already shows the video's own thumbnail, so its channel avatar belongs
	 * here directly — rendered through renderArtwork it would have been promoted to a large primary
	 * image, restating what the embed above it is already showing.
	 *
	 * "Nearest the primary" is directional and the CSS handles both directions — first means topmost
	 * in the stacked column of a wide pane, and leftmost in the row it becomes when the pane is narrow
	 * (see the container query in styles.css). Every level renders at the same 64px, whichever
	 * position it lands in.
	 */
	private renderThumbnails(artwork: ResolvedArtwork[], alt: string): void {
		if (artwork.length === 0) return;

		const thumbsEl = this.thumbsHostEl.createDiv({ cls: 'downlink-preview-art-thumbs' });
		for (const art of artwork) {
			const thumbEl = thumbsEl.createDiv({ cls: 'downlink-preview-art-thumb' });
			this.createArtImage(thumbEl, art, alt);
			thumbEl.createSpan({ cls: 'downlink-preview-art-thumb-label', text: art.label });
		}
	}

	private createArtImage(parentEl: HTMLElement, art: ResolvedArtwork, alt: string, cls?: string): void {
		const img = parentEl.createEl('img', {
			cls,
			attr: { src: art.url, alt: `${art.label}: ${alt}`, title: art.label },
		});
		// The crop travels with the image rather than its container, so a level keeps its shape whether
		// it lands as the primary image or as a thumbnail beside the details.
		if (art.shape) img.addClass(`downlink-preview-art-${art.shape}`);
		img.addEventListener('click', () => new ImageLightboxModal(this.app, art.url, alt).open());
	}

	private renderMetaRow({ label, value, link }: PreviewMetaRow): void {
		const row = this.metaEl.createDiv({ cls: 'downlink-preview-meta-row' });
		row.createSpan({ cls: 'downlink-preview-meta-label', text: label });

		if (!link) {
			row.createSpan({ cls: 'downlink-preview-meta-value', text: value });
			return;
		}

		// The `internal-link` class is what earns Obsidian's own link styling and hover-preview
		// treatment. The click has to be handled here regardless: core's delegated link handler runs
		// on rendered-markdown containers, not on arbitrary plugin view DOM, so an anchor left to
		// itself would look like a link and do nothing.
		const anchor = row.createEl('a', {
			cls: 'internal-link downlink-preview-meta-value',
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
		this.thumbsHostEl.empty();
		this.metaEl.empty();
		this.notesEl.empty();
	}

	private renderEmptyState(message = 'No episode loaded.'): void {
		this.resetView();
		this.metaEl.setText(message);
	}
}
