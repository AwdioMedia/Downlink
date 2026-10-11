// The Preview sidebar: what a Downlink-tracked note looks like at its source. Podcast/YouTube
// episodes get a real player (HLS/mp4 via MediaPlayer, or a YouTube iframe embed); shows, channels,
// and playlists get a non-playable info card. active-note-sync.ts drives which mode is shown.
//
// Named for what it does rather than for playback: the roadmap's feed types run to newsletters,
// press releases and journals, and a Federal Register entry has nothing to play.

import {
	Component,
	ItemView,
	Keymap,
	MarkdownRenderer,
	Notice,
	ToggleComponent,
	WorkspaceLeaf,
	setIcon,
	setTooltip,
} from 'obsidian';
import DownlinkPlugin from '../main';
import { PodcastChapter, PodcastEpisode } from '../types';
import { formatTimecode } from '../utils/duration';
import {
	PlaybackKind,
	PlaybackTracks,
	defaultTrackFor,
	resolveTrackKind,
	selectPlaybackTracks,
} from '../utils/enclosure-selection';
import { ImageLightbox, LightboxImage } from './image-lightbox';
import {
	isLinkClickButton,
	onExternalLinkContextMenu,
	onInternalLinkContextMenu,
	onLinkClick,
	showExternalLinkMenu,
	showInternalLinkMenu,
} from './link-clicks';
import { EditMismatch, MediaPlayer, PlayheadPhase } from './media-player';
import { renderYouTubeEmbed, youtubeEmbedUrl } from './youtube-embed';
import { TranscriptCue } from '../feeds/transcripts';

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
	 * Drawn as a full-width strip across the top of the artwork block, above the primary image, and
	 * first in the fullscreen viewer. A YouTube channel banner is the case: a wide header image that
	 * frames the avatar the way youtube.com's own header does. It never competes to *be* the primary
	 * and never becomes a thumbnail — 64px of a 6:1 strip beside a round avatar is the mistake this
	 * flag exists to prevent. Its viewer pane is the whole uncropped upload, which is why it stays a
	 * pane of its own rather than riding in the avatar's (LightboxImage.bannerUrl is the feed-search
	 * arrangement, where an arrow press has to stay one step per result).
	 */
	banner?: boolean;
}

/** A candidate that survived renderArtwork's "does it actually have a URL" pass. */
type ResolvedArtwork = ArtworkCandidate & { url: string };

/**
 * What the panel is showing — "Podcast network", "Episode" — as a glyph and a word above the title.
 *
 * Every mode takes one, because the panel is a single surface that renders seven different kinds of
 * note and the title alone doesn't say which: a brand name reads identically whether it's a network, a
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
 * A call-to-action link rendered below the detail rows, styled as a button. Its only current use is
 * a podcast's `<podcast:funding>` targets — on the show's card and, since the tag is the show's
 * offer to the listener wherever they meet it, on every episode's too — but nothing here is
 * funding-specific: like `rows`, what appears is the caller's call.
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
	 *  playlist uses both levels — its cover, over the avatar of the channel that owns it. A level
	 *  flagged `banner` is the exception: drawn as a strip above the primary image rather than
	 *  competing to be it (a channel's banner over its avatar). */
	artwork?: ArtworkCandidate[];
	/** Rendered directly under the title, above the description (YouTube's @handle). */
	subtitle?: string;
	/** Makes the subtitle a link to this URL (the channel's own page). Ignored without a subtitle. */
	subtitleUrl?: string;
	/** Prose held in the note's *frontmatter* — a YouTube channel's `description`, which the API
	 *  publishes as plain text. Anything that arrives as HTML lives in the note body and goes through
	 *  `notes` instead (a podcast show's, a playlist's), so it renders rather than printing its tags. */
	description?: string;
	rows?: PreviewMetaRow[];
	actions?: PreviewActionLink[];
	/** The notes this one stands for, as a grid of miniature cards (a network's shows). Rendered
	 *  full-pane-width below the details band rather than inside it — see renderCards. */
	cards?: PreviewMiniCard[];
	notes?: PreviewNotes;
}

/**
 * A body section of the note, read off disk and rendered as markdown — an episode's show notes, a
 * video's or a playlist's description.
 *
 * A promise because a note's body has to come off disk, unlike its frontmatter, and `label` is what
 * the section is called both in the tab above it and in the fullscreen viewer's titlebar.
 */
export interface PreviewNotes {
	markdown: Promise<string | undefined>;
	sourcePath: string;
	label: string;
}

/** One tabbed section of the panel's scrolling band, before its pane element exists. */
interface PreviewSection {
	label: string;
	render: (paneEl: HTMLElement) => Promise<void> | void;
	/**
	 * Called when this section's tab is selected, including the initial selection.
	 *
	 * Optional because most panes are static once drawn. The transcript isn't: it has to re-aim at the
	 * playhead the moment it becomes visible, since nothing it measures means anything while its pane
	 * is `display: none`.
	 */
	onShow?: () => void;
}

/** The same, once it has one. */
type PreviewPane = PreviewSection & { paneEl: HTMLElement };

/**
 * One end of a switch in the panel's corner controls: the icon labelling it, and what that end means.
 *
 * Icons rather than words, because in a pane this narrow a pair of glyphs says it better than a pair
 * of labels, and because the switch between them is already carrying the state.
 */
interface SwitchEnd {
	/** Lucide icon id. */
	icon: string;
	tooltip: string;
}

/** A labelled two-state switch: an icon at each end, core's own toggle in the middle. */
interface SwitchSpec {
	/** Names the control for a screen reader — the flanking icons can't be read as one. */
	label: string;
	/** Tooltip on the switch itself, describing what it switches. */
	tooltip: string;
	/** Left end, drawn when the switch is off. */
	off: SwitchEnd;
	/** Right end, drawn when the switch is on. */
	on: SwitchEnd;
	value: boolean;
	onChange: (on: boolean) => void;
}

/**
 * A switch already drawn, so something other than the user can move it.
 *
 * `set` is renderSwitch's own selector, which is the only correct way to move one: it guards the
 * no-op, moves the toggle, re-marks the flanking icons and runs onChange. A caller that reached past
 * it — assigning the field the switch reports into, say — would leave the control saying one thing
 * and the panel doing another.
 */
interface SwitchHandle {
	set: (value: boolean) => void;
}

const AUDIO_END: SwitchEnd = { icon: 'ear', tooltip: 'Listen to the audio' };
const VIDEO_END: SwitchEnd = { icon: 'eye', tooltip: 'Watch the video' };

// `lock-open`, not `open-lock` — verified against the icon registry in the installed obsidian.asar,
// where `open-lock` doesn't exist. setIcon fails silently on an unknown id, drawing nothing at all,
// so a wrong name here is an invisible control rather than an error.
const UNLOCKED_END: SwitchEnd = { icon: 'lock-open', tooltip: 'Follow whichever note is active' };
const LOCKED_END: SwitchEnd = { icon: 'lock', tooltip: 'Stay on this note' };

/**
 * How wide a chapter list's timecode column has to be, in characters.
 *
 * The longest timecode is the last chapter's — they ascend — but it is taken off the whole list
 * rather than off that one, since a hand-edited table is free to be in any order. `ch` is the width
 * of a digit, so a colon comes in under budget and the column is a shade wider than it needs to be:
 * the harmless direction, since the alternative is a timecode that doesn't fit its own column.
 */
function timecodeWidth(chapters: PodcastChapter[]): number {
	return chapters.reduce((widest, chapter) => Math.max(widest, formatTimecode(chapter.startSeconds).length), 0);
}

/** The same, for a transcript — whose paragraphs may carry no start at all, and contribute nothing to
 *  the column when they don't. */
function cueTimecodeWidth(cues: TranscriptCue[]): number {
	return cues.reduce(
		(widest, cue) =>
			cue.startSeconds === undefined ? widest : Math.max(widest, formatTimecode(cue.startSeconds).length),
		0,
	);
}

/**
 * What an internal link inside a rendered body points at.
 *
 * `data-href` is the linktext as written, which is what `openLinkText` and the context menu both
 * resolve; `href` is MarkdownRenderer's resolved form and the fallback for the anchors that carry
 * only that one. Shared by the body's click and contextmenu handlers so the two can't disagree about
 * which note a given link is.
 */
function internalLinkTarget(anchor: Element): string | null {
	return anchor.getAttribute('data-href') ?? anchor.getAttribute('href');
}

export class PreviewView extends ItemView {
	private mediaPlayer?: MediaPlayer;
	private artEl!: HTMLElement;
	private mediaHostEl!: HTMLElement;
	/** Holds the audio/video switch, beside the lock in the corner. Its own element because the switch
	 *  belongs to the loaded episode and the lock beside it outlives every render. */
	private trackSwitchHostEl!: HTMLElement;
	private thumbsHostEl!: HTMLElement;
	private metaEl!: HTMLElement;
	private cardsEl!: HTMLElement;
	private notesEl!: HTMLElement;
	/** The one element in the panel that scrolls. Built once in onOpen, so it outlives every
	 *  resetView() the way notesEl does — see scrollToActiveParagraph for why it has to be reachable. */
	private scrollEl!: HTMLElement;
	/** Bumped by every resetView(). Async work started by one load compares against this before
	 *  touching the DOM, so a slow read can't render into the panel after the user has moved on. */
	private renderGeneration = 0;
	/** Owns the lifecycle of the current show-notes markdown render. Rendered markdown can register
	 *  child components (embeds, callouts), so each render gets its own component to unload rather
	 *  than piling children onto the view for as long as the sidebar stays open. */
	private showNotesComponent?: Component;
	/**
	 * Which track the user last chose, carried to the next episode that publishes it.
	 *
	 * Someone who switches a show to video means it about the show, not about the one episode — and
	 * a toggle that snapped back to audio on every navigation would have to be re-flipped down the
	 * whole feed. Held on the view rather than in settings deliberately: it's a viewing mode for the
	 * session, not a preference worth writing to data.json and syncing across the user's devices
	 * (`preferStandardVideoOverHls` is the setting that shapes what's on offer here).
	 */
	private preferredTrack?: PlaybackKind;
	/** The current episode's artwork levels, held so a track switch can redraw them at the size that
	 *  track calls for (see renderEpisodeArtwork). Only the episode player needs this — the info cards
	 *  have nothing that changes under them. */
	private episodeArtwork?: { candidates: ArtworkCandidate[]; alt: string };
	/**
	 * The episode's chapters, read back out of its note (see src/feeds/chapters.ts for why the note
	 * rather than the source), ascending by start time.
	 *
	 * Held on the view because they're consulted on every tick of the playhead: which row is
	 * highlighted, and which artwork the stage is showing, are both a function of where playback is.
	 */
	private chapters: PodcastChapter[] = [];
	/** The rendered rows, index-aligned with `chapters`, so the highlight moves without a re-render. */
	private chapterEls: HTMLElement[] = [];
	/** Which chapter the playhead is in, or -1 before the first one starts. */
	private activeChapterIndex = -1;
	/** The playing chapter's art, promoted onto the stage above the episode's own image. Tracked
	 *  separately from the artwork levels so a chapter change can be compared before redrawing them —
	 *  the playhead reports several times a second and most ticks change nothing. */
	private chapterImageUrl?: string;
	/**
	 * Set while a scrub has moved the chapter highlight without redrawing the artwork, so the release
	 * knows there's a redraw owing.
	 *
	 * Without it the artwork never lands: syncChapterPosition returns early when the index hasn't
	 * moved, and by the time the drag ends the index has already caught up — so the `seeked` that
	 * follows would bail before reaching the artwork, leaving the stage on whichever chapter was
	 * playing before the drag.
	 */
	private chapterArtworkStale = false;
	/**
	 * The episode's transcript, read back out of its note's `# Transcript` section — the note rather
	 * than the publisher's file, for the reason the chapters are.
	 *
	 * Held on the view for the same reason too: which paragraph is lit is a function of the playhead,
	 * so it's consulted on every tick.
	 */
	private transcript: TranscriptCue[] = [];
	/** The rendered paragraphs, index-aligned with `transcript`. */
	private transcriptEls: HTMLElement[] = [];
	/** Which paragraph the playhead is in, or -1 before the first one starts. */
	private activeTranscriptIndex = -1;
	/**
	 * Whether the transcript still scrolls itself to keep up with playback.
	 *
	 * Cleared by a scroll the *user* made, because someone reading ahead — or back — is doing something
	 * the playhead shouldn't undo a moment later. Restored by the pill, by an explicit seek, and by
	 * switching to the tab, all of which are unambiguous "take me back to the audio".
	 */
	private followTranscript = true;
	/**
	 * The scrollTop this view last asked for, so a `scroll` event can be told from the user's.
	 *
	 * Compared against rather than tracked with a flag: a scrollTop write that lands on the value
	 * already there fires no event at all, so a flag would never be cleared and would silently swallow
	 * the user's next scroll.
	 */
	private autoScrollTop?: number;
	/** The "Jump to playhead" pill, shown only while following is off. */
	private followPillEl?: HTMLElement;
	/** The transcript's own pane, so a scroll of some other section isn't read as a decision about it. */
	private transcriptPaneEl?: HTMLElement;
	/**
	 * The scroll region the sections band currently lives in: the panel's own (`scrollEl`) in the
	 * sidebar, the player's aside while the player is fullscreen (see syncFullscreenLayout). Every
	 * measurement the transcript makes to keep up with the playhead is against this element, which is
	 * what lets the same rows follow in both places without being rendered twice.
	 */
	private sectionsScrollEl!: HTMLElement;
	/** The `.downlink-preview-sections` band itself, so fullscreen can move it rather than rebuild it. */
	private sectionsEl?: HTMLElement;
	/** Whether the episode player is fullscreen and the view has moved its band into the aside. The
	 *  view's own flag rather than the player's, because the player's teardown never reports the exit. */
	private fullscreenActive = false;
	/**
	 * What the fullscreen header is drawn from — the same title, kind and rows the details band shows,
	 * kept so they can be redrawn at the top of the player's aside when it goes fullscreen. The
	 * artwork is `episodeArtwork`, already held for the track switch.
	 */
	private episodeHeader?: { title: string; kind?: PreviewKind; rows: PreviewMetaRow[] };
	/** The thumbnails the details band is showing right now, in its order — the levels broader than
	 *  whatever the stage holds. Kept so the fullscreen header can show the same set without re-deriving
	 *  it, and redrawn there whenever the band is (see renderEpisodeArtwork). */
	private episodeThumbnails: ResolvedArtwork[] = [];
	/** The header drawn at the top of the fullscreen aside, and the thumbnail column inside it. */
	private fullscreenHeaderEl?: HTMLElement;
	private fullscreenThumbsEl?: HTMLElement;
	/** The part of the fullscreen aside that scrolls — the band's region there, under the fixed header.
	 *  Built once per player, inside the player's slot, and gone with it. */
	private asideScrollEl?: HTMLElement;
	/**
	 * Pins the panel to the note it's showing, so navigating the editor doesn't change it.
	 *
	 * The case it exists for: taking notes *on* an episode. The moment you open your own note to write
	 * in it, the panel would otherwise follow you there and tear down the player mid-sentence — losing
	 * both your place in the audio and the metadata you were reading off.
	 *
	 * Which is why **playback sets it** (see setLocked): by the time the listener opens that note it's
	 * too late to reach for the switch, and pressing play is the one moment that says they're in the
	 * case this exists for. Nothing sets it back — pausing to write is exactly when it has to hold.
	 *
	 * Deliberately **not** persisted and unlocked by default. It's a mode you're in for as long as
	 * you're working on one thing, and a panel that came back locked to an episode from last week —
	 * silently ignoring every note you opened — would read as broken rather than as remembered.
	 */
	private locked = false;
	/** The lock switch itself, so playback can turn it on. Built once in onOpen and outliving every
	 *  resetView(), exactly as `locked` does. */
	private lockSwitch?: SwitchHandle;
	/**
	 * The `downlinkId` of the note the panel is currently showing, or undefined when it's showing an
	 * empty state or something with no note behind it (the test episode).
	 *
	 * What it's for: a sync that resolves to the note already on screen must do nothing at all. Every
	 * loader here opens with resetView(), which destroys the MediaPlayer — so re-running one to arrive
	 * at the panel already drawn would restart an episode mid-play. That happened on every unlock (the
	 * catch-up sync) and on every tab switch back to the note being played.
	 *
	 * Keyed on the manifest id rather than the path, because the path isn't the identity: renaming the
	 * playing episode's note shouldn't restart it.
	 */
	private showingId?: string;
	/** Tears down whatever the current load attached outside the panel's own DOM — the YouTube embed's
	 *  focus listener is the only one today. Cleared by resetView(), so nothing accumulates across
	 *  loads the way a registerDomEvent() (which lives until the view unloads) would. */
	private disposeMedia?: () => void;
	/**
	 * How the current load seeks, and whether it can report where it is.
	 *
	 * An episode's MediaPlayer does both. A YouTube embed can do the first — the iframe is reloaded at a
	 * `start=` second, YouTube's own documented embed parameter — and never the second, since the panel
	 * refuses to drive the iframe API (see loadYouTubeVideo). The chapter and transcript rows go through
	 * these rather than the player directly, so a paragraph in a video note seeks the way a paragraph
	 * in an episode note does, and the transcript pane can say up front that it won't follow.
	 */
	private seek?: (seconds: number) => void;
	private playheadKnown = false;
	/**
	 * The alternate track the player has found to be a different edit from the enclosure, if any. The
	 * transcript and the chapter list are timed to the enclosure, so while that track plays their
	 * highlight is withdrawn rather than left pointing at the wrong second — see syncTimingState.
	 */
	private editMismatch?: EditMismatch;
	/** The line under the player saying so. Built once in onOpen like the topbar; hidden until needed. */
	private noticeEl?: HTMLElement;
	/** The one-line note at the top of each timed pane, shown only while following is withdrawn. */
	private chaptersNoteEl?: HTMLElement;
	private transcriptNoteEl?: HTMLElement;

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

		// The lock and the player share one sticky band, and it comes first in the flow deliberately:
		// sticky can only hold an element within its own place in the flow, so a sibling created before
		// it would push both below the fold at scroll-top. Pinning them together is also what keeps the
		// lock in the corner rather than scrolling away with the artwork — it's a control over the
		// panel, and a panel control that has to be scrolled back to is one the user assumes is gone.
		const topEl = container.createDiv({ cls: 'downlink-preview-top' });

		// Above everything, in every mode: the panel's own controls, kept out of the reading order of
		// what it's showing. The audio/video switch sits at the left, lined up with the edge of the stage
		// below it; the lock holds the right-hand corner. The lock is drawn once here and outlives every
		// render, where the switch belongs to the episode currently loaded — hence a host of its own for
		// resetView() to empty.
		const topBarEl = topEl.createDiv({ cls: 'downlink-preview-topbar' });
		this.trackSwitchHostEl = topBarEl.createDiv({ cls: 'downlink-preview-topbar-controls' });
		this.renderLockSwitch(topBarEl);

		this.mediaHostEl = topEl.createDiv({ cls: 'downlink-preview-media' });
		// Under the transport, in the fixed part of the panel: what it says is about the episode's
		// media, and it has to stay in view while the listener works out why the transcript went quiet.
		this.noticeEl = topEl.createDiv({ cls: 'downlink-preview-notice' });
		this.noticeEl.hidden = true;

		// Holds the primary artwork — the most specific image available (see renderArtwork). Scrolls
		// under the pinned player above it.
		this.artEl = container.createDiv({ cls: 'downlink-preview-art' });

		// The broader artwork levels and the detail rows share one horizontal band: thumbnails in a
		// narrow left column, facts filling the width to their right. Stacked vertically (as they
		// were) the thumbnails left the whole right half of the pane empty.
		const detailsEl = container.createDiv({ cls: 'downlink-preview-details' });
		this.thumbsHostEl = detailsEl.createDiv({ cls: 'downlink-preview-details-thumbs' });
		this.metaEl = detailsEl.createDiv({ cls: 'downlink-preview-meta' });

		// Everything above this point is fixed; everything below it scrolls. That split is what keeps the
		// player, the artwork and the facts on screen while a long set of show notes is read — the panel
		// used to scroll as one, so reading to the bottom of an episode's notes took the title and the
		// metadata off screen, and left them passing behind the player on the way.
		const scrollEl = container.createDiv({ cls: 'downlink-preview-scroll' });
		this.scrollEl = scrollEl;
		this.sectionsScrollEl = scrollEl;

		// This region lives as long as the view, so its listener does too; the fullscreen aside gets
		// the same listener per player in loadEpisode.
		this.register(this.watchScrollRegion(scrollEl));

		// Mini cards get the full pane width for the same reason the notes below them do: each one is
		// already a compressed card, and narrowing the grid by a thumbnail column it doesn't use would
		// cost it the second column a widened pane earns.
		this.cardsEl = scrollEl.createDiv({ cls: 'downlink-preview-cards-host' });

		// Show notes stay out of the details band and run the full pane width — prose in a column
		// narrowed by a 64px thumbnail beside it would trade the whitespace above for worse line lengths.
		this.notesEl = scrollEl.createDiv({ cls: 'downlink-preview-notes' });

		this.renderEmptyState();

		// Registered once: the closures read this.mediaPlayer and this.disposeMedia by reference at
		// unload time, so they correctly tear down whichever load is current even after multiple
		// loadEpisode() calls, without stacking a callback per load. resetView() handles load-to-load;
		// this is the panel being closed on whatever it was last showing.
		this.register(() => this.mediaPlayer?.destroy());
		this.register(() => this.disposeMedia?.());
	}

	async onClose(): Promise<void> {
		// Teardown is handled by the register() callback from onOpen().
	}

	/**
	 * Watches a scroll region for a scroll the *user* made, which stops the transcript following the
	 * playhead. Returns the remover.
	 *
	 * Told apart from this view's own scrolling by comparing against the position it last asked for,
	 * rather than by a flag: a scrollTop write that lands on the value already there fires no event, so
	 * a flag would never clear and would swallow the next real scroll. Listening for the scroll itself
	 * rather than for wheel/touch is what catches the keyboard and the scrollbar too.
	 *
	 * The catch is that Chromium reports its own clamping the same way: content that gets shorter — a
	 * pane switched out, the pill hidden, the region emptied for a new note — pulls scrollTop back to
	 * the new maximum and fires `scroll` for it a frame later, indistinguishable from a wheel tick. So
	 * every layout change this view makes claims the position it lands on (see claimScrollPosition),
	 * and a scroll while the transcript isn't the visible pane says nothing about the transcript at all.
	 *
	 * **Nor does a scroll of a region the transcript isn't in.** There are two regions once the player
	 * goes fullscreen (see sectionsScrollEl), and moving the band out of the sidebar's empties it —
	 * which is exactly the clamp above, reported by a region that no longer holds anything to follow.
	 * Without this bail every fullscreen entry switched following off.
	 */
	private watchScrollRegion(el: HTMLElement): () => void {
		const onScroll = (): void => {
			if (!this.transcriptPaneEl || this.transcriptPaneEl.hidden) return;
			if (!el.contains(this.transcriptPaneEl)) return;
			if (this.autoScrollTop !== undefined && Math.abs(el.scrollTop - this.autoScrollTop) < 2) return;
			this.setFollowingTranscript(false);
		};
		el.addEventListener('scroll', onScroll);
		return () => el.removeEventListener('scroll', onScroll);
	}

	/**
	 * Loads an episode into the player.
	 *
	 * All three artwork levels are shown when present, broadest to most specific: channelImageUrl
	 * (the show's itunes:image), the episode's own image, and the current chapter's image. Whatever
	 * is missing is simply skipped, so an episode with no art of its own still shows the show cover.
	 * The chapter level is the one that moves during playback — see syncChapterPosition.
	 *
	 * `rows` are the detail lines shown under the title. As with the channel card, which facts appear
	 * and in what order is the caller's call (see active-note-sync's episodeRows) — this view only
	 * renders what it's handed, so adding a field there needs no change here. `actions` sit under
	 * them, drawn by the same renderer and in the same place as a show card's.
	 *
	 * `notes` and `chapters` are promises because both come out of the note's *body*, which has to be
	 * read off disk unlike its frontmatter. Everything else renders synchronously and the band below
	 * the details fills in whenever the read lands — the player must never wait on file I/O to become
	 * playable.
	 */
	loadEpisode(
		episode: PodcastEpisode,
		options?: {
			channelImageUrl?: string;
			/** The enclosure as a file in the vault, when it has been downloaded — see selectPlaybackTracks. */
			localEnclosureUrl?: string;
			kind?: PreviewKind;
			rows?: PreviewMetaRow[];
			actions?: PreviewActionLink[];
			notes?: PreviewNotes;
			chapters?: Promise<PodcastChapter[]>;
			transcript?: Promise<TranscriptCue[]>;
		},
	): void {
		const tracks = selectPlaybackTracks(episode, {
			preferStandardVideoOverHls: this.plugin.settings.preferStandardVideoOverHls,
			localEnclosureUrl: options?.localEnclosureUrl,
		});

		// The remembered choice leads; without one, a downloaded track, else video (defaultTrackFor).
		// resolveTrackKind then falls back to whatever this episode actually publishes — so a preference
		// survives an episode that can't honor it (an audio-only one mid-feed) rather than being spent on it.
		const track = resolveTrackKind(tracks, this.preferredTrack ?? defaultTrackFor(tracks));

		if (!track) {
			this.renderEmptyState('No playable source found for this episode.');
			return;
		}

		this.resetView();

		// Lazily, through the field: the player is rebuilt on a track switch or an HLS fallback, and a
		// closure over the instance made here would seek the one that was torn down.
		this.seek = (seconds) => this.mediaPlayer?.seekTo(seconds);
		this.playheadKnown = true;

		this.mediaPlayer = new MediaPlayer(this.mediaHostEl, {
			onFallback: (reason) => new Notice(`Downlink: ${reason}`),
			// The player's teardown reports a clear; resetView has already dropped the state by then, so
			// a clear that matches is nothing to redraw for (and the draw would land mid-reset).
			onEditMismatch: (mismatch) => {
				if (mismatch === undefined && this.editMismatch === undefined) return;
				this.editMismatch = mismatch;
				this.syncTimingState();
			},
			// Drives the chapter list's highlight and the chapter art on the stage. A no-op for an
			// episode with no chapters, which is most of them.
			onTimeUpdate: (seconds, phase) => this.syncPlayhead(seconds, phase),
			// Playing is the state the lock exists to protect: the listener's next move is usually to
			// open a note of their own to write in, and by then the panel has already followed them and
			// torn the player down. Setting it here puts the lock on before the navigation that would
			// break it, rather than asking the listener to predict that they'll want it.
			onPlay: () => this.setLocked(true),
			// Fullscreen takes the player's root alone into the top layer, so the header and the band
			// below it have to be brought along by hand — see syncFullscreenLayout.
			onFullscreenChange: (active) => this.syncFullscreenLayout(active),
			// The pane inside the aside was display: none while it was closed, so nothing could have
			// scrolled it — the same reason the Transcript tab has an onShow.
			onAsideToggle: (open) => {
				if (!open) return;
				this.scrollToActiveParagraph();
				this.claimScrollPosition();
			},
			// Read through rather than copied in: a change in settings has to reach the player that's
			// already open, since the interval is drawn inside the button it moves.
			skipIntervals: () => ({
				back: this.plugin.settings.skipBackSeconds,
				forward: this.plugin.settings.skipForwardSeconds,
			}),
			// Choosing an interval on the button changes the setting itself, rather than this episode
			// only: it's the same number the settings tab holds, and a jump distance that reverted on the
			// next episode would be a preference that didn't take. Every open panel is refreshed, this
			// one included, which is what redraws the number inside the arrow.
			setSkipInterval: (direction, seconds) => {
				if (direction === 'back') this.plugin.settings.skipBackSeconds = seconds;
				else this.plugin.settings.skipForwardSeconds = seconds;
				void this.plugin.saveSettings().then(() => this.plugin.refreshPreviewSkipIntervals());
			},
		});
		// The note's own durations ride along — the enclosure's, and the HLS video's where it was
		// measured: the player fetches nothing until a gesture, and these are what let the transport read
		// the episode's length in the meantime and the edit notice speak before anything plays. The
		// poster is the most specific artwork the episode has, which is what a video track shows until
		// it's played.
		this.mediaPlayer.load(tracks, track, {
			durationSeconds: episode.durationSeconds,
			videoDurationSeconds: episode.videoDurationSeconds,
			posterUrl: episode.imageUrl ?? options?.channelImageUrl,
		});
		// A plain listener rather than registerDomEvent: the aside is the player's DOM and goes with it
		// on destroy(), where a view-lifetime registration would keep one per episode ever opened.
		// The aside is the sidebar's shape again: a fixed header, and a scroll region under it that is
		// the band's. The region is the slot's child so it dies with the player, which is why its
		// listener is a plain addEventListener (see watchScrollRegion).
		this.asideScrollEl = this.mediaPlayer.asideHostEl.createDiv({ cls: 'downlink-preview-player-aside-scroll' });
		this.watchScrollRegion(this.asideScrollEl);

		// The chapter level isn't in here: it's appended by renderEpisodeArtwork from whatever chapter
		// is playing, which changes under the episode rather than with it.
		this.episodeArtwork = {
			candidates: [
				{ url: options?.channelImageUrl, label: 'Cover' },
				{ url: episode.imageUrl, label: 'Episode' },
			],
			alt: episode.title,
		};
		this.renderEpisodeArtwork(track);

		this.renderControls({ tracks, active: track });

		this.episodeHeader = { title: episode.title, kind: options?.kind, rows: options?.rows ?? [] };
		this.renderTitle(this.metaEl, episode.title, options?.kind);
		for (const row of options?.rows ?? []) this.renderMetaRow(this.metaEl, row);

		this.renderActions(options?.actions);

		this.renderSectionsWhenReady(options?.notes, options?.chapters, options?.transcript);
	}

	/**
	 * The audio/video switch, drawn beside the lock in the panel's top-right corner.
	 *
	 * It sits with the lock rather than under the player because the two are the same kind of thing —
	 * controls over what the panel is doing, as opposed to the transport, which acts on the episode in
	 * front of you. Keeping them together also means the space under the player is the episode's, all
	 * the way down.
	 *
	 * Drawn only for an episode that publishes both tracks: a control with one reachable state says
	 * nothing the player above it isn't already showing.
	 */
	private renderControls(playback: { tracks: PlaybackTracks; active: PlaybackKind }): void {
		if (playback.tracks.audio && playback.tracks.video) this.renderTrackSwitch(playback.active);
	}

	/**
	 * The audio/video switch, for an episode that publishes both.
	 *
	 * This is what an HLS alternate enclosure beside a standard one is *for* — the same episode in two
	 * shapes, so the listener picks the one their situation calls for and can change their mind halfway
	 * through. The player keeps the playhead and the play state across the switch (see MediaPlayer),
	 * which is where the continuity a listener actually notices lives.
	 */
	private renderTrackSwitch(active: PlaybackKind): void {
		this.renderSwitch(this.trackSwitchHostEl, {
			label: 'Play as audio or video',
			tooltip: 'Switch between audio and video',
			off: AUDIO_END,
			on: VIDEO_END,
			value: active === 'video',
			onChange: (on) => {
				const kind: PlaybackKind = on ? 'video' : 'audio';
				this.preferredTrack = kind;
				this.mediaPlayer?.setTrack(kind);
				// The video is now showing the picture (or has stopped) — see renderEpisodeArtwork.
				this.renderEpisodeArtwork(kind);
				// The mismatch, if any, is unchanged; which track is playing against it is not.
				this.syncTimingState();
			},
		});
	}

	/**
	 * The lock, which stops the panel following the active note.
	 *
	 * The same two-ended switch as the audio/video control beside it, through the same builder — these
	 * are the two controls over what the panel is doing, and a pair that reads as a pair is worth more
	 * than either being individually optimal for its corner.
	 *
	 * Built once, in onOpen, and never re-rendered: the lock is a mode the panel is in rather than part
	 * of what it's showing, so it has to survive the resetView() that clears everything else.
	 *
	 * Unlocking resumes immediately rather than waiting for the next navigation: the user is looking at
	 * a panel that has been ignoring where they are, and leaving it stale until they happen to open
	 * something would make unlocking look like it did nothing. When the active note *is* the one on
	 * screen — the common case, since playback locked the panel to the note the listener was reading —
	 * that catch-up is a no-op rather than a re-render, or unlocking would restart the episode. See
	 * `showingId`.
	 */
	private renderLockSwitch(parentEl: HTMLElement): void {
		this.lockSwitch = this.renderSwitch(parentEl, {
			label: 'Lock the preview to this note',
			tooltip: 'Keep this note in the preview while you navigate',
			off: UNLOCKED_END,
			on: LOCKED_END,
			value: this.locked,
			onChange: (on) => {
				this.locked = on;
				if (!on) this.plugin.syncPreviewToActiveNote();
			},
		});
	}

	/** Re-reads the skip intervals into the open player, so a settings change lands on the episode
	 *  that's already playing rather than on the next one. Called by the settings tab through the
	 *  plugin, which is what keeps the import between them one-way. */
	updateSkipIntervals(): void {
		this.mediaPlayer?.updateSkipIntervals();
	}

	/**
	 * Draws one labelled switch into `parentEl`: icon, toggle, icon.
	 *
	 * Obsidian's own ToggleComponent rather than a hand-rolled switch, so it inherits the vault's theme
	 * — including whatever a user's snippet does to toggles everywhere else in the app. A plugin drawing
	 * its own would be the one control in the panel that doesn't match.
	 *
	 * The flanking icons are the label, and they're clickable too: an icon naming one end of a switch
	 * that does nothing when pressed is a dead target sitting right beside a live one.
	 */
	private renderSwitch(parentEl: HTMLElement, spec: SwitchSpec): SwitchHandle {
		const rowEl = parentEl.createDiv({
			cls: 'downlink-preview-switch',
			// Grouped and labelled because the switch alone doesn't say what it switches — the two icons
			// flanking it are the label, and a screen reader has no way to read them as one.
			attr: { role: 'group', 'aria-label': spec.label },
		});

		const ends = new Map<boolean, HTMLElement>();
		const drawEnd = (end: SwitchEnd, value: boolean): void => {
			const iconEl = rowEl.createSpan({ cls: 'downlink-preview-switch-end' });
			setIcon(iconEl, end.icon);
			setTooltip(iconEl, end.tooltip);
			iconEl.addEventListener('click', () => select(value));
			ends.set(value, iconEl);
		};

		const markEnds = (value: boolean): void => {
			for (const [endValue, iconEl] of ends) iconEl.toggleClass('is-active', endValue === value);
		};

		drawEnd(spec.off, false);
		const toggle = new ToggleComponent(rowEl);
		drawEnd(spec.on, true);

		// Tracked here rather than read back off the switch, so the guard below holds whether a click
		// arrived from the switch itself or from one of the icons flanking it.
		let current = spec.value;
		const select = (value: boolean): void => {
			// Also the re-entrancy guard: setValue() fires onChange in Obsidian's implementation, which
			// lands straight back here. `current` is already updated by then, so the second pass stops.
			if (value === current) return;
			current = value;

			toggle.setValue(value);
			markEnds(value);
			spec.onChange(value);
		};

		// Set before onChange is registered, so seeding the switch can't fire the callback.
		toggle.setValue(spec.value);
		toggle.setTooltip(spec.tooltip);
		markEnds(spec.value);

		toggle.onChange(select);

		return { set: select };
	}

	/**
	 * Moves the lock without the user touching it — playback does, through the switch rather than
	 * around it, so the toggle, its icons and the `locked` field can't disagree. It also picks up the
	 * unlock catch-up in renderLockSwitch's onChange for free.
	 *
	 * Only ever called with true today. Nothing auto-*un*locks: pausing to write a note is exactly the
	 * moment the lock has to hold.
	 */
	private setLocked(on: boolean): void {
		this.lockSwitch?.set(on);
	}

	/** Whether the panel is pinned to the note it's showing. Read by active-note-sync, which skips
	 *  syncing entirely while this is true — see the `locked` field for why it exists. */
	isLocked(): boolean {
		return this.locked;
	}

	/** Whether the panel is already showing this note — see `showingId`. Read by active-note-sync,
	 *  which skips the whole sync when it is, rather than re-rendering the panel into itself. */
	isShowing(downlinkId: string): boolean {
		return this.showingId !== undefined && this.showingId === downlinkId;
	}

	/** Records which note the panel is now showing. Called by active-note-sync once it has dispatched
	 *  to a loader — each of which has already run resetView(), which clears this. */
	setShowingNote(downlinkId: string): void {
		this.showingId = downlinkId;
	}

	/**
	 * Draws the episode's artwork for the track that's playing, and redraws it when the track changes.
	 *
	 * Both tracks fill the same stage, which is what keeps the panel from resizing itself around what a
	 * given episode publishes: **the picture on video, the most specific artwork level on audio**. On
	 * audio that image is the only thing on screen identifying what's playing, which is the job artwork
	 * does in every podcast app; on video a large still of the same episode would be showing the reader
	 * what they're already watching.
	 *
	 * The broader levels are thumbnails beside the details either way, so every level stays reachable
	 * and still opens the lightbox at full size.
	 */
	private renderEpisodeArtwork(track: PlaybackKind): void {
		if (!this.episodeArtwork) return;

		// The player owns the stage, so the poster host is emptied through it rather than by clearing
		// the stage — the media element is in there too, and it is not this method's to remove.
		const posterHostEl = this.mediaPlayer?.posterHostEl;
		posterHostEl?.empty();
		this.artEl.empty();
		this.thumbsHostEl.empty();

		const { candidates, alt } = this.episodeArtwork;
		// Appended rather than stored with the rest: it's the most specific level, and the only one
		// that changes while a single episode plays.
		this.renderArtwork([...candidates, { url: this.chapterImageUrl, label: 'Chapter' }], alt, {
			thumbnailsOnly: track === 'video' || !posterHostEl,
			primary: posterHostEl ? { hostEl: posterHostEl, cls: 'downlink-preview-stage-art' } : undefined,
		});
		// The fullscreen header shows the band's thumbnails, so it changes when they do — a chapter
		// image arriving mid-episode is the usual case.
		this.renderFullscreenThumbnails();
	}

	/**
	 * Everything that tracks the playhead, from the one callback the player reports it through.
	 *
	 * Two surfaces do — the chapter list and the transcript — and they have to move together: a chapter
	 * click that lit a chapter row but left the transcript where it was would read as broken the moment
	 * both tabs exist. Each half keeps its own "has this actually changed" guard, which is what makes
	 * it safe to hang DOM work off something firing several times a second.
	 */
	private syncPlayhead(seconds: number, phase: PlayheadPhase = 'playing'): void {
		this.syncChapterPosition(seconds, phase);
		this.syncTranscriptPosition(seconds);
	}

	/**
	 * Whether the playing track is one the transcript's and chapters' seconds don't describe.
	 *
	 * A mismatch is a fact about the episode (the video is a different cut from the audio); this is
	 * the fact about *now* — the listener may have switched to the enclosure, where every timecode is
	 * right again.
	 */
	private timingSuspended(): boolean {
		return this.editMismatch !== undefined && this.mediaPlayer?.currentTrack === this.editMismatch.kind;
	}

	/**
	 * Brings every timed surface into line with the mismatch and the track playing against it.
	 *
	 * Called when the player reports a mismatch, when the track switches, and when a timed pane lands
	 * (it waits on a disk read, by which time the player may already know). Suspended, the chapter and
	 * transcript rows lose their highlight and the stage its chapter art — a highlight that looks
	 * synced and isn't is the thing being fixed — and the follow pill goes with them, since there's no
	 * playhead to jump to in the transcript's own seconds. Rows still seek on a click: that is the
	 * reader's own act, and under a constant offset (a pre-roll) it lands near the moment. Resumed, the
	 * surfaces are re-seeded from the player's position the way a freshly rendered pane is.
	 */
	private syncTimingState(): void {
		this.renderEditNotice();

		const suspended = this.timingSuspended();
		const odd = this.editMismatch?.kind ?? 'video';
		for (const noteEl of [this.chaptersNoteEl, this.transcriptNoteEl]) {
			if (!noteEl) continue;
			noteEl.hidden = !suspended;
			// Worded here rather than when the pane was built, which may have been before the player knew.
			noteEl.setText(`Tracking disabled while the ${odd} plays.`);
		}
		if (this.followPillEl) this.followPillEl.hidden = this.followTranscript || suspended;

		if (!suspended) {
			this.syncPlayhead(this.mediaPlayer?.position() ?? 0);
			return;
		}

		this.activeChapterIndex = -1;
		this.activeTranscriptIndex = -1;
		for (const rowEl of [...this.chapterEls, ...this.transcriptEls]) rowEl.removeClass('is-active', 'is-played');
		// With no active chapter the stage goes back to the episode's own art.
		this.chapterArtworkStale = false;
		this.syncChapterArtwork();
	}

	/** The line under the player: which track is the odd one out, by how much, and which one the timed
	 *  sections follow. Hidden when there's nothing to say. */
	private renderEditNotice(): void {
		const noticeEl = this.noticeEl;
		if (!noticeEl) return;

		noticeEl.empty();
		const mismatch = this.editMismatch;
		noticeEl.hidden = mismatch === undefined;
		if (!mismatch) return;

		const odd = mismatch.kind;
		const reference: PlaybackKind = odd === 'video' ? 'audio' : 'video';
		const comparison = mismatch.deltaSeconds > 0 ? 'longer' : 'shorter';
		const delta = formatTimecode(Math.abs(mismatch.deltaSeconds));

		setIcon(noticeEl.createSpan({ cls: 'downlink-preview-notice-icon' }), 'triangle-alert');
		// The second sentence is true of the odd track only; on the enclosure's, tracking is on.
		const disabled = this.timingSuspended() ? ' Chapter and transcript tracking disabled.' : '';
		noticeEl.createSpan({
			text: `${odd === 'video' ? 'Video' : 'Audio'} is ${delta} ${comparison} than the ${reference}.${disabled}`,
		});
	}

	/** The pane's own line for the same state, drawn hidden; syncTimingState words it and shows it. */
	private renderPaneNote(paneEl: HTMLElement): HTMLElement {
		const noteEl = paneEl.createDiv({ cls: 'downlink-preview-pane-note' });
		noteEl.hidden = true;
		return noteEl;
	}

	/**
	 * Moves the chapter highlight and the stage artwork to wherever the playhead now is.
	 *
	 * Called on every tick of the transport's own readout, which is several times a second — so it
	 * returns immediately unless the chapter has actually changed. That guard is what makes it safe to
	 * hang a DOM rewrite (the artwork) off a timeupdate at all.
	 *
	 * The active chapter is the last one that has started, which is how a chapter list works: chapters
	 * run to the next one's start, and the format's optional `endTime` is redundant with that.
	 *
	 * **The artwork is held back during a scrub**, because a drag crosses chapters several a second and
	 * each one would restart an image download for a chapter the listener is passing straight through.
	 * The highlight still moves — that's the point of following a drag — and `chapterArtworkStale` is
	 * what gets the picture redrawn on release, since by then the index has stopped changing and the
	 * early return below would otherwise never let it through.
	 */
	private syncChapterPosition(seconds: number, phase: PlayheadPhase = 'playing'): void {
		if (this.chapters.length === 0) return;
		// The seconds don't describe the playing track; syncTimingState has cleared the highlight.
		if (this.timingSuspended()) return;

		let index = -1;
		for (const [position, chapter] of this.chapters.entries()) {
			if (chapter.startSeconds > seconds) break;
			index = position;
		}

		const settling = phase === 'playing' && this.chapterArtworkStale;
		if (index === this.activeChapterIndex && !settling) return;
		this.activeChapterIndex = index;

		for (const [position, rowEl] of this.chapterEls.entries()) {
			rowEl.toggleClass('is-active', position === index);
			// Dimmed behind the playhead, the way a chapter list reads in a podcast app: what's left is
			// what the highlight alone can't say, since a highlight halfway down a list looks the same
			// whichever direction you're travelling.
			rowEl.toggleClass('is-played', position < index);
		}

		if (phase === 'scrubbing') {
			this.chapterArtworkStale = true;
			return;
		}

		this.chapterArtworkStale = false;
		this.syncChapterArtwork();
	}

	/**
	 * Promotes the playing chapter's art onto the stage, where the picture would be on a video track.
	 *
	 * Compared before redrawing, because consecutive chapters routinely share an image (or have none
	 * at all), and rebuilding the artwork stack for an image that didn't change would restart the
	 * download of the one thing on screen identifying what's playing.
	 *
	 * A chapter with no art of its own falls back to the episode's, rather than keeping the previous
	 * chapter's: the format has no notion of art persisting past the chapter that declared it, and
	 * carrying one forward would leave a listener looking at a picture the publisher meant for an
	 * earlier segment.
	 */
	private syncChapterArtwork(): void {
		const imageUrl = this.chapters[this.activeChapterIndex]?.imageUrl;
		if (imageUrl === this.chapterImageUrl) return;

		this.chapterImageUrl = imageUrl;
		const track = this.mediaPlayer?.currentTrack;
		if (track) this.renderEpisodeArtwork(track);
	}

	/**
	 * Moves the transcript highlight to wherever the playhead now is, and scrolls to keep up.
	 *
	 * syncChapterPosition's twin, with two differences that both come from the transcript being read
	 * back out of a note the user can edit:
	 *
	 * - **The scan doesn't stop early.** The chapter one breaks on the first start past the playhead
	 *   because a chapters table is sorted on the way in; parseTranscriptSection deliberately preserves
	 *   whatever order the note is in, so a hand-edited line out of sequence has to cost one wrong
	 *   highlight rather than truncating the lookup at that point.
	 * - **Untimed paragraphs are skipped entirely.** A wholly untimed transcript therefore never
	 *   highlights anything, which is correct — there is nowhere in the audio to point at — and is why
	 *   the pane says so in words.
	 */
	private syncTranscriptPosition(seconds: number): void {
		if (this.transcript.length === 0) return;
		// As for the chapters: nothing to light while the playing track isn't the one these are timed to.
		if (this.timingSuspended()) return;

		let index = -1;
		for (const [position, cue] of this.transcript.entries()) {
			if (cue.startSeconds === undefined || cue.startSeconds > seconds) continue;
			index = position;
		}

		if (index === this.activeTranscriptIndex) return;
		this.activeTranscriptIndex = index;

		for (const [position, rowEl] of this.transcriptEls.entries()) {
			rowEl.toggleClass('is-active', position === index);
			rowEl.toggleClass('is-played', position < index);
		}

		this.scrollToActiveParagraph();
	}

	/**
	 * Keeps the playing paragraph in view, while the reader is letting it.
	 *
	 * **Scrolls the one container by hand rather than calling `scrollIntoView`.** That walks up and
	 * scrolls *every* scrollable ancestor, and this panel has a second one: in a short pane the view
	 * itself scrolls (see the stylesheet), so a popped-out or stacked panel would have the player
	 * dragged off screen by a transcript keeping up with itself.
	 *
	 * **Centred, which is also what disposes of the sticky tab bar.** The bar sits at `top: 0` over the
	 * scrolled content and wraps, so its height isn't a constant any `scroll-margin-top` could pay for;
	 * centring never puts the target near the top edge except when the scroll clamps at zero, where the
	 * bar is back in normal flow and covering nothing. It's the better reading position anyway — a
	 * follower wants to see what's coming, not have the current line pinned to the ceiling.
	 *
	 * Instant rather than smooth: a smooth scroll re-aimed several times a second during a scrub queues
	 * animations against each other and arrives late at all of them.
	 */
	private scrollToActiveParagraph(): void {
		if (!this.followTranscript) return;

		const rowEl = this.transcriptEls[this.activeTranscriptIndex];
		// A hidden pane is `display: none`, so every rect it reports is zero. Nothing to do until the
		// tab is opened, which is what the pane's own onShow is for.
		if (!rowEl || rowEl.offsetParent === null) return;

		// Whichever region the band is in — the sidebar's, or the fullscreen aside's.
		const scrollEl = this.sectionsScrollEl;
		const offset = rowEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop;
		const target = Math.max(0, offset - (scrollEl.clientHeight - rowEl.offsetHeight) / 2);
		if (Math.abs(scrollEl.scrollTop - target) < 1) return;

		scrollEl.scrollTop = target;
		// Read back rather than remembered: the last few paragraphs of a transcript can't be centred,
		// because there isn't that much content below them, and the browser clamps the write to what
		// it can do. The event it fires reports the clamped value, so that's what has to be claimed —
		// remembering the target instead read every one of those scrolls as the user's.
		this.claimScrollPosition();
	}

	/**
	 * Marks wherever the scroll region is now as this view's doing, so the `scroll` event it fires
	 * isn't taken for the reader's. Reading scrollTop forces layout, so calling this right after a
	 * change to the region's content answers with the clamped position rather than the stale one.
	 */
	private claimScrollPosition(): void {
		this.autoScrollTop = this.sectionsScrollEl.scrollTop;
	}

	/** Where the sections band is built: the sidebar's scroll region, or the player's aside while it's
	 *  fullscreen — a band whose read lands after the viewer went fullscreen renders straight into it. */
	private sectionsHostEl(): HTMLElement {
		return this.fullscreenActive && this.asideScrollEl ? this.asideScrollEl : this.notesEl;
	}

	/**
	 * Brings the episode along when its player goes fullscreen, and takes it back on exit.
	 *
	 * Fullscreen takes the player's root into the browser's top layer, and everything outside it stays
	 * behind: the header beside the artwork and the show-notes/chapters/transcript band under it. So
	 * the header is redrawn at the top of the player's aside from what loadEpisode kept, and the band
	 * is **moved** in under it — the same element, not a second render. That is what keeps the
	 * transcript following across the transition for free: every row, its `is-active` class, the
	 * index-aligned `transcriptEls`, the pill and the rendered show notes are the ones the sidebar
	 * built, and the only thing that changes is which region scrollToActiveParagraph measures against.
	 * (Publisher HTML that carries an `<iframe>` reloads it on the move; nothing else notices.)
	 *
	 * Runs synchronously inside `fullscreenchange`, which is dispatched before that frame's style and
	 * paint, so the first fullscreen frame already has the panel in place. The exit never fires from
	 * the player's own teardown (see MediaPlayer.destroy); resetView resets these fields itself.
	 */
	private syncFullscreenLayout(active: boolean): void {
		const player = this.mediaPlayer;
		if (!player || active === this.fullscreenActive) return;
		this.fullscreenActive = active;
		this.sectionsScrollEl = active && this.asideScrollEl ? this.asideScrollEl : this.scrollEl;

		// The header sits above the band's scroll region, fixed, so the aside reads as the sidebar does:
		// artwork and facts that stay put, then the tabs and whatever scrolls under them. On the way
		// back, append restores the sidebar's order: the band is the only thing renderSections puts in
		// notesEl for an episode.
		if (active) this.renderFullscreenHeader(player.asideHostEl);
		else this.clearFullscreenHeader();
		if (this.sectionsEl) this.sectionsHostEl().appendChild(this.sectionsEl);

		// The move leaves the destination at whatever scroll it had and the source clamped to zero —
		// both this view's doing, so both are claimed. The scroll in between may find nothing to do (a
		// closed aside is display: none), which is why the claim is repeated after it.
		this.claimScrollPosition();
		this.scrollToActiveParagraph();
		this.claimScrollPosition();
	}

	/**
	 * The episode's header, redrawn at the top of the fullscreen aside: the details band as the sidebar
	 * draws it — the thumbnail column, the kind line, the title and the detail rows — so the viewer
	 * reads the same thing in the same shape whichever place they're reading it.
	 *
	 * **Nothing in it is a control.** The thumbnails are plain images rather than createArtImage's
	 * lightbox triggers, and every row is drawn without its `link` or `copyable`, so the Podcast row
	 * is text: there is nowhere to navigate to from the top layer that wouldn't mean leaving
	 * fullscreen first, and a link that does that is a link that lost the viewer their place. The
	 * action buttons (Support this Podcast) are links too, so they stay in the sidebar.
	 *
	 * The band's own classes, deliberately: its stacking rule is a container query, and the aside
	 * declares itself the `downlink-preview` container (styles.css) so that query measures the aside
	 * rather than the sidebar the player left.
	 */
	private renderFullscreenHeader(hostEl: HTMLElement): void {
		this.clearFullscreenHeader();
		const header = this.episodeHeader;
		if (!header) return;

		// Prepended: the band's scroll region is already in the slot, and the header goes above it.
		this.fullscreenHeaderEl = hostEl.createDiv({ cls: 'downlink-preview-player-aside-header', prepend: true });
		const detailsEl = this.fullscreenHeaderEl.createDiv({ cls: 'downlink-preview-details' });
		this.fullscreenThumbsEl = detailsEl.createDiv({ cls: 'downlink-preview-details-thumbs' });
		this.renderFullscreenThumbnails();

		const metaEl = detailsEl.createDiv({ cls: 'downlink-preview-meta' });
		this.renderTitle(metaEl, header.title, header.kind);
		for (const { label, value } of header.rows) this.renderMetaRow(metaEl, { label, value });
	}

	/** The header's thumbnail column: the band's current thumbnails, as plain images. Redrawn whole,
	 *  as the band's own column is, whenever renderEpisodeArtwork runs. */
	private renderFullscreenThumbnails(): void {
		const hostEl = this.fullscreenThumbsEl;
		if (!hostEl) return;
		hostEl.empty();
		if (this.episodeThumbnails.length === 0) return;

		const alt = this.episodeArtwork?.alt ?? this.episodeHeader?.title ?? '';
		const thumbsEl = hostEl.createDiv({ cls: 'downlink-preview-art-thumbs' });
		for (const art of this.episodeThumbnails) {
			const thumbEl = thumbsEl.createDiv({ cls: 'downlink-preview-art-thumb' });
			const img = thumbEl.createEl('img', { attr: { src: art.url, alt: `${art.label}: ${alt}`, title: art.label } });
			if (art.shape) img.addClass(`downlink-preview-art-${art.shape}`);
			thumbEl.createSpan({ cls: 'downlink-preview-art-thumb-label', text: art.label });
		}
	}

	private clearFullscreenHeader(): void {
		this.fullscreenHeaderEl?.remove();
		this.fullscreenHeaderEl = undefined;
		this.fullscreenThumbsEl = undefined;
	}

	/** Turns following on or off, and shows the pill exactly when it's off. */
	private setFollowingTranscript(following: boolean): void {
		if (this.followTranscript === following) return;

		this.followTranscript = following;
		// Never shown while following is withdrawn for the track: there is no playhead to jump to in
		// the transcript's own seconds.
		if (this.followPillEl) this.followPillEl.hidden = following || this.timingSuspended();
		if (following) this.scrollToActiveParagraph();
		// The pill is in flow (sticky, not absolute), so hiding it shortens the region — and near the
		// end of a transcript that clamps the scroll, which read as the reader scrolling away at the
		// very moment they asked to follow again. Claimed after the scroll above, which may have found
		// nothing to do.
		this.claimScrollPosition();
	}

	/**
	 * Fills the panel's scrolling band once everything it needs has come off disk.
	 *
	 * Both halves of it — the note's prose and its chapters table — are sections of the same file, so
	 * they're awaited together rather than raced into the DOM one at a time. That's what lets the tabs
	 * above them be drawn once, knowing how many there are: a tab bar that grew a second tab a moment
	 * after the first is a control that moves under the pointer reaching for it.
	 *
	 * The player is already mounted by this point, so nothing about playback waits on the read.
	 */
	private renderSectionsWhenReady(
		notes?: PreviewNotes,
		chapters?: Promise<PodcastChapter[]>,
		transcript?: Promise<TranscriptCue[]>,
	): void {
		if (!notes && !chapters && !transcript) return;

		// Captured before awaiting: resetView() bumps the generation on every load, so a read that
		// lands after the user has already moved on is dropped instead of appending an old item's
		// notes under the new one's title.
		const generation = this.renderGeneration;
		void Promise.all([notes?.markdown, chapters, transcript]).then(([markdown, chapterList, cues]) => {
			if (generation !== this.renderGeneration) return;
			void this.renderSections(notes, markdown, chapterList ?? [], cues ?? []);
		});
	}

	/**
	 * The tabbed band at the bottom of the panel: show notes, chapters, and whatever a note carries
	 * next (a transcript, when that lands).
	 *
	 * Tabs only when there's a choice to make. One section renders as the plain heading it always was
	 * — a tab bar with a single tab is a control with one reachable state, the same reason the
	 * audio/video switch isn't drawn for an episode that publishes one track.
	 *
	 * Every section is rendered up front and hidden rather than built on demand, so switching tabs
	 * costs nothing and neither pane arrives a moment after the tab that opened it.
	 */
	private async renderSections(
		notes: PreviewNotes | undefined,
		markdown: string | undefined,
		chapters: PodcastChapter[],
		transcript: TranscriptCue[],
	): Promise<void> {
		const sections: PreviewSection[] = [];

		if (notes && markdown) {
			const { sourcePath, label } = notes;
			sections.push({ label, render: (paneEl) => this.renderNotes(paneEl, markdown, sourcePath, label) });
		}
		if (chapters.length > 0) {
			sections.push({ label: 'Chapters', render: (paneEl) => this.renderChapters(paneEl, chapters) });
		}
		if (transcript.length > 0) {
			sections.push({
				label: 'Transcript',
				render: (paneEl) => this.renderTranscript(paneEl, transcript),
				// Opening the tab is unambiguous intent to look at the transcript, so it resumes
				// following and re-centres. It also has to: while the pane was hidden every rect it
				// reported was zero, so nothing could have scrolled it.
				onShow: () => {
					this.setFollowingTranscript(true);
					this.scrollToActiveParagraph();
				},
			});
		}
		if (sections.length === 0) return;

		// Into the fullscreen aside if the viewer is already there (the read this waited on can land
		// after the fullscreen button was pressed), otherwise under the details band. Kept on the view so
		// a later fullscreen can move it — see syncFullscreenLayout.
		const containerEl = this.sectionsHostEl().createDiv({ cls: 'downlink-preview-sections' });
		this.sectionsEl = containerEl;
		// Sticky, and it carries the rule dividing the fixed panel from the scrolling prose — see the
		// stylesheet for why that rule belongs to this element rather than to the section around it.
		const tabsEl = containerEl.createDiv({ cls: 'downlink-preview-section-tabs' });
		const panes = sections.map((section) => ({
			...section,
			paneEl: containerEl.createDiv({ cls: 'downlink-preview-section' }),
		}));

		const [only] = panes;
		if (panes.length === 1 && only) tabsEl.createSpan({ cls: 'downlink-preview-section-label', text: only.label });
		else this.renderSectionTabs(tabsEl, panes);

		// Sequential rather than parallel: the first section is the visible one, so it reaches the
		// screen without waiting on a hidden pane's markdown render.
		for (const pane of panes) await pane.render(pane.paneEl);
	}

	/**
	 * The tab strip itself, when there's more than one section to choose between.
	 *
	 * **`onShow` fires against a pane that hasn't been rendered yet**, because `select(0)` below runs
	 * before renderSections' render loop — every handler has to be safe against an empty pane. Don't
	 * "fix" that by moving `select(0)` after the loop: the panes would all be visible at once until it
	 * finished.
	 *
	 * It also never fires for a single section, which doesn't draw tabs at all. That's why
	 * renderTranscript ends by trying its own scroll rather than relying on this.
	 */
	private renderSectionTabs(tabsEl: HTMLElement, panes: PreviewPane[]): void {
		tabsEl.setAttribute('role', 'tablist');

		const tabs = panes.map((pane) => ({
			paneEl: pane.paneEl,
			onShow: pane.onShow,
			tabEl: tabsEl.createEl('button', {
				cls: 'downlink-preview-section-tab',
				text: pane.label,
				attr: { type: 'button', role: 'tab' },
			}),
		}));

		const select = (active: number): void => {
			for (const [index, tab] of tabs.entries()) {
				tab.tabEl.toggleClass('is-active', index === active);
				tab.tabEl.setAttribute('aria-selected', String(index === active));
				// `hidden` rather than a class: the pane element carries no display rule of its own, so
				// nothing here has to out-specify one.
				tab.paneEl.hidden = index !== active;
			}

			// After the visibility changes, never before: a pane that measures itself needs to have been
			// laid out, and a hidden one reports zero for everything.
			tabs[active]?.onShow?.();
			// Swapping a long pane for a short one clamps the scroll, and the clamp arrives as a
			// `scroll` event a frame later — see the listener in onOpen for why it has to be claimed.
			this.claimScrollPosition();
		};

		for (const [index, tab] of tabs.entries()) tab.tabEl.addEventListener('click', () => select(index));
		select(0);
	}

	/**
	 * The chapter list, as a podcast app shows it: the number, what it's called, a link out where the
	 * publisher supplied one, and where it starts.
	 *
	 * Clicking a row seeks there. It deliberately doesn't also start playback — a chapter list is read
	 * as often as it's used to jump, and a click that began playing an episode in a sidebar the reader
	 * was only skimming is the kind of surprise a preview panel should never spring.
	 *
	 * Rows are what the note's table holds, including the untitled ones. A chapter with no title is
	 * the format's "silent" marker, published to change the artwork rather than to be listed — and it
	 * would be reasonable to drop those here, except that the panel previews the note, and a list
	 * whose numbering ran 1, 2, 4 against the table a few pixels away is worse than a row that reads
	 * as the artwork change it is.
	 */
	private renderChapters(paneEl: HTMLElement, chapters: PodcastChapter[]): void {
		this.chapters = chapters;

		this.chaptersNoteEl = this.renderPaneNote(paneEl);
		paneEl.createDiv({
			cls: 'downlink-preview-chapters-count',
			text: `${chapters.length} chapter${chapters.length === 1 ? '' : 's'}`,
		});

		const listEl = paneEl.createDiv({ cls: 'downlink-preview-chapters' });
		// Every timecode gets the width of the longest one in the list, so they end on one edge and the
		// link icons before them form a column instead of tracking the width of each row's own time.
		// Counted off the strings rather than measured: a panel in a background tab isn't laid out, and a
		// measurement there comes back zero — the same trap the activity list's row height documents.
		// An hour-long episode is `1:02:04` against another's `3:10`, which is three characters of drift.
		listEl.style.setProperty('--downlink-chapter-time-width', `${timecodeWidth(chapters)}ch`);
		this.chapterEls = chapters.map((chapter, index) => this.renderChapter(listEl, chapter, index));

		// The list can land well after playback started — it waits on a disk read, and the panel may
		// have been opened onto an episode already running. Seeding it from the player's own position
		// is what stops it opening with the first chapter highlighted and the wrong art on the stage.
		this.activeChapterIndex = -1;
		this.syncChapterPosition(this.mediaPlayer?.position() ?? 0);
		// And the player may already know the playing track isn't the one these are timed to.
		this.syncTimingState();
	}

	private renderChapter(listEl: HTMLElement, chapter: PodcastChapter, index: number): HTMLElement {
		const start = formatTimecode(chapter.startSeconds);

		// A div with a button role rather than a real <button>: a chapter can carry a link of its own,
		// and an anchor nested inside a button is neither valid nor reliably clickable.
		const rowEl = listEl.createDiv({
			cls: 'downlink-preview-chapter',
			attr: { role: 'button', tabindex: '0', 'aria-label': `${chapter.title ?? 'Chapter'} — jump to ${start}` },
		});
		setTooltip(rowEl, `Jump to ${start}`);

		rowEl.createSpan({ cls: 'downlink-preview-chapter-number', text: String(index + 1) });
		rowEl.createSpan({ cls: 'downlink-preview-chapter-title', text: chapter.title ?? '' });

		this.renderChapterLink(rowEl, chapter.url);

		rowEl.createSpan({ cls: 'downlink-preview-chapter-time', text: start });

		const jump = (): void => {
			this.seek?.(chapter.startSeconds);
			// Moved from the click rather than left to the `seeked` event it usually causes: an element
			// that hasn't loaded yet takes the position as its default playback start and reports
			// nothing until it does, which would leave the row the user just selected unlit.
			// syncPlayhead rather than the chapter half alone: a chapter click has to move the transcript
			// too, or the two tabs disagree about where the episode is.
			this.syncPlayhead(chapter.startSeconds);
		};
		rowEl.addEventListener('click', jump);
		// The keyboard half of the button role it claims. Space is the one that has to be prevented —
		// left alone it scrolls the panel out from under the row that was just activated.
		rowEl.addEventListener('keydown', (evt) => {
			if (evt.key !== 'Enter' && evt.key !== ' ') return;
			evt.preventDefault();
			jump();
		});

		return rowEl;
	}

	/**
	 * A chapter's own link out — a real anchor, so its left and middle buttons work natively and only
	 * the right one needs wiring (see link-clicks.ts).
	 *
	 * The click is stopped from reaching the row, which would otherwise seek as well as navigate: one
	 * gesture doing two unrelated things, one of them silently.
	 *
	 * The slot around it is drawn on every row, linked or not. A row is a flex line, so an icon only
	 * some rows carry sits wherever that row's own content happens to end — a scattering of chain
	 * glyphs down the list rather than a column, which is what the timecode's own fixed width is
	 * about too. Reserving the space is what makes it a column; it costs an icon's width on the rows
	 * with nothing to put in it.
	 */
	private renderChapterLink(rowEl: HTMLElement, url?: string): void {
		const slotEl = rowEl.createSpan({ cls: 'downlink-preview-chapter-link-slot' });
		if (!url) return;

		const anchor = slotEl.createEl('a', {
			cls: 'downlink-preview-chapter-link',
			href: url,
			// The URL as tooltip, as every other external link in the panel carries: a link icon says
			// there's somewhere to go and nothing at all about where. The accessible name stays a plain
			// phrase — a screen reader reading out a tracking URL on every focus is noise.
			attr: { target: '_blank', rel: 'noopener', title: url, 'aria-label': 'Open chapter link' },
		});
		setIcon(anchor, 'link');
		anchor.addEventListener('click', (evt) => evt.stopPropagation());
		onExternalLinkContextMenu(anchor, this.app, url);
	}

	/**
	 * The transcript, as a podcast app shows one: paragraphs that light up as they're spoken, scroll
	 * themselves to keep up, and seek when clicked.
	 *
	 * Rows are what the note's `# Transcript` section holds, which is the same argument the chapter
	 * list makes — a paragraph the reader corrected is the one the panel follows.
	 *
	 * **No count line**, unlike the chapters pane. "N chapters" is the one thing a chapter list can't
	 * say about itself; "412 paragraphs" is a number nobody wants.
	 *
	 * **A line when nothing is timed**, though. An HTML or plain-text transcript has nowhere in the
	 * audio to point at, so its rows don't highlight, don't scroll and don't seek — and a pane that
	 * silently does none of what the tab beside it does reads as broken rather than as honest.
	 */
	private renderTranscript(paneEl: HTMLElement, cues: TranscriptCue[]): void {
		this.transcript = cues;
		this.transcriptPaneEl = paneEl;

		const timed = cues.some((cue) => cue.startSeconds !== undefined);
		if (!timed) {
			paneEl.createDiv({
				cls: 'downlink-preview-pane-note',
				text: 'This transcript has no timecodes, so it doesn’t follow playback.',
			});
		} else if (!this.playheadKnown) {
			// A YouTube video: the rows can seek (the embed reloads at the paragraph) but nothing reports
			// where the player is, so the highlight stays on the paragraph last chosen. Said in words for
			// the reason the untimed line is — a tab that quietly doesn't follow reads as broken.
			paneEl.createDiv({
				cls: 'downlink-preview-pane-note',
				text: 'This transcript can’t follow YouTube’s player, but selecting a paragraph plays the video from there.',
			});
		} else {
			// The third way a timed transcript can stop following: the track playing is a different edit
			// from the one it was made against. Hidden until the player says so.
			this.transcriptNoteEl = this.renderPaneNote(paneEl);
		}

		const listEl = paneEl.createDiv({ cls: 'downlink-preview-transcript' });
		// Counted off the strings rather than measured, for the reason the chapter list documents: a
		// panel in a background tab isn't laid out, and a measurement there comes back zero.
		listEl.style.setProperty('--downlink-transcript-time-width', `${cueTimecodeWidth(cues)}ch`);
		this.transcriptEls = cues.map((cue) => this.renderTranscriptLine(listEl, cue));

		// No pill without a playhead to jump to.
		if (timed && this.playheadKnown) this.renderFollowPill(paneEl);

		// The section lands well after playback may have started — it waits on a disk read, and the
		// panel may have been opened onto an episode already running. Seeding from the player's own
		// position is what stops it opening with nothing lit and the reader at the top.
		this.activeTranscriptIndex = -1;
		this.syncTranscriptPosition(this.mediaPlayer?.position() ?? 0);
		// And the player may already know the playing track isn't the one these are timed to.
		this.syncTimingState();
	}

	/**
	 * One paragraph: its start, who said it, and what they said.
	 *
	 * A div with a button role rather than a real `<button>`, matching the chapter row — and for the
	 * same reason it matters more here, since a paragraph is a block of prose rather than a label.
	 *
	 * **An untimed paragraph gets none of the button treatment**: no role, no tabindex, no tooltip, no
	 * pointer. There is nowhere to seek to, and a control that looks live and does nothing is worse
	 * than plain text.
	 */
	private renderTranscriptLine(listEl: HTMLElement, cue: TranscriptCue): HTMLElement {
		const start = cue.startSeconds === undefined ? undefined : formatTimecode(cue.startSeconds);

		const rowEl = listEl.createDiv({
			cls: `downlink-preview-transcript-line${start === undefined ? '' : ' is-seekable'}`,
			attr:
				start === undefined
					? {}
					: { role: 'button', tabindex: '0', 'aria-label': `${cue.speaker ?? 'Transcript'} — jump to ${start}` },
		});

		if (start !== undefined) {
			setTooltip(rowEl, `Jump to ${start}`);
			rowEl.createSpan({ cls: 'downlink-preview-transcript-time', text: start });
		}

		const textEl = rowEl.createSpan({ cls: 'downlink-preview-transcript-text' });
		if (cue.speaker) textEl.createSpan({ cls: 'downlink-preview-transcript-speaker', text: `${cue.speaker}: ` });
		textEl.appendText(cue.text);

		if (cue.startSeconds === undefined) return rowEl;

		const jump = (): void => {
			this.seek?.(cue.startSeconds ?? 0);
			// Clicking a paragraph is unambiguous "take me here", so it resumes following as well as
			// seeking — otherwise a reader who had scrolled away would jump the audio and then watch the
			// highlight walk off the bottom of a list that stopped keeping up.
			this.setFollowingTranscript(true);
			// Moved from the click rather than left to the `seeked` it usually causes, exactly as the
			// chapter row does: an element that hasn't loaded yet takes the position as its default
			// playback start and reports nothing until it does.
			this.syncPlayhead(cue.startSeconds ?? 0);
		};

		rowEl.addEventListener('click', jump);
		rowEl.addEventListener('keydown', (evt) => {
			if (evt.key !== 'Enter' && evt.key !== ' ') return;
			evt.preventDefault();
			jump();
		});

		return rowEl;
	}

	/**
	 * The way back to the playhead after reading somewhere else.
	 *
	 * Required rather than a nicety: without it, following is switched off by a scroll the reader may
	 * not have thought of as a decision, and the tab quietly stops doing the one thing it advertises.
	 * Sticky at the bottom of the pane so it's reachable from wherever they scrolled to.
	 *
	 * Text only. It carried a down arrow, which said "down" about a playhead that is as often above:
	 * the reader may have scrolled ahead to see what's coming.
	 */
	private renderFollowPill(paneEl: HTMLElement): void {
		const pill = paneEl.createEl('button', {
			cls: 'downlink-preview-transcript-follow',
			text: 'Jump to playhead',
			attr: { type: 'button' },
		});
		pill.hidden = this.followTranscript || this.timingSuspended();
		pill.addEventListener('click', () => this.setFollowingTranscript(true));

		this.followPillEl = pill;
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
			notes?: PreviewNotes;
			/** The note's own `# Transcript` section, where a caption track has been ingested. */
			transcript?: Promise<TranscriptCue[]>;
		},
	): void {
		this.resetView();

		// The same stage a podcast episode plays in, so a YouTube video is the same size on screen as
		// everything else. What's *inside* it stays YouTube's: the embed brings its own transport bar,
		// and driving it from Downlink's would mean talking to the iframe over an interface YouTube
		// doesn't guarantee — a player that goes dead the day they change it.
		const stageEl = this.mediaHostEl.createDiv({ cls: 'downlink-preview-stage' });

		const embedEl = renderYouTubeEmbed(stageEl, video.videoId);

		// Seeking is a reload of the embed at the paragraph's second — YouTube's documented `start`
		// parameter, not the iframe API — and starting playback that way is the panel's own doing, so it
		// takes the lock the way pressing play in the transport does. Nothing reports the playhead back,
		// which is why playheadKnown stays false and the transcript pane says so.
		this.seek = (seconds) => {
			embedEl.src = youtubeEmbedUrl(video.videoId, { start: seconds, autoplay: true });
			this.setLocked(true);
		};

		// An episode locks the panel when it starts playing (see loadEpisode). A cross-origin iframe
		// publishes no play state, so this locks on the click that reaches into it instead: focus
		// moving into an iframe blurs the window and leaves the iframe as the document's activeElement.
		//
		// Deliberately not YouTube's iframe API — `enablejsapi=1` plus its onStateChange postMessage
		// would report playback exactly, and it's the undocumented interface this panel refuses to
		// drive elsewhere. The trade taken instead: this locks on *any* click into the player rather
		// than on playing exactly, which is the harmless direction (the lock is visible and reversible),
		// and if the heuristic ever stops holding the failure is simply no auto-lock.
		//
		// Off the embed's own document rather than the globals, so a preview panel dragged out into a
		// popped-out window watches the window it's actually in.
		const embedDoc = embedEl.ownerDocument;
		const embedWin = embedDoc.defaultView;
		if (embedWin) {
			const onWindowBlur = (): void => {
				if (embedDoc.activeElement === embedEl) this.setLocked(true);
			};
			embedWin.addEventListener('blur', onWindowBlur);
			this.disposeMedia = () => embedWin.removeEventListener('blur', onWindowBlur);
		}

		if (options?.channelImageUrl) {
			this.renderThumbnails([{ url: options.channelImageUrl, label: 'Channel', shape: 'round' }], video.title);
		}

		// A styled title element rather than setText on the container: the plain text node this
		// replaced couldn't carry the title styling the other two cards use, and left nothing for the
		// detail rows below it to sit against.
		this.renderTitle(this.metaEl, video.title, options?.kind);
		for (const row of options?.rows ?? []) this.renderMetaRow(this.metaEl, row);

		this.renderSectionsWhenReady(options?.notes, undefined, options?.transcript);
	}

	/** Non-playable info card: a podcast show, a YouTube channel, its playlists hub, or one playlist. */
	showInfoCard(info: PreviewCardDisplay): void {
		this.resetView();

		this.renderArtwork(info.artwork ?? [], info.title);

		this.renderTitle(this.metaEl, info.title, info.kind);

		if (info.subtitle) {
			// An anchor only when there's somewhere to go: a handle with no resolvable channel URL
			// would otherwise render as link-colored text that does nothing when clicked.
			if (info.subtitleUrl) {
				const anchor = this.metaEl.createEl('a', {
					cls: 'downlink-preview-meta-subtitle',
					text: info.subtitle,
					href: info.subtitleUrl,
					// The URL as tooltip, for the same reason the action buttons carry one: "@channelname"
					// is a name, not a destination, and nothing else on the card says this leaves the app.
					attr: { target: '_blank', rel: 'noopener', title: info.subtitleUrl },
				});
				// The left button already works natively (it's a real href), so this adds only what the
				// anchor can't do for itself: core's URL menu, with "Copy URL" and the Web Viewer item.
				onExternalLinkContextMenu(anchor, this.app, info.subtitleUrl);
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
		this.renderSectionsWhenReady(info.notes);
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
		// Right-click gets the note's own menu — "Open to the right", "Reveal file in navigation" — so a
		// network's shows browse the way links elsewhere in the app do with every button, not just the
		// two that navigate.
		onInternalLinkContextMenu(anchor, this.app, link);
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
	private renderTitle(parentEl: HTMLElement, title: string, kind: PreviewKind | undefined): void {
		if (kind) {
			const kindEl = parentEl.createDiv({ cls: 'downlink-preview-meta-kind' });
			// setIcon replaces its element's contents, so the glyph gets a span of its own.
			setIcon(kindEl.createSpan({ cls: 'downlink-preview-meta-kind-icon' }), kind.icon);
			kindEl.createSpan({ text: kind.label });
		}

		parentEl.createDiv({ text: title, cls: 'downlink-preview-meta-title' });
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
			// Right-click reaches "Copy URL", which is the item a funding button actually wants: a
			// Patreon address is a thing you paste into a message to someone else at least as often as
			// you open it yourself.
			onExternalLinkContextMenu(anchor, this.app, action.url);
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
	 * Rendered in full, never clamped: this band is the part of the panel that scrolls, and everything
	 * a reader reads it against — the artwork, the detail rows, the player — is fixed above it. So a
	 * long set of show notes costs a scroll rather than burying anything, which is cheaper than a
	 * control standing between the reader and the rest of the prose.
	 *
	 * Renders into the pane it's given rather than into the panel directly: what the section is called
	 * is drawn once, above every pane, by renderSections — as a heading when it's the only one and as
	 * a tab when it isn't.
	 */
	private async renderNotes(
		paneEl: HTMLElement,
		markdown: string,
		sourcePath: string,
		label: string,
	): Promise<void> {
		const generation = this.renderGeneration;

		const section = paneEl.createDiv({ cls: 'downlink-preview-show-notes' });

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
		this.wireImageZoom(bodyEl, label);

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
			const target = internalLinkTarget(anchor);
			if (target) void this.app.workspace.openLinkText(target, sourcePath, Keymap.isModEvent(evt));
		});

		// The right button, delegated the same way and for the same reason. Both kinds of link are
		// handled here rather than only the internal ones the click handler covers: an external anchor
		// needs no help to be *followed*, but nothing in plugin view DOM gives it a menu.
		bodyEl.addEventListener('contextmenu', (evt) => {
			const anchor = (evt.target as HTMLElement).closest('a');
			if (!anchor) return;

			if (anchor.hasClass('internal-link')) {
				const target = internalLinkTarget(anchor);
				if (target) showInternalLinkMenu(this.app, evt, target, sourcePath);
				return;
			}

			// getAttribute, not .href, for annotateExternalLinks' reason: the property resolves a
			// relative URL against the app's own origin, which would hand the menu an app:// path.
			showExternalLinkMenu(this.app, evt, anchor.getAttribute('href') ?? '');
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
	 * Makes the images inside a rendered body open the fullscreen viewer, the way the card's artwork
	 * above them does. Show notes routinely carry episode art, a guest's photo, a chart of the thing
	 * being discussed — at sidebar width those render a couple of hundred pixels wide, which is enough
	 * to see that there's an image and not enough to look at one.
	 *
	 * They get a stack of their own rather than joining the card's artwork. The artwork levels are one
	 * picture at widening scope (chapter → episode → show), which is what makes arrowing between them
	 * read as a set; a sponsor banner in the notes is a different thing that happens to be nearby. The
	 * arrow keys still walk the body's own images, so a gallery of them works.
	 *
	 * An image wrapped in a link is left alone — the publisher already said what clicking it does
	 * (usually the full-size original), and taking that over would swallow the link.
	 *
	 * The viewer is handed `img.src`, deliberately not `currentSrc`: these arrive from the feed with a
	 * `srcset`, and the variant the browser picked to fill a 300px sidebar is the last thing a
	 * fullscreen viewer wants. `src` is the publisher's own default, which is the largest they nominate
	 * without a width to choose against.
	 *
	 * The titlebar label is the image's own alt text where it has one — the publisher's words about the
	 * picture beat restating the section it sits in — and the section's name ("Show notes") otherwise.
	 */
	private wireImageZoom(bodyEl: HTMLElement, label: string): void {
		const imageEls = Array.from(bodyEl.querySelectorAll('img')).filter((el) => !el.closest('a'));
		if (imageEls.length === 0) return;

		const images: LightboxImage[] = imageEls.map((el) => {
			const alt = el.getAttribute('alt')?.trim() ?? '';
			return { url: el.src, label: alt || label, alt };
		});

		imageEls.forEach((el, index) => {
			// The class is what carries the zoom cursor, and it's also how the expand-on-click handler
			// below recognizes an image it should keep its hands off.
			el.addClass('downlink-preview-zoomable');
			el.addEventListener('click', () => new ImageLightbox(this.app, images, index, el).open());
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
	 *
	 * Clicking any of them opens the whole stack rather than that one image, so the lightbox's arrow
	 * keys move between the levels, in the order they're drawn — a banner first, since it's on top.
	 *
	 * A `banner` level is drawn only when this block hosts the primary image — neither option below
	 * is set. It's a header strip that frames the image under it, and on the other two paths the
	 * subject is inside the player and this block sits *below* it, where a strip would read as a
	 * header under a video. Dropped from the viewer too on those paths: a level nothing on screen
	 * points at has no place in it. No caller passes one there today, so this is one condition.
	 *
	 * `thumbnailsOnly` drops the promotion and stacks every level in the thumbnail column instead, for
	 * when something above is already showing the picture (a playing video — see renderEpisodeArtwork).
	 * The stack keeps its order, so the level that would have been primary is simply the top thumbnail.
	 *
	 * `primary` redirects the promoted image somewhere other than the panel's own artwork block: an
	 * episode on its audio track draws it inside the player's stage, where the picture would be. The
	 * info cards leave it unset and get the block, which is the only place they have for it.
	 */
	private renderArtwork(
		candidates: ArtworkCandidate[],
		alt: string,
		options?: { thumbnailsOnly?: boolean; primary?: { hostEl: HTMLElement; cls: string } },
	): void {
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

		// A banner frames the primary image from above, so it only exists where this block is hosting
		// that image (see the doc comment). Banners never compete to be the primary or become a
		// thumbnail; `drawn` holds the rest — the levels to promote from and render as thumbnails.
		const hostsBlock = !options?.thumbnailsOnly && !options?.primary;
		const banners = hostsBlock ? artwork.filter((art) => art.banner) : [];
		const drawn = artwork.filter((art) => !art.banner);
		const primary = options?.thumbnailsOnly ? undefined : drawn.pop();

		// Thumbnails run most specific → broadest, the reverse of the order the candidates arrive in,
		// so they read as a zoom out from the primary image: with a chapter image playing large, the
		// episode's own art sits nearest it and the show cover furthest.
		const thumbnails = drawn.reverse();
		this.episodeThumbnails = thumbnails;
		if (banners.length === 0 && !primary && thumbnails.length === 0) return;

		// The viewer's order is the panel's reading order, top to bottom: the banner strip, the primary
		// image under it, then the thumbnails as they sit beside the details.
		const images: LightboxImage[] = [...banners, ...(primary ? [primary] : []), ...thumbnails].map(
			(art) => ({ url: art.url, label: art.label, alt: `${art.label}: ${alt}` }),
		);

		// Before the primary, so DOM order is reading order. The class is what lets the avatar's height
		// reserve grow by the strip above it (styles.css); resetView() clears it along with the block.
		if (banners.length > 0) this.artEl.addClass('has-banner');
		for (const banner of banners) {
			this.createArtImage(this.artEl, banner, alt, images, 'downlink-preview-art-banner');
		}

		if (primary) {
			const host = options?.primary;
			this.createArtImage(host?.hostEl ?? this.artEl, primary, alt, images, host?.cls ?? 'downlink-preview-art-primary');
		}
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
		img.addEventListener('click', () => new ImageLightbox(this.app, images, index, img).open());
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
			// And right-click gets core's own link menu, which is the same one this row's frontmatter
			// key offers in the properties panel a few pixels away.
			onInternalLinkContextMenu(anchor, this.app, link);
		} else if (copyable) {
			this.renderCopyableValue(row, value, copyable.notice);
		} else {
			row.createSpan({ cls: 'downlink-preview-meta-value', text: value });
		}
	}

	/**
	 * A value that copies itself to the clipboard when clicked.
	 *
	 * A channel ID goes into an API console, a URL, or a support thread — and there is no other way to
	 * get it out of this panel. Obsidian sets `user-select: none` on `body` and the panel doesn't opt
	 * back in (see the Obsidian internals section of CLAUDE.md for why that was tried and reverted), so
	 * the text here cannot be selected by hand at all: no drag, no double-click, no Ctrl+C. That makes
	 * this the only route rather than a convenience, which is worth knowing before anyone decides the
	 * row would read more cleanly without it.
	 *
	 * The text is the control, rather than an icon button beside it. The button read as a second
	 * element competing with the value it belonged to, in a row already made of a label and a value;
	 * the text carries its own affordance through the cursor, the hover, and the tooltip, and costs
	 * the row nothing.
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
		// Before the destroy, whose teardown reports the mismatch cleared: with nothing held here that
		// report is a no-op rather than a redraw into a panel being emptied.
		this.editMismatch = undefined;
		this.chaptersNoteEl = undefined;
		this.transcriptNoteEl = undefined;
		if (this.noticeEl) this.noticeEl.hidden = true;
		this.mediaPlayer?.destroy();
		this.mediaPlayer = undefined;

		this.disposeMedia?.();
		this.disposeMedia = undefined;
		this.seek = undefined;
		this.playheadKnown = false;

		if (this.showNotesComponent) {
			// removeChild unloads it, tearing down anything the rendered markdown registered.
			this.removeChild(this.showNotesComponent);
			this.showNotesComponent = undefined;
		}

		this.showingId = undefined;
		this.episodeArtwork = undefined;
		this.chapters = [];
		this.chapterEls = [];
		this.activeChapterIndex = -1;
		this.chapterImageUrl = undefined;
		this.chapterArtworkStale = false;
		this.transcript = [];
		this.transcriptEls = [];
		this.activeTranscriptIndex = -1;
		// Following resets to on, unlike the lock: it's a property of the transcript being shown rather
		// than a mode the panel is in, so a new episode starts keeping up again.
		this.followTranscript = true;
		this.autoScrollTop = undefined;
		this.followPillEl = undefined;
		this.transcriptPaneEl = undefined;
		// Before the claim below, which would otherwise read the scrollTop of an aside the destroy()
		// above has already removed. The band, if it was in there, went with the player's DOM; the exit
		// itself is never reported (see MediaPlayer.destroy), so this is where the view comes back.
		this.sectionsEl = undefined;
		this.fullscreenActive = false;
		this.sectionsScrollEl = this.scrollEl;
		this.episodeHeader = undefined;
		this.episodeThumbnails = [];
		this.fullscreenHeaderEl = undefined;
		this.fullscreenThumbsEl = undefined;
		this.asideScrollEl = undefined;

		// `locked` deliberately survives this: resetView tears down the *contents* of the panel, and the
		// lock is a mode the panel is in. (While locked nothing re-renders anyway — the sync that would
		// have called this is exactly what the lock stops.)
		this.mediaHostEl.empty();
		this.artEl.empty();
		// The class describes what the block holds, and this is what clears it. Here rather than toggled
		// in renderArtwork, because the empty state and a YouTube video never call renderArtwork and
		// would otherwise inherit it from the last channel card.
		this.artEl.removeClass('has-banner');
		this.trackSwitchHostEl.empty();
		this.thumbsHostEl.empty();
		this.metaEl.empty();
		this.cardsEl.empty();
		this.notesEl.empty();
		// Emptying a scrolled region clamps it to zero, and the `scroll` event for that lands a frame
		// later — after followTranscript was reset above and before the next note's pill exists to be
		// hidden. Left unclaimed it switched following off for every note opened after a scrolled one,
		// which is how the pill came to be showing before an episode had started.
		this.claimScrollPosition();
	}

	private renderEmptyState(message = 'No episode loaded.'): void {
		this.resetView();
		this.metaEl.setText(message);
	}
}
