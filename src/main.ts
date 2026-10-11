import { Events, Notice, Plugin, TFile, TFolder, WorkspaceLeaf } from 'obsidian';
import { LEGACY_MEDIA_PLAYER_VIEW_TYPE, PreviewView, PREVIEW_VIEW_TYPE } from './ui/preview-view';
import { DownlinkDashboardView, DOWNLINK_DASHBOARD_VIEW_TYPE } from './ui/dashboard-view';
import { REVIEW_UPDATES_VIEW_TYPE, ReviewRequest, ReviewUpdatesView } from './ui/review-updates-view';
import { AddFeedModal } from './ui/add-feed-modal';
import { AddNetworkModal } from './ui/add-network-modal';
import { registerFeedFolderContextMenu } from './ui/feed-folder-menu';
import { openPluginSettings } from './ui/plugin-settings';
import { registerFileExplorerBehaviors } from './ui/file-explorer';
import { registerChannelNoteTabIcons } from './ui/channel-note-tab-icon';
import { registerFolderNoteTitles } from './ui/folder-note-title';
import { registerGraphNoteTitles } from './ui/graph-note-titles';
import { registerActiveNoteSync, syncNoteToPreview } from './ui/active-note-sync';
import { promptStopMonitoring, registerChannelNoteDeleteGuard } from './ui/channel-note-delete-guard';
import { registerViewPlacement } from './ui/view-placement';
import {
	DownlinkActivityLogData,
	DownlinkFeed,
	DownlinkFeedRegistryData,
	DownlinkManifest,
	PodcastEpisode,
} from './types';
import { DEFAULT_SETTINGS, DownlinkSettings, DownlinkSettingTab } from './settings';
import { DownlinkManifestStore } from './manifest';
import { loadDataFile } from './data-file';
import { DownlinkFeedRegistry } from './feeds/feed-registry';
import { DownlinkActivityLog } from './feeds/activity-log';
import { DownlinkYouTubeApiHealth, YouTubeApiHealthData } from './feeds/youtube-api-health';
import { setYouTubeApiReporter } from './feeds/youtube-api';
import { clearYouTubeAccessToken } from './feeds/youtube-oauth';
import { probeVideoCaptions } from './feeds/youtube-captions';
import { resetIngestedCaptions } from './feeds/caption-sync';
import { DownlinkPodcastIndexHealth } from './feeds/podcast-index-health';
import { setPodcastIndexReporter } from './feeds/podcast-index';
import { setDownlinkVersion } from './feeds/user-agent';
import { refreshAllFeeds, refreshDueFeeds, SCHEDULER_TICK_MINUTES } from './feeds/refresh-scheduler';
import { migrateChannelNotesIntoFeedFolders } from './feeds/migrate-folder-notes';
import { backfillFeedAddedDates } from './feeds/backfill-added-dates';
import { claimChaptersCssClasses } from './feeds/claim-chapters-css-class';
import { syncNoteDates } from './feeds/note-dates';
import { MediaDownloadQueue, sweepPartials } from './feeds/media-downloads';

interface DownlinkData {
	settings: DownlinkSettings;
	manifest: DownlinkManifest;
	feeds: DownlinkFeedRegistryData;
	activity: DownlinkActivityLogData;
	/** Today's YouTube Data API quota spend and the outcome of the last call — see the dashboard's
	 *  health tile, which is the only thing that reads it. */
	youtubeApi: YouTubeApiHealthData;
	/** The retired `channelNotesFolder` setting, if this vault still carries one — the only trace
	 *  left of the shared channel-notes folder, and what tells the migration where to look. */
	legacyChannelNotesFolder?: string;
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

// An audio show with a video alternate — the shape the Preview panel's audio/video toggle exists for,
// and the only one that renders it.
const TEST_EPISODE_BOTH: PodcastEpisode = {
	title: '[Dev] Audio + video test episode',
	guid: 'downlink-dev-both',
	enclosureUrl: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3',
	enclosureType: 'audio/mpeg',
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
	youtubeApiHealth!: DownlinkYouTubeApiHealth;
	/**
	 * Whether the metadata cache has finished its initial indexing — the gate the episode↔video pass
	 * waits on before it reads anything (see episode-video-link.ts). True from the start when the
	 * plugin loads into a workspace already laid out (a mid-session enable, where indexing finished
	 * at app start); at a cold start it waits for the cache's first `resolved`.
	 */
	metadataCacheResolved = false;
	/**
	 * Fires 'data-changed' after any manifest/feed/activity mutation is persisted; the dashboard view
	 * listens for this. The one thing that triggers it without a save is the Podcast Index health
	 * record below, which has nothing to persist.
	 */
	events = new Events();
	/**
	 * Whether the Podcast Index search service is answering. Constructed here rather than in onload
	 * because it loads nothing: the record is in memory and never reaches data.json — see
	 * podcast-index-health.ts.
	 */
	podcastIndexHealth = new DownlinkPodcastIndexHealth(() => this.events.trigger('data-changed'));
	/**
	 * The one lane every media download goes through — see media-downloads.ts. In memory only; what it
	 * holds is an in-flight request, which `register` below tears down on unload so a reload mid-file
	 * doesn't leave a stream writing into a folder the old instance owned.
	 */
	mediaDownloads = new MediaDownloadQueue();

	async onload() {
		const data = await this.loadPluginData();
		this.settings = data.settings;
		this.manifestStore = new DownlinkManifestStore(
			data.manifest,
			this.app.vault,
			this.app.metadataCache,
			this.app.fileManager,
			() => this.savePluginData(),
		);
		this.feedRegistry = new DownlinkFeedRegistry(data.feeds, () => this.savePluginData());
		this.activityLog = new DownlinkActivityLog(data.activity, () => this.savePluginData());
		this.youtubeApiHealth = new DownlinkYouTubeApiHealth(data.youtubeApi, () => this.savePluginData());

		// Outbound requests identify themselves as Downlink; the version is only knowable from here.
		setDownlinkVersion(this.manifest.version);

		// The API client is stateless and reports here rather than accumulating anything of its own.
		setYouTubeApiReporter({
			call: (units) => this.youtubeApiHealth.recordCall(units),
			error: (kind, message) => this.youtubeApiHealth.recordError(kind, message),
		});
		setPodcastIndexReporter({
			success: () => this.podcastIndexHealth.recordSearch(),
			error: (kind, message) => this.podcastIndexHealth.recordError(kind, message),
		});

		// Before the refresh below can run. Already true when the layout is: a mid-session enable, where
		// the cache finished indexing at app start and 'resolved' won't fire again until a file changes.
		this.metadataCacheResolved = this.app.workspace.layoutReady;
		this.registerEvent(
			this.app.metadataCache.on('resolved', () => {
				this.metadataCacheResolved = true;
			}),
		);

		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				if (file instanceof TFile) void this.manifestStore.handleRename(file.path, oldPath);
				else if (file instanceof TFolder) {
					void this.feedRegistry.handleFolderRename(file.path, oldPath);
					// Both, not either: the registry follows the feed's own folder, while the manifest
					// has to follow every note *under* it. Obsidian fires this once for the folder and
					// never for its descendants, so a renamed season/year/Playlists subfolder strands
					// its notes — and the next refresh re-creates every one as a duplicate.
					void this.manifestStore.handleFolderRename(file.path, oldPath);
				}
			}),
		);

		this.register(() => this.mediaDownloads.abortAll());

		registerFeedFolderContextMenu(this);
		registerFileExplorerBehaviors(this);
		registerChannelNoteTabIcons(this);
		registerFolderNoteTitles(this);
		registerGraphNoteTitles(this);
		registerActiveNoteSync(this);
		registerChannelNoteDeleteGuard(this);

		// MUST come before the onLayoutReady() block below. When the workspace layout is already
		// ready — i.e. the plugin is enabled or reloaded mid-session, rather than loaded at app
		// startup — Obsidian runs an onLayoutReady callback synchronously and immediately, right
		// where it's registered. Registering views after that point meant initPreviewLeaf()
		// ran while 'downlink-preview' was still unknown to the view registry, so Obsidian
		// had no creator to build the view with and left the leaf as a blank 'empty' one (a new
		// stray "New tab" in the sidebar per reload). At cold start the callback is queued
		// instead of run inline, which is why this only ever broke on reload.
		this.registerView(PREVIEW_VIEW_TYPE, (leaf) => new PreviewView(leaf, this));
		this.registerView(DOWNLINK_DASHBOARD_VIEW_TYPE, (leaf) => new DownlinkDashboardView(leaf, this));
		this.registerView(REVIEW_UPDATES_VIEW_TYPE, (leaf) => new ReviewUpdatesView(leaf, this));

		// After the registerView calls, for the same reason they come before onLayoutReady: this
		// registers an onLayoutReady callback of its own, which runs synchronously on a mid-session
		// reload, and a view it sends home is reopened through activate*, which needs the creator.
		registerViewPlacement(this);

		// Repairs manifest entries against moves made while Obsidian was closed (external sync, OS-level moves),
		// then refreshes any feed that's due (covers "Obsidian just opened" — feeds refreshed recently are
		// skipped, see refresh-scheduler.ts).
		//
		// Sequential, because each step depends on the one before it: reconcile finds where the notes
		// actually are, the migration moves the channel notes it found into their feed folders, and only
		// then does a refresh write to them.
		this.app.workspace.onLayoutReady(() => {
			void (async () => {
				await this.manifestStore.reconcile();
				// Two records can't own one file. Before the refresh, and before any picker draws off the
				// manifest; the pinned ids are the feeds' own channel notes, which no dedupe may drop.
				await this.manifestStore.dropShadowedEntries(this.pinnedManifestIds());
				if (data.legacyChannelNotesFolder) {
					await migrateChannelNotesIntoFeedFolders(this, data.legacyChannelNotesFolder);
				}
				// After the migration, since it reads the feed folders the migration may have just
				// filled in, and before the refresh, so the dashboard's "Date added" sort is right
				// the first time it's drawn rather than after the next startup.
				await backfillFeedAddedDates(this);
				// Also before the refresh, and for a related reason: a refresh reaches only the
				// episodes still inside a feed's window, so this is the only thing that will ever
				// give the back catalogue's chapters tables the class styles.css reaches them
				// through. Runs at most once per vault.
				await claimChaptersCssClasses(this);
				// A download cut short by a quit or a reload leaves a partial under the plugin's own folder;
				// nothing resumes one, so every one found here is dead. Before the refresh that may start
				// the next.
				await sweepPartials(this);
				await refreshDueFeeds(this);
			})();
			this.closeLegacyPlayerLeaves();
			void this.initPreviewLeaf();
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

		// Always offered, never gated behind having something pending: a command that disappears when
		// there's nothing to review is harder to find than one that opens and says so.
		this.addCommand({
			id: 'review-updates',
			name: 'Review updates',
			callback: () => {
				void this.activateReviewUpdatesView();
			},
		});

		this.addCommand({
			id: 'open-preview',
			name: 'Open preview',
			callback: () => {
				void this.activatePreviewView();
			},
		});

		this.addCommand({
			id: 'open-settings',
			name: 'Open settings',
			callback: () => openPluginSettings(this.app, this.manifest.id),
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
			id: 'dev-load-test-episode-both',
			name: '[Dev] Load test episode (Audio + video)',
			callback: () => this.loadTestEpisode(TEST_EPISODE_BOTH),
		});
		// Every caption track the active video has, and whether each downloads — the check the caption
		// pass's rules were written against, run on the user's own channel. Console only; see
		// probeVideoCaptions for the cost.
		this.addCommand({
			id: 'dev-probe-captions',
			name: '[Dev] Probe captions for the active video note',
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const entry = file ? this.manifestStore.getByPath(file.path) : undefined;
				if (entry?.contentType !== 'youtube-video') return false;
				if (!checking) void this.probeCaptions(entry.sourceId);
				return true;
			},
		});
		// Takes back every caption section the pass wrote for a channel and forgets what it recorded, so
		// the next refresh ingests them again under whatever rule changed — see resetIngestedCaptions.
		// Aimed by the active note: any of the channel's notes will do.
		this.addCommand({
			id: 'dev-reset-captions',
			name: '[Dev] Reset ingested captions for the active channel',
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const entry = file ? this.manifestStore.getByPath(file.path) : undefined;
				const feed = entry ? this.feedRegistry.getByFeedUrl(entry.feedUrl) : undefined;
				if (feed?.type !== 'youtube') return false;
				if (!checking) void this.resetCaptions(feed);
				return true;
			},
		});

		this.addCommand({
			id: 'repair-manifest',
			name: 'Repair note tracking',
			callback: () => void this.repairManifest(),
		});

		this.addCommand({
			id: 'sync-created-dates',
			name: 'Set note dates from publication dates',
			callback: () => void syncNoteDates(this),
		});

		this.addCommand({
			id: 'refresh-all-feeds',
			name: 'Refresh all feeds',
			callback: () => void refreshAllFeeds(this),
		});

		this.addCommand({
			id: 'add-feed',
			name: 'Add new feed',
			callback: () => new AddFeedModal(this.app, this).open(),
		});

		this.addCommand({
			id: 'add-podcast-network',
			name: 'Add new podcast network',
			callback: () => new AddNetworkModal(this.app, this).open(),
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
	onunload() {
		// The reporter closes over this plugin instance, so a reload would otherwise leave the API
		// client feeding quota into the outgoing one. Flush first: successful calls save on a
		// debounce, and there's no later write left to carry a pending one.
		this.youtubeApiHealth.flush();
		setYouTubeApiReporter(undefined);
		// Nothing to flush for this one: the record is in memory and goes with the plugin.
		setPodcastIndexReporter(undefined);
		// The access token closes over nothing, but a reload shouldn't inherit one either.
		clearYouTubeAccessToken();
	}

	async loadPluginData(): Promise<DownlinkData> {
		// Not this.loadData(): that can't tell a damaged file from an absent one. See src/data-file.ts.
		const stored = (await loadDataFile(this)) as Partial<DownlinkData> | null;
		const settings: DownlinkSettings = Object.assign({}, DEFAULT_SETTINGS, stored?.settings);

		// The YouTube key briefly lived in settings as plaintext before moving to Obsidian's
		// keychain. Object.assign carries unknown keys straight through, so it would otherwise sit
		// in data.json — a synced, unencrypted file — indefinitely. Dropped rather than migrated:
		// writing to a user's keychain unprompted isn't Downlink's call, and re-linking is one
		// click in Settings → Downlink → YouTube.
		delete (settings as unknown as Record<string, unknown>).youtubeApiKey;

		// Same story for the shared channel-notes folder, which channel notes have moved out of and
		// into their own feed's folder (see src/feeds/folder-note.ts). Read out before it's dropped:
		// it's what the one-time migration needs to know where those notes are, and dropping it here
		// is what guarantees the migration runs at most once per vault.
		const legacyChannelNotesFolder = (settings as unknown as Record<string, unknown>).channelNotesFolder;
		delete (settings as unknown as Record<string, unknown>).channelNotesFolder;

		return {
			settings,
			manifest: stored?.manifest ?? {},
			feeds: stored?.feeds ?? {},
			activity: stored?.activity ?? [],
			youtubeApi: { unitsUsed: 0, ...stored?.youtubeApi },
			legacyChannelNotesFolder: typeof legacyChannelNotesFolder === 'string' ? legacyChannelNotesFolder : undefined,
		};
	}

	async savePluginData(): Promise<void> {
		const data: DownlinkData = {
			settings: this.settings,
			manifest: this.manifestStore.toJSON(),
			feeds: this.feedRegistry.toJSON(),
			activity: this.activityLog.toJSON(),
			youtubeApi: this.youtubeApiHealth.toJSON(),
		};
		await this.saveData(data);
		this.events.trigger('data-changed');
	}

	async saveSettings(): Promise<void> {
		await this.savePluginData();
	}

	private async probeCaptions(videoId: string): Promise<void> {
		new Notice(`Downlink: probing captions for ${videoId}…`);
		try {
			const lines = await probeVideoCaptions(this, videoId);
			// debug rather than log: the plugin guidelines allow only warn, error and debug, and this is a
			// probe rather than a warning. It shows under the console's "Verbose" level.
			console.debug(`[Downlink] Caption probe for ${videoId}\n${lines.join('\n')}`);
			new Notice(`Downlink: ${lines[0] ?? 'no answer'} — details in the developer console (Verbose level).`, 8000);
		} catch (error) {
			console.error('[Downlink] Caption probe failed:', error);
			new Notice(`Downlink: caption probe failed — ${error instanceof Error ? error.message : String(error)}`, 10000);
		}
	}

	private async resetCaptions(feed: DownlinkFeed): Promise<void> {
		try {
			const { sectionsRemoved, entriesReset } = await resetIngestedCaptions(this, feed);
			new Notice(
				`Downlink: reset captions for "${feed.title}" — removed ${sectionsRemoved} transcript section(s) and forgot ` +
					`${entriesReset} video(s). The next refresh ingests them again.`,
				10000,
			);
		} catch (error) {
			console.error('[Downlink] Caption reset failed:', error);
			new Notice(`Downlink: caption reset failed — ${error instanceof Error ? error.message : String(error)}`, 10000);
		}
	}

	/** The manifest ids no repair may drop: each feed's own channel note, which the feed holds by id. */
	private pinnedManifestIds(): ReadonlySet<string> {
		return new Set(Object.values(this.feedRegistry.toJSON()).map((feed) => feed.channelNoteDownlinkId));
	}

	private async repairManifest(): Promise<void> {
		const { repaired, missing } = await this.manifestStore.reconcile();
		const dropped = await this.manifestStore.dropShadowedEntries(this.pinnedManifestIds());
		// Records whose path held a note that isn't theirs — the user's own `index.md`, say — dropped by
		// reconcile just now or by any refresh since the count was last taken. The note was left alone.
		const disowned = this.manifestStore.takeDisownedCount();
		// Two records can't own one source either. The twins a doubled refresh left behind go to the trash
		// rather than being deleted, and the channels they came from are told to rebuild their playlist
		// links, which were pointing at the twin that just went — see DownlinkFeed.rebuildPlaylistMembership.
		const duplicates = await this.manifestStore.dropDuplicateItems(this.app.fileManager);
		for (const feedUrl of duplicates.feedUrls) {
			const feed = this.feedRegistry.getByFeedUrl(feedUrl);
			if (feed?.type !== 'youtube') continue;
			feed.rebuildPlaylistMembership = true;
			await this.feedRegistry.update(feed);
		}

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

		if (
			repaired.length === 0 &&
			missing.length === 0 &&
			orphanedFeedCount === 0 &&
			dropped.length === 0 &&
			disowned === 0 &&
			duplicates.trashed === 0
		) {
			new Notice('Downlink: all tracked notes are where expected.');
			return;
		}
		new Notice(
			`Downlink: repaired ${repaired.length} moved note(s), ${missing.length} could not be found` +
				(orphanedFeedCount > 0 ? `, ${orphanedFeedCount} orphaned feed(s) found` : '') +
				(dropped.length > 0 ? `, ${dropped.length} duplicate record(s) dropped` : '') +
				(disowned > 0 ? `, ${disowned} record(s) pointed at notes that aren't Downlink's and were dropped` : '') +
				(duplicates.trashed > 0 ? `, ${duplicates.trashed} duplicate note(s) moved to trash` : '') +
				'.',
		);
	}

	/**
	 * Opens the dashboard as a main-area tab, reusing one already open.
	 *
	 * Public because src/ui/view-placement.ts reopens the view through this when a drop lands it in a
	 * sidebar, so where a dashboard goes is decided here and nowhere else.
	 */
	async activateDashboardView(): Promise<WorkspaceLeaf | null> {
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

	/**
	 * Opens the review view, on the index or straight on one feed's updates of one kind.
	 *
	 * Public, because the dashboard's drift buttons are the other way in: they navigate here rather than
	 * collecting and opening a dialog of their own, so the fetch, the diff and the writing all live in
	 * one place. A main-area tab rather than a sidebar leaf — a side-by-side diff needs the width, which
	 * is the whole reason this stopped being a modal — and src/ui/view-placement.ts holds it there,
	 * reopening the view through this method when a drop lands it in a sidebar.
	 *
	 * An existing leaf is reused and re-loaded rather than joined by a second: two reviews open at once
	 * would each hold verdicts the other knows nothing about.
	 */
	async activateReviewUpdatesView(request?: ReviewRequest): Promise<WorkspaceLeaf | null> {
		const [existingLeaf] = this.app.workspace.getLeavesOfType(REVIEW_UPDATES_VIEW_TYPE);
		if (existingLeaf) {
			await this.app.workspace.revealLeaf(existingLeaf);
			if (existingLeaf.view instanceof ReviewUpdatesView) existingLeaf.view.load(request);
			return existingLeaf;
		}

		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.setViewState({ type: REVIEW_UPDATES_VIEW_TYPE, active: true });
		await this.app.workspace.revealLeaf(leaf);
		// After setViewState, so there's a view to point at. onOpen has already drawn the index by this
		// point; a request re-renders it into the loading state a moment later, which is the right order
		// — the view is on screen before the fetch it names starts.
		if (leaf.view instanceof ReviewUpdatesView) leaf.view.load(request);
		return leaf;
	}

	/**
	 * Drops any sidebar leaf left behind by the build that called this view "media player".
	 *
	 * The view's type id is what a saved workspace layout stores, so renaming it orphans whatever
	 * leaf that layout restores: Obsidian has no creator registered for the old id and leaves a blank
	 * pane sitting in the sidebar — the same stray "New tab" symptom ensureSideLeaf exists to avoid,
	 * except this one never goes away on its own. One detach fixes it permanently, since nothing
	 * writes the old id again. Safe to delete once no vault has opened an older build in a while.
	 */
	private closeLegacyPlayerLeaves(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(LEGACY_MEDIA_PLAYER_VIEW_TYPE)) leaf.detach();
	}

	/**
	 * Re-syncs the Preview panel to whatever note is active right now.
	 *
	 * Exists for the panel's lock: unlocking has to catch the panel up immediately, and the view can't
	 * call syncNoteToPreview itself without importing the module that imports it. A method on the
	 * plugin costs nothing — the view already holds a reference — and keeps the import one-way.
	 */
	syncPreviewToActiveNote(): void {
		const activeFile = this.app.workspace.getActiveFile();
		if (activeFile) syncNoteToPreview(this, activeFile);
	}

	/**
	 * Pushes changed skip intervals into any open Preview panel.
	 *
	 * On the plugin for the same reason syncPreviewToActiveNote is: the settings tab already holds a
	 * reference here, and routing through it keeps settings.ts from importing the view. Every leaf of
	 * the type, not just the first — a user can have the preview open in more than one sidebar.
	 */
	refreshPreviewSkipIntervals(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(PREVIEW_VIEW_TYPE)) {
			if (leaf.view instanceof PreviewView) leaf.view.updateSkipIntervals();
		}
	}

	/**
	 * Opens the preview in the right sidebar and syncs it to the active note.
	 *
	 * Public because src/ui/view-placement.ts reopens the view through this when a drop lands it in the
	 * main area: the rebuilt panel has no episode loaded, and the sync here is what fills it again.
	 */
	async activatePreviewView(): Promise<WorkspaceLeaf | null> {
		// Captured before any reveal/focus changes below, so it reflects what the user was
		// actually looking at when they asked for the preview, not wherever focus lands after.
		const activeFile = this.app.workspace.getActiveFile();

		// ensureSideLeaf finds-or-creates (unlike getRightLeaf, which always creates a fresh
		// leaf — using that unconditionally on every reload/startup was minting a new sidebar
		// tab each time, orphaning the previous one as a blank "new tab" icon once its view
		// detached on unload).
		const leaf = await this.app.workspace.ensureSideLeaf(PREVIEW_VIEW_TYPE, 'right', {
			active: true,
			reveal: true,
		});

		if (activeFile) syncNoteToPreview(this, activeFile);
		return leaf;
	}

	/**
	 * Makes sure a preview leaf exists in the right sidebar, without revealing/focusing it —
	 * called on every startup (onLayoutReady) so the preview is always available for active-note-sync
	 * to populate and for a user to switch to, without needing to run "Open preview" every
	 * session. A no-op once a leaf already exists (e.g. Obsidian's own layout restore already
	 * brought one back, or this already ran earlier this session) — see activatePreviewView's
	 * comment above for why ensureSideLeaf specifically, not getRightLeaf, matters here.
	 *
	 * With both active and reveal false, Obsidian's own ensureSideLeaf implementation skips ever
	 * calling loadIfDeferred() on the leaf it finds-or-creates, so force that here.
	 */
	private async ensurePreviewLeaf(): Promise<WorkspaceLeaf | null> {
		const leaf = await this.app.workspace.ensureSideLeaf(PREVIEW_VIEW_TYPE, 'right', {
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
		if (leaf.view.getViewType() !== PREVIEW_VIEW_TYPE) {
			await leaf.setViewState({ type: PREVIEW_VIEW_TYPE, active: false });
		}

		// Still not ours: this leaf is a dead blank pane, and ensureSideLeaf only ever returns
		// either an existing leaf of our type or one it just created — so this is one we created.
		// Detach it rather than leaving it behind as a stray "New tab" in the sidebar, which is
		// the exact symptom this whole path exists to avoid.
		if (leaf.view.getViewType() !== PREVIEW_VIEW_TYPE) {
			leaf.detach();
			throw new Error(
				`preview leaf ended up showing "${leaf.view.getViewType()}" instead of "${PREVIEW_VIEW_TYPE}"`,
			);
		}

		return leaf;
	}

	/**
	 * ensurePreviewLeaf() alone leaves a freshly-created (or freshly-restored) leaf empty:
	 * the view's loaded episode/channel is in-memory only, never persisted, and active-note-sync
	 * only syncs in response to a 'file-open' event — which doesn't fire here, since whatever
	 * note was already active when Obsidian launched opened before this leaf existed to receive
	 * it. So on startup specifically, sync explicitly to whatever's already active.
	 *
	 * Wrapped in try/catch because this is invoked as `void this.initPreviewLeaf()` from
	 * onLayoutReady — an unhandled rejection there is silently swallowed (never surfaced to the
	 * console in a way that's easy to notice), which previously let leaf-creation failures go
	 * completely undiagnosed. Surface it loudly instead: a failure here is exactly the kind of
	 * thing that leaves a leaf half-created (e.g. Obsidian backfilling a blank pane) with no
	 * trace of why.
	 */
	private async initPreviewLeaf(): Promise<void> {
		try {
			await this.ensurePreviewLeaf();
			const activeFile = this.app.workspace.getActiveFile();
			if (activeFile) syncNoteToPreview(this, activeFile);
		} catch (err) {
			console.error('[Downlink] Failed to initialize the preview leaf on startup:', err);
			new Notice('Downlink: failed to set up the preview panel. See console for details.');
		}
	}

	private async loadTestEpisode(episode: PodcastEpisode, channelImageUrl?: string): Promise<void> {
		const leaf = await this.activatePreviewView();
		const view = leaf?.view;
		if (view instanceof PreviewView) {
			view.loadEpisode(episode, { channelImageUrl });
		}
	}
}
