// Sidebar view for Downlink-tracked notes. Podcast/YouTube episodes get a real player
// (HLS/mp4 via MediaPlayer, or a YouTube iframe embed); podcast-show/youtube-channel notes
// get a non-playable info card. active-note-sync.ts drives which mode is shown.

import { ItemView, Notice, WorkspaceLeaf } from 'obsidian';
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

/** Fields for the non-playable channel/show info card. All optional besides title — populated
 *  from whatever a given feed type's frontmatter actually has (YouTube's public feed exposes far
 *  less than podcast RSS: no art, no description). */
export interface ChannelInfoDisplay {
	title: string;
	imageUrl?: string;
	author?: string;
	categories?: string[];
	explicit?: boolean;
	type?: string;
	description?: string;
	link?: string;
	publishedAt?: string;
}

export class MediaPlayerView extends ItemView {
	private mediaPlayer?: MediaPlayer;
	private artEl!: HTMLElement;
	private mediaHostEl!: HTMLElement;
	private metaEl!: HTMLElement;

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

		// Holds the artwork stack: the most specific image available renders large, with the
		// broader levels beneath it as thumbnails (see renderArtwork).
		this.artEl = container.createDiv({ cls: 'downlink-player-art' });

		this.mediaHostEl = container.createDiv({ cls: 'downlink-player-media' });

		this.metaEl = container.createDiv({ cls: 'downlink-player-meta' });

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
	 */
	loadEpisode(
		episode: PodcastEpisode,
		options?: { channelImageUrl?: string; chapterImageUrl?: string },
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

		this.metaEl.setText(episode.title);
	}

	/** Embeds YouTube's own iframe player — the public feed exposes only a videoId, no direct
	 *  media file, so there's no route through MediaPlayer/hls.js for YouTube content. */
	loadYouTubeVideo(video: YouTubeVideoDisplay): void {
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

		this.metaEl.setText(video.title);
	}

	/** Non-playable info card for a podcast-show or youtube-channel note. */
	showChannelInfo(info: ChannelInfoDisplay): void {
		this.resetView();

		this.renderArtwork([{ url: info.imageUrl, label: 'Cover' }], info.title);

		this.metaEl.createDiv({ text: info.title, cls: 'downlink-player-meta-title' });
		if (info.description) this.metaEl.createEl('p', { text: info.description, cls: 'downlink-player-meta-description' });
		if (info.author) this.renderMetaRow('Author', info.author);
		if (info.categories && info.categories.length > 0) this.renderMetaRow('Categories', info.categories.join(', '));
		if (info.explicit !== undefined) this.renderMetaRow('Rating', info.explicit ? 'Explicit' : 'Clean');
		if (info.type) this.renderMetaRow('Type', info.type);
		if (info.link) this.renderMetaRow('Link', info.link);
		if (info.publishedAt) this.renderMetaRow('Published', info.publishedAt);
	}

	/**
	 * Renders the artwork stack into artEl. Candidates are passed broadest → most specific; the
	 * most specific one that actually has a URL becomes the large primary image, and the remaining
	 * (broader) ones render as labelled thumbnails beneath it. Every image is click-to-zoom into
	 * the lightbox. Renders nothing at all when no candidate has a URL, which lets the
	 * `.downlink-player-art:empty` CSS rule collapse the whole area (e.g. for YouTube videos).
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

		// Leaves `artwork` holding just the broader levels, in order, to render as thumbnails.
		const primary = artwork.pop();
		if (!primary) return;

		this.createArtImage(this.artEl, primary, alt, 'downlink-player-art-primary');
		if (artwork.length === 0) return;

		const thumbsEl = this.artEl.createDiv({ cls: 'downlink-player-art-thumbs' });
		for (const art of artwork) {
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

	private renderMetaRow(label: string, value: string): void {
		const row = this.metaEl.createDiv({ cls: 'downlink-player-meta-row' });
		row.createSpan({ cls: 'downlink-player-meta-label', text: label });
		row.createSpan({ cls: 'downlink-player-meta-value', text: value });
	}

	/** Tears down whatever mode was previously showing (player or info card) before rendering the next. */
	private resetView(): void {
		this.mediaPlayer?.destroy();
		this.mediaPlayer = undefined;
		this.mediaHostEl.empty();
		this.artEl.empty();
		this.metaEl.empty();
	}

	private renderEmptyState(message = 'No episode loaded.'): void {
		this.resetView();
		this.metaEl.setText(message);
	}
}
