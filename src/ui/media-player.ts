// Plays one episode inside a host element, and switches between its audio and its video without
// losing the listener's place. Owns the hls.js lifecycle, the <audio>/<video> element itself, and the
// transport controls drawn under it.
//
// Not a View: the owning ItemView is responsible for calling destroy() (via Obsidian's
// Component.register, since MediaPlayer has no DOM-attachment awareness of its own).
//
// **One stage, whatever is playing.** The picture, an audio track's cover art, and a YouTube embed
// (which the view mounts itself) all fill the same fixed 16:9 box, so the panel doesn't resize itself
// around what a given episode happens to publish. The controls under it are Downlink's own rather
// than Chromium's `controls` attribute for the same reason: the native audio widget and the native
// video overlay are two different shapes, two different heights, and neither one is themeable.
//
// **The media element is rebuilt on a track switch; the transport is not.** An <audio> element
// renders a transport bar and nothing else, a <video> element fed an audio-only stream is a blank
// rectangle, and Chromium gives no way to have one element be both — so the element goes and the
// controls stay put, which is also part of what makes the switch read as continuous. The playhead and
// the play state carry across (see mount), and an HLS switch resumes from startPosition rather than
// refetching from zero.

import Hls, { ErrorData } from 'hls.js';
import { Menu, setIcon, setTooltip } from 'obsidian';
import { EDIT_MISMATCH_TOLERANCE_SECONDS, formatTimecode } from '../utils/duration';
import { PlaybackKind, PlaybackTracks, SelectedSource } from '../utils/enclosure-selection';
import { hostOf } from '../utils/urls';

const MAX_FATAL_RETRIES = 2;

/**
 * What the Notice says when hls.js gives up: the error's own kind and name, and whether there is
 * anywhere left to go. An earlier build said "network error — falling back to standard video" for
 * every failure, including a decode error on a feed with no standard video at all — a message that
 * named the wrong cause and promised a fallback that never came.
 */
function describeHlsFailure(source: SelectedSource, data: ErrorData): string {
	const kind =
		data.type === Hls.ErrorTypes.NETWORK_ERROR
			? 'HLS network error'
			: data.type === Hls.ErrorTypes.MEDIA_ERROR
				? 'HLS media error'
				: 'HLS error';
	return `${kind} (${data.details})${fallbackSuffix(source)}`;
}

/** Two sources carry a fallback (see selectPlaybackTracks): an HLS stream, with the standard video
 *  behind it, and a downloaded file, with the publisher's URL behind it. Each failure names its next
 *  step — and when there is none, saying so beats leaving a blank stage to explain itself. */
function fallbackSuffix(source: SelectedSource): string {
	// A downloaded file the element refuses is almost always one that is no longer there; the
	// publisher's URL is behind it, so the listener loses nothing but the offline copy.
	if (source.local) return source.fallback ? ' — the downloaded file could not be played, so streaming instead' : '';
	if (!source.isHls) return '';
	return source.fallback ? ' — falling back to standard video' : ' — this episode has no other video source';
}

/** The element's error code as the name the spec gives it, which is what a search turns up. */
function mediaErrorName(code: number | undefined): string {
	switch (code) {
		case MediaError.MEDIA_ERR_ABORTED:
			return 'MEDIA_ERR_ABORTED';
		case MediaError.MEDIA_ERR_NETWORK:
			return 'MEDIA_ERR_NETWORK';
		case MediaError.MEDIA_ERR_DECODE:
			return 'MEDIA_ERR_DECODE';
		case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
			return 'MEDIA_ERR_SRC_NOT_SUPPORTED';
		default:
			return 'unknown error';
	}
}

/** What the speed menu offers. The range podcast apps have settled on: half speed to double, in
 *  quarter steps once past 1x, below which the difference stops being worth a menu entry. */
const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

/** How far one press of an arrow key moves the volume. Matches the slider's own step, so holding the
 *  key and dragging the thumb travel at the same rate. */
const VOLUME_KEY_STEP = 0.05;

/** Numbers the aside's `id`, which the `info` button names through `aria-controls`. Two players can be
 *  open at once (Preview and Review), so a fixed id would be a duplicate. */
let asideSequence = 0;

/**
 * The jump intervals on offer, in seconds — in the settings dropdown and in the menu on the buttons
 * themselves, from here so the two can't drift.
 *
 * Four fixed values rather than a free-text number: these are the durations podcast apps have
 * converged on, and a box that accepts 7 seconds invites a choice nobody wants to make. The
 * asymmetric defaults (10 back, 30 forward) come from the same convention — back is for catching a
 * sentence you missed, forward is for clearing an ad read.
 */
export const SKIP_INTERVAL_OPTIONS = [5, 10, 15, 30] as const;

/** How far the jump buttons move, in seconds. Read at click time rather than captured, so a change
 *  in settings reaches a player that's already open and playing. */
export interface SkipIntervals {
	back: number;
	forward: number;
}

/** Which jump button an interval belongs to. */
export type SkipDirection = keyof SkipIntervals;

/**
 * Whether a reported position is where the media is, or where a dragged scrubber thumb is.
 *
 * They are not the same number while a drag is in progress: the seek waits for the release, so the
 * element is still playing from wherever it was. See MediaPlayerOptions.onTimeUpdate.
 */
export type PlayheadPhase = 'playing' | 'scrubbing';

/**
 * An alternate track whose length doesn't match the enclosure's — a video published beside an audio
 * enclosure that turns out to be a different cut, or one with its own ads inserted. `deltaSeconds` is
 * the alternate minus the enclosure, so positive means longer. See MediaPlayerOptions.onEditMismatch.
 */
export interface EditMismatch {
	kind: PlaybackKind;
	deltaSeconds: number;
}

export interface MediaPlayerOptions {
	/** Called when HLS playback fails and playback falls back to a standard source (or gives up). */
	onFallback?: (reason: string) => void;
	/**
	 * An alternate track has turned out to be a different edit from the enclosure, or has stopped
	 * being one — for a surface that times itself against the enclosure and has to know when those
	 * seconds no longer mean anything on the track that's playing.
	 *
	 * The transcript and the chapter list are the two: a host transcribes the enclosure, and a chapter
	 * file is cut against it, so on a video that runs four minutes longer than the audio every timecode
	 * they hold points somewhere else. Nothing can map one edit onto the other from what Downlink has,
	 * so the caller's move is to say so and stop following, not to correct.
	 *
	 * The reference is the enclosure's own measured length once that track has loaded this session,
	 * and the note's `duration-seconds` until then, which is what lets a video that opens first be
	 * judged without the audio ever playing. The HLS track is judged on its own measured length, or on
	 * the note's `video-duration-seconds` until then — measured off its playlist at ingest — so where
	 * the note has one, the answer is known the moment the episode loads. Fired on change only — never
	 * on every `durationchange` — and with `undefined` when the mismatch clears (an HLS stream that fell back to an mp4 of the
	 * enclosure's length) or the episode is torn down.
	 */
	onEditMismatch?: (mismatch: EditMismatch | undefined) => void;
	/**
	 * Where the playhead is, whenever it moves — for a surface outside the transport that tracks it.
	 *
	 * The chapter list and the transcript are the two that do: which chapter is playing, which artwork
	 * the stage is showing, and which paragraph is lit are all a function of the position. Fired from
	 * the same place the transport's own readout is, so they can't disagree about the second they're on.
	 *
	 * **`phase` says whether that position is the media's or the thumb's**, and the distinction earns
	 * its place because the two listeners want different things from a drag. `playing` comes from the
	 * element itself. `scrubbing` comes from the scrubber's `input` while the pointer is still down, so
	 * the transcript can follow a drag — which is most of what scrubbing a transcript is *for*, hunting
	 * for a moment. The chapter list moves its highlight then too, but skips the artwork: a burst of
	 * chapter-art loads for chapters the user is dragging straight past is exactly what "seek on
	 * release, not on input" already refuses a few lines below.
	 */
	onTimeUpdate?: (seconds: number, phase: PlayheadPhase) => void;
	/**
	 * Playback has started or resumed — for a surface outside the transport that has to know the
	 * listener is listening, the way onTimeUpdate is for one that tracks where they are.
	 *
	 * The Preview panel's lock is the one that does: pressing play is the moment the panel has to stop
	 * following the active note, and it fires off the element's own `play` event so every route to
	 * playing counts — the transport's button, a click on the picture, the fullscreen key bindings, and
	 * the resume across a track switch or an HLS fallback.
	 */
	onPlay?: () => void;
	/**
	 * The player has entered (`true`) or left (`false`) fullscreen — for a caller with something to
	 * draw there that the sidebar already shows elsewhere.
	 *
	 * Fullscreen renders the player's root in the browser's top layer, and nothing outside that root
	 * comes along: the Preview panel's episode header and its show-notes/chapters/transcript band stay
	 * behind in the sidebar. The player doesn't know what an episode is, so it offers a slot —
	 * `asideHostEl` — and this callback is when the caller fills or clears it.
	 *
	 * Fired on transitions only, never on teardown: destroy() removes the listener before it exits, so
	 * a caller that put something in the slots has to reset its own bookkeeping there.
	 */
	onFullscreenChange?: (active: boolean) => void;
	/** The fullscreen aside has been opened or closed by the `info` button. The pane inside it was
	 *  `display: none` while closed, so anything that measures itself has to do so now. Passing this is
	 *  also what puts the button there, so a caller that fills the aside must. */
	onAsideToggle?: (open: boolean) => void;
	skipIntervals: () => SkipIntervals;
	/**
	 * Persists a new interval chosen from a jump button's own menu.
	 *
	 * The player doesn't write settings itself — it doesn't know what it's plugged into — so the
	 * caller stores the value and pushes it back through updateSkipIntervals(). Optional, so a player
	 * mounted somewhere without settings behind it simply offers no menu.
	 */
	setSkipInterval?: (direction: SkipDirection, seconds: number) => void;
}

export class MediaPlayer {
	private hls?: Hls;
	private mediaEl?: HTMLMediaElement;
	/** The element playback was declared unrecoverable on, so its own later `error` events are not
	 *  reported a second time. See handleUnrecoverable. */
	private failedEl?: HTMLMediaElement;
	private tracks: PlaybackTracks = {};
	private trackKind?: PlaybackKind;
	private fatalRetryCount = 0;
	/**
	 * The mounted source nothing has asked for yet — see mount. Opening a note is not a request to
	 * contact the publisher: until the listener presses play, seeks or scrubs, the element on the stage
	 * has no `src` and hls.js hasn't been constructed, so the host and every analytics prefix in front
	 * of it see nothing. `ensureAttached` is the one way out of this state.
	 */
	private deferred?: SelectedSource;
	/** Whether a gesture has reached this episode. Once it has, every later mount — a track switch, an
	 *  HLS fallback — attaches at once; a switch thrown before anything played stays deferred. */
	private armed = false;
	/** The episode's published length, so the transport reads the real duration and the scrubber is
	 *  live before the element has fetched a byte. The element's own figure wins once it has one. */
	private knownDuration?: number;
	/** The HLS stream's own length off the note (`video-duration-seconds`), for the HLS track in the
	 *  same way — it can be a different edit from the enclosure `knownDuration` describes. */
	private knownHlsDuration?: number;
	/** The picture a deferred video shows in place of the frame it hasn't fetched — the episode's
	 *  artwork, drawn on the stage as an image of its own rather than as the element's `poster`, which
	 *  Chromium paints to fill the box whatever `object-fit` the element has (verified 2026-10-07: a
	 *  square cover came out zoomed to the stage's width). Audio needs none: its stage is the artwork. */
	private posterUrl?: string;
	/** Each track's length as its element reported it, kept across switches so the enclosure's measured
	 *  figure can stand as the reference for the other track after the listener has moved off it. Per
	 *  episode: cleared in teardown. */
	private measured: Partial<Record<PlaybackKind, number>> = {};
	/** The last mismatch handed to onEditMismatch, so the callback fires on change only. */
	private reportedMismatch?: EditMismatch;
	/** What a deferred video has on its stage besides the element: the poster image and the play glyph
	 *  over it, so the stage reads as a player waiting for a press. Both go the moment the source is
	 *  attached. */
	private deferredEls: HTMLElement[] = [];

	/** The fullscreen target, so the transport goes fullscreen with the picture rather than leaving
	 *  the viewer with Chromium's own overlay and none of these controls. */
	private readonly rootEl: HTMLElement;
	private readonly stageEl: HTMLElement;
	private readonly posterEl: HTMLElement;
	/** The fullscreen slot the caller draws into — see asideHostEl. */
	private readonly asideEl: HTMLElement;
	/**
	 * The document this player lives in, which in a popped-out window is not the global one. Fullscreen
	 * state, the `fullscreenchange` event and the key bindings all belong to that document: read off the
	 * global `document` instead, a popped-out panel's player never sees itself go fullscreen.
	 */
	private readonly doc: Document;
	/** Whether this player is fullscreen, as of the last `fullscreenchange`. The event fires for any
	 *  element in the document, so a transition has to be told from a repeat. */
	private fullscreen = false;
	/** Whether the fullscreen aside is open. Closed on every entry: the picture takes the whole width
	 *  until the viewer asks for the panel. */
	private asideOpen = false;

	private readonly scrubberEl: HTMLInputElement;
	private readonly elapsedEl: HTMLElement;
	private readonly remainingEl: HTMLElement;
	private readonly playEl: HTMLElement;
	private readonly backEl: HTMLElement;
	private readonly backLabelEl: HTMLElement;
	private readonly forwardEl: HTMLElement;
	private readonly forwardLabelEl: HTMLElement;
	private readonly speedLabelEl: HTMLElement;
	private readonly volumeEl: HTMLElement;
	private readonly volumeSliderEl: HTMLInputElement;
	private readonly asideButtonEl: HTMLElement;
	private readonly fullscreenEl: HTMLElement;

	/**
	 * Playback state that belongs to the *listener* rather than to the element, so it survives the
	 * element being rebuilt by a track switch or an HLS fallback. Someone who set 1.5x and half volume
	 * for a show means it about the show; a switch to video quietly resetting both is the kind of
	 * thing that makes a player feel broken.
	 */
	private playbackRate = 1;
	private volume = 1;
	private muted = false;
	/** The last level the slider held above zero, so unmuting after dragging it all the way down comes
	 *  back to something audible rather than to silence with an unmuted icon over it. */
	private lastAudibleVolume = 1;

	/** True between a scrub starting and the pointer being released. `timeupdate` stops writing to the
	 *  scrubber while it's set, so the thumb doesn't jump back under the pointer dragging it. */
	private scrubbing = false;
	/** Whether the right-hand readout counts down or shows the total. Countdown by default — "how much
	 *  is left" is the question a listener actually has — and it's click-to-swap for the other one. */
	private showRemaining = true;

	private readonly onFullscreenChange = (): void => this.syncFullscreen();

	/**
	 * Keyboard control, **only while this player is fullscreen**.
	 *
	 * Fullscreen is the one state where the player is the whole screen and there's nothing else the
	 * keys could reasonably mean — in the sidebar they belong to the note you're writing in, and a
	 * space bar that paused an episode instead of typing a space would be a bug, not a shortcut.
	 *
	 * Registered in the **capture** phase and stopped there, so Obsidian's own hotkeys never see the
	 * keys this handles. Bubbling would leave, say, a vault-wide binding on `m` firing alongside the
	 * mute — and preventDefault alone wouldn't stop it, since core's handler is a separate listener on
	 * a shared target rather than a default action.
	 */
	private readonly onKeyDown = (evt: KeyboardEvent): void => {
		if (this.doc.fullscreenElement !== this.rootEl) return;
		// A modified arrow is somebody else's shortcut, not a volume change.
		if (evt.ctrlKey || evt.metaKey || evt.altKey) return;
		// Inside the aside the keys belong to what's focused there: a tab button activates on space, a
		// transcript row seeks on enter, and the arrows scroll the panel. Nothing in it is a transport
		// control, so nothing there is what these bindings are for.
		// `contains` rather than `instanceof Node`, which is false across windows — a popped-out panel's
		// targets belong to another realm's Node.
		if (this.asideEl.contains(evt.target as Node | null)) return;
		if (!this.handleKey(evt)) return;

		evt.preventDefault();
		evt.stopPropagation();
	};

	constructor(hostEl: HTMLElement, private readonly options: MediaPlayerOptions) {
		this.doc = hostEl.ownerDocument;
		this.rootEl = hostEl.createDiv({ cls: 'downlink-preview-player' });

		// One fixed box for every kind of source. The media element and the poster are stacked in the
		// same grid cell (see styles.css) rather than laid out in a flow, so switching between them
		// changes nothing about the panel's height.
		this.stageEl = this.rootEl.createDiv({ cls: 'downlink-preview-stage' });
		this.posterEl = this.stageEl.createDiv({ cls: 'downlink-preview-stage-poster' });

		const transportEl = this.rootEl.createDiv({ cls: 'downlink-preview-transport' });

		this.scrubberEl = transportEl.createEl('input', {
			cls: 'downlink-preview-scrubber',
			attr: { type: 'range', min: '0', max: '0', step: '0.01', value: '0', 'aria-label': 'Seek' },
		});
		// The labels track the thumb while it moves; the seek itself waits for the release. Seeking on
		// every input event issues a request per pixel dragged, which an HLS stream answers by fetching
		// segments it is about to be asked to throw away.
		this.scrubberEl.addEventListener('input', () => {
			this.scrubbing = true;
			const position = Number(this.scrubberEl.value);
			this.renderTimes(position);
			// The thumb's position, not the element's — reported so a transcript can follow the drag,
			// which is most of what dragging a scrubber over a transcript is for. See PlayheadPhase.
			this.options.onTimeUpdate?.(position, 'scrubbing');
		});
		this.scrubberEl.addEventListener('change', () => {
			this.scrubbing = false;
			// The position first and the attach second: on an element with nothing loaded the assignment
			// becomes its default playback start position, which is what ensureAttached reads back to
			// start hls.js at the right second.
			if (this.mediaEl) this.mediaEl.currentTime = Number(this.scrubberEl.value);
			this.ensureAttached();
		});

		const timesEl = transportEl.createDiv({ cls: 'downlink-preview-times' });
		this.elapsedEl = timesEl.createSpan({ cls: 'downlink-preview-time', text: '0:00' });
		this.remainingEl = timesEl.createSpan({
			cls: 'downlink-preview-time downlink-preview-time-remaining',
			text: '0:00',
		});
		setTooltip(this.remainingEl, 'Show total length');
		this.remainingEl.addEventListener('click', () => {
			this.showRemaining = !this.showRemaining;
			setTooltip(this.remainingEl, this.showRemaining ? 'Show total length' : 'Show time remaining');
			this.syncTime();
		});

		const buttonsEl = transportEl.createDiv({ cls: 'downlink-preview-buttons' });
		const startEl = buttonsEl.createDiv({ cls: 'downlink-preview-button-group is-start' });
		const centerEl = buttonsEl.createDiv({ cls: 'downlink-preview-button-group is-center' });
		const endEl = buttonsEl.createDiv({ cls: 'downlink-preview-button-group is-end' });

		// Three grid columns: volume, the transport, then rate and fullscreen. The middle one is the
		// `auto` column of a `1fr auto 1fr` grid, so it lands on the row's midpoint — and since the jump
		// arrows either side of play are the same width, play itself is centered on the media above.
		//
		// The grouping is also what the row wraps into when the pane is too narrow to hold it on one
		// line: the transport stays together on top, and the controls that frame it — how loud, how
		// fast, how big — fall to a second line. Splitting an arrow away from play across that break
		// would leave the two halves of one control on different rows.
		this.volumeEl = this.createButton(startEl, 'volume-2', 'Mute', () => this.toggleMute());
		this.volumeSliderEl = startEl.createEl('input', {
			cls: 'downlink-preview-volume',
			attr: { type: 'range', min: '0', max: '1', step: '0.05', value: '1', 'aria-label': 'Volume' },
		});
		this.volumeSliderEl.addEventListener('input', () => this.setVolume(Number(this.volumeSliderEl.value)));

		// The extra class is what the interval label positions against — see .downlink-preview-skip.
		this.backEl = this.createButton(
			centerEl,
			'rotate-ccw',
			'',
			() => this.skip(-this.options.skipIntervals().back),
			'downlink-preview-skip',
		);
		this.backLabelEl = this.backEl.createSpan({ cls: 'downlink-preview-skip-label' });
		this.wireSkipMenu(this.backEl, 'back');

		this.playEl = this.createButton(centerEl, 'play', 'Play', () => this.togglePlay(), 'downlink-preview-play');

		this.forwardEl = this.createButton(
			centerEl,
			'rotate-cw',
			'',
			() => this.skip(this.options.skipIntervals().forward),
			'downlink-preview-skip',
		);
		this.forwardLabelEl = this.forwardEl.createSpan({ cls: 'downlink-preview-skip-label' });
		this.wireSkipMenu(this.forwardEl, 'forward');

		const speedEl = this.createButton(
			endEl,
			'gauge',
			'Playback speed',
			(evt) => this.showSpeedMenu(evt),
			'downlink-preview-speed',
		);
		// The rate reads as a word beside the glyph rather than inside it: "1.25x" is five characters,
		// where a jump interval is two and fits in the arrow it belongs to.
		this.speedLabelEl = speedEl.createSpan({ cls: 'downlink-preview-speed-label' });

		// Between the rate and fullscreen, and that order is load-bearing: the end group pins its
		// **last child** to the right edge with an auto margin (see .downlink-preview-button-group.is-end
		// in styles.css), and :last-child is a fact about the DOM rather than about what's displayed —
		// so a hidden button appended after fullscreen would take that margin and let the group collapse
		// leftwards in the sidebar. Shown only by the stylesheet, in fullscreen, for a caller that
		// draws in the aside: `has-aside`, below.
		const asideId = `downlink-preview-aside-${++asideSequence}`;
		this.asideButtonEl = this.createButton(
			endEl,
			'info',
			'Show episode details',
			() => this.toggleAside(),
			'downlink-preview-info',
		);
		this.asideButtonEl.setAttribute('aria-expanded', 'false');
		this.asideButtonEl.setAttribute('aria-controls', asideId);

		this.fullscreenEl = this.createButton(endEl, 'maximize-2', 'Fullscreen', () => this.toggleFullscreen());
		this.fullscreenEl.hidden = true;

		// The fullscreen slot, after the transport so the DOM reads stage, transport, panel. It is
		// display: none outside fullscreen by the stylesheet — by class rather than the `hidden`
		// property, because the rule that reveals it is more specific than the [hidden] rule above it
		// and would win anyway (see the Obsidian internals rule on [hidden]).
		this.asideEl = this.rootEl.createDiv({
			cls: 'downlink-preview-player-aside',
			attr: { id: asideId, role: 'complementary', 'aria-label': 'Episode details' },
		});

		// A caller that fills the aside is one that listens for it opening: the Preview panel does, and
		// the Review view, which leaves it empty, doesn't. So that's what decides whether there's a button.
		this.rootEl.toggleClass('has-aside', this.options.onAsideToggle !== undefined);

		this.doc.addEventListener('fullscreenchange', this.onFullscreenChange);
		this.doc.addEventListener('keydown', this.onKeyDown, true);

		this.updateSkipIntervals();
		this.syncRate();
		this.syncVolume();
		this.syncDuration();
	}

	/**
	 * Where the caller draws the artwork that stands in for the picture on an audio track.
	 *
	 * The player doesn't choose that image: which level is the most specific one an episode has (its
	 * chapter art, its own, the show's cover) is the view's question, and the same answer feeds the
	 * lightbox. This is only the space it goes in. Filled and emptied by the caller, not here — a track
	 * switch redraws the artwork either way.
	 */
	get posterHostEl(): HTMLElement {
		return this.posterEl;
	}

	/**
	 * The fullscreen slot, on the same terms as the poster: the player draws nothing into it, and what
	 * the viewer sees there is the caller's to fill and clear (see MediaPlayerOptions.onFullscreenChange).
	 *
	 * It's the full-height column at the right that the `info` button opens, a scroll region of its
	 * own: the Preview panel draws the episode's header into it (artwork, kind, title, detail rows)
	 * and moves its show-notes/chapters/transcript band in under that rather than drawing a second
	 * copy. Visible only in fullscreen, and the button that opens it exists only while it holds
	 * something.
	 */
	get asideHostEl(): HTMLElement {
		return this.asideEl;
	}

	/** Whether this player is currently the fullscreen element. */
	isFullscreen(): boolean {
		return this.fullscreen;
	}

	/**
	 * Loads an episode's tracks, starting on `kind`. Callers resolve `kind` against what the episode
	 * actually publishes first — see resolveTrackKind.
	 *
	 * Nothing is fetched here. The element is mounted with its source held back (see mount), and
	 * `durationSeconds` — the note's own `duration-seconds`, where it has one — is what lets the
	 * transport show the episode's length and offer a live scrubber in the meantime;
	 * `videoDurationSeconds` does the same for the HLS track, which can run longer or shorter.
	 * `posterUrl` is what a video track shows in that state instead of a black box: its first frame
	 * hasn't been fetched, so the episode's artwork stands in, exactly as it does for an audio track.
	 */
	load(
		tracks: PlaybackTracks,
		kind: PlaybackKind,
		options: { durationSeconds?: number; videoDurationSeconds?: number; posterUrl?: string } = {},
	): void {
		this.teardown();

		this.tracks = tracks;
		const { durationSeconds, videoDurationSeconds, posterUrl } = options;
		this.knownDuration = durationSeconds !== undefined && durationSeconds > 0 ? durationSeconds : undefined;
		this.knownHlsDuration = videoDurationSeconds !== undefined && videoDurationSeconds > 0 ? videoDurationSeconds : undefined;
		this.posterUrl = posterUrl;
		const source = tracks[kind];
		if (!source) return;

		this.trackKind = kind;
		this.mount(source, 0, false);

		// A note carrying the HLS stream's own length can be judged now, before anything is fetched —
		// which is the point of having measured it at ingest. A microtask later rather than inline, so
		// the caller has finished drawing the episode (its artwork, its panes) before being told; and
		// only if this is still the episode loaded by then.
		if (this.knownHlsDuration !== undefined) {
			queueMicrotask(() => {
				if (this.tracks === tracks) this.evaluateEditMismatch();
			});
		}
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

	/** Redraws the numbers inside the jump arrows. Called when the settings change, so a player that's
	 *  already open stops advertising an interval it no longer uses. */
	updateSkipIntervals(): void {
		const { back, forward } = this.options.skipIntervals();

		this.backLabelEl.setText(String(back));
		this.labelSkipButton(this.backEl, `Skip back ${back} seconds`);

		this.forwardLabelEl.setText(String(forward));
		this.labelSkipButton(this.forwardEl, `Skip forward ${forward} seconds`);
	}

	/**
	 * Names a jump button, and says the interval can be changed on it.
	 *
	 * A right-click menu nobody can see is a right-click menu nobody finds — and this one is worth
	 * finding, since the alternative is a trip to the settings tab to change a number you're looking
	 * at. The hint rides on the tooltip that has to exist anyway; the accessible name stays the plain
	 * one, because a screen reader announcing a mouse gesture on every focus is noise.
	 */
	private labelSkipButton(buttonEl: HTMLElement, label: string): void {
		buttonEl.setAttribute('aria-label', label);
		setTooltip(buttonEl, this.options.setSkipInterval ? `${label} (right-click to change)` : label);
	}

	/** Right-click on a jump button picks its interval, the way the gauge picks the rate. */
	private wireSkipMenu(buttonEl: HTMLElement, direction: SkipDirection): void {
		buttonEl.addEventListener('contextmenu', (evt) => {
			const setSkipInterval = this.options.setSkipInterval;
			if (!setSkipInterval) return;

			// Nothing else would claim this event, but a right-click that opens a menu *and* leaves the
			// browser's own behind is worse than either.
			evt.preventDefault();

			const current = this.options.skipIntervals()[direction];
			const menu = new Menu();
			for (const seconds of SKIP_INTERVAL_OPTIONS) {
				menu.addItem((item) =>
					item
						.setTitle(`${seconds} seconds`)
						.setChecked(seconds === current)
						// The caller persists it and calls back through updateSkipIntervals(), so the number
						// inside the arrow, the tooltip, and the settings dropdown all move together.
						.onClick(() => setSkipInterval(direction, seconds)),
				);
			}
			menu.showAtMouseEvent(evt);
			this.keepMenuVisible(menu);
		});
	}

	/**
	 * One button in the transport: core's own `clickable-icon`, so it carries the vault's hover and
	 * focus treatment rather than being the one control in the panel that doesn't.
	 *
	 * setIcon replaces the element's contents, so it runs here and callers append their labels after.
	 */
	private createButton(
		parentEl: HTMLElement,
		icon: string,
		tooltip: string,
		onClick: (evt: MouseEvent) => void,
		cls?: string,
	): HTMLElement {
		const buttonEl = parentEl.createEl('button', {
			cls: cls ? `clickable-icon downlink-preview-button ${cls}` : 'clickable-icon downlink-preview-button',
			attr: { type: 'button' },
		});
		setIcon(buttonEl, icon);
		if (tooltip) {
			setTooltip(buttonEl, tooltip);
			buttonEl.setAttribute('aria-label', tooltip);
		}
		buttonEl.addEventListener('click', onClick);
		return buttonEl;
	}

	/** Swaps a button's glyph without disturbing any label span sitting inside it. */
	private setButtonIcon(buttonEl: HTMLElement, icon: string, labelEl?: HTMLElement): void {
		setIcon(buttonEl, icon);
		if (labelEl) buttonEl.appendChild(labelEl);
	}

	/**
	 * What each key does, and whether this player claims it.
	 *
	 * Claiming is separate from acting: a held space bar returns true without toggling anything, so the
	 * key is still swallowed rather than falling through to the app underneath and firing something
	 * else halfway through an episode. Seeking and volume repeat happily — holding an arrow is how you
	 * scrub or fade — but play and mute are states, and a key repeat would flap them.
	 */
	private handleKey(evt: KeyboardEvent): boolean {
		switch (evt.key) {
			case 'ArrowUp':
				this.nudgeVolume(VOLUME_KEY_STEP);
				return true;
			case 'ArrowDown':
				this.nudgeVolume(-VOLUME_KEY_STEP);
				return true;
			// The configured intervals, not a fixed step: these are the same jumps the buttons make, and
			// the numbers are printed on screen inside the arrows.
			case 'ArrowLeft':
				this.skip(-this.options.skipIntervals().back);
				return true;
			case 'ArrowRight':
				this.skip(this.options.skipIntervals().forward);
				return true;
			case ' ':
				if (!evt.repeat) this.togglePlay();
				return true;
			case 'm':
			case 'M':
				if (!evt.repeat) this.toggleMute();
				return true;
			default:
				return false;
		}
	}

	/**
	 * Moves the volume by one step, rounded because 0.05 doesn't add up cleanly in binary and a slider
	 * reading 0.15000000000000002 is a slider that stops landing on its own step.
	 *
	 * Raising from silence returns to the level the listener had, exactly as unmuting does — stepping up
	 * from zero would hand someone who muted at 80% a 5% episode. Lowering from silence has nowhere to
	 * go, so it does nothing rather than quietly unmuting.
	 */
	private nudgeVolume(delta: number): void {
		if (this.muted || this.volume === 0) {
			if (delta > 0) this.setVolume(this.lastAudibleVolume);
			return;
		}

		const next = Math.min(Math.max(this.volume + delta, 0), 1);
		this.setVolume(Math.round(next * 100) / 100);
	}

	private togglePlay(): void {
		const mediaEl = this.ensureAttached();
		if (!mediaEl) return;

		// The rejection is swallowed for the same reason resumeWhenReady's is: a refused play() must
		// not surface as an unhandled rejection in the console.
		if (mediaEl.paused) void mediaEl.play().catch(() => undefined);
		else mediaEl.pause();
	}

	/** Jumps by `delta` seconds, clamped to the episode. */
	private skip(delta: number): void {
		if (this.mediaEl) this.seekTo(this.mediaEl.currentTime + delta);
	}

	/**
	 * Moves the playhead to an absolute position, clamped to the episode. A stream whose duration
	 * isn't known yet has no end to clamp against, so only the floor applies.
	 *
	 * Public because the transport isn't the only thing that seeks: a chapter list is a set of
	 * positions, and clicking one is the whole reason to have it. Safe before the media has loaded —
	 * the element holds the value as its default playback start position and honors it once metadata
	 * arrives, so a chapter clicked the instant a panel opens still lands.
	 */
	seekTo(seconds: number): void {
		const mediaEl = this.mediaEl;
		if (!mediaEl) return;

		const duration = this.duration();
		const end = duration ?? Number.POSITIVE_INFINITY;
		mediaEl.currentTime = Math.min(Math.max(seconds, 0), end);
		// A chapter clicked, a paragraph chosen: a gesture about this episode, so the source may load
		// now. Set after the position so hls.js starts where the click pointed.
		this.ensureAttached();
	}

	private showSpeedMenu(evt: MouseEvent): void {
		const menu = new Menu();
		for (const rate of PLAYBACK_RATES) {
			menu.addItem((item) =>
				item
					.setTitle(formatRate(rate))
					.setChecked(rate === this.playbackRate)
					.onClick(() => {
						this.playbackRate = rate;
						if (this.mediaEl) this.mediaEl.playbackRate = rate;
						this.syncRate();
					}),
			);
		}
		menu.showAtMouseEvent(evt);
		this.keepMenuVisible(menu);
	}

	/**
	 * Moves a just-shown menu inside the fullscreen element, where it can actually be seen.
	 *
	 * `Menu.showAtPosition` appends the menu to `document.body` (verified against the installed
	 * obsidian.asar). A fullscreen element renders in the browser's **top layer**, which covers
	 * everything in the normal layers — so in fullscreen the menu opens correctly, positioned
	 * correctly, and is drawn behind the player. Re-parenting it into the fullscreen element puts it
	 * back in front; its `left`/`top` are viewport coordinates and nothing here creates a containing
	 * block, so the position it already computed still holds.
	 *
	 * `dom` and `bgEl` are undocumented internals (not in obsidian.d.ts), so a missing one degrades to
	 * what happens today — the menu opens where it can't be seen — rather than throwing.
	 */
	private keepMenuVisible(menu: Menu): void {
		if (this.doc.fullscreenElement !== this.rootEl) return;

		const { dom, bgEl } = menu as Menu & { dom?: HTMLElement; bgEl?: HTMLElement };
		if (bgEl) this.rootEl.appendChild(bgEl);
		if (dom) this.rootEl.appendChild(dom);
	}

	private toggleMute(): void {
		const silent = this.muted || this.volume === 0;
		this.muted = !silent;
		// Dragging the slider to zero is the other way to be silent, and it leaves nothing to unmute
		// *to* — so the button restores the last audible level rather than appearing to do nothing.
		if (!this.muted && this.volume === 0) this.volume = this.lastAudibleVolume;

		if (this.mediaEl) {
			this.mediaEl.muted = this.muted;
			this.mediaEl.volume = this.volume;
		}
		this.syncVolume();
	}

	/** Dragging the slider off zero unmutes: a slider that moves while the sound stays off reads as a
	 *  broken control, and there's no separate gesture here that means "unmute". */
	private setVolume(volume: number): void {
		this.volume = volume;
		if (volume > 0) this.lastAudibleVolume = volume;
		this.muted = volume === 0;
		if (this.mediaEl) {
			this.mediaEl.volume = volume;
			this.mediaEl.muted = this.muted;
		}
		this.syncVolume();
	}

	/**
	 * Fullscreens the whole player rather than the video element, so the transport goes with it —
	 * fullscreening the element alone hands the viewer Chromium's own overlay and none of these
	 * controls.
	 */
	/**
	 * Fullscreen renders the player in the browser's top layer, above everything in the document. Core's
	 * menus are re-parented into it (see keepMenuVisible); **tooltips and Notices are not**, because
	 * core owns where those are rendered and there's no hook to move them. Both are supplementary —
	 * every control here is labelled by its own glyph — so fullscreen loses hover text and nothing else.
	 */
	private toggleFullscreen(): void {
		if (this.doc.fullscreenElement === this.rootEl) {
			void this.doc.exitFullscreen().catch(() => undefined);
			return;
		}
		void this.rootEl.requestFullscreen().catch(() => undefined);
	}

	/**
	 * Opens or closes the fullscreen aside. The layout is the stylesheet's (`is-aside-open` on the
	 * root widens the aside's grid column from nothing), so the player only keeps the state and tells
	 * the caller, whose pane inside it has just become measurable.
	 */
	private toggleAside(): void {
		if (!this.fullscreen) return;
		this.setAsideOpen(!this.asideOpen);
		this.options.onAsideToggle?.(this.asideOpen);
	}

	private setAsideOpen(open: boolean): void {
		this.asideOpen = open;
		this.rootEl.toggleClass('is-aside-open', open);
		this.asideButtonEl.setAttribute('aria-expanded', String(open));
		const label = open ? 'Hide episode details' : 'Show episode details';
		setTooltip(this.asideButtonEl, label);
		this.asideButtonEl.setAttribute('aria-label', label);
	}

	/**
	 * Replaces the current media element with one playing `source`, resuming at `position`.
	 *
	 * `position` and `playing` are read off the outgoing element by the caller rather than here,
	 * because the fallback path arrives with a position of its own — the moment HLS gave up, which is
	 * later than the moment the switch that loaded it started.
	 */
	private mount(source: SelectedSource, position: number, playing: boolean): void {
		this.teardownMedia();

		// No `controls` attribute on either: the transport below is Downlink's, and Chromium's would
		// render a second set of them inside the stage. An <audio> element is invisible without it,
		// which is exactly right — on an audio track the stage shows the artwork instead.
		const mediaEl =
			source.kind === 'video'
				? this.stageEl.createEl('video', { attr: { playsinline: true } })
				: this.stageEl.createEl('audio');
		this.mediaEl = mediaEl;

		mediaEl.volume = this.volume;
		mediaEl.muted = this.muted;
		mediaEl.playbackRate = this.playbackRate;

		this.fullscreenEl.hidden = source.kind !== 'video';

		// Clicking the picture plays and pauses it, as it does in every video player. Only the video:
		// an audio track's stage is the artwork, where the view has already made a click open the
		// lightbox.
		if (source.kind === 'video') mediaEl.addEventListener('click', () => this.togglePlay());

		this.bindMedia(mediaEl, source, position);

		// Registered before the source is attached: loading is asynchronous either way, but a listener
		// that goes on afterwards is one that can be beaten by a cached response.
		this.resumeWhenReady(mediaEl, position, playing);

		// **Nothing loads until the listener asks.** A fresh mount — a note opened, or a track switch
		// thrown before anything has played — holds the source back: no `src`, no hls.js, and `preload`
		// off so the element won't fetch on its own once a src does land. Opening a note used to send a
		// Range request to the enclosure host and through every analytics prefix in front of it (OP3,
		// Podtrac, Chartable) before the user had done anything, which is both a privacy leak and, for
		// a redirect prefix that can't see how many bytes the host later served, a counted download. A
		// mount that continues playback already under way — a mid-episode switch, an HLS fallback —
		// attaches at once, because the gesture already happened, and keeps Chromium's default preload:
		// resumeWhenReady waits on `loadedmetadata`, which an element told not to preload never fires.
		if (this.armed || position > 0 || playing) {
			this.attach(source, mediaEl, position);
		} else {
			mediaEl.preload = 'none';
			this.deferred = source;
			if (mediaEl.instanceOf(HTMLVideoElement)) {
				// The frame it would show hasn't been fetched, so the artwork stands in — letterboxed the
				// way the audio stage letterboxes it — and a glyph says it's waiting for a press. Audio
				// skips both: its stage is already the artwork, and a click there opens the lightbox
				// rather than playing.
				// Inside a wrapper pinned to the stage's edges, for the reason .downlink-preview-stage-poster
				// gives: an image placed straight into the grid has no definite height to fit itself to, so
				// `max-height: 100%` resolves to auto and the cover renders at its intrinsic size for the
				// stage to crop — which read as zoomed in. The wrapper has a height; the image fits it.
				const wrapperEl = this.stageEl.createDiv({ cls: 'downlink-preview-stage-deferred' });
				wrapperEl.addEventListener('click', () => this.togglePlay());
				if (this.posterUrl) {
					wrapperEl.createEl('img', {
						cls: 'downlink-preview-stage-deferred-poster',
						attr: { src: this.posterUrl, alt: '' },
					});
				}
				setIcon(wrapperEl.createDiv({ cls: 'downlink-preview-stage-play' }), 'play');
				this.deferredEls.push(wrapperEl);
			}
		}

		this.syncDuration();
		this.syncPlayState();
	}

	/**
	 * The element, with its source attached if it was being held back — called by every gesture that
	 * needs media behind it (play, seek, scrub). Arms the player, so later mounts attach immediately.
	 */
	private ensureAttached(): HTMLMediaElement | undefined {
		const mediaEl = this.mediaEl;
		if (!mediaEl) return undefined;

		this.armed = true;
		const source = this.deferred;
		if (source) {
			this.deferred = undefined;
			this.clearDeferredEls();
			// position() reads the default playback start position a pre-attach seek left on the
			// element, so a chapter clicked before anything loaded starts hls.js at that second.
			this.attach(source, mediaEl, this.position());
		}
		return mediaEl;
	}

	/** Points the element at the source, through hls.js or natively. */
	private attach(source: SelectedSource, mediaEl: HTMLMediaElement, position: number): void {
		if (!source.isHls) {
			mediaEl.src = source.url;
			return;
		}

		// hls.js first, whatever canPlayType answers. Obsidian is Electron, so hls.js over Media Source
		// Extensions is the path the checklist in SPEC.md tests, the only one with retries and a
		// fallback, and the only one whose failures can be seen. What a given Chromium answers to
		// canPlayType('application/vnd.apple.mpegurl') comes with the installer rather than with
		// Downlink: Obsidian on Windows answers "" and Obsidian on macOS answers "maybe" (verified
		// 2026-10-01 on Apple Silicon) — and then plays nothing, because Chromium has no HLS demuxer
		// on either. An earlier build asked it *first*, which on the Mac sent the stream around all of
		// that onto a native path with no error handling: a blank stage, a dead scrubber, no Notice.
		// Native HLS is the last resort, for an environment with no MSE at all.
		const nativeHls = mediaEl.canPlayType('application/vnd.apple.mpegurl');
		if (!Hls.isSupported()) {
			if (nativeHls) {
				mediaEl.src = source.url;
				return;
			}
			this.handleUnrecoverable(
				source,
				`HLS is not supported in this environment${fallbackSuffix(source)}`,
				position,
			);
			return;
		}

		// The environment facts a failure report needs, at debug level so a working stream costs the
		// console nothing. The host and not the URL: an enclosure URL routinely carries a tracking
		// prefix and per-listener query tokens, which have no business in a log line.
		console.debug('[Downlink] HLS via hls.js', {
			version: Hls.version,
			nativeHls: nativeHls || 'none',
			host: hostOf(source.url),
		});

		this.fatalRetryCount = 0;
		// startPosition is what makes a mid-playback switch cheap: without it hls.js buffers from the
		// top of the stream and then seeks, downloading segments nobody is going to hear. The seek in
		// resumeWhenReady still runs — it covers the native path, and costs nothing when hls.js has
		// already landed on the right second.
		const hls = new Hls(position > 0 ? { startPosition: position } : {});
		this.hls = hls;

		hls.on(Hls.Events.ERROR, (_event, data) => {
			if (!data.fatal) return;

			// Before any retry, so the first failure is in the console rather than only the third —
			// a stream that fails the same way three times logs the same thing three times, which is
			// the record a report needs.
			console.warn('[Downlink] HLS error', {
				type: data.type,
				details: data.details,
				status: data.response?.code,
				host: hostOf(data.url ?? source.url),
				retry: this.fatalRetryCount,
			});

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

			this.handleUnrecoverable(source, describeHlsFailure(source, data), position);
		});

		hls.loadSource(source.url);
		hls.attachMedia(mediaEl);
	}

	/**
	 * Keeps the transport reading what the element is actually doing — including when something other
	 * than a button here changes it (a keyboard media key, an HLS fallback remounting mid-episode, the
	 * track running out).
	 *
	 * Nothing is unregistered: every listener is on an element that teardownMedia() discards, so they
	 * go with it.
	 */
	private bindMedia(mediaEl: HTMLMediaElement, source: SelectedSource, position: number): void {
		// The element's own failure: a native HLS source Chromium turned out not to play, or an
		// enclosure URL that isn't media. Before this listener those were a blank stage and nothing
		// else. hls.js owns recovery while it's attached (its MEDIA_ERROR path reaches
		// handleUnrecoverable itself), and an element being torn down — src removed, load() called —
		// is no longer this.mediaEl by the time its events arrive.
		mediaEl.addEventListener('error', () => {
			if (this.mediaEl !== mediaEl || this.hls || this.failedEl === mediaEl) return;
			const error = mediaEl.error;
			const name = mediaErrorName(error?.code);
			console.warn('[Downlink] playback failed', {
				code: name,
				message: error?.message,
				host: hostOf(source.url),
			});
			// An abort is the load being cancelled, which is a thing done to the element rather than
			// something wrong with the stream.
			if (error?.code === MediaError.MEDIA_ERR_ABORTED) return;
			this.handleUnrecoverable(source, `Playback failed (${name})${fallbackSuffix(source)}`, position);
		});
		mediaEl.addEventListener('loadedmetadata', () => {
			// Chromium resets playbackRate when a new source loads, so it's re-asserted here rather
			// than only at mount — otherwise a track switch silently drops back to 1x.
			mediaEl.playbackRate = this.playbackRate;
			this.syncDuration();
			this.recordDuration(mediaEl, source);
		});
		mediaEl.addEventListener('durationchange', () => {
			this.syncDuration();
			this.recordDuration(mediaEl, source);
		});
		mediaEl.addEventListener('timeupdate', () => this.syncTime());
		mediaEl.addEventListener('seeked', () => this.syncTime());
		mediaEl.addEventListener('play', () => {
			this.syncPlayState();
			this.options.onPlay?.();
		});
		mediaEl.addEventListener('pause', () => this.syncPlayState());
		mediaEl.addEventListener('ended', () => this.syncPlayState());
		mediaEl.addEventListener('volumechange', () => {
			this.volume = mediaEl.volume;
			if (mediaEl.volume > 0) this.lastAudibleVolume = mediaEl.volume;
			this.muted = mediaEl.muted;
			this.syncVolume();
		});
		mediaEl.addEventListener('ratechange', () => {
			this.playbackRate = mediaEl.playbackRate;
			this.syncRate();
		});
	}

	/**
	 * The episode's length as the transport should read it: the element's own figure once it has one,
	 * the note's own figure for this track until then, and undefined for a stream nobody has measured.
	 */
	private duration(): number | undefined {
		const measured = this.mediaEl?.duration;
		if (measured !== undefined && Number.isFinite(measured) && measured > 0) return measured;
		return this.knownLength(this.trackKind);
	}

	/**
	 * What the note says `kind`'s track runs: `video-duration-seconds` for an HLS track that has one,
	 * `duration-seconds` otherwise — the published length, which is the best guess the transport had
	 * for any track before the HLS length was recorded.
	 */
	private knownLength(kind: PlaybackKind | undefined): number | undefined {
		if (!kind) return undefined;
		if (this.tracks[kind]?.isHls && this.knownHlsDuration !== undefined) return this.knownHlsDuration;
		return this.knownDuration;
	}

	/**
	 * Keeps the length this element just reported, by track, and re-judges the alternate against the
	 * enclosure. hls.js sets the element's duration from the playlist, so a stream is measured here the
	 * same way a file is; a not-yet-known or infinite figure is left out rather than stored.
	 */
	private recordDuration(mediaEl: HTMLMediaElement, source: SelectedSource): void {
		const duration = mediaEl.duration;
		if (!Number.isFinite(duration) || duration <= 0) return;
		this.measured[source.kind] = duration;
		this.evaluateEditMismatch();
	}

	/**
	 * Whether the alternate track is a different edit from the enclosure, told to the caller when the
	 * answer changes.
	 *
	 * The enclosure's track is the reference (`fromEnclosure`); the other track is the one judged. The
	 * enclosure against the note's own `duration-seconds` is deliberately not judged: a wrong
	 * `<itunes:duration>` is common, and it isn't a timing problem for a transcript made from that
	 * very file. An HLS source that has fallen back to its mp4 keeps the HLS entry in `tracks`, so a
	 * video enclosure reached that way goes unflagged rather than wrongly flagged.
	 */
	private evaluateEditMismatch(): void {
		const enclosureKind = (['audio', 'video'] as const).find((kind) => this.tracks[kind]?.fromEnclosure);
		const otherKind = enclosureKind === 'audio' ? 'video' : enclosureKind === 'video' ? 'audio' : undefined;

		let mismatch: EditMismatch | undefined;
		if (enclosureKind && otherKind) {
			const reference = this.measured[enclosureKind] ?? this.knownDuration;
			// Only a length measured for this very stream stands in for the element's: the HLS playlist's,
			// recorded at ingest. `knownLength`'s fallback to `duration-seconds` is the enclosure's figure,
			// and judging it against itself would always pass.
			const other = this.measured[otherKind] ?? (this.tracks[otherKind]?.isHls ? this.knownHlsDuration : undefined);
			if (reference !== undefined && other !== undefined) {
				const deltaSeconds = other - reference;
				if (Math.abs(deltaSeconds) > EDIT_MISMATCH_TOLERANCE_SECONDS) mismatch = { kind: otherKind, deltaSeconds };
			}
		}

		// Rounded, because hls.js revises the duration by fractions of a second as it loads.
		const previous = this.reportedMismatch;
		const same =
			previous?.kind === mismatch?.kind &&
			Math.round(previous?.deltaSeconds ?? 0) === Math.round(mismatch?.deltaSeconds ?? 0);
		if (same) return;

		this.reportedMismatch = mismatch;
		this.options.onEditMismatch?.(mismatch);
	}

	private syncDuration(): void {
		const duration = this.duration();

		// A stream with no known length has nothing to scrub against — the thumb would be pointing at a
		// position on a line with no end.
		this.scrubberEl.disabled = duration === undefined;
		this.scrubberEl.max = String(duration ?? 0);
		this.syncTime();
	}

	private syncTime(): void {
		const position = this.mediaEl?.currentTime ?? 0;
		if (!this.scrubbing) this.scrubberEl.value = String(position);
		this.renderTimes(position);
		this.options.onTimeUpdate?.(position, 'playing');
	}

	/**
	 * Paints the played portion of a slider's track.
	 *
	 * Obsidian styles every `input[type='range']` in the app with `-webkit-appearance: none` and draws
	 * the track as the element's own background — which means `accent-color` does nothing (it only
	 * applies to a natively-rendered control) and there is no filled portion at all. A scrubber whose
	 * track reads the same either side of the thumb is a scrubber that doesn't say how far in you are,
	 * so the fill is a gradient hard-stopped at the current position, fed from here.
	 */
	private paintTrack(el: HTMLInputElement, fraction: number): void {
		const percent = Math.min(Math.max(fraction, 0), 1) * 100;
		el.style.setProperty('--downlink-track-fill', `${percent}%`);
	}

	/** Split from syncTime so a scrub in progress can print the position under the thumb, which is not
	 *  where the media element is yet — the seek happens on release. */
	private renderTimes(position: number): void {
		const duration = this.duration();

		this.paintTrack(this.scrubberEl, duration !== undefined ? position / duration : 0);
		this.elapsedEl.setText(formatTimecode(position));
		if (duration === undefined) {
			this.remainingEl.setText('--:--');
			return;
		}
		this.remainingEl.setText(
			this.showRemaining ? `-${formatTimecode(duration - position)}` : formatTimecode(duration),
		);
	}

	private syncPlayState(): void {
		const playing = this.isPlaying();
		this.setButtonIcon(this.playEl, playing ? 'pause' : 'play');
		const label = playing ? 'Pause' : 'Play';
		setTooltip(this.playEl, label);
		this.playEl.setAttribute('aria-label', label);
	}

	private syncRate(): void {
		this.speedLabelEl.setText(formatRate(this.playbackRate));
	}

	private syncVolume(): void {
		const silent = this.muted || this.volume === 0;
		// Three levels, because two can't tell "quiet" from "loud" — and the glyph is the only readout
		// the slider has when a narrow pane has dropped it (see the container query in styles.css).
		this.setButtonIcon(this.volumeEl, volumeIcon(silent ? 0 : this.volume));
		const label = silent ? 'Unmute' : 'Mute';
		setTooltip(this.volumeEl, label);
		this.volumeEl.setAttribute('aria-label', label);
		// A muted player still remembers where the slider was, so unmuting comes back to that volume
		// rather than to zero.
		this.volumeSliderEl.value = String(silent ? 0 : this.volume);
		this.paintTrack(this.volumeSliderEl, silent ? 0 : this.volume);
	}

	private syncFullscreen(): void {
		const isFullscreen = this.doc.fullscreenElement === this.rootEl;
		this.setButtonIcon(this.fullscreenEl, isFullscreen ? 'minimize-2' : 'maximize-2');
		const label = isFullscreen ? 'Exit fullscreen' : 'Fullscreen';
		setTooltip(this.fullscreenEl, label);
		this.fullscreenEl.setAttribute('aria-label', label);

		// `fullscreenchange` is the document's event, not this element's: it fires for anything in the
		// document going fullscreen, so only a change in *this* player's state is reported onward.
		if (isFullscreen === this.fullscreen) return;
		this.fullscreen = isFullscreen;
		// The picture takes the whole width on every entry; the aside is something the viewer asks for.
		if (isFullscreen) this.setAsideOpen(false);
		this.options.onFullscreenChange?.(isFullscreen);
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
		// One Notice per failure. With no fallback the element stays on the stage after hls.js has
		// been destroyed, which is exactly when the element's own `error` listener would otherwise
		// start answering for a stream the player has already given up on.
		this.failedEl = this.mediaEl;
		this.destroyHls();
		this.options.onFallback?.(reason);

		if (!source.fallback) return;

		// Where playback got to before it failed, which for a stream that died mid-episode is a long
		// way past where this source was mounted.
		const failedAt = this.position() || position;
		this.mount({ ...source.fallback, kind: source.kind, isHls: false }, failedAt, this.isPlaying());
	}

	private clearDeferredEls(): void {
		for (const el of this.deferredEls) el.remove();
		this.deferredEls = [];
	}

	/** Where the playhead is. Public alongside seekTo, so a chapter list rendered mid-episode can work
	 *  out which chapter is playing rather than waiting for the next timeupdate to tell it. */
	position(): number {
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

	/** Drops the current element and stream, leaving the stage ready to mount another. */
	private teardownMedia(): void {
		this.destroyHls();
		this.deferred = undefined;
		this.clearDeferredEls();

		if (!this.mediaEl) return;
		// Detaching an element that's still playing leaves the audio running with nothing on screen to
		// stop it, so it's paused and emptied before it goes.
		this.mediaEl.pause();
		this.mediaEl.removeAttribute('src');
		this.mediaEl.load();
		this.mediaEl.remove();
		this.mediaEl = undefined;
		this.failedEl = undefined;
	}

	/** Back to a mounted-but-empty player: no source, controls reset, DOM still standing. */
	private teardown(): void {
		this.teardownMedia();
		this.tracks = {};
		this.trackKind = undefined;
		this.armed = false;
		this.knownDuration = undefined;
		this.knownHlsDuration = undefined;
		this.posterUrl = undefined;
		this.measured = {};
		if (this.reportedMismatch) {
			this.reportedMismatch = undefined;
			this.options.onEditMismatch?.(undefined);
		}
		this.fullscreenEl.hidden = true;
		this.syncDuration();
		this.syncPlayState();
	}

	/** Idempotent teardown, including the player's own DOM. Safe to call even if load() never was. */
	destroy(): void {
		this.teardown();
		this.doc.removeEventListener('fullscreenchange', this.onFullscreenChange);
		this.doc.removeEventListener('keydown', this.onKeyDown, true);
		// Leaving the panel while fullscreen would strand the viewer on a black screen with the player
		// it belonged to already gone. The listener is already off, so onFullscreenChange(false) never
		// fires for this — a caller with state in the slots resets it on its own teardown.
		if (this.doc.fullscreenElement === this.rootEl) void this.doc.exitFullscreen().catch(() => undefined);
		this.rootEl.remove();
	}
}

/**
 * Which speaker glyph a level reads as. Silent, quiet, loud — the same three states every system
 * volume indicator uses, because a single "on" glyph says nothing about how loud "on" is.
 */
function volumeIcon(volume: number): string {
	if (volume <= 0) return 'volume-off';
	return volume < 0.5 ? 'volume-1' : 'volume-2';
}

/** "1x", "1.25x" — the way every podcast app labels a rate, and short enough to sit in the band. */
function formatRate(rate: number): string {
	return `${rate}x`;
}
