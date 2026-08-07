import { Plugin, WorkspaceLeaf } from 'obsidian';
import { MediaPlayerView, MEDIA_PLAYER_VIEW_TYPE } from './ui/media-player-view';
import { PodcastEpisode } from './types';
import { DEFAULT_SETTINGS, DownlinkSettings, DownlinkSettingTab } from './settings';

// Public-domain/CC0 test assets used only by the [Dev] commands below.
const TEST_EPISODE_MP4: PodcastEpisode = {
	title: '[Dev] MP4 test episode',
	guid: 'downlink-dev-mp4',
	enclosureUrl: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
	enclosureType: 'video/mp4',
	alternateEnclosures: [],
	transcripts: [],
};

const TEST_EPISODE_HLS: PodcastEpisode = {
	title: '[Dev] HLS test episode',
	guid: 'downlink-dev-hls',
	enclosureUrl: 'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/360/Big_Buck_Bunny_360_10s_1MB.mp4',
	enclosureType: 'video/mp4',
	alternateEnclosures: [
		{
			type: 'application/vnd.apple.mpegurl',
			sources: ['https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8'],
		},
	],
	transcripts: [],
};

const TEST_EPISODE_AUDIO: PodcastEpisode = {
	title: '[Dev] Audio test episode',
	guid: 'downlink-dev-audio',
	enclosureUrl: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3',
	enclosureType: 'audio/mpeg',
	alternateEnclosures: [],
	transcripts: [],
};

export default class DownlinkPlugin extends Plugin {
	settings!: DownlinkSettings;

	async onload() {
		await this.loadSettings();

		this.registerView(MEDIA_PLAYER_VIEW_TYPE, (leaf) => new MediaPlayerView(leaf, this));

		this.addRibbonIcon('play-circle', 'Open Downlink player', () => {
			void this.activateMediaPlayerView();
		});

		this.addCommand({
			id: 'open-media-player',
			name: 'Open media player',
			callback: () => {
				void this.activateMediaPlayerView();
			},
		});

		// TODO(ingestion): remove these once real feed data can be loaded into the player.
		this.addCommand({
			id: 'dev-load-test-episode-mp4',
			name: '[Dev] Load test episode (MP4)',
			callback: () => this.loadTestEpisode(TEST_EPISODE_MP4),
		});
		this.addCommand({
			id: 'dev-load-test-episode-hls',
			name: '[Dev] Load test episode (HLS)',
			callback: () => this.loadTestEpisode(TEST_EPISODE_HLS),
		});
		this.addCommand({
			id: 'dev-load-test-episode-audio',
			name: '[Dev] Load test episode (Audio)',
			callback: () => this.loadTestEpisode(TEST_EPISODE_AUDIO),
		});

		this.addSettingTab(new DownlinkSettingTab(this.app, this));
	}

	onunload() {}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, (await this.loadData()) as Partial<DownlinkSettings>);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	private async activateMediaPlayerView(): Promise<WorkspaceLeaf | null> {
		const [existingLeaf] = this.app.workspace.getLeavesOfType(MEDIA_PLAYER_VIEW_TYPE);
		if (existingLeaf) {
			await this.app.workspace.revealLeaf(existingLeaf);
			return existingLeaf;
		}

		const leaf = this.app.workspace.getRightLeaf(false);
		if (!leaf) return null;

		await leaf.setViewState({ type: MEDIA_PLAYER_VIEW_TYPE, active: true });
		await this.app.workspace.revealLeaf(leaf);
		return leaf;
	}

	private async loadTestEpisode(episode: PodcastEpisode): Promise<void> {
		const leaf = await this.activateMediaPlayerView();
		const view = leaf?.view;
		if (view instanceof MediaPlayerView) {
			view.loadEpisode(episode);
		}
	}
}
