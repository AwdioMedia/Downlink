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

		// MUST come before the onLayoutReady() block below. When the workspace layout is already
		// ready — i.e. the plugin is enabled or reloaded mid-session, rather than loaded at app
		// startup — Obsidian runs an onLayoutReady callback synchronously and immediately, right
		// where it's registered. Registering views after that point meant initMediaPlayerLeaf()
		// ran while 'downlink-media-player' was still unknown to the view registry, so Obsidian
		// had no creator to build the view with and left the leaf as a blank 'empty' one (a new
		// stray "New tab" in the sidebar per reload). At cold start the callback is queued
		// instead of run inline, which is why this only ever broke on reload.
		this.registerView(MEDIA_PLAYER_VIEW_TYPE, (leaf) => new MediaPlayerView(leaf, this));
		this.registerView(DOWNLINK_DASHBOARD_VIEW_TYPE, (leaf) => new DownlinkDashboardView(leaf, this));

		// Repairs manifest entries against moves made while Obsidian was closed (external sync, OS-level moves),
		// then refreshes any feed that's due (covers "Obsidian just opened" — feeds refreshed recently are
		// skipped, see refresh-scheduler.ts).
		this.app.workspace.onLayoutReady(() => {
			void this.manifestStore.reconcile();
			void refreshDueFeeds(this);
			void this.initMediaPlayerLeaf();
		});

		// Recurring check for due feeds, so subscriptions stay current for as long as Obsidian stays open
		// (not just at startup). registerInterval hands cleanup to the Plugin base class on unload.
		this.registerInterval(window.setInterval(() => void refreshDueFeeds(this), SCHEDULER_TICK_MINUTES * 60 * 1000));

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

	// Deliberately does not detach our leaves here. Obsidian backfills a sidebar tab group with
	// its own native blank "Empty" pane whenever detaching leaves it with zero tabs — since
	// onunload() fires identically on every reload (not just a real user-initiated disable),
	// detaching here was spawning one of those native blank panes per reload, and — being a
	// genuine Obsidian-native leaf, not tagged with our view type — nothing afterward could find
	// or clean it up. Obsidian's own core plugins (Properties, Backlinks) follow the same
	// find-or-create-on-layout-ready pattern via ensureSideLeaf and likewise never detach on
	// ordinary unload, only from a user-initiated-disable hook that isn't available to community
	// plugins — so leaving the leaf in place and reusing it via ensureSideLeaf next load is the
	// correct behavior, not a leak.
	onunload() {}

	async loadPluginData(): Promise<DownlinkData> {
		const stored = (await this.loadData()) as Partial<DownlinkData> | null;
		const settings: DownlinkSettings = Object.assign({}, DEFAULT_SETTINGS, stored?.settings);

		// The YouTube key briefly lived in settings as plaintext before moving to Obsidian's
		// keychain. Object.assign carries unknown keys straight through, so it would otherwise sit
		// in data.json — a synced, unencrypted file — indefinitely. Dropped rather than migrated:
		// writing to a user's keychain unprompted isn't Downlink's call, and re-linking is one
		// click in Settings → Downlink → YouTube.
		delete (settings as unknown as Record<string, unknown>).youtubeApiKey;

		return {
			settings,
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

		// ensureSideLeaf finds-or-creates (unlike getRightLeaf, which always creates a fresh
		// leaf — using that unconditionally on every reload/startup was minting a new sidebar
		// tab each time, orphaning the previous one as a blank "new tab" icon once its view
		// detached on unload).
		const leaf = await this.app.workspace.ensureSideLeaf(MEDIA_PLAYER_VIEW_TYPE, 'right', {
			active: true,
			reveal: true,
		});

		if (activeFile) syncNoteToPlayer(this, activeFile);
		return leaf;
	}

	/**
	 * Makes sure a media player leaf exists in the right sidebar, without revealing/focusing it —
	 * called on every startup (onLayoutReady) so the player is always available for active-note-sync
	 * to populate and for a user to switch to, without needing to run "Open media player" every
	 * session. A no-op once a leaf already exists (e.g. Obsidian's own layout restore already
	 * brought one back, or this already ran earlier this session) — see activateMediaPlayerView's
	 * comment above for why ensureSideLeaf specifically, not getRightLeaf, matters here.
	 *
	 * With both active and reveal false, Obsidian's own ensureSideLeaf implementation skips ever
	 * calling loadIfDeferred() on the leaf it finds-or-creates, so force that here.
	 */
	private async ensureMediaPlayerLeaf(): Promise<WorkspaceLeaf | null> {
		const leaf = await this.app.workspace.ensureSideLeaf(MEDIA_PLAYER_VIEW_TYPE, 'right', {
			active: false,
			reveal: false,
		});

		await leaf.loadIfDeferred();

		// Self-heal: ensureSideLeaf can hand back a leaf that never became our view. Obsidian
		// rebuilds every leaf of a given type whenever that type is registered or unregistered,
		// and that rebuild is asynchronous and unawaited — it swaps the leaf to an empty view
		// first, then restores the real one. A leaf caught mid-rebuild reports "empty", which
		// both hides it from ensureSideLeaf's getLeavesOfType() lookup and defeats its internal
		// type check, so the state has to be (re)applied explicitly.
		if (leaf.view.getViewType() !== MEDIA_PLAYER_VIEW_TYPE) {
			await leaf.setViewState({ type: MEDIA_PLAYER_VIEW_TYPE, active: false });
		}

		// Still not ours: this leaf is a dead blank pane, and ensureSideLeaf only ever returns
		// either an existing leaf of our type or one it just created — so this is one we created.
		// Detach it rather than leaving it behind as a stray "New tab" in the sidebar, which is
		// the exact symptom this whole path exists to avoid.
		if (leaf.view.getViewType() !== MEDIA_PLAYER_VIEW_TYPE) {
			leaf.detach();
			throw new Error(
				`media player leaf ended up showing "${leaf.view.getViewType()}" instead of "${MEDIA_PLAYER_VIEW_TYPE}"`,
			);
		}

		return leaf;
	}

	/**
	 * ensureMediaPlayerLeaf() alone leaves a freshly-created (or freshly-restored) leaf empty:
	 * the view's loaded episode/channel is in-memory only, never persisted, and active-note-sync
	 * only syncs in response to a 'file-open' event — which doesn't fire here, since whatever
	 * note was already active when Obsidian launched opened before this leaf existed to receive
	 * it. So on startup specifically, sync explicitly to whatever's already active.
	 *
	 * Wrapped in try/catch because this is invoked as `void this.initMediaPlayerLeaf()` from
	 * onLayoutReady — an unhandled rejection there is silently swallowed (never surfaced to the
	 * console in a way that's easy to notice), which previously let leaf-creation failures go
	 * completely undiagnosed. Surface it loudly instead: a failure here is exactly the kind of
	 * thing that leaves a leaf half-created (e.g. Obsidian backfilling a blank pane) with no
	 * trace of why.
	 */
	private async initMediaPlayerLeaf(): Promise<void> {
		try {
			await this.ensureMediaPlayerLeaf();
			const activeFile = this.app.workspace.getActiveFile();
			if (activeFile) syncNoteToPlayer(this, activeFile);
		} catch (err) {
			console.error('[Downlink] Failed to initialize the media player leaf on startup:', err);
			new Notice('Downlink: failed to set up the media player. See console for details.');
		}
	}

	private async loadTestEpisode(episode: PodcastEpisode, channelImageUrl?: string): Promise<void> {
		const leaf = await this.activateMediaPlayerView();
		const view = leaf?.view;
		if (view instanceof MediaPlayerView) {
			view.loadEpisode(episode, { channelImageUrl });
		}
	}
}
