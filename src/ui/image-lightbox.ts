// Fullscreen viewer for artwork — the levels stacked on a Preview card, and the cover art or avatar
// on a row of feed search results.
//
// Built on the DOM shape and class names of Obsidian's own fullscreen image viewer (1.13.4+): a
// bare `.lightbox` div appended to the document body, holding `.lightbox-bg` and a
// `.lightbox-content` > `.lightbox-media` > `.media-wrapper` > img stack, with a
// `.lightbox-titlebar` and core's `.modal-close-button` over the top.
//
// Core's viewer cannot be called from a plugin, and this is worth writing down so it isn't
// re-derived: the class is module-local and never exported, it appears nowhere in `obsidian.d.ts`,
// and its only two call sites are inside markdown rendering — the Live Preview image widget, and
// the reading-mode renderer's `handleMediaClick`, which harvests `img` elements out of its own
// rendered sections. Rendering markdown doesn't borrow it either: the media-click handler is an
// optional fourth argument to `MarkdownPreviewRenderer.registerDomEvents`, and
// `MarkdownRenderer.render()` calls it with two. A custom ItemView's DOM can never reach it.
//
// So mirroring its markup is the next best thing. Artwork opened from Preview then looks and
// behaves like an image opened from a note, and inherits core's theming — `--lightbox-background`,
// `--lightbox-titlebar-color` — instead of restating it in Downlink's stylesheet.
//
// It deliberately stops short of core's zoom, pan, pinch and swipe gestures, which are several
// hundred lines of pointer-event bookkeeping. What this shows is a handful of cover images that
// already fit the screen, so there is little to zoom into; navigation is the part that earns its
// keep, because Preview stacks several artwork levels at once and only ever showed one of them.
//
// Replacing a `Modal` subclass is what shrank this file's CSS to almost nothing. Core's `.modal`
// rule fixes the dialog at 560px with `overflow: auto`, so the old version had to measure the
// viewport in JS on every resize and set explicit pixel dimensions to stop the dialog growing its
// own scrollbars around the image. A full-viewport box with `object-fit: contain` does that in
// CSS, so the sizing pass and its resize listener are gone.

import { App, Scope, setIcon } from 'obsidian';
import { onExternalLinkContextMenu, renderTextWithLinks } from './link-clicks';
import { httpUrl } from '../utils/urls';

/** One image in the viewer, in the order it reads on screen. */
export interface LightboxImage {
	url: string;
	/** The artwork level's own name ("Cover", "Chapter", "Avatar", "Banner"), shown in the titlebar. */
	label: string;
	/** Alt text. The label alone says which level this is, not what it depicts. */
	alt: string;
	/**
	 * A wide image drawn across the top of the pane, above everything else in it — a YouTube channel
	 * banner over its avatar, the way YouTube's own channel header arranges them.
	 *
	 * In the same pane rather than as a step of its own, which is what keeps an arrow key meaning one
	 * step per thing: in the feed search they walk the results, and a channel that quietly cost two
	 * presses where its neighbour cost one would break that. The avatar stays the subject — it's what
	 * the enlarge gesture was reaching for — and the banner is the header above it.
	 *
	 * What arrives here is the **whole uncropped upload**, which YouTube requires at 16:9 (2560×1440)
	 * because it also serves it to TVs; the strip everyone recognises as a banner is the centre band
	 * YouTube itself crops to for desktop. The stylesheet does that crop, against the upload's own
	 * documented safe area, so nothing the channel meant to be seen is lost.
	 */
	bannerUrl?: string;
	/**
	 * What this image is of, in words, under the image.
	 *
	 * Absent for the Preview panel's artwork levels: there the image is one thing at several scales
	 * and the note itself is a keypress away, so there is nothing to say that the note doesn't
	 * already say better. A feed search result is the opposite case — the whole reason to enlarge a
	 * cover is to work out which of two identically-named shows you are looking at.
	 */
	caption?: LightboxCaption;
}

/** The block under a captioned image. Every field is something a source actually publishes, and none
 *  of it is ever written to a note (see CLAUDE.md, "A feed is found by name, not by URL"). */
export interface LightboxCaption {
	title: string;
	/** The publisher, or the channel's @handle. */
	subtitle?: string;
	/**
	 * Lines of `·`-joined segments, rendered in order.
	 *
	 * Lines rather than one long run because these are groups that read together — genres beside a
	 * count, a date beside a rating — and a single run of six segments leaves the reader to find the
	 * boundaries for themselves.
	 */
	details: string[][];
	/** Plain text. Rendered as text, never as markup — it's a string a stranger published. */
	description?: string;
	/** One link out: a show's Apple Podcasts page. A non-http(s) value is dropped. */
	link?: { url: string; label: string };
	/**
	 * How the pane arranges its parts.
	 *
	 * `stacked` (the default) centres the image with the caption under it — how a podcast app
	 * presents a show, and right for a big square cover with three short lines beneath.
	 *
	 * `beside` puts the image and the caption in a row, under the banner where there is one — how
	 * youtube.com lays out a channel, and what gives a description a column to live in. It is also the
	 * only arrangement whose description actually scrolls: stacked, the caption is content-height, so
	 * the paragraph grows and the *image* is what gives way.
	 *
	 * Every captioned pane uses it. `stacked` is kept as the default for a caption that might one day
	 * be added to a Preview artwork level — a single image at several scales, where a row would leave
	 * an empty column — but nothing passes it today.
	 */
	layout?: 'stacked' | 'beside';
}

export class ImageLightbox {
	private readonly doc: Document;
	private readonly containerEl: HTMLElement;
	private readonly mediaEl: HTMLElement;
	private readonly titleTextEl: HTMLElement;
	/** One prebuilt `.media-wrapper` per image, as core does — navigating swaps which is attached,
	 *  so an image already fetched stays decoded rather than being rebuilt from its URL each time. */
	private readonly wrapperEls: HTMLElement[] = [];
	private restoreFocusEl: HTMLElement | null = null;
	private isSpaceHeld = false;
	private index: number;
	/**
	 * Claimed while the viewer is open, so Escape reaches it first.
	 *
	 * Its own keydown handler is on the container, which is too late: Keymap listens on the window in
	 * the capture phase and hands the key to the topmost scope before anything in the DOM sees it. A
	 * Modal has already claimed Escape there — so opening this from the Add feed modal would close the
	 * modal underneath and leave the viewer stranded over whatever was behind it. Parentless, because a
	 * fullscreen viewer is not a state the vault's other hotkeys should be firing in.
	 */
	private readonly scope = new Scope();

	/**
	 * @param app        Whose keymap Escape is claimed on while the viewer is open.
	 * @param images     Every image reachable from this viewer.
	 * @param startIndex Which of them the user clicked.
	 * @param sourceEl   The clicked element, used only for its document — so the viewer opens in the
	 *                   pop-out window the panel lives in rather than always in the main one.
	 */
	constructor(
		private readonly app: App,
		private readonly images: LightboxImage[],
		startIndex: number,
		sourceEl: HTMLElement,
	) {
		this.doc = sourceEl.ownerDocument;
		this.index = startIndex;

		// Carries Downlink's own class alongside core's. Core's are undocumented internals, so
		// styles.css re-states the handful of rules that keep this usable — full-viewport backdrop,
		// contained image, legible title — and a rename upstream makes it look plain, not broken.
		this.containerEl = this.doc.createElement('div');
		this.containerEl.addClass('lightbox', 'downlink-lightbox');
		this.containerEl.tabIndex = -1;
		this.containerEl.createDiv('lightbox-bg');

		this.mediaEl = this.containerEl.createDiv('lightbox-content').createDiv('lightbox-media');
		this.titleTextEl = this.containerEl
			.createDiv('lightbox-titlebar')
			.createDiv('lightbox-titlebar-text');

		const closeEl = this.containerEl.createDiv('modal-close-button mod-raised clickable-icon');
		setIcon(closeEl, 'x');
		closeEl.addEventListener('click', () => this.close());

		for (const image of images) {
			const wrapperEl = this.doc.createElement('div');
			wrapperEl.addClass('media-wrapper');
			// The banner and the caption are built into the wrapper rather than beside it, because the
			// wrappers are already one per image and showActive() swaps one in whole — so a pane with
			// three parts navigates exactly as a pane with one does, with no change to navigation at
			// all. The class is what confines the column layout to the panes that have a caption.
			wrapperEl.toggleClass('has-caption', image.caption !== undefined);

			if (image.bannerUrl) {
				wrapperEl.createEl('img', {
					cls: 'downlink-lightbox-banner',
					attr: {
						src: image.bannerUrl,
						alt: `Banner: ${image.caption?.title ?? image.label}`,
						draggable: 'false',
						decoding: 'async',
					},
				});
			}

			// A `beside` caption puts the image and the text in a row of their own, so the banner above
			// still spans the whole pane rather than being squeezed into one column of it. The image
			// then gets a column too, because its "view at source" button belongs under it — the button
			// is about the channel, where trailing the description made it look like part of the prose.
			const beside = image.caption?.layout === 'beside';
			const figureEl = beside ? wrapperEl.createDiv('downlink-lightbox-figure') : wrapperEl;
			// What the image in this row is *for*, and the banner is the tell. A channel pane's avatar
			// is a token under a header that already fills the pane, so its column is capped small; a
			// podcast pane has no banner and nothing else in it, so the cover is the pane's whole
			// visual identity and gets a wider one. Only the cap moves — the arrangement is the same.
			if (beside) figureEl.toggleClass('has-banner', image.bannerUrl !== undefined);
			const subjectEl = beside ? figureEl.createDiv('downlink-lightbox-figure-media') : figureEl;

			subjectEl.createEl('img', {
				attr: { src: image.url, alt: image.alt, draggable: 'false', decoding: 'async' },
			});

			// Under the avatar in a row, last in the caption when stacked — where the caption already
			// sits under the cover, so it lands in the same place relative to the image either way.
			if (beside && image.caption?.link) this.renderAction(subjectEl, image.caption.link);
			if (image.caption) this.renderCaption(figureEl, image.caption);
			this.wrapperEls.push(wrapperEl);
		}

		// Truthy rather than false: false means preventDefault *and* stopPropagation, which would take
		// the key away from every DOM listener beneath it. Stopping the scope chain is the whole job.
		this.scope.register([], 'Escape', () => {
			this.close();
			return true;
		});

		this.containerEl.addEventListener('keydown', (evt) => this.onKeyDown(evt));
		this.containerEl.addEventListener('keyup', (evt) => this.onKeyUp(evt));

		// Clicking the backdrop closes; clicking the image itself does not. That's core's rule, and
		// it inverts what this viewer used to do — once arrow keys move between images, the image is
		// somewhere the user may click repeatedly, and having it vanish under them reads as a misfire.
		this.mediaEl.addEventListener('click', (evt) => {
			if (!(evt.target instanceof HTMLImageElement)) this.close();
		});

		this.showActive();
	}

	open(): void {
		if (this.containerEl.isConnected) return;

		const active = this.doc.activeElement;
		this.restoreFocusEl = active instanceof HTMLElement ? active : null;

		this.app.keymap.pushScope(this.scope);
		this.doc.body.appendChild(this.containerEl);
		// The container is what holds the key handlers, so it has to take focus for the arrows and Space
		// to reach them at all — hence its tabIndex of -1. Escape comes through the scope instead,
		// which needs no focus; the container keeps its own handler for it too, for a pop-out window
		// whose keymap never sees the key.
		this.containerEl.focus({ preventScroll: true });
	}

	close(): void {
		if (!this.containerEl.isConnected) return;
		this.app.keymap.popScope(this.scope);
		this.containerEl.detach();
		this.restoreFocusEl?.focus({ preventScroll: true });
	}

	private onKeyDown(evt: KeyboardEvent): void {
		switch (evt.key) {
			case 'Escape':
				evt.preventDefault();
				this.close();
				break;
			case ' ':
				// Space closes on release rather than press, matching core, where holding it is a peek.
				evt.preventDefault();
				if (!evt.repeat) this.isSpaceHeld = true;
				break;
			case 'ArrowRight':
				evt.preventDefault();
				this.navigate(1);
				break;
			case 'ArrowLeft':
				evt.preventDefault();
				this.navigate(-1);
				break;
		}
	}

	private onKeyUp(evt: KeyboardEvent): void {
		if (evt.key !== ' ' || !this.isSpaceHeld) return;
		this.isSpaceHeld = false;
		this.close();
	}

	/**
	 * The block under the image: what it is of, and what the source knows about it.
	 *
	 * Its clicks are stopped before they reach the media area, whose own listener closes the viewer on
	 * anything that isn't the image — without this, reading the caption would dismiss it, and the link
	 * inside it could never be clicked at all.
	 */
	private renderCaption(parentEl: HTMLElement, caption: LightboxCaption): void {
		const captionEl = parentEl.createDiv('downlink-lightbox-caption');
		captionEl.toggleClass('is-beside', caption.layout === 'beside');
		captionEl.addEventListener('click', (evt) => evt.stopPropagation());

		captionEl.createDiv({ cls: 'downlink-lightbox-caption-title', text: caption.title });
		if (caption.subtitle) {
			captionEl.createDiv({ cls: 'downlink-lightbox-caption-subtitle', text: caption.subtitle });
		}

		for (const line of caption.details) {
			const segments = line.filter((segment) => segment !== '');
			if (segments.length === 0) continue;
			captionEl.createDiv({ cls: 'downlink-lightbox-caption-details', text: segments.join(' · ') });
		}

		// Text nodes and anchors, never markup: it's a description a stranger wrote on their own
		// channel. A channel description is mostly links, and leaving them dead withheld the most
		// useful thing in it.
		if (caption.description) {
			renderTextWithLinks(
				captionEl.createDiv('downlink-lightbox-caption-description'),
				caption.description,
				this.app,
			);
		}

		// Only when the image's own column hasn't already drawn it — see the constructor.
		if (caption.link && caption.layout !== 'beside') this.renderAction(captionEl, caption.link);
	}

	/**
	 * The "View on …" button: the way out to the page this pane is describing.
	 *
	 * A real anchor with an href, so the left and middle buttons work natively and are deliberately
	 * left unwired; only the right button needs help, which is the rule every external link Downlink
	 * draws follows. The title attribute carries the destination, because a button labelled "View on
	 * YouTube" says nothing about where it lands.
	 */
	private renderAction(parentEl: HTMLElement, link: { url: string; label: string }): void {
		const url = httpUrl(link.url);
		if (!url) return;

		const linkEl = parentEl.createEl('a', {
			cls: 'downlink-lightbox-action',
			text: link.label,
			href: url,
			attr: { target: '_blank', rel: 'noopener noreferrer', title: url },
		});
		onExternalLinkContextMenu(linkEl, this.app, url);
	}

	/** Wraps at both ends, as core's does. */
	private navigate(delta: number): void {
		const count = this.images.length;
		if (count < 2) return;

		this.index = (this.index + delta + count) % count;
		this.showActive();
	}

	private showActive(): void {
		const wrapperEl = this.wrapperEls[this.index];
		if (wrapperEl) this.mediaEl.setChildrenInPlace([wrapperEl]);

		// Core titles an image with its filename, which a user recognizes; Downlink's URLs are opaque
		// CDN paths, so the artwork level's label is the readable equivalent. The counter is the one
		// addition to core's titlebar: with no on-screen controls, it's what says the arrow keys go
		// somewhere. A lone image has nowhere to go, so it shows the label alone.
		//
		// A captioned image drops the label and keeps the counter: the caption is already the heading
		// of the block the image belongs to, and the same name printed twice on one screen reads as a
		// mistake rather than as emphasis.
		const image = this.images[this.index];
		const count = this.images.length;
		const label = image?.caption ? '' : (image?.label ?? '');
		this.titleTextEl.setText(
			count > 1 ? [label, `${this.index + 1}/${count}`].filter(Boolean).join(' · ') : label,
		);
	}
}
