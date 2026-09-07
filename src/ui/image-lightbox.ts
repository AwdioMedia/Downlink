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

/** One image in the viewer, in the order it reads on screen. */
export interface LightboxImage {
	url: string;
	/** The artwork level's own name ("Cover", "Chapter", "Avatar", "Banner"), shown in the titlebar. */
	label: string;
	/** Alt text. The label alone says which level this is, not what it depicts. */
	alt: string;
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
			wrapperEl.createEl('img', {
				attr: { src: image.url, alt: image.alt, draggable: 'false', decoding: 'async' },
			});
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
		const image = this.images[this.index];
		const count = this.images.length;
		this.titleTextEl.setText(
			count > 1 ? `${image?.label ?? ''} · ${this.index + 1}/${count}` : (image?.label ?? ''),
		);
	}
}
