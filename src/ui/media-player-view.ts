// Sidebar view that plays a podcast episode's audio or video. Chooses HLS vs. mp4 via
// selectPlaybackSource and delegates actual playback/hls.js lifecycle to MediaPlayer.

import { ItemView, Notice, WorkspaceLeaf } from 'obsidian';
import DownlinkPlugin from '../main';
import { resolvePreferStandardVideoOverHls } from '../feeds/feed-registry';
import { PodcastEpisode } from '../types';
import { selectPlaybackSource } from '../utils/enclosure-selection';
import { MediaPlayer } from './media-player';

export const MEDIA_PLAYER_VIEW_TYPE = 'downlink-media-player';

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
	 * Loads an episode into the player. Public API — the future ingestion pipeline calls this.
	 * Pass the owning feedId so a per-feed HLS override (see Feed settings) takes effect.
	 */
	loadEpisode(episode: PodcastEpisode, feedId?: string): void {
		const source = selectPlaybackSource(episode, {
			preferStandardVideoOverHls: resolvePreferStandardVideoOverHls(this.plugin, feedId),
		});

		if (!source) {
			this.renderEmptyState('No playable source found for this episode.');
			return;
		}

		this.mediaPlayer?.destroy();
		this.mediaHostEl.empty();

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

		this.artEl.empty();
		if (episode.imageUrl) {
			this.artEl.createEl('img', { attr: { src: episode.imageUrl, alt: episode.title } });
		}

		this.metaEl.setText(episode.title);
	}

	private renderEmptyState(message = 'No episode loaded.'): void {
		this.mediaHostEl.empty();
		this.artEl.empty();
		this.metaEl.setText(message);
	}
}
