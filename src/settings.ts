import {
	App,
	Notice,
	PluginSettingTab,
	SecretComponent,
	Setting,
	SettingDefinition,
	SettingDefinitionItem,
} from 'obsidian';
import DownlinkPlugin from './main';
import { accountLabel, disconnectYouTubeAccount, youtubeAccountState } from './feeds/youtube-oauth';
import { connectYouTubeAccount } from './ui/youtube-connect-modal';
import { REFRESH_INTERVAL_OPTIONS } from './feeds/refresh-scheduler';
// The player owns the list, the way refresh-scheduler owns the refresh intervals: the same four values
// fill this dropdown and the menu on the jump buttons themselves, so neither can drift from the other.
import { SKIP_INTERVAL_OPTIONS } from './ui/media-player';
import { NEEDS_MODIFIED_DATE_FALLBACK } from './utils/file-times';
import { moment } from './utils/moment';
// The subfolders module owns the option list for the same reason refresh-scheduler owns the refresh
// intervals: this dropdown, the add-feed picker and the feed settings modal all read it.
import { SUBFOLDER_STRUCTURE_OPTIONS, YOUTUBE_SUBFOLDER_STRUCTURE_OPTIONS } from './feeds/subfolders';
// Same arrangement again: update-mode.ts owns the two modes and the descriptor list, so this tab and
// the feed settings modal build their controls from one place and can't offer different things.
import { UPDATE_KINDS, UPDATE_MODE_OPTIONS } from './feeds/update-mode';
import { DEFAULT_MEDIA_FOLDER, DownlinkMediaLocation } from './feeds/media-downloads';
import { confirmEnableDownloads, DownloadKind } from './ui/enable-downloads-modal';
import { renderTabs, stickToScrollerTop, TabSpec } from './ui/tabs';
import {
	DownlinkFeedSort,
	DownlinkSubfolderStructure,
	DownlinkUpdateMode,
	DownlinkYouTubeAccount,
	DownlinkYouTubeSubfolderStructure,
} from './types';

/** The privacy policy, at the one address that is checkable against the code beside it. */
const PRIVACY_POLICY_URL = 'https://github.com/AwdioMedia/Downlink/blob/main/PRIVACY.md';

/**
 * The tabs this pane is split into, in the order they're drawn.
 *
 * Grouped by what a setting is about rather than by medium, and the names are shared with the feed
 * settings modal wherever a feed overrides a default here: a show's own Downloads and Updates tabs
 * hold the overrides of these Downloads and Updates tabs, and its Feed tab those of Feeds. So someone
 * who found a default on one surface knows where its override is on the other.
 */
export type SettingsTabId = 'general' | 'updates' | 'playback' | 'downloads' | 'search' | 'youtube' | 'about';

const SETTINGS_TABS: TabSpec<SettingsTabId>[] = [
	{ value: 'general', label: 'General' },
	{ value: 'updates', label: 'Updates' },
	{ value: 'playback', label: 'Playback' },
	{ value: 'downloads', label: 'Downloads' },
	{ value: 'search', label: 'Search' },
	{ value: 'youtube', label: 'YouTube' },
	{ value: 'about', label: 'About' },
];

/** One row of the About tab: somewhere Downlink can be found, read about, reached or supported. */
interface AboutLink {
	name: string;
	desc: string;
	/** Absent for something that isn't up yet, whose `text` is then drawn plain rather than as a dead link. */
	href?: string;
	/** What the link reads: the destination, so a reader knows where a click lands before making it. */
	text: string;
	/** Copied by a button beside the row, for a link that can fail to open — a mailto with no mail client set up. */
	copy?: string;
}

/**
 * Everywhere the About tab points, in the order it lists them.
 *
 * "Support", never "Donate": Awdio LLC is not a charity, and what the money buys is an optional
 * license. Calling it a donation would suggest otherwise.
 */
const ABOUT_LINKS: AboutLink[] = [
	{
		name: 'Docs',
		desc: 'Setup guides, and what every setting does.',
		text: 'Coming soon',
	},
	{
		name: 'Contact',
		desc: 'Questions, bug reports and licensing.',
		href: 'mailto:inbox@downlink.io',
		text: 'inbox@downlink.io',
		copy: 'inbox@downlink.io',
	},
	{
		name: 'YouTube',
		desc: 'Video tutorials, published as they’re made.',
		href: 'https://youtube.com/@down-link',
		text: 'youtube.com/@down-link',
	},
	{
		name: 'Reddit',
		desc: 'News, and the odd post on r/ObsidianMD and r/podcasting.',
		href: 'https://www.reddit.com/user/down-link/',
		text: 'reddit.com/user/down-link',
	},
	{
		name: 'Support Downlink',
		desc: 'Downlink is free to use. An optional license — pay what you want, or a Standard License for an organization — supports its development.',
		href: 'https://downlink.io',
		text: 'downlink.io',
	},
	{
		name: 'Merch',
		desc: 'Shirts and stickers.',
		href: 'https://merch.downlink.io',
		text: 'merch.downlink.io',
	},
	{
		name: 'Source code',
		desc: 'Downlink is open source under GPL-3.0, and so is the server behind the Podcast Index search.',
		href: 'https://github.com/AwdioMedia/Downlink',
		text: 'github.com/AwdioMedia/Downlink',
	},
	{
		name: 'Privacy policy',
		desc: 'What Downlink connects to, what each connection sends, and what it stores.',
		href: PRIVACY_POLICY_URL,
		text: 'PRIVACY.md, on GitHub',
	},
];

export interface DownlinkSettings {
	/** Seconds the player's jump-back button rewinds by. */
	skipBackSeconds: number;
	/** Seconds the player's jump-forward button skips by. */
	skipForwardSeconds: number;
	/** Default minutes between automatic feed refreshes; individual feeds can override this. */
	refreshIntervalMinutes: number;
	/**
	 * How a podcast's episode notes are filed inside its folder, by default; individual feeds can
	 * override it. See src/feeds/subfolders.ts.
	 *
	 * `seasons` because it's the organization a show that has one already declares, and it costs
	 * nothing where there isn't one: an episode with no season sits at the feed root, so a show
	 * publishing none is filed exactly as it is today. The add-feed flow refuses to leave a seasonless
	 * show on it regardless, rather than letting the default quietly do nothing.
	 *
	 * Applies to notes written from here on. Existing notes are never moved by a refresh — that's the
	 * Reorganize button in a feed's own settings, which is the user asking for it once, for one show.
	 */
	subfolderStructure: DownlinkSubfolderStructure;
	/**
	 * How a YouTube channel's video notes are filed inside its folder — the same question one medium
	 * over, with its own default because the answers differ. `seasons` has no meaning for a video, so
	 * this type can't hold it.
	 *
	 * `flat`, where the podcast default is `seasons`, and the asymmetry is deliberate. A podcast vault
	 * has always had this setting, so its default was chosen before there was anything to disturb;
	 * channels have been filing flat since the first one was added, and a default of `years` would
	 * reshape every existing channel's folder on the next refresh — new videos into `2026/` while the
	 * back catalogue stays at the root — without anyone asking for it. Nothing here reshapes a vault
	 * without a gesture; a user who wants years picks them, vault-wide here or per channel in the feed's
	 * own settings, and Reorganize moves what's already there.
	 *
	 * Shorts are unaffected at any value: they are filed by `Shorts/`, which is an axis rather than a
	 * structure. See `videoSubfolder`.
	 */
	youtubeSubfolderStructure: DownlinkYouTubeSubfolderStructure;
	/**
	 * Whether adding a podcast starts by searching Apple's public podcast directory.
	 *
	 * On by default, because a show's name is what a user knows and its feed URL is something they'd
	 * have to go and find. Turning it off doesn't remove a feature so much as fall back to the older
	 * one: the field becomes a plain feed-URL box, which is also what it already is for anyone who
	 * pastes a URL into it. Offered as a setting because it's the one part of adding a podcast that
	 * talks to a third party — the search term leaves the vault — and that should be refusable.
	 * See src/feeds/apple-podcasts.ts.
	 */
	searchApplePodcasts: boolean;
	/**
	 * Whether adding a YouTube feed starts by searching YouTube for the channel by name.
	 *
	 * On by default, for the reason the Apple search above is: a channel ID is something a user would
	 * have to go and find, where the channel's name is what they already have. Turning it off falls
	 * back to the plain "Channel ID" field, which is also what anyone pasting an ID, a channel URL or
	 * an @handle gets either way, since those skip the search.
	 *
	 * Refusable for one more reason than the Apple search, and it's the stronger one: `search.list`
	 * costs 100 units of the user's own daily YouTube quota per search, where every other call
	 * Downlink makes costs 1. That's why the field never searches on its own — see the `submit`
	 * trigger in src/ui/feed-search.ts — and why someone rationing a quota gets a way to switch it
	 * off outright. See src/feeds/youtube-api.ts.
	 */
	searchYouTube: boolean;
	/**
	 * Whether adding a podcast searches the Podcast Index instead of Apple's directory.
	 *
	 * **Off by default, and that is the one deliberate departure from the two searches above.**
	 * Both of those send the term to a third party the user already deals with; this one sends it to
	 * Downlink's own server — a Cloudflare Worker holding a single Podcast Index key, because that
	 * API's terms forbid shipping credentials in an open-source project and asking every user to
	 * register for their own is friction that stops a feature being used. The proxy retains nothing
	 * and its source is published in worker/, but routing your typing through the developer's
	 * infrastructure should be a thing you chose rather than a default you'd have to discover.
	 *
	 * What it buys: the Podcast Index carries the Podcasting 2.0 tags Downlink already parses, so a
	 * row can say what a show supports before it's added, and it publishes a show description where
	 * Apple publishes none. See src/feeds/podcast-index.ts.
	 */
	searchPodcastIndex: boolean;
	/**
	 * How the dashboard's feeds list is sorted.
	 *
	 * Persisted, and deliberately not offered in this settings tab: it's set from the control on the
	 * list itself, the way the file explorer's sort is, and a preference with two homes is a
	 * preference that can disagree with itself. It sticks across restarts because it's a statement
	 * about how the user likes to read the list — unlike the tab filter beside it, which is what
	 * they're looking at *now* and lives on the view, since a dashboard that came back hiding most
	 * of your feeds reads as broken rather than as remembered.
	 */
	feedSort: DownlinkFeedSort;
	/**
	 * ID of the Obsidian keychain secret holding the user's YouTube Data API v3 key — a reference,
	 * never the key itself. The key lives in Obsidian's own encrypted secret storage (Settings →
	 * Keychain), so it stays out of this plugin's data.json and out of vault sync. Required for all
	 * YouTube ingestion; see src/feeds/youtube-api.ts.
	 */
	youtubeApiKeySecretId: string;
	/**
	 * Units of YouTube Data API quota the key is allowed per day — the denominator on the dashboard's
	 * health tile, and nothing else.
	 *
	 * A setting because it's the one number the tile can't work out for itself: the API never reports
	 * a project's limit, 10,000 is merely the default Google grants, and a user with an approved
	 * increase would otherwise watch a bar fill against a ceiling that isn't theirs.
	 */
	youtubeDailyQuota: number;
	/**
	 * The OAuth 2.0 client ID Downlink connects to YouTube with, for caption ingestion — the user's own
	 * Desktop-app client, created in the same Google Cloud project as their API key. Public by nature (it
	 * is in every authorization URL), which is why it lives here and the client secret does not. See
	 * src/feeds/youtube-oauth.ts for why the client is the user's rather than Downlink's.
	 */
	youtubeOAuthClientId: string;
	/**
	 * ID of the keychain secret holding that client's secret — a reference, never the secret, exactly as
	 * `youtubeApiKeySecretId` is. Google requires it at the token endpoint for Desktop clients even with
	 * PKCE, which is the only reason it is stored at all.
	 */
	youtubeOAuthClientSecretId: string;
	/** The connected YouTube account, once there is one. See DownlinkYouTubeAccount. */
	youtubeAccount?: DownlinkYouTubeAccount;
	/**
	 * Whether a video with no creator-provided caption track falls back to YouTube's auto-generated one.
	 *
	 * On by default, because that is the only track most channels have. Off is for a channel manager who
	 * wants the transcript section to be something they wrote — and it spares the 50-unit listing for
	 * every video whose `has-captions` is false, the API's word that no creator track exists.
	 */
	youtubeAutoCaptions: boolean;
	/**
	 * Whether a note's *modified* date is stamped with its item's publication date too.
	 *
	 * The fallback for platforms that can't set a creation date — Linux, in practice. Off by default,
	 * and deliberately not switched on automatically there: it makes a note's modified date stop
	 * meaning "when this last changed", which is a real cost and the user's to accept.
	 *
	 * Stored rather than derived, and honoured on every platform once it's on, because data.json syncs
	 * with the vault: a Linux box and a Mac sharing one vault have to agree about what a note's
	 * modified time should be, or each refresh on one machine undoes the other's.
	 */
	setModifiedDateFromPublished: boolean;
	/**
	 * Whether podcast notes carry a `# XML` section holding the feed's own markup.
	 *
	 * On by default: it's what makes a vault an archive of the source rather than a summary of it, and
	 * a show that changes host or goes offline leaves nothing else behind. The cost is real though — it
	 * roughly doubles a typical episode note — so a user with thousands of episodes has a way out.
	 *
	 * Turning it off stops new sections being written and stops pending updates being counted. It never
	 * removes a section a note already has: that's body content, and Downlink doesn't take body content
	 * back. See src/feeds/xml-section.ts.
	 *
	 * The vault-wide default rather than the last word: a feed carrying its own DownlinkFeed.embedSourceXml
	 * overrides it, and one that doesn't follows this when it changes. See `embedsSourceXml`.
	 */
	embedSourceXml: boolean;
	/**
	 * Whether episode notes carry the publisher's transcript, under `# Transcript`.
	 *
	 * On by default, because a transcript is the one thing Downlink ingests that makes an episode
	 * *searchable* — which is most of what a local archive is for. The cost is real and worth stating:
	 * it's the only tracked section that lives in a separate file, so it's the only one that costs an
	 * HTTP request of its own per episode, and an hour of dialogue is tens of kilobytes of note.
	 *
	 * Turning it off stops new sections and stops pending updates being counted, and — unlike every
	 * other switch here — stops the requests too. It never removes a section a note already has: that's
	 * body content, and Downlink doesn't take body content back.
	 *
	 * The vault-wide default rather than the last word: a feed carrying its own
	 * DownlinkFeed.embedTranscripts overrides it. See `embedsTranscripts`.
	 */
	embedTranscripts: boolean;
	/**
	 * Whether a podcast's new episodes get their enclosure downloaded into the vault — see
	 * src/feeds/media-downloads.ts. Off, and streaming stays the way an episode is played unless a file
	 * is there. Switching it on reaches **new** episodes only; the back catalogue is a button in each
	 * show's own settings. The vault default; a feed carrying its own DownlinkFeed.downloadEpisodes
	 * overrides it, through `downloadsEpisodes`.
	 */
	downloadEpisodes: boolean;
	/** The same, for show covers and episode art. See downloadEpisodes. */
	downloadArtwork: boolean;
	/**
	 * Where downloaded files go: a vault-root folder of Downlink's own, mirroring the feed folders
	 * inside it, or wherever Obsidian's own *Files & Links → Default location for new attachments*
	 * says. The Downlink folder is the default because Obsidian's own default is the vault root, and a
	 * hundred audio files at the root is exactly the clutter a separate folder exists to avoid.
	 */
	mediaLocation: DownlinkMediaLocation;
	/** The folder's name under `downlink-folder`. Created on the first download, never before. */
	mediaFolder: string;
	/**
	 * What a refresh does about a description a source has rewritten — review it, or apply it. The
	 * vault-wide default; individual feeds override it. See DownlinkUpdateMode and
	 * src/feeds/update-mode.ts.
	 *
	 * All of these default to `review`, which is the behaviour that shipped first and the only one
	 * consistent with Note Content Safety: a note's body is the user's, and Downlink asks before
	 * replacing any of it. `accept` is theirs to choose, per kind, never inferred from how noisy a
	 * publisher happens to be.
	 */
	descriptionUpdateMode: DownlinkUpdateMode;
	/** The same, for chapters tables. See descriptionUpdateMode. */
	chapterUpdateMode: DownlinkUpdateMode;
	/** The same, for the `# Transcript` section. See descriptionUpdateMode. */
	transcriptUpdateMode: DownlinkUpdateMode;
	/** The same, for the archived `# XML` section. See descriptionUpdateMode. */
	xmlUpdateMode: DownlinkUpdateMode;
	/** The same, for the `base` code block a release may rewrite. See descriptionUpdateMode. */
	baseUpdateMode: DownlinkUpdateMode;
	/** The same, for the video↔episode links Downlink infers rather than reads. See descriptionUpdateMode. */
	linkUpdateMode: DownlinkUpdateMode;
	/**
	 * Whether the one-time pass that gives existing chaptered notes their `cssclasses` entry has run.
	 *
	 * Internal bookkeeping with no control in this tab, the way `feedSort` above is set from
	 * elsewhere: it records something Downlink did, not something the user chose. It lives in
	 * settings because that's the part of data.json persisted wholesale. See
	 * src/feeds/claim-chapters-css-class.ts.
	 */
	chaptersCssClassClaimed: boolean;
	/** Whether the one-time full read of every chapters file has been asked for. See recheckChapterFiles. */
	chapterHashtagsRechecked: boolean;
}

export const DEFAULT_SETTINGS: DownlinkSettings = {
	skipBackSeconds: 10,
	skipForwardSeconds: 30,
	refreshIntervalMinutes: 1440,
	subfolderStructure: 'seasons',
	youtubeSubfolderStructure: 'flat',
	searchApplePodcasts: true,
	searchYouTube: true,
	searchPodcastIndex: false,
	feedSort: 'name-asc',
	youtubeApiKeySecretId: '',
	youtubeDailyQuota: 10000,
	youtubeOAuthClientId: '',
	youtubeOAuthClientSecretId: '',
	youtubeAutoCaptions: true,
	setModifiedDateFromPublished: false,
	embedSourceXml: true,
	embedTranscripts: true,
	downloadEpisodes: false,
	downloadArtwork: false,
	mediaLocation: 'downlink-folder',
	mediaFolder: DEFAULT_MEDIA_FOLDER,
	descriptionUpdateMode: 'review',
	chapterUpdateMode: 'review',
	transcriptUpdateMode: 'review',
	xmlUpdateMode: 'review',
	baseUpdateMode: 'review',
	linkUpdateMode: 'review',
	chaptersCssClassClaimed: false,
	chapterHashtagsRechecked: false,
};

/**
 * Why Obsidian's keychain might not hold an entry Downlink is linked to, and what to do about it.
 *
 * The link syncs with the vault while the keychain does not, and Obsidian keeps a vault's keychain
 * entries under the ID it registered the vault with. If it registers the vault again — removed from
 * the vault list and opened again, or opened from a new path — the vault gets a new ID, the old
 * entries stop being shown, and "Trust author and enable plugins?" is asked again. That prompt is the
 * one sign a user can recognise, so the warning names it. (Verified on a Mac, 2026-10-11: the old
 * `<id>-secrets-meta` was still on disk, and restoring the old ID in obsidian.json brought every
 * entry back. Re-adding the entry under the same name is the fix that works everywhere.)
 */
function missingSecretWarning(secretId: string): string {
	return (
		`Linked to “${secretId}”, but this device's keychain has no secret by that name. Keychain entries ` +
		"stay on the device they were added on, so they don't arrive with a synced vault, and Obsidian " +
		'stops showing them if it ever treats this vault as new (it asks “Trust author and enable plugins?” ' +
		`again when it does). Add it under Settings → Keychain as “${secretId}”, and Downlink will find it.`
	);
}

const YOUTUBE_ACCOUNT_DESC =
	'The Google account that manages your channel. Downlink only ever reads captions with it, though ' +
	"Google's consent screen describes the permission more broadly. While your consent screen is in " +
	'“Testing”, Google expires the connection every 7 days; publishing it stops that, and needs no ' +
	'verification for your own use.';

/** On every group of a tab's rows, which is how the stylesheet and a search result know whose they are. */
function paneClass(tab: SettingsTabId): string {
	return `downlink-settings-pane-${tab}`;
}

export class DownlinkSettingTab extends PluginSettingTab {
	plugin: DownlinkPlugin;

	/**
	 * The tab on screen. Kept on the instance rather than in data.json: it's what the user is looking
	 * at now, not a preference — the dashboard filter's rule. So it survives every redraw below and a
	 * close-and-reopen of the Settings window, and a restart opens on General again.
	 */
	private activeTab: SettingsTabId = 'general';

	constructor(app: App, plugin: DownlinkPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	/** Which tab is showing the next time Settings opens on Downlink — how a caller opens it on the tab that fixes something. */
	showTab(tab: SettingsTabId): void {
		this.activeTab = tab;
	}

	/**
	 * Every row of every tab, which Obsidian draws, and searches from the box at the top of Settings.
	 *
	 * All of them are handed over whichever tab is showing, because a row Obsidian isn't given, or is
	 * told is invisible, can't be found by that search. So the tabs that aren't showing are hidden by
	 * the stylesheet instead, going by the attribute `showPane` sets.
	 *
	 * **Anything that can change belongs in a row's `render`, not in the definition around it.** Render
	 * runs each time the row is drawn. This runs when the plugin loads and on `update()`, and until some
	 * version after 1.13.4 not when Settings is opened, so a value read here can be as old as the session.
	 */
	getSettingDefinitions(): SettingDefinitionItem[] {
		const pane = (tab: SettingsTabId, items: SettingDefinition[], heading?: string): SettingDefinitionItem => ({
			type: 'group',
			heading,
			cls: `downlink-settings-pane ${paneClass(tab)}`,
			items,
		});

		return [
			{ type: 'group', cls: 'downlink-settings-bar', items: [this.tabBarRow()] },
			pane('general', this.generalRows()),
			pane('updates', this.updateModeRows()),
			pane('playback', this.playbackRows()),
			pane('downloads', this.downloadRows()),
			pane('search', this.searchRows()),
			pane('youtube', this.youTubeRows()),
			pane('youtube', this.captionRows(), 'Captions'),
			pane('about', this.aboutRows()),
		];
	}

	/**
	 * The tab bar. A row like any other to Obsidian, which draws nothing in this pane that isn't one, and
	 * the first, so it's what puts the active tab on screen as well.
	 */
	private tabBarRow(): SettingDefinition {
		return this.ownContentRow('downlink-settings-tabs', (tabsEl) => {
			this.drawTabs(tabsEl);
			// Sticky, so a long tab like Updates can be left without scrolling back to the top. The group is
			// what sticks, since the row can't leave it.
			const barEl = tabsEl.closest<HTMLElement>('.downlink-settings-bar');
			if (barEl) stickToScrollerTop(barEl);
			this.showPane();
			return this.followSearchResults();
		});
	}

	private drawTabs(tabsEl: HTMLElement): void {
		tabsEl.empty();
		renderTabs(tabsEl, SETTINGS_TABS, this.activeTab, (tab) => {
			this.switchTab(tab);

			// The redraw took the clicked button with it, so focus goes to its replacement — otherwise a
			// keyboard user lands on the body and starts again from the top of the Settings window.
			this.containerEl.querySelector<HTMLElement>('.downlink-settings-tabs .downlink-tab.is-active')?.focus();

			// The new tab opens at its top rather than wherever the old one was scrolled to. Whichever of
			// these scrolls — the tab's own element or the container Obsidian puts it in — goes back to the
			// top. scrollTop on an element that doesn't scroll is a no-op, so there's no need to know which
			// one it is. Stops at the modal, which is the Settings window itself.
			for (let el: HTMLElement | null = this.containerEl; el && !el.hasClass('modal'); el = el.parentElement) {
				el.scrollTop = 0;
			}
		});
	}

	/** Tells the stylesheet which tab's rows to show. */
	private showPane(): void {
		this.containerEl.setAttr('data-downlink-tab', this.activeTab);
	}

	/** Shows another tab. Every tab's rows are already drawn, so only the bar and what's hidden change. */
	private switchTab(tab: SettingsTabId): void {
		this.activeTab = tab;
		const tabsEl = this.containerEl.querySelector<HTMLElement>('.downlink-settings-tabs');
		if (tabsEl) this.drawTabs(tabsEl);
		this.showPane();
	}

	/**
	 * Goes to the tab a search result is on. Returns what stops it.
	 *
	 * Obsidian opens Downlink's pane, scrolls to the row it found and flashes it, and knows nothing of
	 * tabs, so a row on a tab that isn't showing would be scrolled to and flashed while hidden. There's
	 * no event for it. The flash is a class on the row, `is-flashing`, and seeing one arrive on a hidden
	 * row is the cue (verified against 1.13.4 and 1.16.2). Were the class renamed, a result would open
	 * Downlink on whichever tab was last showing. An observer runs before the next paint, so the other
	 * tab is never seen.
	 */
	private followSearchResults(): () => void {
		const observer = new MutationObserver((changes) => {
			for (const { target } of changes) {
				const row = target as HTMLElement;
				if (!row.hasClass('is-flashing')) continue;
				const found = SETTINGS_TABS.find(({ value }) => row.closest(`.${paneClass(value)}`));
				if (!found || found.value === this.activeTab) return;
				this.switchTab(found.value);
				// Both of which Obsidian has just tried, on a row that had no place on screen.
				row.focus({ preventScroll: true });
				row.scrollIntoView({ block: 'center' });
				return;
			}
		});
		observer.observe(this.containerEl, { subtree: true, attributeFilter: ['class'] });
		return () => observer.disconnect();
	}

	/**
	 * A row that is Downlink's own content rather than a name, a description and a control. Obsidian
	 * keeps the row's element when it redraws and clears only the control, so what's drawn here is
	 * removed again by the cleanup. Not searchable: it has no name to be listed under.
	 */
	private ownContentRow(cls: string, draw: (el: HTMLElement) => void | (() => void)): SettingDefinition {
		return {
			name: '',
			searchable: false,
			render: (setting: Setting) => {
				setting.settingEl.addClass('downlink-settings-own-row');
				const el = setting.settingEl.createDiv({ cls });
				const stop = draw(el);
				return () => {
					stop?.();
					el.remove();
				};
			},
		};
	}

	/** How often feeds are checked, where their notes are filed, and what goes into them. */
	private generalRows(): SettingDefinition[] {
		return [
			{
				name: 'Refresh interval',
				desc:
					'How often Downlink automatically checks feeds for new episodes/videos, in addition to ' +
						'checking on startup. Individual feeds can override this from their own settings.',
				render: (setting: Setting) => {
					setting.addDropdown((dropdown) => {
						for (const option of REFRESH_INTERVAL_OPTIONS) {
							dropdown.addOption(String(option.value), option.label);
						}
						dropdown.setValue(String(this.plugin.settings.refreshIntervalMinutes)).onChange(async (value) => {
							this.plugin.settings.refreshIntervalMinutes = Number(value);
							await this.plugin.saveSettings();
						});
					});
				},
			},
			{
				name: 'Podcast subfolder structure',
				desc:
					'How a podcast’s episode notes are filed inside its folder — a show with hundreds of ' +
						'episodes is otherwise one very long list. “Season” uses the season numbers the feed ' +
						'publishes, leaving episodes that have none (trailers and bonuses, usually) in the show’s own ' +
						'folder. “Year” files by year of publication. This is the default for new ' +
						'podcasts; individual feeds can override it from their own settings. It applies to episodes added ' +
						'from now on — to move episodes a show already has, use the “Reorganize” button in that ' +
						'feed’s own settings.',
				render: (setting: Setting) => {
					setting.addDropdown((dropdown) => {
						for (const option of SUBFOLDER_STRUCTURE_OPTIONS) dropdown.addOption(option.value, option.label);
						dropdown.setValue(this.plugin.settings.subfolderStructure).onChange(async (value) => {
							this.plugin.settings.subfolderStructure = value as DownlinkSubfolderStructure;
							await this.plugin.saveSettings();
						});
					});
				},
			},
			// The same question for the other medium, and a row of its own rather than a shared one: the two
			// offer different structures and carry different defaults, and a single control would have to
			// pretend otherwise. “Season” is absent here rather than greyed out — see
			// YOUTUBE_SUBFOLDER_STRUCTURE_OPTIONS.
			{
				name: 'YouTube subfolder structure',
				desc:
					'How a channel’s video notes are filed inside its folder — a channel whose library has been ' +
						'read runs to hundreds or thousands of notes, which is otherwise one very long list. “Year” ' +
						'files by year of publication. This is the default for new channels; individual channels can ' +
						'override it from their own settings. It applies to videos added from now on — to move videos a ' +
						'channel already has, use the “Reorganize” button in that channel’s own settings. Shorts are ' +
						'unaffected either way: they stay in the channel’s “Shorts” folder.',
				render: (setting: Setting) => {
					setting.addDropdown((dropdown) => {
						for (const option of YOUTUBE_SUBFOLDER_STRUCTURE_OPTIONS) dropdown.addOption(option.value, option.label);
						dropdown.setValue(this.plugin.settings.youtubeSubfolderStructure).onChange(async (value) => {
							this.plugin.settings.youtubeSubfolderStructure = value as DownlinkYouTubeSubfolderStructure;
							await this.plugin.saveSettings();
						});
					});
				},
			},
			// Beside the subfolders, because both are about how a feed reads in the file explorer.
			this.modifiedDateRow(),
			{
				name: 'Embed source XML in podcast notes',
				desc:
					'Keep a copy of the publisher’s own RSS markup in every podcast note, in a collapsible ' +
						'“XML” section at the bottom — the show’s note holds the feed header, each episode holds ' +
						'its own entry. This is what lets a vault outlive the feed it came from, but it roughly ' +
						'doubles the size of an episode note. Turning it off leaves sections already written in ' +
						'place; it only stops new ones. Individual feeds can override this from their own settings.',
				render: (setting: Setting) => {
					setting.addToggle((toggle) =>
						toggle.setValue(this.plugin.settings.embedSourceXml).onChange(async (value) => {
							this.plugin.settings.embedSourceXml = value;
							await this.plugin.saveSettings();
						}),
					);
				},
			},
			{
				name: 'Embed transcripts in episode notes',
				desc:
					'Keep the publisher’s transcript in every episode note, in a “Transcript” section that the ' +
						'Preview panel follows along with playback. This is what makes an episode searchable in ' +
						'your vault. It is also the only thing Downlink fetches a separate file for, so it costs a ' +
						'request per episode and adds an hour of dialogue to a note. Turning it off leaves ' +
						'sections already written in place; it only stops new ones, and stops the requests. ' +
						'Individual feeds can override this from their own settings.',
				render: (setting: Setting) => {
					setting.addToggle((toggle) =>
						toggle.setValue(this.plugin.settings.embedTranscripts).onChange(async (value) => {
							this.plugin.settings.embedTranscripts = value;
							await this.plugin.saveSettings();
						}),
					);
				},
			},
		];
	}

	/** The player's jump distances. */
	private playbackRows(): SettingDefinition[] {
		return [
			this.skipIntervalRow({
				name: 'Skip back',
				desc: "How far the player's jump-back button rewinds.",
				key: 'skipBackSeconds',
			}),
			this.skipIntervalRow({
				name: 'Skip forward',
				desc: "How far the player's jump-forward button skips ahead.",
				key: 'skipForwardSeconds',
			}),
		];
	}

	/**
	 * The three searches behind the add-feed field, under the privacy policy. Searching is the one part
	 * of adding a feed that sends anything to a third party, so the three switches and the document that
	 * says what each sends sit together.
	 */
	private searchRows(): SettingDefinition[] {
		return [
			// Where the privacy policy is, from inside the app: the three searches below each send a term
			// somewhere, and the policy is the one document that says exactly what leaves this machine and
			// what Downlink writes about other people into your notes. CalOPPA wants it findable, and so
			// does anyone who just toggled the Podcast Index on. The About tab links it too.
			{
				name: 'Privacy',
				desc: createFragment((desc) => {
					desc.appendText(
						'Downlink has no telemetry and runs no account. What it connects to, what each ' +
							'connection sends, what it stores and what it writes about the people behind a feed ' +
							'is set out in full in the ',
					);
					desc.createEl('a', { text: 'privacy policy', href: PRIVACY_POLICY_URL });
					desc.appendText('.');
				}),
			},
			{
				name: 'Search Apple Podcasts',
				desc:
					'Find podcasts by name when adding a feed. Downlink searches Apple’s public podcast ' +
						'directory — no account or API key needed — and sends nothing but the term you type. ' +
						'Turn this off to drop the Apple Podcasts tab from the add-feed field. Pasting a feed ' +
						'URL works either way, on every tab.',
				render: (setting: Setting) => {
					setting.addToggle((toggle) =>
						toggle.setValue(this.plugin.settings.searchApplePodcasts).onChange(async (value) => {
							this.plugin.settings.searchApplePodcasts = value;
							await this.plugin.saveSettings();
						}),
					);
				},
			},
			{
				name: 'Search YouTube',
				desc:
					'Find channels by name when adding a YouTube feed, using the API key linked on the YouTube tab. ' +
						'Searches never run as you type: each one spends 100 units of the day’s quota, where ' +
						'every other call Downlink makes spends 1 — so a search happens when you press Enter ' +
						'and not before. A channel ID, channel URL or @handle is added directly either way, ' +
						'without searching.',
				render: (setting: Setting) => {
					setting.addToggle((toggle) =>
						toggle.setValue(this.plugin.settings.searchYouTube).onChange(async (value) => {
							this.plugin.settings.searchYouTube = value;
							await this.plugin.saveSettings();
						}),
					);
				},
			},
			{
				name: 'Search the Podcast Index',
				desc: createFragment((desc) => {
					desc.appendText(
						'Add a Podcast Index tab to the add-feed field, beside Apple Podcasts. It knows which ' +
							'shows support Podcasting 2.0 features, and it publishes a show description where ' +
							'Apple publishes none, so it leads the tabs while it’s on.',
					);
					desc.createEl('br');
					desc.createSpan({
						cls: 'downlink-setting-warning',
						text:
							'Unlike the two searches above, this one sends the term you type to Downlink’s own ' +
							'server, which forwards it to the Podcast Index. Nothing is stored: no search terms, ' +
							'no IP addresses, no record that you searched. The server’s source code is published ' +
							'with Downlink so you can check that.',
					});
				}),
				render: (setting: Setting) => {
					setting.addToggle((toggle) =>
						toggle.setValue(this.plugin.settings.searchPodcastIndex).onChange(async (value) => {
							this.plugin.settings.searchPodcastIndex = value;
							await this.plugin.saveSettings();
						}),
					);
				},
			},
		];
	}

	/** What every YouTube channel needs: the API key, and the quota it's counted against. */
	private youTubeRows(): SettingDefinition[] {
		return [
			this.keychainLinkRow({
				name: 'Data API key',
				desc:
					'Required to add or refresh YouTube channels. Downlink uses it to read channel ' +
					'metadata (avatar, handle, description, subscriber and video counts) that ' +
					"YouTube's public RSS feed doesn't carry. Create a key in the Google Cloud " +
					'console with the YouTube Data API v3 enabled, then store it under ' +
					'Settings → Keychain and link it here.',
				emptyWarning:
					'No API keys found in your keychain. Add your key under Settings → Keychain, then return here to link it.',
				key: 'youtubeApiKeySecretId',
			}),
			{
				name: 'Daily quota',
				desc:
					'How many units of YouTube Data API quota your key is allowed per day. Google grants ' +
						'10,000 by default; change this only if you have an approved increase. Downlink shows ' +
						"the day's spend against this number on the dashboard — it can't read your project's " +
						'real limit, since the API never reports it.',
				render: (setting: Setting) => {
					setting.addText((text) =>
						text
							.setPlaceholder(String(DEFAULT_SETTINGS.youtubeDailyQuota))
							.setValue(String(this.plugin.settings.youtubeDailyQuota))
							.onChange(async (value) => {
								// A half-typed or nonsense number falls back to Google's default rather than
								// leaving the tile dividing by zero or by NaN.
								const parsed = Number.parseInt(value.replace(/[\s,]/g, ''), 10);
								this.plugin.settings.youtubeDailyQuota =
									Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SETTINGS.youtubeDailyQuota;
								await this.plugin.saveSettings();
							}),
					);
				},
			},
		];
	}

	/**
	 * What Downlink is, who makes it, and where to find, reach or support them.
	 *
	 * The name, the version, the author and the author's site are all read off the manifest, so the
	 * manifest stays the one place they're written. Every link shows its destination as its text.
	 */
	private aboutRows(): SettingDefinition[] {
		const { manifest } = this.plugin;

		return [
			this.ownContentRow('downlink-about', (aboutEl) => {
				const title = aboutEl.createDiv({ cls: 'downlink-about-title' });
				title.createSpan({ cls: 'downlink-about-name', text: manifest.name });
				title.createSpan({ cls: 'downlink-about-version', text: `Version ${manifest.version}` });
				aboutEl.createEl('p', {
					text:
						'Downlink is a content metadata knowledge management system (KMS). We transform your already ' +
						'published podcast and YouTube content into easily searchable databases. Simply add your feeds ' +
						'and we do the rest.',
				});
				const byline = aboutEl.createEl('p', { cls: 'downlink-about-byline' });
				byline.appendText('Made by ');
				if (manifest.authorUrl) byline.createEl('a', { text: manifest.author, href: manifest.authorUrl });
				else byline.appendText(manifest.author);
				byline.appendText('.');
			}),
			...ABOUT_LINKS.map((link): SettingDefinition => ({
				name: link.name,
				desc: createFragment((desc) => {
					desc.appendText(link.desc);
					desc.createEl('br');
					if (link.href) desc.createEl('a', { text: link.text, href: link.href });
					else desc.appendText(link.text);
				}),
				// Links, not settings. Searching every plugin's settings for "youtube" shouldn't offer a
				// channel of tutorials, and Merch belongs in nobody's results.
				searchable: false,
				render: (setting: Setting) => {
					const { copy } = link;
					if (!copy) return;
					setting.addExtraButton((button) =>
						button
							.setIcon('copy')
							.setTooltip(`Copy ${copy}`)
							.onClick(async () => {
								await navigator.clipboard.writeText(copy);
								new Notice(`Downlink: ${copy} copied to clipboard.`);
							}),
					);
				},
			})),
		];
	}

	/**
	 * Local downloads — see src/feeds/media-downloads.ts. The two switches ask before turning on
	 * (confirmEnableDownloads), because theirs is the one cost here that lands on the disk and the sync
	 * client rather than in a note; off saves on the click like every other toggle. The location row and
	 * the folder name sit under them, the folder name only while the Downlink folder is the location.
	 */
	private downloadRows(): SettingDefinition[] {
		const askThenSet = async (kind: DownloadKind, key: 'downloadEpisodes' | 'downloadArtwork', value: boolean, toggle: { setValue(v: boolean): unknown }) => {
			if (value && !(await confirmEnableDownloads(this.app, kind))) {
				// Changed their mind: the switch goes back where it was, and nothing is saved.
				toggle.setValue(false);
				return;
			}
			// ToggleComponent.setValue fires onChange (see media-playback.md), so the reset above lands
			// here again with the value the setting already holds. Nothing to write for that.
			if (this.plugin.settings[key] === value) return;
			this.plugin.settings[key] = value;
			await this.plugin.saveSettings();
		};

		return [
			{
				name: 'Download episode files',
				desc:
					'Save each new episode’s audio or video file into your vault as it is ingested, so the ' +
						'archive outlives the feed and plays offline. Streaming is the default. This reaches new ' +
						'episodes only — each show’s own settings have a button for its back catalogue, and a show ' +
						'added while this is on gets its catalogue from that button too — and turning it off removes ' +
						'nothing. Individual feeds can override this from their own settings.',
				render: (setting: Setting) => {
					setting.addToggle((toggle) =>
						toggle
							.setValue(this.plugin.settings.downloadEpisodes)
							.onChange((value) => void askThenSet('episodes', 'downloadEpisodes', value, toggle)),
					);
				},
			},
			{
				name: 'Download artwork',
				desc:
					'Save each show’s cover and each new episode’s own art into your vault. Every show you follow ' +
						'gets its cover on its next refresh; episode art reaches new episodes only, and art that is ' +
						'just the show’s cover again is skipped. Nothing is removed on turning it off, and feeds can ' +
						'override it from their own settings.',
				render: (setting: Setting) => {
					setting.addToggle((toggle) =>
						toggle
							.setValue(this.plugin.settings.downloadArtwork)
							.onChange((value) => void askThenSet('artwork', 'downloadArtwork', value, toggle)),
					);
				},
			},
			{
				name: 'Save downloads to',
				desc:
					'A folder of Downlink’s own at the root of your vault, with one folder per show inside it — ' +
						'or wherever Obsidian’s “Default location for new attachments” setting (under Files and ' +
						'links) puts attachments. Applies to files downloaded from now on; nothing already saved moves.',
				render: (setting: Setting) => {
					setting.addDropdown((dropdown) => {
						dropdown.addOption('downlink-folder', 'Downlink’s media folder');
						dropdown.addOption('obsidian-attachments', 'Obsidian’s attachment location');
						dropdown.setValue(this.plugin.settings.mediaLocation).onChange(async (value) => {
							this.plugin.settings.mediaLocation = value as DownlinkMediaLocation;
							await this.plugin.saveSettings();
							// The row below shows for one of the two.
							this.refreshDomState();
						});
					});
				},
			},
			{
				name: 'Media folder',
				desc: `The folder downloads go into, at the root of your vault. Created on the first download. Default: ${DEFAULT_MEDIA_FOLDER}.`,
				visible: () => this.plugin.settings.mediaLocation === 'downlink-folder',
				render: (setting: Setting) => {
					setting.addText((text) =>
						text
							.setPlaceholder(DEFAULT_MEDIA_FOLDER)
							.setValue(this.plugin.settings.mediaFolder)
							.onChange(async (value) => {
								this.plugin.settings.mediaFolder = value.trim() || DEFAULT_MEDIA_FOLDER;
								await this.plugin.saveSettings();
							}),
					);
				},
			},
		];
	}

	/**
	 * One dropdown per tracked section, deciding what a refresh does when a publisher rewrites it.
	 *
	 * A tab of its own rather than rows on Feeds, where `embedSourceXml` sits: this isn't a size or
	 * performance trade to be found by someone going looking, it's what a refresh does to notes every
	 * day, and it's the setting behind the three update buttons on the dashboard.
	 *
	 * The intro carries the warning rather than each row repeating it. "Accept" is the one thing in
	 * Downlink that replaces body text without asking, so it's said once, plainly, above all of them —
	 * as a paragraph rather than a heading row, since the tab already says "Updates".
	 */
	private updateModeRows(): SettingDefinition[] {
		return [
			this.ownContentRow('downlink-settings-intro setting-item-description', (introEl) => {
				introEl.setText(
					'Publishers edit what they’ve already published — a corrected chapter, a rewritten ' +
					'description, a feed that changes on every build. Downlink notices, and these decide what ' +
					'it does about it. “Review” shows you the change and writes nothing until you accept it, ' +
					'feed by feed, from the dashboard. “Accept” lets the next refresh replace that section on ' +
					'its own, without asking and with no way to undo it — including anything you had written ' +
					'there yourself, and including anything currently waiting for review. Individual feeds can ' +
					'override any of these from their own settings.',
				);
			}),
			...UPDATE_KINDS.map(({ key, name, desc }): SettingDefinition => ({
				name,
				desc,
				render: (setting: Setting) => {
					setting.addDropdown((dropdown) => {
						// Unmarked, unlike the feed modal's: this *is* the default, so there's nothing to point at.
						for (const option of UPDATE_MODE_OPTIONS) dropdown.addOption(option.value, option.label);
						dropdown.setValue(this.plugin.settings[key]).onChange(async (value) => {
							this.plugin.settings[key] = value as DownlinkUpdateMode;
							await this.plugin.saveSettings();
						});
					});
				},
			})),
		];
	}

	/**
	 * The modified-date fallback, shown only where it's any use — see NEEDS_MODIFIED_DATE_FALLBACK.
	 *
	 * Or where it's already on, which is the clause that matters. data.json syncs with the vault, so a
	 * user who turns this on from their Linux machine carries it to their Mac, where the toggle would
	 * otherwise be hidden while the behavior stayed active — a setting that is switched on and
	 * unreachable at the same time. Where the platform alone doesn't explain its presence, the extra
	 * line says where it came from.
	 */
	private modifiedDateRow(): SettingDefinition {
		return {
			name: 'Set modified dates from publication dates',
			desc: createFragment((desc) => {
				desc.appendText(
					"Downlink stamps every note with its episode or video's publication date, so sorting the " +
						'file explorer by date puts a feed in release order. Linux cannot set a creation date at ' +
						'all, so this uses the modified date instead — sort by "Modified time (new to old)" to ' +
						'use it. Your notes will stop recording when you last edited them.',
				);
				if (NEEDS_MODIFIED_DATE_FALLBACK) return;
				desc.createDiv({
					cls: 'downlink-setting-warning',
					text: 'Turned on from a Linux device sharing this vault. This device can set creation dates, so it has no need of it.',
				});
			}),
			visible: () => NEEDS_MODIFIED_DATE_FALLBACK || this.plugin.settings.setModifiedDateFromPublished,
			render: (setting: Setting) => {
				setting.addToggle((toggle) =>
					toggle.setValue(this.plugin.settings.setModifiedDateFromPublished).onChange(async (value) => {
						this.plugin.settings.setModifiedDateFromPublished = value;
						await this.plugin.saveSettings();
						// So switching it off on a machine that doesn't need it takes the control away with it,
						// rather than leaving a toggle that no longer applies here sitting on the General tab.
						this.refreshDomState();
					}),
				);
			},
		};
	}

	/**
	 * One of the two skip-interval dropdowns — the same control over a different field, so both are
	 * built from one place rather than written twice.
	 *
	 * An open Preview panel is told to catch up rather than picking the change up on the next episode:
	 * the interval is drawn *inside* the button's arrow, and a player still reading "30" while it
	 * jumps 10 reads as the setting not having taken.
	 */
	private skipIntervalRow(options: {
		name: string;
		desc: string;
		key: 'skipBackSeconds' | 'skipForwardSeconds';
	}): SettingDefinition {
		return {
			name: options.name,
			desc: options.desc,
			render: (setting: Setting) => {
				setting.addDropdown((dropdown) => {
					for (const seconds of SKIP_INTERVAL_OPTIONS) dropdown.addOption(String(seconds), `${seconds} seconds`);
					dropdown.setValue(String(this.plugin.settings[options.key])).onChange(async (value) => {
						this.plugin.settings[options.key] = Number(value);
						await this.plugin.saveSettings();
						this.plugin.refreshPreviewSkipIntervals();
					});
				});
			},
		};
	}

	/**
	 * A row that links one keychain secret — the API key's row, and the OAuth client secret's, built
	 * from one place so the two can't drift. Three SecretComponent facts it depends on, verified
	 * against obsidian-1.13.6.asar: its value is the secret's **ID**, not the secret; `onChange` passes
	 * **null** when the user unlinks via the X, despite being declared `(value: string)`; and its button
	 * opens Obsidian's "Add secret" create dialog when the keychain is empty, which is why an empty
	 * keychain gets an "Open keychain" button instead — linking is a choice among secrets the user
	 * already holds, never a create form they didn't ask for.
	 */
	private keychainLinkRow(options: {
		name: string;
		desc: string;
		emptyWarning: string;
		key: 'youtubeApiKeySecretId' | 'youtubeOAuthClientSecretId';
	}): SettingDefinition {
		return {
			name: options.name,
			// What a search reads. What's shown is drawn below, with how the link stands added to it.
			desc: options.desc,
			render: (setting: Setting) => this.drawKeychainLink(setting, options),
		};
	}

	private drawKeychainLink(
		setting: Setting,
		options: { desc: string; emptyWarning: string; key: 'youtubeApiKeySecretId' | 'youtubeOAuthClientSecretId' },
	): void {
		const secretId = this.plugin.settings[options.key];
		const secrets = this.app.secretStorage?.listSecrets() ?? [];
		const hasSecrets = secrets.length > 0;
		// Linked, but to a name this device's keychain doesn't hold. Checked ahead of the empty case,
		// which it usually is: the row that says what's wrong is the one every other message about a
		// missing key points at, so it's where the explanation lives.
		const linkMissing = secretId !== '' && !secrets.includes(secretId);

		setting.setDesc(
			createFragment((desc) => {
				desc.appendText(options.desc);
				if (linkMissing) {
					desc.createEl('br');
					desc.createSpan({ cls: 'downlink-setting-warning', text: missingSecretWarning(secretId) });
				} else if (!hasSecrets) {
					desc.createEl('br');
					desc.createSpan({ cls: 'downlink-setting-warning', text: options.emptyWarning });
				} else if (secretId) {
					// Named explicitly because the control only shows the masked value — without this
					// there's no way to tell which keychain entry a vault is pointed at, which matters
					// as soon as a user keeps more than one key (personal vs. work project).
					desc.createEl('br');
					desc.appendText('Linked to keychain secret ');
					desc.createEl('code', { text: secretId });
					desc.appendText('.');
				}
			}),
		);

		if (!hasSecrets) {
			setting.addButton((button) => button.setButtonText('Open keychain').onClick(() => this.openKeychainSettings()));
			return;
		}

		// Obsidian's own keychain control: it renders the masked value with a reveal toggle, an unlink
		// button, and a picker over the vault's existing secrets. Attached via addComponent since
		// Setting has no addSecret() builder.
		setting.addComponent((el) => {
			const secret = new SecretComponent(this.app, el)
				.setValue(secretId)
				.onChange((linked: string | null) => {
					this.plugin.settings[options.key] = linked ?? '';
					// Re-render so the description above tracks the change; the component itself has
					// already repainted its own masked value by this point.
					void this.plugin.saveSettings().then(() => this.update());
				});

			// Obsidian labels the button "Link..." — the ellipsis is its convention for "opens a dialog",
			// but the button is relabelled by touching its DOM because SecretComponent exposes no way to
			// set it. Matched on the trailing ellipsis rather than the whole label, so the "Change" state
			// (no ellipsis) and other locales pass through untouched.
			const buttonEl = el.querySelector('button');
			if (buttonEl?.textContent) buttonEl.textContent = buttonEl.textContent.replace(/(\.\.\.|…)$/, '');

			return secret;
		});
	}

	/**
	 * The account behind caption ingestion — see src/feeds/youtube-oauth.ts for why it is the user's own
	 * OAuth client rather than Downlink's, and CLAUDE.md for the rest.
	 *
	 * Two rows for the client and one for the connection, then the one caption choice that is vault-wide.
	 * The client id is a plain text field because it is public — it is in every sign-in URL — where the
	 * secret goes through the keychain exactly as the API key does. The connection row reads
	 * `youtubeAccountState` and says what to do in each state in a warning line rather than a tooltip: a
	 * disabled button fires no hover in Chromium.
	 */
	private captionRows(): SettingDefinition[] {
		return [
			{
				name: 'OAuth client ID',
				desc:
					'Lets Downlink read the caption tracks of channels you manage, as transcripts. In the same Google ' +
						'Cloud project as your API key, create an OAuth client of type “Desktop app”, paste its client ID ' +
						'here, and store its client secret under Settings → Keychain. A step-by-step guide is coming soon.',
				render: (setting: Setting) => {
					setting.addText((text) =>
						text
							.setPlaceholder('….apps.googleusercontent.com')
							.setValue(this.plugin.settings.youtubeOAuthClientId)
							.onChange(async (value) => {
								this.plugin.settings.youtubeOAuthClientId = value.trim();
								await this.plugin.saveSettings();
							}),
					);
				},
			},
			this.keychainLinkRow({
				name: 'OAuth client secret',
				desc:
					'The client secret Google shows beside that client ID. Google requires it even with PKCE; it stays in ' +
					'your keychain and is read only at the moment of use.',
				emptyWarning:
					'No secrets found in your keychain. Add the client secret under Settings → Keychain, then return here to link it.',
				key: 'youtubeOAuthClientSecretId',
			}),
			{
				name: 'YouTube account',
				// What a search reads. What's shown is drawn below, with how the connection stands added to it.
				desc: YOUTUBE_ACCOUNT_DESC,
				render: (setting: Setting) => this.drawYouTubeAccount(setting),
			},
			{
				name: 'Auto-generated captions',
				desc:
					'When a video has no caption track uploaded by its creator, ingest YouTube’s auto-generated one ' +
						'instead. Turned off, such videos are skipped — and videos YouTube flags as having no captions ' +
						'aren’t even listed, which saves 50 units each. Captions are ingested only for channels that ' +
						'have it switched on in their own settings.',
				render: (setting: Setting) => {
					setting.addToggle((toggle) =>
						toggle.setValue(this.plugin.settings.youtubeAutoCaptions).onChange(async (value) => {
							this.plugin.settings.youtubeAutoCaptions = value;
							await this.plugin.saveSettings();
						}),
					);
				},
			},
		];
	}

	/** The connection's row: how it stands on this device, and the buttons that change it. */
	private drawYouTubeAccount(setting: Setting): void {
		const state = youtubeAccountState(this.plugin);
		const connect = async (): Promise<void> => {
			await connectYouTubeAccount(this.plugin);
			this.update();
		};
		const disconnect = async (): Promise<void> => {
			await disconnectYouTubeAccount(this.plugin);
			new Notice('Downlink: YouTube account disconnected.');
			this.update();
		};

		setting.setDesc(
			createFragment((desc) => {
				desc.appendText(YOUTUBE_ACCOUNT_DESC);
				switch (state.state) {
					case 'client-missing':
						desc.createEl('br');
						desc.createSpan({
							cls: 'downlink-setting-warning',
							text: state.account
								? `Connected as ${accountLabel(state.account)} on another device, but this device has no OAuth client to ` +
									'refresh that connection with. Enter the client ID and link its secret above, then reconnect.'
								: 'Enter an OAuth client ID and link its secret above to connect.',
						});
						break;
					case 'none':
						break;
					case 'connected':
						desc.createEl('br');
						desc.appendText(
							`Connected as ${accountLabel(state.account)} (${state.account.title}) since ` +
								`${moment(state.account.connectedAt).format('LL')}.`,
						);
						break;
					case 'expired':
						desc.createEl('br');
						desc.createSpan({
							cls: 'downlink-setting-warning',
							text:
								`Google no longer accepts the connection to ${accountLabel(state.account)} — it was revoked, or it ` +
								'expired. Reconnect to carry on ingesting captions.',
						});
						break;
					case 'secret-missing':
						desc.createEl('br');
						desc.createSpan({
							cls: 'downlink-setting-warning',
							text:
								`This device's keychain has no entry for ${accountLabel(state.account)}. Connections are per ` +
								'device, and Obsidian stops showing them if it ever treats this vault as new. Reconnect here ' +
								'to ingest captions on this device.',
						});
						break;
				}
			}),
		);

		if (state.state === 'none' || (state.state === 'client-missing' && !state.account)) {
			setting.addButton((button) =>
				button
					.setButtonText('Connect')
					.setCta()
					.setDisabled(state.state === 'client-missing')
					.onClick(() => void connect()),
			);
		} else {
			if (state.state !== 'connected') {
				// Dead while the client is missing: the first thing to do is the rows above, and a button
				// that fails with invalid_client would say otherwise.
				setting.addButton((button) =>
					button
						.setButtonText('Reconnect')
						.setCta()
						.setDisabled(state.state === 'client-missing')
						.onClick(() => void connect()),
				);
			}
			setting.addButton((button) => button.setButtonText('Disconnect').setDestructive().setCta().onClick(() => void disconnect()));
		}
	}

	/**
	 * Switches the already-open settings modal to its Keychain tab.
	 *
	 * `app.setting` and `openTabById` are undocumented internals (not in obsidian.d.ts), so this
	 * degrades to telling the user where to go rather than throwing if either ever disappears.
	 * The tab's id is the literal 'keychain' — verified against obsidian-1.13.6.asar.
	 */
	private openKeychainSettings(): void {
		const settingModal = (this.app as App & { setting?: { openTabById?(id: string): unknown } }).setting;
		if (settingModal?.openTabById) {
			settingModal.openTabById('keychain');
			return;
		}
		new Notice('Downlink: open Settings → Keychain to add your YouTube API key.');
	}
}
