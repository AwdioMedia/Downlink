// Click-to-zoom viewer for artwork in the media player sidebar. Mirrors the "click a thumbnail
// to see it large" pattern from Google/Apple Photos: the image is scaled to fit the viewport
// (not shown at literal 1:1 pixel size, which would be too small for typical podcast art or
// overflow the screen for a high-res one), centered over a dimmed backdrop.
//
// Sized in JS against the actual window dimensions rather than via CSS max-width/max-height:
// Obsidian's core .modal rule fixes the dialog to a 560px width (var(--dialog-width)) with
// overflow: auto, which fights any CSS-only attempt to have the dialog shrink-wrap the image —
// the result is a cramped box with its own scrollbars layered on top of the image. Setting an
// explicit pixel size on the image up front, already clamped to fit, sidesteps that fight
// entirely: the box is never bigger than the image, so there's nothing left to scroll.

import { App, Modal } from 'obsidian';

const VIEWPORT_FRACTION = 0.9;

export class ImageLightboxModal extends Modal {
	private readonly onResize = () => this.fitToViewport();
	private img?: HTMLImageElement;

	constructor(app: App, private readonly imageUrl: string, private readonly alt: string) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass('downlink-lightbox-modal');
		const img = this.contentEl.createEl('img', {
			cls: 'downlink-lightbox-image',
			attr: { src: this.imageUrl, alt: this.alt },
		});
		this.img = img;

		if (img.complete) {
			this.fitToViewport();
		} else {
			img.addEventListener('load', () => this.fitToViewport(), { once: true });
		}
		window.addEventListener('resize', this.onResize);

		// Clicking the enlarged image itself also closes it, same as Photos apps.
		this.contentEl.addEventListener('click', () => this.close());
	}

	onClose(): void {
		window.removeEventListener('resize', this.onResize);
		this.contentEl.empty();
	}

	private fitToViewport(): void {
		const img = this.img;
		if (!img || !img.naturalWidth || !img.naturalHeight) return;

		const maxWidth = window.innerWidth * VIEWPORT_FRACTION;
		const maxHeight = window.innerHeight * VIEWPORT_FRACTION;
		const scale = Math.min(1, maxWidth / img.naturalWidth, maxHeight / img.naturalHeight);

		img.style.width = `${Math.round(img.naturalWidth * scale)}px`;
		img.style.height = `${Math.round(img.naturalHeight * scale)}px`;
	}
}
