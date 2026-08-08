// Sidebar view for Downlink-tracked notes. Podcast/YouTube episodes get a real player
// (HLS/mp4 via MediaPlayer, or a YouTube iframe embed); podcast-show/youtube-channel notes
// get a non-playable info card. active-note-sync.ts drives which mode is shown.

import { ItemView, Notice, WorkspaceLeaf } from 'obsidian';
import DownlinkPlugin from '../main';
import { resolvePreferStandardVideoOverHls } from '../feeds/feed-registry';
import { PodcastEpisode } from '../types';
import { selectPlaybackSource } from '../utils/enclosure-selection';
import { MediaPlayer } from './media-player';

export const MEDIA_PLAYER_VIEW_TYPE = 'downlink-media-player';

export interface YouTubeVideoDisplay {
	videoId: string;
	title: string;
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

		// Cover/episode art placeholder. Chapter art is deferred: PodcastChapters only
		// captures the chapters file URL today, not its fetched/parsed contents.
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
	 * Loads an episode into the player. Pass the owning feedId so a per-feed HLS override (see
	 * Feed settings) takes effect, and channelImageUrl (the show's itunes:image) so art still
	 * shows for episodes with no art of their own.
	 */
	loadEpisode(episode: PodcastEpisode, options?: { feedId?: string; channelImageUrl?: string }): void {
		const source = selectPlaybackSource(episode, {
			preferStandardVideoOverHls: resolvePreferStandardVideoOverHls(this.plugin, options?.feedId),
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

		const artUrl = episode.imageUrl ?? options?.channelImageUrl;
		if (artUrl) {
			this.artEl.createEl('img', { attr: { src: artUrl, alt: episode.title } });
		}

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

		if (info.imageUrl) {
			this.artEl.createEl('img', { attr: { src: info.imageUrl, alt: info.title } });
		}

		this.metaEl.createDiv({ text: info.title, cls: 'downlink-player-meta-title' });
		if (info.description) this.metaEl.createEl('p', { text: info.description, cls: 'downlink-player-meta-description' });
		if (info.author) this.renderMetaRow('Author', info.author);
		if (info.categories && info.categories.length > 0) this.renderMetaRow('Categories', info.categories.join(', '));
		if (info.explicit !== undefined) this.renderMetaRow('Rating', info.explicit ? 'Explicit' : 'Clean');
		if (info.type) this.renderMetaRow('Type', info.type);
		if (info.link) this.renderMetaRow('Link', info.link);
		if (info.publishedAt) this.renderMetaRow('Published', info.publishedAt);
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
