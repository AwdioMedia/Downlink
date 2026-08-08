import { Events, Notice, Plugin, TFile, TFolder, WorkspaceLeaf } from 'obsidian';
import { MediaPlayerView, MEDIA_PLAYER_VIEW_TYPE } from './ui/media-player-view';
import { DownlinkDashboardView, DOWNLINK_DASHBOARD_VIEW_TYPE } from './ui/dashboard-view';
import { AddFeedModal } from './ui/add-feed-modal';
import { registerFeedFolderContextMenu } from './ui/feed-folder-menu';
import { registerFolderBadges } from './ui/folder-badges';
import { registerChannelNoteTabIcons } from './ui/channel-note-tab-icon';
import { registerActiveNoteSync, syncNoteToPlayer } from './ui/active-note-sync';
import { promptStopMonitoring, registerChannelNoteDeleteGuard } from './ui/channel-note-delete-guard';
import { DownlinkActivityLogData, DownlinkFeedRegistryData, DownlinkManifest, PodcastEpisode } from './types';
import { DEFAULT_SETTINGS, DownlinkSettings, DownlinkSettingTab } from './settings';
import { DownlinkManifestStore } from './manifest';
import { DownlinkFeedRegistry } from './feeds/feed-registry';
import { DownlinkActivityLog } from './feeds/activity-log';
import { refreshDueFeeds, SCHEDULER_TICK_MINUTES } from './feeds/refresh-scheduler';

interface DownlinkData {
	settings: DownlinkSettings;
	manifest: DownlinkManifest;
	feeds: DownlinkFeedRegistryData;
	activity: DownlinkActivityLogData;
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
	feedRegistry!: DownlinkFeedRegistry;
	activityLog!: DownlinkActivityLog;
	/** Fires 'data-changed' after any manifest/feed/activity mutation is persisted; the dashboard view listens for this. */
	events = new Events();

	async onload() {
		const data = await this.loadPluginData();
		this.settings = data.settings;
		this.manifestStore = new DownlinkManifestStore(data.manifest, this.app.vault, this.app.metadataCache, () =>
			this.savePluginData(),
		);
		this.feedRegistry = new DownlinkFeedRegistry(data.feeds, () => this.savePluginData());
		this.activityLog = new DownlinkActivityLog(data.activity, () => this.savePluginData());

		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				if (file instanceof TFile) void this.manifestStore.handleRename(file.path, oldPath);
				else if (file instanceof TFolder) void this.feedRegistry.handleFolderRename(file.path, oldPath);
			}),
		);

		registerFeedFolderContextMenu(this);
		registerFolderBadges(this);
		registerChannelNoteTabIcons(this);
		registerActiveNoteSync(this);
		registerChannelNoteDeleteGuard(this);

		// Repairs manifest entries against moves made while Obsidian was closed (external sync, OS-level moves),
		// then refreshes any feed that's due (covers "Obsidian just opened" — feeds refreshed recently are
		// skipped, see refresh-scheduler.ts).
		this.app.workspace.onLayoutReady(() => {
			void this.manifestStore.reconcile();
			void refreshDueFeeds(this);
		});

		// Recurring check for due feeds, so subscriptions stay current for as long as Obsidian stays open
		// (not just at startup). registerInterval hands cleanup to the Plugin base class on unload.
		this.registerInterval(window.setInterval(() => void refreshDueFeeds(this), SCHEDULER_TICK_MINUTES * 60 * 1000));

		this.registerView(MEDIA_PLAYER_VIEW_TYPE, (leaf) => new MediaPlayerView(leaf, this));
		this.registerView(DOWNLINK_DASHBOARD_VIEW_TYPE, (leaf) => new DownlinkDashboardView(leaf, this));

		this.addRibbonIcon('satellite-dish', 'Open Downlink dashboard', () => {
			void this.activateDashboardView();
		});

		this.addCommand({
			id: 'open-dashboard',
			name: 'Open dashboard',
			callback: () => {
				void this.activateDashboardView();
			},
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

		this.addCommand({
			id: 'add-feed',
			name: 'Add new feed',
			callback: () => new AddFeedModal(this.app, this).open(),
		});

		this.addSettingTab(new DownlinkSettingTab(this.app, this));
	}

	onunload() {}

	async loadPluginData(): Promise<DownlinkData> {
		const stored = (await this.loadData()) as Partial<DownlinkData> | null;
		return {
			settings: Object.assign({}, DEFAULT_SETTINGS, stored?.settings),
			manifest: stored?.manifest ?? {},
			feeds: stored?.feeds ?? {},
			activity: stored?.activity ?? [],
		};
	}

	async savePluginData(): Promise<void> {
		const data: DownlinkData = {
			settings: this.settings,
			manifest: this.manifestStore.toJSON(),
			feeds: this.feedRegistry.toJSON(),
			activity: this.activityLog.toJSON(),
		};
		await this.saveData(data);
		this.events.trigger('data-changed');
	}

	async saveSettings(): Promise<void> {
		await this.savePluginData();
	}

	private async repairManifest(): Promise<void> {
		const { repaired, missing } = await this.manifestStore.reconcile();

		// A missing channel note whose feed is still registered predates the delete guard (or
		// was deleted while Obsidian was closed, so no 'delete' event ever fired for it) — route
		// it through the same confirmation prompt rather than leaving it orphaned indefinitely.
		for (const downlinkId of missing) {
			const entry = this.manifestStore.get(downlinkId);
			if (!entry) continue;
			if (entry.contentType !== 'podcast-show' && entry.contentType !== 'youtube-channel') continue;

			const feed = this.feedRegistry.getByChannelNoteDownlinkId(entry.downlinkId);
			if (feed) promptStopMonitoring(this, feed, entry);
		}

		// A feed whose channelNoteDownlinkId doesn't resolve to any manifest entry at all is a
		// step further gone than "missing" above — its tracking record isn't just pointing at a
		// vanished file, it's gone entirely (e.g. left behind by the now-fixed bug where a
		// duplicate feed's note got paired with the wrong feed via a shared feedUrl). Same prompt,
		// just nothing left in the manifest to also unregister.
		let orphanedFeedCount = 0;
		for (const feed of Object.values(this.feedRegistry.toJSON())) {
			if (this.manifestStore.get(feed.channelNoteDownlinkId)) continue;
			promptStopMonitoring(this, feed, undefined);
			orphanedFeedCount++;
		}

		if (repaired.length === 0 && missing.length === 0 && orphanedFeedCount === 0) {
			new Notice('Downlink: all tracked notes are where expected.');
			return;
		}
		new Notice(
			`Downlink: repaired ${repaired.length} moved note(s), ${missing.length} could not be found` +
				(orphanedFeedCount > 0 ? `, ${orphanedFeedCount} orphaned feed(s) found` : '') +
				'.',
		);
	}

	private async activateDashboardView(): Promise<WorkspaceLeaf | null> {
		const [existingLeaf] = this.app.workspace.getLeavesOfType(DOWNLINK_DASHBOARD_VIEW_TYPE);
		if (existingLeaf) {
			await this.app.workspace.revealLeaf(existingLeaf);
			return existingLeaf;
		}

		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.setViewState({ type: DOWNLINK_DASHBOARD_VIEW_TYPE, active: true });
		await this.app.workspace.revealLeaf(leaf);
		return leaf;
	}

	private async activateMediaPlayerView(): Promise<WorkspaceLeaf | null> {
		// Captured before any reveal/focus changes below, so it reflects what the user was
		// actually looking at when they asked for the player, not wherever focus lands after.
		const activeFile = this.app.workspace.getActiveFile();

		const [existingLeaf] = this.app.workspace.getLeavesOfType(MEDIA_PLAYER_VIEW_TYPE);
		if (existingLeaf) {
			await this.app.workspace.revealLeaf(existingLeaf);
			if (activeFile) syncNoteToPlayer(this, activeFile);
			return existingLeaf;
		}

		const leaf = this.app.workspace.getRightLeaf(false);
		if (!leaf) return null;

		await leaf.setViewState({ type: MEDIA_PLAYER_VIEW_TYPE, active: true });
		await this.app.workspace.revealLeaf(leaf);
		if (activeFile) syncNoteToPlayer(this, activeFile);
		return leaf;
	}

	private async loadTestEpisode(episode: PodcastEpisode, channelImageUrl?: string): Promise<void> {
		const leaf = await this.activateMediaPlayerView();
		const view = leaf?.view;
		if (view instanceof MediaPlayerView) {
			view.loadEpisode(episode, { channelImageUrl });
		}
	}
}
