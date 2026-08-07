import { Notice, Plugin, TFile, WorkspaceLeaf } from 'obsidian';
import { MediaPlayerView, MEDIA_PLAYER_VIEW_TYPE } from './ui/media-player-view';
import { DownlinkManifest, PodcastEpisode } from './types';
import { DEFAULT_SETTINGS, DownlinkSettings, DownlinkSettingTab } from './settings';
import { DownlinkManifestStore } from './manifest';

interface DownlinkData {
	settings: DownlinkSettings;
	manifest: DownlinkManifest;
}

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
	manifestStore!: DownlinkManifestStore;

	async onload() {
		const data = await this.loadPluginData();
		this.settings = data.settings;
		this.manifestStore = new DownlinkManifestStore(data.manifest, this.app.vault, this.app.metadataCache, () =>
			this.savePluginData(),
		);

		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				if (file instanceof TFile) void this.manifestStore.handleRename(file.path, oldPath);
			}),
		);

		// Repairs manifest entries against moves made while Obsidian was closed (external sync, OS-level moves).
		this.app.workspace.onLayoutReady(() => {
			void this.manifestStore.reconcile();
		});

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

		this.addCommand({
			id: 'repair-manifest',
			name: 'Repair note tracking',
			callback: () => void this.repairManifest(),
		});

		this.addSettingTab(new DownlinkSettingTab(this.app, this));
	}

	onunload() {}

	async loadPluginData(): Promise<DownlinkData> {
		const stored = (await this.loadData()) as Partial<DownlinkData> | null;
		return {
			settings: Object.assign({}, DEFAULT_SETTINGS, stored?.settings),
			manifest: stored?.manifest ?? {},
		};
	}

	async savePluginData(): Promise<void> {
		const data: DownlinkData = { settings: this.settings, manifest: this.manifestStore.toJSON() };
		await this.saveData(data);
	}

	async saveSettings(): Promise<void> {
		await this.savePluginData();
	}

	private async repairManifest(): Promise<void> {
		const { repaired, missing } = await this.manifestStore.reconcile();
		if (repaired.length === 0 && missing.length === 0) {
			new Notice('Downlink: all tracked notes are where expected.');
			return;
		}
		new Notice(`Downlink: repaired ${repaired.length} moved note(s), ${missing.length} could not be found.`);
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
