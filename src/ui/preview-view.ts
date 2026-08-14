// The Preview sidebar: what a Downlink-tracked note looks like at its source. Podcast/YouTube
// episodes get a real player (HLS/mp4 via MediaPlayer, or a YouTube iframe embed); shows, channels,
// and playlists get a non-playable info card. active-note-sync.ts drives which mode is shown.
//
// Named for what it does rather than for playback: the roadmap's feed types run to newsletters,
// press releases and journals, and a Federal Register entry has nothing to play.

import { Component, ItemView, Keymap, MarkdownRenderer, Notice, WorkspaceLeaf, setIcon, setTooltip } from 'obsidian';
import DownlinkPlugin from '../main';
import { PodcastEpisode } from '../types';
import { selectPlaybackSource } from '../utils/enclosure-selection';
import { ImageLightbox, LightboxImage } from './image-lightbox';
import { isLinkClickButton, onLinkClick } from './link-clicks';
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
	/**
	 * Reachable in the fullscreen viewer, but never drawn in the panel — not as the primary image,
	 * not as a thumbnail. For levels whose shape only works at full width: a YouTube channel banner
	 * is a wide header image that reads as a strip in a sidebar, where the avatar is what identifies
	 * the channel. It rides along with the level that *is* drawn rather than needing its own surface.
	 */
	viewerOnly?: boolean;
}

/** A candidate that survived renderArtwork's "does it actually have a URL" pass. */
type ResolvedArtwork = ArtworkCandidate & { url: string };

/**
 * What the panel is showing — "Podcast network", "Episode" — as a glyph and a word above the title.
 *
 * Every mode takes one, because the panel is a single surface that renders seven different kinds of
 * note and the title alone doesn't say which: "Fart FM®" reads identically whether it's a network, a
 * show, or a channel. See CONTENT_KINDS in content-kind.ts for the shared vocabulary.
 */
export interface PreviewKind {
	label: string;
	/** Lucide icon id, rendered ahead of the label. */
	icon: string;
}

/** One label/value line in the panel's detail list, used by the players and the info card alike. */
export interface PreviewMetaRow {
	label: string;
	value: string;
	/** Renders the value as a clickable internal vault link instead of plain text. `target` is the
	 *  raw wikilink target (what sits inside `[[…]]`, minus any alias), resolved relative to
	 *  `sourcePath` the same way Obsidian resolves a link written in that note. */
	link?: { target: string; sourcePath: string };
	/**
	 * Makes the value itself click-to-copy. For identifiers that exist to be pasted somewhere else —
	 * not for prose, and not for anything a reader only ever reads.
	 *
	 * `notice` is what's confirmed afterwards, supplied by the caller because the row's own label is
	 * usually too terse to stand alone in a toast: "Channel ID" is unambiguous next to a YouTube
	 * avatar and means nothing in a corner of the screen.
	 */
	copyable?: { notice: string };
}

/**
 * One entry in the card grid below a card's own details — a miniature of the full info card, for a
 * note that stands for a *set* of other notes rather than for a thing of its own.
 *
 * A podcast network's note is the case that motivated it: its frontmatter is a name and a list of
 * links, so the panel has almost nothing to show unless it shows the shows. Each mini card is
 * therefore built from the *linked* note's frontmatter, not the network's, and navigates to it.
 */
export interface PreviewMiniCard {
	title: string;
	imageUrl?: string;
	/** How the image is cropped, following ArtworkCandidate's vocabulary. Square by default; `wide`
	 *  for a playlist cover, which is one of its videos' thumbnails and so 16:9. */
	imageShape?: 'wide';
	description?: string;
	rows?: PreviewMetaRow[];
	/** Makes the whole card an internal link. Same shape as PreviewMetaRow's — the raw wikilink
	 *  target, resolved relative to `sourcePath`. */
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
 * `rows`, `actions`, `cards`, then `notes`.
 *
 * Used by every note that isn't playable — a podcast show, a YouTube channel, the channel's
 * playlists hub, an individual playlist, and a podcast network. Which details appear, and in what
 * order, is the caller's call rather than this view's: each of those exposes different facts and
 * ranks them differently. active-note-sync builds `rows` from each note's frontmatter, so adding a
 * field there needs no change here.
 */
export interface PreviewCardDisplay {
	title: string;
	kind?: PreviewKind;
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
	/** The notes this one stands for, as a grid of miniature cards (a network's shows). Rendered
	 *  full-pane-width below the details band rather than inside it — see renderCards. */
	cards?: PreviewMiniCard[];
	notes?: { markdown: Promise<string | undefined>; sourcePath: string; label: string };
}

export class PreviewView extends ItemView {
	private mediaPlayer?: MediaPlayer;
	private artEl!: HTMLElement;
	private mediaHostEl!: HTMLElement;
	private thumbsHostEl!: HTMLElement;
	private metaEl!: HTMLElement;
	private cardsEl!: HTMLElement;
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

		// Mini cards get the full pane width for the same reason the notes below them do: each one is
		// already a compressed card, and narrowing the grid by a thumbnail column it doesn't use would
		// cost it the second column a widened pane earns.
		this.cardsEl = container.createDiv({ cls: 'downlink-preview-cards-host' });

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
			kind?: PreviewKind;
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

		this.renderTitle(episode.title, options?.kind);
		for (const row of options?.rows ?? []) this.renderMetaRow(this.metaEl, row);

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
			kind?: PreviewKind;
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
		this.renderTitle(video.title, options?.kind);
		for (const row of options?.rows ?? []) this.renderMetaRow(this.metaEl, row);

		this.renderNotesWhenReady(options?.notes);
	}

	/** Non-playable info card: a podcast show, a YouTube channel, its playlists hub, or one playlist. */
	showInfoCard(info: PreviewCardDisplay): void {
		this.resetView();

		this.renderArtwork(info.artwork ?? [], info.title);

		this.renderTitle(info.title, info.kind);

		if (info.subtitle) {
			// An anchor only when there's somewhere to go: a handle with no resolvable channel URL
			// would otherwise render as link-colored text that does nothing when clicked.
			if (info.subtitleUrl) {
				this.metaEl.createEl('a', {
					cls: 'downlink-preview-meta-subtitle',
					text: info.subtitle,
					href: info.subtitleUrl,
					// The URL as tooltip, for the same reason the action buttons carry one: "@cyanvoxel"
					// is a name, not a destination, and nothing else on the card says this leaves the app.
					attr: { target: '_blank', rel: 'noopener', title: info.subtitleUrl },
				});
			} else {
				this.metaEl.createDiv({ cls: 'downlink-preview-meta-subtitle', text: info.subtitle });
			}
		}

		if (info.description) this.renderDescription(info.description);

		for (const row of info.rows ?? []) this.renderMetaRow(this.metaEl, row);

		this.renderActions(info.actions);
		this.renderCards(info.cards);
		// A playlist's description lives in its note body, not its frontmatter, so it arrives the same
		// way an episode's show notes do — read off disk and appended whenever it lands.
		this.renderNotesWhenReady(info.notes);
	}

	/**
	 * The grid of miniature cards below the details — the notes this note stands for.
	 *
	 * Each one is the full info card compressed: cover, title, description, facts. The layout is the
	 * one concession to the pane it lives in — the cover sits *beside* the text rather than above it,
	 * because a sidebar-width cover on top would push a network's second show below the fold, which is
	 * the whole thing the grid exists to avoid. The grid itself is width-driven (see styles.css), so a
	 * pane dragged wider fills with columns rather than one long stack.
	 *
	 * The card is an anchor, not a div with a handler: that's what earns Obsidian's hover preview and
	 * mod-click, so a network's shows browse the way links elsewhere in the app do.
	 */
	private renderCards(cards: PreviewMiniCard[] | undefined): void {
		if (!cards || cards.length === 0) return;

		const gridEl = this.cardsEl.createDiv({ cls: 'downlink-preview-cards' });
		for (const card of cards) this.renderCard(gridEl, card);
	}

	private renderCard(gridEl: HTMLElement, card: PreviewMiniCard): void {
		const cardEl = card.link
			? this.createCardLink(gridEl, card.link)
			: gridEl.createDiv({ cls: 'downlink-preview-card' });

		if (card.imageUrl) {
			const img = cardEl.createEl('img', {
				cls: 'downlink-preview-card-art',
				attr: { src: card.imageUrl, alt: card.title },
			});
			if (card.imageShape) img.addClass(`downlink-preview-card-art-${card.imageShape}`);
		}

		const bodyEl = cardEl.createDiv({ cls: 'downlink-preview-card-body' });
		bodyEl.createDiv({ cls: 'downlink-preview-card-title', text: card.title });

		// Clamped and not expandable, unlike the panel's own description: the card's job is to be
		// recognizable at a glance, and a click here goes to the note that holds the full text.
		if (card.description) {
			bodyEl.createEl('p', { cls: 'downlink-preview-card-description', text: card.description });
		}

		for (const row of card.rows ?? []) this.renderMetaRow(bodyEl, row);
	}

	/** The linked form of a card's outer element. Split out so the listener sees a real anchor and its
	 *  event types resolve — and for the same reason renderMetaRow wires its own: core's delegated link
	 *  handler covers rendered-markdown containers, not arbitrary plugin view DOM. */
	private createCardLink(gridEl: HTMLElement, link: { target: string; sourcePath: string }): HTMLElement {
		const anchor = gridEl.createEl('a', {
			cls: 'internal-link downlink-preview-card',
			href: link.target,
		});
		onLinkClick(anchor, (paneType) => {
			void this.app.workspace.openLinkText(link.target, link.sourcePath, paneType);
		});
		return anchor;
	}

	/**
	 * The title, under a line saying what kind of thing it names.
	 *
	 * Above the title rather than beside it: the kind is how you read what follows, so it comes first,
	 * and a title long enough to wrap (which most are, in a sidebar) would push a trailing badge to a
	 * line of its own anyway. Every mode routes through here so the two can't drift apart in styling
	 * or order.
	 */
	private renderTitle(title: string, kind: PreviewKind | undefined): void {
		if (kind) {
			const kindEl = this.metaEl.createDiv({ cls: 'downlink-preview-meta-kind' });
			// setIcon replaces its element's contents, so the glyph gets a span of its own.
			setIcon(kindEl.createSpan({ cls: 'downlink-preview-meta-kind-icon' }), kind.icon);
			kindEl.createSpan({ text: kind.label });
		}

		this.metaEl.createDiv({ text: title, cls: 'downlink-preview-meta-title' });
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

		this.annotateExternalLinks(bodyEl);

		// MarkdownRenderer's output is plain DOM in a plugin view, outside the containers core's
		// delegated link handler covers — same situation as renderMetaRow's link. Delegated rather than
		// wired per anchor (the set isn't known until the render lands), so onLinkClick's element form
		// doesn't fit and the button guard is applied here instead. External links in the same body are
		// left alone: they're real anchors with target=_blank, so every button already works natively.
		bodyEl.onClickEvent((evt) => {
			if (!isLinkClickButton(evt)) return;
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
	 * Gives every external link in a rendered body its destination as a tooltip, matching the action
	 * buttons and the channel handle.
	 *
	 * A show-notes section is mostly links whose text is the publisher's own words — "Merch", "the
	 * donation", a newspaper's headline — and in a sidebar there's no status bar to show where one
	 * actually goes. The panel's other external links say so on hover, and these are the ones a reader
	 * meets most.
	 *
	 * Selects on `a[href]` rather than `a.external-link`, which would miss most of them: a podcast
	 * description arrives as raw HTML written by the publisher (refresh-feed.ts puts it in the body
	 * verbatim), so its anchors reach the DOM as plain `<a href>` without the class Obsidian's own
	 * markdown links carry.
	 *
	 * Skips anything already carrying a `title` — markdown's `[text](url "title")` is the author's
	 * words about the link, which beat restating the URL — and anything that isn't http(s), so an
	 * internal link never gets a tooltip claiming to be a web address.
	 */
	private annotateExternalLinks(containerEl: HTMLElement): void {
		for (const anchor of Array.from(containerEl.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
			if (anchor.hasAttribute('title') || anchor.hasClass('internal-link')) continue;

			// getAttribute, not .href: the property resolves relative URLs against the app's own origin,
			// so a malformed link would get a tooltip pointing at an app:// path it never goes to.
			const href = anchor.getAttribute('href') ?? '';
			if (!/^https?:\/\//i.test(href)) continue;

			anchor.setAttribute('title', href);
		}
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
	 *
	 * Clicking any of them opens the whole stack rather than that one image, so the lightbox's arrow
	 * keys move between the levels — which is also what gives a `viewerOnly` level somewhere to be.
	 */
	private renderArtwork(candidates: ArtworkCandidate[], alt: string): void {
		// Dropping duplicates keeps an episode that simply reuses the show's cover from rendering
		// the same image twice. Walking most-specific-first means the survivor of a duplicate pair
		// is the more specific level, so it's the one that gets promoted to primary below.
		const seenUrls = new Set<string>();
		const artwork: ResolvedArtwork[] = [];
		for (const candidate of [...candidates].reverse()) {
			const { url } = candidate;
			if (!url || seenUrls.has(url)) continue;
			seenUrls.add(url);
			artwork.unshift({ ...candidate, url });
		}

		// Leaves `drawn` holding just the broader levels to render as thumbnails.
		const drawn = artwork.filter((art) => !art.viewerOnly);
		const primary = drawn.pop();
		if (!primary) return;

		// Thumbnails run most specific → broadest, the reverse of the order the candidates arrive in,
		// so they read as a zoom out from the primary image: with a chapter image playing large, the
		// episode's own art sits nearest it and the show cover furthest.
		const thumbnails = drawn.reverse();

		// The viewer's order is the panel's reading order — primary first, then the thumbnails as
		// they sit beside it — with the undrawn levels last, since nothing on screen points at them.
		const images: LightboxImage[] = [
			primary,
			...thumbnails,
			...artwork.filter((art) => art.viewerOnly),
		].map((art) => ({ url: art.url, label: art.label, alt: `${art.label}: ${alt}` }));

		this.createArtImage(this.artEl, primary, alt, images, 'downlink-preview-art-primary');
		this.renderThumbnails(thumbnails, alt, images);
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
	/**
	 * `images` is the set the lightbox opens onto — usually the whole artwork stack, so a thumbnail
	 * opens the same viewer the primary image does. It defaults to just the thumbnails themselves,
	 * which is what a YouTube video wants: its embed already shows the video's thumbnail, so the
	 * channel avatar rendered here is the only image there is.
	 */
	private renderThumbnails(artwork: ResolvedArtwork[], alt: string, images?: LightboxImage[]): void {
		if (artwork.length === 0) return;

		const lightboxImages =
			images ?? artwork.map((art) => ({ url: art.url, label: art.label, alt: `${art.label}: ${alt}` }));

		const thumbsEl = this.thumbsHostEl.createDiv({ cls: 'downlink-preview-art-thumbs' });
		for (const art of artwork) {
			const thumbEl = thumbsEl.createDiv({ cls: 'downlink-preview-art-thumb' });
			this.createArtImage(thumbEl, art, alt, lightboxImages);
			thumbEl.createSpan({ cls: 'downlink-preview-art-thumb-label', text: art.label });
		}
	}

	private createArtImage(
		parentEl: HTMLElement,
		art: ResolvedArtwork,
		alt: string,
		images: LightboxImage[],
		cls?: string,
	): void {
		const img = parentEl.createEl('img', {
			cls,
			attr: { src: art.url, alt: `${art.label}: ${alt}`, title: art.label },
		});
		// The crop travels with the image rather than its container, so a level keeps its shape whether
		// it lands as the primary image or as a thumbnail beside the details.
		if (art.shape) img.addClass(`downlink-preview-art-${art.shape}`);

		// Found by URL rather than tracked as an offset by the callers: renderArtwork has already
		// deduplicated on URL, so the match is unique, and there's no index arithmetic to drift out
		// of step with the order images are drawn in.
		const index = Math.max(
			0,
			images.findIndex((image) => image.url === art.url),
		);
		img.addEventListener('click', () => new ImageLightbox(images, index, img).open());
	}

	/** `parentEl` because the same row markup serves both the card's own details and the compressed
	 *  ones inside each mini card — the CSS tightens them by ancestor, so nothing here branches. */
	private renderMetaRow(parentEl: HTMLElement, { label, value, link, copyable }: PreviewMetaRow): void {
		const row = parentEl.createDiv({ cls: 'downlink-preview-meta-row' });
		row.createSpan({ cls: 'downlink-preview-meta-label', text: label });

		if (link) {
			// The `internal-link` class is what earns Obsidian's own link styling and hover-preview
			// treatment. The click has to be handled here regardless: core's delegated link handler runs
			// on rendered-markdown containers, not on arbitrary plugin view DOM, so an anchor left to
			// itself would look like a link and do nothing.
			const anchor = row.createEl('a', {
				cls: 'internal-link downlink-preview-meta-value',
				text: value,
				href: link.target,
			});
			// Mod-click or middle-click opens in a new tab, matching link behavior everywhere else in
			// Obsidian — the panel is a sidebar, so following a link in place isn't always wanted.
			onLinkClick(anchor, (paneType) => {
				void this.app.workspace.openLinkText(link.target, link.sourcePath, paneType);
			});
		} else if (copyable) {
			this.renderCopyableValue(row, value, copyable.notice);
		} else {
			row.createSpan({ cls: 'downlink-preview-meta-value', text: value });
		}
	}

	/**
	 * A value that copies itself to the clipboard when clicked.
	 *
	 * A channel ID goes into an API console, a URL, or a support thread, and selecting 24 characters
	 * of base64 out of a sidebar row by hand — with no word boundary for a double-click to catch,
	 * since it's one unbroken token — is exactly the friction this panel should absorb.
	 *
	 * The text is the control, rather than an icon button beside it. The button read as a second
	 * element competing with the value it belonged to, in a row already made of a label and a value;
	 * the text carries its own affordance through the cursor, the hover, and the tooltip, and costs
	 * the row nothing. Selecting the value by hand still works — a drag isn't a click.
	 */
	private renderCopyableValue(row: HTMLElement, value: string, notice: string): void {
		const valueEl = row.createSpan({
			cls: 'downlink-preview-meta-value downlink-preview-meta-copyable',
			text: value,
		});
		setTooltip(valueEl, 'Copy to clipboard');

		valueEl.addEventListener('click', (evt) => {
			// A row can sit inside a mini card, whose whole surface is a link. Without this, copying
			// would also navigate away from the note the user is copying from.
			evt.preventDefault();
			evt.stopPropagation();

			void navigator.clipboard.writeText(value).then(
				() => new Notice(notice),
				// The clipboard can be refused (permissions, a locked-down environment), and text that
				// silently does nothing when clicked is worse than text that says why.
				() => new Notice('Downlink: could not write to the clipboard.'),
			);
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
		this.cardsEl.empty();
		this.notesEl.empty();
	}

	private renderEmptyState(message = 'No episode loaded.'): void {
		this.resetView();
		this.metaEl.setText(message);
	}
}
