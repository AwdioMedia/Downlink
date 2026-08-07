// Owns hls.js lifecycle for a single <video>/<audio> element. Not a View itself — the
// owning ItemView is responsible for calling destroy() (via Obsidian's Component.register,
// since MediaPlayer has no DOM-attachment awareness of its own).

import Hls from 'hls.js';
import { SelectedSource } from '../utils/enclosure-selection';

const MAX_FATAL_RETRIES = 2;

export interface MediaFallbackSource {
	url: string;
	mimeType: string;
}

export interface MediaPlayerCallbacks {
	/** Called when HLS playback fails and playback falls back to a standard source (or gives up). */
	onFallback?: (reason: string) => void;
}

export class MediaPlayer {
	private hls?: Hls;
	private fatalRetryCount = 0;

	constructor(
		private readonly mediaEl: HTMLMediaElement,
		private readonly callbacks: MediaPlayerCallbacks = {},
	) {}

	/** Loads a source, choosing native playback or hls.js as appropriate. */
	load(source: SelectedSource, mp4Fallback?: MediaFallbackSource): void {
		this.destroy();

		if (!source.isHls) {
			this.mediaEl.src = source.url;
			return;
		}

		if (this.mediaEl.canPlayType('application/vnd.apple.mpegurl')) {
			// Native HLS support (e.g. Safari). Not expected on Obsidian desktop (Electron/
			// Chromium), but honored in case it ever runs somewhere that has it.
			this.mediaEl.src = source.url;
			return;
		}

		if (!Hls.isSupported()) {
			this.handleUnrecoverable(source.url, 'HLS not supported in this environment', mp4Fallback);
			return;
		}

		this.fatalRetryCount = 0;
		const hls = new Hls();
		this.hls = hls;

		hls.on(Hls.Events.ERROR, (_event, data) => {
			if (!data.fatal) return;

			if (this.fatalRetryCount < MAX_FATAL_RETRIES) {
				this.fatalRetryCount++;
				switch (data.type) {
					case Hls.ErrorTypes.NETWORK_ERROR:
						hls.startLoad();
						return;
					case Hls.ErrorTypes.MEDIA_ERROR:
						hls.recoverMediaError();
						return;
				}
			}

			console.warn('[Downlink] HLS playback failed for', source.url, data);
			this.handleUnrecoverable(source.url, 'HLS network error — falling back to standard video', mp4Fallback);
		});

		hls.loadSource(source.url);
		hls.attachMedia(this.mediaEl);
	}

	private handleUnrecoverable(url: string, reason: string, mp4Fallback?: MediaFallbackSource): void {
		this.destroyHls();
		this.callbacks.onFallback?.(reason);
		if (mp4Fallback) {
			this.load({ url: mp4Fallback.url, mimeType: mp4Fallback.mimeType, kind: 'video', isHls: false });
		}
	}

	private destroyHls(): void {
		if (!this.hls) return;
		this.hls.destroy();
		this.hls = undefined;
	}

	/** Idempotent teardown. Safe to call even if load() was never called. */
	destroy(): void {
		this.destroyHls();
		this.mediaEl.removeAttribute('src');
		this.mediaEl.load();
	}
}
