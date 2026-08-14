// Plays one episode inside a host element, and switches between its audio and its video without
// losing the listener's place. Owns both the hls.js lifecycle and the <audio>/<video> element itself
// — the element type is part of what a track *is*, so it can't belong to the caller.
//
// Not a View: the owning ItemView is responsible for calling destroy() (via Obsidian's
// Component.register, since MediaPlayer has no DOM-attachment awareness of its own).
//
// **The element is rebuilt on a track switch rather than kept.** An <audio> element renders a
// transport bar and nothing else, which is what an audio track should look like; a <video> element
// fed an audio-only stream is a blank rectangle with controls somewhere in it. Chromium gives no way
// to have one element be both, so continuity is delivered where the listener actually perceives it —
// the playhead and the play state carry across (see mount), and an HLS switch resumes from
// startPosition rather than refetching from zero.

import Hls from 'hls.js';
import { PlaybackKind, PlaybackTracks, SelectedSource } from '../utils/enclosure-selection';

const MAX_FATAL_RETRIES = 2;

export interface MediaPlayerCallbacks {
	/** Called when HLS playback fails and playback falls back to a standard source (or gives up). */
	onFallback?: (reason: string) => void;
}

export class MediaPlayer {
	private hls?: Hls;
	private mediaEl?: HTMLMediaElement;
	private tracks: PlaybackTracks = {};
	private trackKind?: PlaybackKind;
	private fatalRetryCount = 0;

	constructor(
		private readonly hostEl: HTMLElement,
		private readonly callbacks: MediaPlayerCallbacks = {},
	) {}

	/** Loads an episode's tracks, starting on `kind`. Callers resolve `kind` against what the episode
	 *  actually publishes first — see resolveTrackKind. */
	load(tracks: PlaybackTracks, kind: PlaybackKind): void {
		this.destroy();

		this.tracks = tracks;
		const source = tracks[kind];
		if (!source) return;

		this.trackKind = kind;
		this.mount(source, 0, false);
	}

	/** Which track is playing, so the caller's toggle can render the current state without tracking
	 *  it separately (the fallback path below can change it after load). */
	get currentTrack(): PlaybackKind | undefined {
		return this.trackKind;
	}

	/**
	 * Switches to the episode's other track, keeping the playhead and the play state.
	 *
	 * A no-op for a track this episode doesn't publish, so a caller can wire the control before
	 * knowing what's available.
	 */
	setTrack(kind: PlaybackKind): void {
		if (kind === this.trackKind) return;

		const source = this.tracks[kind];
		if (!source) return;

		this.trackKind = kind;
		this.mount(source, this.position(), this.isPlaying());
	}

	/**
	 * Replaces the current media element with one playing `source`, resuming at `position`.
	 *
	 * `position` and `playing` are read off the outgoing element by the caller rather than here,
	 * because the fallback path arrives with a position of its own — the moment HLS gave up, which is
	 * later than the moment the switch that loaded it started.
	 */
	private mount(source: SelectedSource, position: number, playing: boolean): void {
		this.teardown();

		const mediaEl =
			source.kind === 'video'
				? this.hostEl.createEl('video', { attr: { controls: true, playsinline: true } })
				: this.hostEl.createEl('audio', { attr: { controls: true } });
		this.mediaEl = mediaEl;

		// Registered before the source is attached: loading is asynchronous either way, but a listener
		// that goes on afterwards is one that can be beaten by a cached response.
		this.resumeWhenReady(mediaEl, position, playing);
		this.attach(source, mediaEl, position);
	}

	/** Points the element at the source, natively or through hls.js. */
	private attach(source: SelectedSource, mediaEl: HTMLMediaElement, position: number): void {
		if (!source.isHls) {
			mediaEl.src = source.url;
			return;
		}

		if (mediaEl.canPlayType('application/vnd.apple.mpegurl')) {
			// Native HLS support (e.g. Safari). Not expected on Obsidian desktop (Electron/
			// Chromium), but honored in case it ever runs somewhere that has it.
			mediaEl.src = source.url;
			return;
		}

		if (!Hls.isSupported()) {
			this.handleUnrecoverable(source, 'HLS not supported in this environment', position);
			return;
		}

		this.fatalRetryCount = 0;
		// startPosition is what makes a mid-playback switch cheap: without it hls.js buffers from the
		// top of the stream and then seeks, downloading segments nobody is going to hear. The seek in
		// resumeWhenReady still runs — it covers the native path, and costs nothing when hls.js has
		// already landed on the right second.
		const hls = new Hls(position > 0 ? { startPosition: position } : {});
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
			this.handleUnrecoverable(source, 'HLS network error — falling back to standard video', position);
		});

		hls.loadSource(source.url);
		hls.attachMedia(mediaEl);
	}

	/**
	 * Restores the playhead and, if it was playing, keeps it playing.
	 *
	 * play() is allowed here despite Chromium's autoplay policy: a track switch is a continuation of
	 * playback the user started, initiated by their click on the toggle. It's still guarded, because
	 * the fallback path reaches this without a gesture behind it and a rejected promise must not
	 * surface as an unhandled rejection in the console.
	 */
	private resumeWhenReady(mediaEl: HTMLMediaElement, position: number, playing: boolean): void {
		if (position <= 0 && !playing) return;

		mediaEl.addEventListener(
			'loadedmetadata',
			() => {
				// Half a second of slack: hls.js starts on a segment boundary rather than exactly where it
				// was asked to, and seeking it back would stall playback to gain nothing audible.
				if (position > 0 && Math.abs(mediaEl.currentTime - position) > 0.5) mediaEl.currentTime = position;
				if (playing) void mediaEl.play().catch(() => undefined);
			},
			{ once: true },
		);
	}

	private handleUnrecoverable(source: SelectedSource, reason: string, position: number): void {
		this.destroyHls();
		this.callbacks.onFallback?.(reason);

		if (!source.fallback) return;

		// Where playback got to before it failed, which for a stream that died mid-episode is a long
		// way past where this source was mounted.
		const failedAt = this.position() || position;
		this.mount({ ...source.fallback, kind: source.kind, isHls: false }, failedAt, this.isPlaying());
	}

	private position(): number {
		return this.mediaEl?.currentTime ?? 0;
	}

	/** Ended counts as stopped: a switch made after an episode finished shouldn't restart it. */
	private isPlaying(): boolean {
		return this.mediaEl ? !this.mediaEl.paused && !this.mediaEl.ended : false;
	}

	private destroyHls(): void {
		if (!this.hls) return;
		this.hls.destroy();
		this.hls = undefined;
	}

	/** Drops the current element and stream, leaving the host empty and ready to mount another. */
	private teardown(): void {
		this.destroyHls();

		if (!this.mediaEl) return;
		// Detaching an element that's still playing leaves the audio running with nothing on screen to
		// stop it, so it's paused and emptied before it goes.
		this.mediaEl.pause();
		this.mediaEl.removeAttribute('src');
		this.mediaEl.load();
		this.mediaEl.remove();
		this.mediaEl = undefined;
	}

	/** Idempotent teardown. Safe to call even if load() was never called. */
	destroy(): void {
		this.teardown();
		this.tracks = {};
		this.trackKind = undefined;
	}
}
