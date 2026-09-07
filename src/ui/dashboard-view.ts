// Downlink's landing view: subscribed-feed metrics, an "add new feed" form, the feeds list
// (with per-feed refresh/settings/open-note actions), and a recent-activity stream. Everything
// here is read from the in-memory manifest/feed-registry/activity-log (backed by data.json),
// never by scanning note YAML, so it stays cheap regardless of vault size.

import { ItemView, Menu, Notice, Scope, TFile, WorkspaceLeaf, debounce, moment, setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { addFeed } from '../feeds/add-feed';
import { refreshFeed } from '../feeds/refresh-feed';
import { PendingUpdateGroup, pendingUpdateGroups, updateActionLabel } from './update-actions';
import { getNextRefreshDueAt, refreshAllFeeds } from '../feeds/refresh-scheduler';
import { YouTubeApiErrorKind } from '../feeds/youtube-api-health';
import { FeedSettingsModal } from './feed-settings-modal';
import { onInternalLinkContextMenu, onLinkClick } from './link-clicks';
import { createNetworkPickerState, networkChoice, networkChoiceError, renderNetworkPicker } from './network-picker';
import {
	createSubfolderPickerState,
	renderSubfolderPicker,
	resetSubfolderPickerState,
	subfolderChoice,
} from './subfolder-picker';
import { promptSeasonlessStructure } from './seasonless-feed-modal';
import {
	FeedSearchSource,
	FeedSearchState,
	createFeedSearchState,
	feedSearchError,
	feedSearchValue,
	renderFeedSearch,
	resetFeedSearch,
	suspendFeedSearch,
} from './feed-search';
import { activeFeedSearchSource } from './feed-search-sources';
import { FEED_ICONS } from './file-explorer';
import { openPluginSettings } from './plugin-settings';
import { DownlinkFeed, DownlinkFeedSort, DownlinkFeedType } from '../types';
import logoDataUrl from '../../media/logo.png';

export const DOWNLINK_DASHBOARD_VIEW_TYPE = 'downlink-dashboard';

const TRACKED_ITEM_TYPES = new Set(['podcast-episode', 'youtube-video']);

/**
 * What the health tile calls each way a YouTube API call can fail — two or three words, since it
 * sits on the tile's one label line. The API's own sentence, which says what to do about it, is the
 * tile's tooltip.
 */
const YOUTUBE_ERROR_STATUS: Record<YouTubeApiErrorKind, string> = {
	quota: 'Quota exhausted',
	key: 'Key rejected',
	access: 'Access refused',
	network: 'Unreachable',
	unknown: 'Failing',
};

/** The plain field, for a feed type whose search is off — or, for YouTube, has no key to search
 *  with. "Channel ID" stays the truth there, since searching isn't on offer to explain. */
const FEED_URL_PLACEHOLDERS: Record<DownlinkFeedType, string> = {
	podcast: 'https://example.com/feed.xml',
	youtube: 'Channel ID',
};

/** What the feeds list is showing. 'all' plus one entry per feed type, so a third type would add a
 *  tab here and nothing else. */
type FeedFilter = 'all' | DownlinkFeedType;

const FEED_FILTER_TABS: { value: FeedFilter; label: string; empty: string }[] = [
	{ value: 'all', label: 'All', empty: 'No feeds yet — add one above.' },
	{ value: 'podcast', label: 'Podcasts', empty: 'No podcasts yet — add one above.' },
	{ value: 'youtube', label: 'YouTube', empty: 'No YouTube channels yet — add one above.' },
];

/**
 * The sort menu, in the order it's offered: name, then date added, then size, each pair running the
 * obvious direction first. The icon is the button's own face — whichever sort is active is what the
 * control shows, so the list says how it's ordered without being asked.
 *
 * The icon names are Obsidian's bundled Lucide spellings, which predate Lucide's renaming of this
 * family: `arrow-down-az`, not `arrow-down-a-z`, and `arrow-down-10`/`arrow-down-01` rather than
 * `arrow-down-1-0`/`arrow-down-0-1`. Verified against the icon map in obsidian.asar — the modern
 * names are absent from it, and setIcon renders nothing at all for a name it doesn't hold.
 */
const FEED_SORT_OPTIONS: { value: DownlinkFeedSort; label: string; icon: string; group: number }[] = [
	{ value: 'name-asc', label: 'Feed name (A to Z)', icon: 'arrow-down-az', group: 0 },
	{ value: 'name-desc', label: 'Feed name (Z to A)', icon: 'arrow-down-za', group: 0 },
	{ value: 'added-desc', label: 'Date added (new to old)', icon: 'calendar-arrow-down', group: 1 },
	{ value: 'added-asc', label: 'Date added (old to new)', icon: 'calendar-arrow-up', group: 1 },
	{ value: 'items-desc', label: 'Items ingested (high to low)', icon: 'arrow-down-10', group: 2 },
	{ value: 'items-asc', label: 'Items ingested (low to high)', icon: 'arrow-down-01', group: 2 },
];

export class DownlinkDashboardView extends ItemView {
	private newFeedUrl = '';
	private newFeedType: DownlinkFeedType = 'podcast';
	/** Survives the re-render a background refresh causes, like newFeedUrl above. */
	private readonly networkState = createNetworkPickerState();
	/**
	 * Likewise: a term, its results and the picked row all come back as the user left them.
	 *
	 * One per feed type rather than one shared, since results from one source aren't results from the
	 * other — flipping the type and back brings each field's own search back as it was.
	 */
	private readonly searchStates: Record<DownlinkFeedType, FeedSearchState> = {
		podcast: createFeedSearchState(),
		youtube: createFeedSearchState(),
	};
	/** Likewise again — a chosen subfolder structure survives a background refresh mid-add. */
	private readonly subfolderState = createSubfolderPickerState();
	/** Which feeds the list is showing. On the view rather than in settings — see the tab renderer. */
	private feedFilter: FeedFilter = 'all';
	/**
	 * What's outstanding, by feedId — recomputed at the top of every render and read by both the tile
	 * and the feed rows.
	 *
	 * One pass rather than one per row, the judgement the item counts already make: every counter behind
	 * it walks the whole manifest, so a row asking for its own would walk a few thousand entries once per
	 * feed per re-render. It's also what stops the tile's total and the buttons below it disagreeing.
	 */
	private pendingUpdates = new Map<string, PendingUpdateGroup>();
	private isSyncingAll = false;

	constructor(leaf: WorkspaceLeaf, private readonly plugin: DownlinkPlugin) {
		super(leaf);
		// Escape belongs to whatever is on screen, and on this view that's the search field or nothing
		// at all — never a way of leaving the dashboard.
		//
		// Obsidian registers a global Escape on `app.scope` that, whenever the active leaf's view has
		// `navigation === false` — which every ItemView does, it's set in View's own constructor —
		// walks the workspace for the most recently active *navigable* leaf and makes that one active.
		// So Escape here threw the user into whatever note they last had open. Verified against
		// obsidian.asar; a view's own `scope` is the documented way out, since the workspace scope
		// delegates wholly to it while this leaf is active.
		//
		// It has to be parented to `app.scope` — that's the chain the workspace scope would have used
		// had this view declared no scope, and it's what keeps every other hotkey working here.
		this.scope = new Scope(this.app.scope);
		// `true`, deliberately, not `false`. `false` is what makes Obsidian's keymap call
		// `stopPropagation()` from its window-level *capture* listener, which would take the key away
		// from the search field's own Escape-to-clear before the event ever reached the DOM. Any
		// non-undefined return stops the scope chain, which is the whole of what's wanted here; the
		// event then travels normally and nothing that isn't listening for it does anything.
		this.scope.register([], 'Escape', () => true);
	}

	getViewType(): string {
		return DOWNLINK_DASHBOARD_VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Downlink Dashboard';
	}

	getIcon(): string {
		return 'satellite-dish';
	}

	async onOpen(): Promise<void> {
		this.contentEl.addClass('downlink-dashboard-view');
		this.render();

		const scheduleRender = debounce(() => this.render(), 150, true);
		this.registerEvent(this.plugin.events.on('data-changed', scheduleRender));
	}

	async onClose(): Promise<void> {
		// Same reason as the Add feed modal's: a pending search belongs to a form that's now gone.
		for (const state of Object.values(this.searchStates)) suspendFeedSearch(state);
	}

	private render(): void {
		const container = this.contentEl;
		container.empty();

		this.pendingUpdates = new Map(pendingUpdateGroups(this.plugin).map((group) => [group.feed.feedId, group]));

		const header = container.createDiv({ cls: 'downlink-dashboard-header' });
		header.createEl('img', { cls: 'downlink-dashboard-logo', attr: { src: logoDataUrl, alt: 'Downlink dashboard' } });

		this.renderMetrics(container);
		this.renderAddFeedForm(container);
		this.renderFeedsList(container);
		this.renderActivityStream(container);
	}

	private renderMetrics(container: HTMLElement): void {
		const feeds = this.plugin.feedRegistry.unique();
		const trackedItemCount = Object.values(this.plugin.manifestStore.toJSON()).filter((entry) =>
			TRACKED_ITEM_TYPES.has(entry.contentType),
		).length;

		const row = container.createDiv({ cls: 'downlink-dashboard-metrics' });
		this.renderStatTile(row, 'Feeds', String(feeds.length));
		this.renderStatTile(row, 'Tracked items', String(trackedItemCount));
		this.renderYouTubeHealthTile(row, feeds);
		this.renderPendingUpdatesTile(row);
	}

	private renderStatTile(
		container: HTMLElement,
		label: string,
		value: string,
	): { tile: HTMLElement; labelEl: HTMLElement } {
		const tile = container.createDiv({ cls: 'downlink-stat-tile' });
		tile.createDiv({ cls: 'downlink-stat-value', text: value });
		const labelEl = tile.createDiv({ cls: 'downlink-stat-label', text: label });
		return { tile, labelEl };
	}

	/**
	 * Whether the YouTube Data API is working, and what today's quota has gone on.
	 *
	 * Two facts in one tile because neither is worth a tile alone: a spend with no status doesn't say
	 * whether the calls behind it succeeded, and a status with no spend doesn't say how close the next
	 * refresh is to being refused. The numerator is exact — every request Downlink makes costs one
	 * unit, tallied in youtube-api-health.ts — and the denominator is the `youtubeDailyQuota` setting,
	 * since the API never reports a project's real limit.
	 *
	 * Drawn only once there's something for it to be about: a vault with no YouTube feeds and no
	 * linked key gets three tiles rather than a fourth reporting on a service it doesn't use. Same
	 * argument as the feeds list's tabs and sort control, which appear with the first feed.
	 */
	private renderYouTubeHealthTile(container: HTMLElement, feeds: DownlinkFeed[]): void {
		const secretId = this.plugin.settings.youtubeApiKeySecretId;
		if (!secretId && !feeds.some((feed) => feed.type === 'youtube')) return;

		// Linked to a secret the keychain no longer holds — deleted or renamed since. Checked through
		// listSecrets rather than getSecret so the key itself is never read to draw a tile; it's the
		// same test requireYouTubeApiKey fails on, and its failure never reaches the reporter below
		// because it happens before any request is made.
		const secretMissing =
			secretId !== '' && !(this.app.secretStorage?.listSecrets() ?? []).includes(secretId);

		const { unitsUsed, lastSuccessAt, lastError } = this.plugin.youtubeApiHealth.snapshot();
		const quota = this.plugin.settings.youtubeDailyQuota;
		const spend = `${unitsUsed.toLocaleString()} / ${quota.toLocaleString()}`;

		// An error only stands until something works: a call that got through clears it, so a stored
		// failure older than the last success is one that has already been answered.
		const failing = lastError && (!lastSuccessAt || lastError.at > lastSuccessAt) ? lastError : undefined;

		let value = spend;
		let status = lastSuccessAt ? 'Healthy' : 'Idle';
		let tone: 'warning' | 'error' | undefined;
		let fix: string | undefined;

		if (!secretId) {
			// Nothing has been spent and nothing can be, so the number would be a zero against a
			// ceiling that doesn't apply yet — the missing key is the whole story.
			value = 'Not linked';
			status = 'link a key';
			tone = 'warning';
			fix = 'Open Downlink settings to link your YouTube Data API key.';
		} else if (secretMissing) {
			value = 'Key missing';
			status = 're-link a key';
			tone = 'warning';
			fix = `The keychain has no secret named "${secretId}". Click to re-link your key in Downlink settings.`;
		} else if (failing) {
			status = YOUTUBE_ERROR_STATUS[failing.kind];
			tone = 'error';
			// The API's own message, which is where the actionable detail is. Never a URL — it would
			// carry the key; see src/feeds/youtube-api.ts.
			fix = failing.message;
			if (failing.kind === 'key' || failing.kind === 'access') fix += '\nClick to open Downlink settings.';
		}

		const { tile, labelEl } = this.renderStatTile(container, 'YouTube API', value);
		labelEl.appendText(' · ');
		const statusEl = labelEl.createSpan({ cls: 'downlink-stat-status', text: status });
		if (tone) statusEl.addClass(`downlink-stat-status-${tone}`);
		if (fix) tile.setAttr('title', fix);

		// Clickable only where settings are the answer. A quota that's run out or a network that's
		// down isn't fixed in there, and a tile that opens settings for those teaches the wrong thing.
		if (!secretId || secretMissing || failing?.kind === 'key' || failing?.kind === 'access') {
			tile.addClass('downlink-stat-tile-actionable');
			tile.setAttr('role', 'button');
			tile.tabIndex = 0;
			const open = () => openPluginSettings(this.app, this.plugin.manifest.id);
			tile.addEventListener('click', open);
			tile.addEventListener('keydown', (event) => {
				if (event.key === 'Enter' || event.key === ' ') {
					event.preventDefault();
					open();
				}
			});
		}
	}

	/**
	 * Whether there is anything to review, and the way in.
	 *
	 * The slot this took over held "Last refreshed", which was the newest `lastRefreshedAt` across every
	 * feed — the maximum of a value the list below prints in full, on every row, next to when that feed is
	 * next due. That fails the test these tiles are held to: a tile has to be a fact the rest of the
	 * dashboard doesn't already give you. Pending updates is one, and until now the only way to notice any
	 * was to scan down the feeds list for a row that had grown an "Update chapters (25)" button.
	 *
	 * **Drawn only when something is pending**, the rule the YouTube tile follows and the argument that
	 * removed the old "Feeds with errors" tile: a tile reporting nothing is a tile teaching the eye to skip
	 * it, and the counts are already zero-hidden everywhere else they appear.
	 */
	private renderPendingUpdatesTile(container: HTMLElement): void {
		const groups = [...this.pendingUpdates.values()];
		const total = groups.reduce((sum, group) => sum + group.total, 0);
		if (total === 0) return;

		const { tile, labelEl } = this.renderStatTile(container, 'Pending updates', String(total));
		// Across how many feeds, because 26 updates on one show and 26 across nine are different amounts
		// of work. Appended to the label the way the YouTube tile appends its status.
		labelEl.appendText(` · ${groups.length} ${groups.length === 1 ? 'feed' : 'feeds'}`);

		const button = tile.createEl('button', {
			cls: 'mod-cta downlink-stat-action',
			text: 'Review',
			attr: {
				type: 'button',
				'aria-label': `Review ${total} pending ${total === 1 ? 'update' : 'updates'}`,
			},
		});
		// No request: the view opens on its index, which is the same list this tile is counting. The tile
		// itself is deliberately not also a click target — the YouTube tile is one only because nothing
		// inside it is, and two targets in one box is one more than the box has meanings.
		button.addEventListener('click', () => void this.plugin.activateReviewUpdatesView());
	}

	private renderAddFeedForm(container: HTMLElement): void {
		const section = container.createDiv({ cls: 'downlink-dashboard-section' });
		section.createEl('h3', { text: 'Add new feed' });

		const form = section.createDiv({ cls: 'downlink-add-feed-form' });

		// `dropdown` is Obsidian's own select styling — the chevrons the modal's feed type picker gets
		// from DropdownComponent, and what the network and subfolder selects beside it already use.
		const typeSelect = form.createEl('select', { cls: 'dropdown' });
		typeSelect.createEl('option', { text: 'Podcast (RSS)', attr: { value: 'podcast' } });
		typeSelect.createEl('option', { text: 'YouTube', attr: { value: 'youtube' } });
		typeSelect.value = this.newFeedType;
		typeSelect.addEventListener('change', () => {
			this.newFeedType = typeSelect.value as DownlinkFeedType;
			renderSource();
			renderPodcastRows();
		});

		// The field's host, filled by renderSource below: either the Apple Podcasts search or a plain
		// URL box. It's a wrapper rather than the input itself so the search control can replace what
		// sits here without the row around it being rebuilt.
		const sourceEl = form.createDiv({ cls: 'downlink-add-feed-source' });

		const submitButton = form.createEl('button', { text: 'Add feed', cls: 'mod-cta' });
		submitButton.addEventListener('click', () => void this.submitAddFeed());

		// Grayed until there is actually something to add: a row picked, or an identifier typed. The
		// button is the only thing in the row that does anything, and one that looks live against a
		// list nobody has chosen from invites a click whose entire answer is a Notice saying to go
		// back and choose. An empty plain field is the same story with less to look at.
		const syncSubmitState = () => {
			const source = this.searchSource();
			submitButton.disabled = !(source
				? feedSearchValue(this.searchStates[this.newFeedType], source)
				: this.newFeedUrl.trim());
		};

		// Below the row rather than in it: the picker grows as it's used, and a control that changes
		// height would otherwise reflow the URL field and the button around it. Networks are a podcast
		// idea, so this is empty for YouTube.
		//
		// Above the results rather than below them, which is where it used to sit: 25 rows of cover
		// art push it clean off the screen, so the user scrolls past the one question they were meant
		// to answer *before* picking a show, and lands a feed at the vault root instead. It belongs
		// with the row it qualifies, not after the list it applies to.
		const networkRow = section.createDiv();
		const subfolderRow = section.createDiv();
		// Under the network picker and above the results for the same reason it is: it's a question
		// about the feed being added, and one that has to be answered before scrolling into 25 rows of
		// cover art. Podcasts only — a channel's videos have no structure to file them by yet.
		const renderPodcastRows = () => {
			networkRow.empty();
			subfolderRow.empty();
			if (this.newFeedType !== 'podcast') return;
			renderNetworkPicker(this.plugin, networkRow, this.networkState, { compact: true });
			renderSubfolderPicker(this.plugin, subfolderRow, this.subfolderState, { compact: true });
		};
		renderPodcastRows();

		// Search results go under the whole row, at section width: a list of cover art and two lines
		// of text has nowhere to go in a field sharing its line with a dropdown and a button.
		const resultsRow = section.createDiv();
		const renderSource = () => {
			sourceEl.empty();
			resultsRow.empty();

			// Anything either search had scheduled belongs to a field that's no longer on screen. The
			// one about to be rendered re-arms itself if it still needs to.
			for (const state of Object.values(this.searchStates)) suspendFeedSearch(state);

			const source = this.searchSource();
			if (source) {
				renderFeedSearch(
					this.plugin,
					{ inputEl: sourceEl, resultsEl: resultsRow },
					this.searchStates[this.newFeedType],
					source,
					{ onChange: syncSubmitState },
				);
				syncSubmitState();
				return;
			}

			const urlInput = sourceEl.createEl('input', {
				attr: { type: 'text', placeholder: FEED_URL_PLACEHOLDERS[this.newFeedType] },
			});
			urlInput.value = this.newFeedUrl;
			urlInput.addEventListener('input', () => {
				this.newFeedUrl = urlInput.value;
				syncSubmitState();
			});
			syncSubmitState();
		};
		renderSource();
	}

	/** Which search the source field is, or undefined when it's the plain URL/ID box — the same
	 *  answer the Add feed modal asks for, so the two can't offer different things. */
	private searchSource(): FeedSearchSource | undefined {
		return activeFeedSearchSource(this.plugin, this.newFeedType);
	}

	private resetSearchState(): void {
		for (const state of Object.values(this.searchStates)) resetFeedSearch(state);
	}

	private async submitAddFeed(): Promise<void> {
		const source = this.searchSource();
		if (source) {
			const searchError = feedSearchError(this.searchStates[this.newFeedType], source);
			if (searchError) {
				new Notice(`Downlink: ${searchError}`);
				return;
			}
		}

		const feedUrl = source
			? feedSearchValue(this.searchStates[this.newFeedType], source)
			: this.newFeedUrl.trim();
		if (!feedUrl) {
			new Notice('Downlink: enter a feed URL.');
			return;
		}

		// A network is a podcast idea; a YouTube channel is already the top of its own tree.
		const isPodcast = this.newFeedType === 'podcast';
		const networkError = isPodcast ? networkChoiceError(this.networkState) : undefined;
		if (networkError) {
			new Notice(`Downlink: ${networkError}`);
			return;
		}
		const choice = isPodcast ? networkChoice(this.networkState) : undefined;

		new Notice('Downlink: adding feed…');
		try {
			await addFeed(this.plugin, feedUrl, this.newFeedType, {
				network: choice?.network,
				networkIsNew: choice?.networkIsNew,
				subfolderStructure: isPodcast ? subfolderChoice(this.subfolderState) : undefined,
				// Only reachable for a podcast filed by season whose feed publishes none; addFeed asks
				// before it creates anything, so cancelling here leaves nothing behind.
				resolveSeasonlessStructure: (title) => promptSeasonlessStructure(this.app, title),
			});
			// Emptied so the form is ready for the next feed rather than still showing the term that
			// found the one just added.
			this.newFeedUrl = '';
			this.resetSearchState();
			resetSubfolderPickerState(this.subfolderState);
			// Rendered here rather than left to the re-render the registry change brings: that one is
			// debounced and fires from wherever in the ingest the last data change landed, which is
			// while this is still awaiting rather than after it. Clearing the state alone leaves the
			// field itself showing the old term, since its value is only read when the field is built.
			this.render();
		} catch (error) {
			new Notice(`Downlink: failed to add feed — ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private renderFeedsList(container: HTMLElement): void {
		const section = container.createDiv({ cls: 'downlink-dashboard-section' });
		const header = section.createDiv({ cls: 'downlink-section-header' });
		header.createEl('h3', { text: 'Feeds' });

		const feeds = this.plugin.feedRegistry.unique();
		// One pass over the manifest for every feed's total, rather than a scan of it per row: the
		// sort needs all of them up front anyway, and a vault of a few thousand items would otherwise
		// be walked once per feed on every re-render.
		const itemCounts = this.itemCountsByFeedUrl();

		// A tab bar over an empty list is three ways to see nothing, and the same goes for a sort
		// control with nothing to order. Both appear with the first feed.
		if (feeds.length > 0) this.renderFeedFilterTabs(header);

		// Sort leads, which looks like the odd order until you follow the column down: refresh and
		// settings are the two buttons every feed row below repeats, and putting the odd one out on
		// the *outside* is what leaves those two sitting directly above their counterparts. The
		// stylesheet pays the row's own padding to finish the alignment.
		const actions = header.createDiv({
			cls: 'downlink-section-header-actions downlink-section-header-actions-inset',
		});
		if (feeds.length > 0) {
			this.renderFeedSortButton(actions);
			const syncButton = this.renderIconButton(actions, 'refresh-cw', 'Refresh all feeds', () =>
				void this.syncAllFeeds(),
			);
			if (this.isSyncingAll) {
				syncButton.disabled = true;
				syncButton.addClass('downlink-syncing');
			}
		}
		this.renderIconButton(actions, 'settings', 'Downlink settings', () => openPluginSettings(this.app, this.plugin.manifest.id));

		if (feeds.length === 0) {
			section.createDiv({ cls: 'downlink-empty-state', text: 'No feeds yet — add one above.' });
			return;
		}

		const shown = this.sortFeeds(
			feeds.filter((feed) => this.feedFilter === 'all' || feed.type === this.feedFilter),
			itemCounts,
		);

		if (shown.length === 0) {
			// Worded for the tab rather than a generic "nothing here": the list is empty because of a
			// choice the user just made, and naming what's missing is what points at the way back.
			const tab = FEED_FILTER_TABS.find((option) => option.value === this.feedFilter);
			section.createDiv({ cls: 'downlink-empty-state', text: tab?.empty ?? 'No feeds yet — add one above.' });
			return;
		}

		const list = section.createDiv({ cls: 'downlink-feed-list' });
		for (const feed of shown) {
			this.renderFeedRow(list, feed, itemCounts.get(feed.feedUrl) ?? 0);
		}
	}

	/** Tracked items per feed, keyed by feed URL — the same count the rows show, and what the
	 *  "Items ingested" sorts order on. */
	private itemCountsByFeedUrl(): Map<string, number> {
		const counts = new Map<string, number>();
		for (const entry of Object.values(this.plugin.manifestStore.toJSON())) {
			if (!TRACKED_ITEM_TYPES.has(entry.contentType)) continue;
			counts.set(entry.feedUrl, (counts.get(entry.feedUrl) ?? 0) + 1);
		}
		return counts;
	}

	/**
	 * All / Podcasts / YouTube, shaped after the Preview panel's section tabs — same type, same case,
	 * same accent underline on the one you're in, because they're the same gesture in two places.
	 * They're not the same class: Preview's tabs carry the sticky positioning and the rule dividing
	 * its fixed panel from its scrolling prose, which are facts about that panel and not about tabs.
	 *
	 * The choice lives on the view, so it's forgotten when the dashboard closes — see
	 * DownlinkSettings.feedSort for why the sort beside it is the opposite.
	 */
	private renderFeedFilterTabs(header: HTMLElement): void {
		const tabsEl = header.createDiv({ cls: 'downlink-dashboard-tabs', attr: { role: 'tablist' } });

		for (const tab of FEED_FILTER_TABS) {
			const active = this.feedFilter === tab.value;
			const tabEl = tabsEl.createEl('button', {
				cls: 'downlink-dashboard-tab',
				text: tab.label,
				attr: { type: 'button', role: 'tab', 'aria-selected': String(active) },
			});
			tabEl.toggleClass('is-active', active);
			tabEl.addEventListener('click', () => {
				if (this.feedFilter === tab.value) return;
				this.feedFilter = tab.value;
				this.render();
			});
		}
	}

	/**
	 * The sort control: a button wearing the active sort's own icon, opening the list of the rest.
	 *
	 * A menu rather than a row of buttons because there are six of them and only one is true at a
	 * time — and because it's the gesture Obsidian's own file explorer uses for exactly this, down to
	 * the checkmark on the current choice.
	 */
	private renderFeedSortButton(actions: HTMLElement): void {
		const current = this.currentSort();
		this.renderIconButton(actions, current.icon, `Sort feeds: ${current.label}`, (event) => {
			const menu = new Menu();
			let group = FEED_SORT_OPTIONS[0]?.group;
			for (const option of FEED_SORT_OPTIONS) {
				// Separators between name / date / size, so six items read as three questions.
				if (option.group !== group) menu.addSeparator();
				group = option.group;
				menu.addItem((item) =>
					item
						.setTitle(option.label)
						.setIcon(option.icon)
						.setChecked(option.value === this.plugin.settings.feedSort)
						.onClick(() => void this.setFeedSort(option.value)),
				);
			}
			menu.showAtMouseEvent(event);
		});
	}

	private currentSort(): { value: DownlinkFeedSort; label: string; icon: string } {
		const active = FEED_SORT_OPTIONS.find((option) => option.value === this.plugin.settings.feedSort);
		// A data.json carrying a sort this build doesn't have (an older/newer version, a hand edit)
		// falls back to the default rather than leaving the button with no icon at all.
		return active ?? FEED_SORT_OPTIONS[0] ?? { value: 'name-asc', label: 'Feed name (A to Z)', icon: 'arrow-down-az' };
	}

	private async setFeedSort(sort: DownlinkFeedSort): Promise<void> {
		if (this.plugin.settings.feedSort === sort) return;
		this.plugin.settings.feedSort = sort;
		// saveSettings fires 'data-changed', which re-renders this view — so the list reorders itself
		// and nothing here has to call render().
		await this.plugin.saveSettings();
	}

	/**
	 * The feeds in the order the user asked for.
	 *
	 * Name is the tiebreak under every other sort, so feeds that match on a date or a count come out
	 * in a stable, readable order rather than in whatever order the registry object happens to
	 * enumerate. A feed with no `addedAt` — one subscribed before Downlink recorded it, and which the
	 * backfill couldn't date — sorts **last in both directions**: an unknown date isn't an old one,
	 * and putting it at the top of "oldest first" would be an answer Downlink doesn't have.
	 */
	private sortFeeds(feeds: DownlinkFeed[], itemCounts: Map<string, number>): DownlinkFeed[] {
		const byName = (a: DownlinkFeed, b: DownlinkFeed) =>
			a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' });

		const byAdded = (a: DownlinkFeed, b: DownlinkFeed, newestFirst: boolean) => {
			if (!a.addedAt || !b.addedAt) {
				if (a.addedAt === b.addedAt) return byName(a, b);
				return a.addedAt ? -1 : 1;
			}
			const difference = a.addedAt.localeCompare(b.addedAt);
			if (difference === 0) return byName(a, b);
			return newestFirst ? -difference : difference;
		};

		const byItems = (a: DownlinkFeed, b: DownlinkFeed, highestFirst: boolean) => {
			const difference = (itemCounts.get(a.feedUrl) ?? 0) - (itemCounts.get(b.feedUrl) ?? 0);
			if (difference === 0) return byName(a, b);
			return highestFirst ? -difference : difference;
		};

		const sort = this.currentSort().value;

		// A copy: `unique()` hands back a fresh array, but sorting a caller's array in place is the
		// kind of thing that stops being true the day someone changes what it returns.
		return [...feeds].sort((a, b) => {
			switch (sort) {
				case 'name-desc':
					return byName(b, a);
				case 'added-desc':
					return byAdded(a, b, true);
				case 'added-asc':
					return byAdded(a, b, false);
				case 'items-desc':
					return byItems(a, b, true);
				case 'items-asc':
					return byItems(a, b, false);
				default:
					return byName(a, b);
			}
		});
	}

	/** The pass itself is refreshAllFeeds, shared with the "Refresh all feeds" command so the
	 *  button and the command can't come to refresh differently. What stays here is the button's
	 *  own disabled state: isSyncingAll is a class field rather than local state so it survives the
	 *  re-renders each refreshFeed() triggers via 'data-changed', keeping the button disabled for
	 *  the whole pass instead of re-enabling after feed 1. */
	private async syncAllFeeds(): Promise<void> {
		if (this.isSyncingAll) return;
		this.isSyncingAll = true;
		this.render();
		try {
			await refreshAllFeeds(this.plugin);
		} finally {
			this.isSyncingAll = false;
			this.render();
		}
	}

	/** `itemCount` is passed in rather than counted here: the list computes every feed's total in one
	 *  pass, because the sort needs them all before the first row is drawn. */
	private renderFeedRow(list: HTMLElement, feed: DownlinkFeed, itemCount: number): void {
		const row = list.createDiv({ cls: 'downlink-feed-row' });

		const icon = row.createSpan({ cls: 'downlink-feed-row-icon' });
		setIcon(icon, FEED_ICONS[feed.type]);

		const info = row.createDiv({ cls: 'downlink-feed-row-info' });
		this.renderChannelNoteLink(info, feed);

		const meta = info.createDiv({ cls: 'downlink-feed-row-meta' });
		meta.createSpan({ text: `${itemCount} item${itemCount === 1 ? '' : 's'}` });
		meta.createSpan({
			text: feed.lastRefreshedAt ? ` · Refreshed ${moment(feed.lastRefreshedAt).fromNow()}` : ' · Never refreshed',
		});

		const nextDueAt = getNextRefreshDueAt(feed, this.plugin.settings.refreshIntervalMinutes);
		meta.createSpan({
			text: !nextDueAt || nextDueAt.getTime() <= Date.now() ? ' · Next refresh due now' : ` · Next refresh ${moment(nextDueAt).fromNow()}`,
		});

		if (feed.lastRefreshError) {
			meta.createSpan({ cls: 'downlink-feed-row-error', text: ` · Error: ${feed.lastRefreshError}` });
		}

		const actions = row.createDiv({ cls: 'downlink-feed-row-actions' });
		this.renderUpdateButtons(actions, feed);
		this.renderIconButton(actions, 'refresh-cw', 'Refresh feed', () => void refreshFeed(this.plugin, feed.feedId));
		this.renderIconButton(actions, 'settings', 'Feed settings', () =>
			new FeedSettingsModal(this.app, this.plugin, feed.feedId).open(),
		);
	}

	/**
	 * The drift buttons: what a publisher has changed since these notes were written.
	 *
	 * One per kind, drawn only when that kind has something pending, so each reads as a notification
	 * rather than as a permanent control — a refresh detects the drift, and these are what make that
	 * detection actionable. Three rather than one combined "update everything": they're separate pieces
	 * of a note, a user may well want a corrected chapter list without also taking a rewritten
	 * description, and a single count would say nothing about which.
	 *
	 * **The button navigates and nothing else.** It used to fetch the feed here and open a modal over the
	 * dashboard; reviewing has a view of its own now, which is where the fetch, the diff and the writing
	 * live. Rewriting a note's body is still a deliberate click and never a side effect of refreshing —
	 * that section is the user's to keep or replace (see CLAUDE.md's Note Content Safety) — this is just
	 * no longer the surface they say it on.
	 */
	private renderUpdateButtons(container: HTMLElement, feed: DownlinkFeed): void {
		// Off the pass render() already made, never a scan per row: every counter behind these numbers
		// filters the whole manifest, so asking again here would walk a few thousand entries three times
		// per feed on every re-render. It's also what keeps this row and the tile above it counting the
		// same thing. `kinds` is already filtered to the ones with something pending.
		const group = this.pendingUpdates.get(feed.feedId);
		if (!group) return;

		for (const { action, entries } of group.kinds) {
			const label = updateActionLabel(action, entries);
			const button = container.createEl('button', {
				cls: 'downlink-feed-row-update',
				text: label,
				attr: {
					'aria-label': `${label} — review and replace the ${action.noun(entries)} section from the source`,
				},
			});
			button.addEventListener('click', () => {
				void this.plugin.activateReviewUpdatesView({ feedId: feed.feedId, kind: action.kind });
			});
		}
	}

	/** The handler takes the event because one of these opens a menu, which has to be positioned at
	 *  the pointer; every other call site ignores it. */
	private renderIconButton(
		container: HTMLElement,
		icon: string,
		label: string,
		onClick: (event: MouseEvent) => void,
	): HTMLButtonElement {
		const button = container.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': label } });
		setIcon(button, icon);
		button.addEventListener('click', onClick);
		return button;
	}

	private renderChannelNoteLink(info: HTMLElement, feed: DownlinkFeed): void {
		const entry = this.plugin.manifestStore.get(feed.channelNoteDownlinkId);
		const file = entry ? this.app.vault.getAbstractFileByPath(entry.path) : undefined;
		if (!(file instanceof TFile)) {
			info.createDiv({ cls: 'downlink-feed-row-title', text: feed.title });
			return;
		}

		const link = info.createEl('a', {
			cls: 'internal-link downlink-feed-row-title',
			text: feed.title,
			href: file.path,
		});
		// `|| 'tab'` keeps a plain click opening a new tab, which is deliberate here and not the
		// convention elsewhere: the dashboard is a full-tab view, so following a link in place would
		// close the very list the user is working through. The modifiers still get their own panes, and
		// a middle click now lands here at all — before, it fired `auxclick` and nothing was listening.
		onLinkClick(link, (paneType) => {
			void this.app.workspace.getLeaf(paneType || 'tab').openFile(file);
		});
		// Right-click gets core's own link menu — see the right-click bullets in CLAUDE.md's "Links
		// Downlink draws itself". The empty source path is how core's own search results call it: the
		// linktext here is a full vault path, so there's no note for it to be relative to.
		//
		// This is the one place the menu doesn't inherit the `|| 'tab'` default above: its "Open link"
		// item is core's and follows in place. That's the right trade — the menu's value is being the
		// same menu everywhere, "Open in new tab" sits directly below it, and a dashboard replaced by
		// the note is one Ctrl+click away from being back.
		onInternalLinkContextMenu(link, this.app, { target: file.path, sourcePath: '' });

		link.addEventListener('mouseover', (evt) => {
			this.app.workspace.trigger('hover-link', {
				event: evt,
				source: 'downlink-dashboard',
				hoverParent: this,
				targetEl: link,
				linktext: file.path,
			});
		});
	}

	private renderActivityStream(container: HTMLElement): void {
		const section = container.createDiv({ cls: 'downlink-dashboard-section' });
		const header = section.createDiv({ cls: 'downlink-section-header' });
		header.createEl('h3', { text: 'Activity' });

		// The feeds currently carrying a refresh error, counted beside the stream that explains them
		// — every one of them put a `refresh-error` event in the list below. Drawn only when there
		// are any: "0 feeds with errors" is a line that reports nothing, and the affected rows in the
		// feeds list already say so themselves.
		const errorFeedCount = this.plugin.feedRegistry.unique().filter((feed) => feed.lastRefreshError).length;
		if (errorFeedCount > 0) {
			const actions = header.createDiv({ cls: 'downlink-section-header-actions' });
			actions.createSpan({
				cls: 'downlink-activity-errors',
				text: `${errorFeedCount} feed${errorFeedCount === 1 ? '' : 's'} with errors`,
			});
		}

		const events = this.plugin.activityLog.list();
		if (events.length === 0) {
			section.createDiv({ cls: 'downlink-empty-state', text: 'No activity yet.' });
			return;
		}

		const list = section.createDiv({ cls: 'downlink-activity-list' });
		for (const event of events) {
			const row = list.createDiv({ cls: 'downlink-activity-row' });
			row.createSpan({ cls: 'downlink-activity-time', text: moment(event.timestamp).fromNow() });
			row.createSpan({ cls: 'downlink-activity-message', text: `${event.feedTitle}: ${event.message}` });
		}
	}
}
