import { App, Modal, Notice, Setting, TFile, moment, setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { refreshFeed } from '../feeds/refresh-feed';
import { getNextRefreshDueAt, REFRESH_INTERVAL_OPTIONS } from '../feeds/refresh-scheduler';
import { SUBFOLDER_STRUCTURE_OPTIONS, subfolderStructureLabel } from '../feeds/subfolders';
import { reorganizeSubfolders } from '../feeds/reorganize-subfolders';
import { DownlinkFeed, DownlinkSubfolderStructure } from '../types';

/**
 * The dropdown value standing for "inherit the global setting", shared by every override below.
 *
 * Only ever a control value: what's *stored* for inherit is the field being absent from the feed
 * record, which is what makes every feed registered before an override existed inherit it.
 */
const USE_DEFAULT = 'default';

export class FeedSettingsModal extends Modal {
	constructor(app: App, private readonly plugin: DownlinkPlugin, private readonly feedId: string) {
		super(app);
	}

	onOpen(): void {
		const feed = this.plugin.feedRegistry.get(this.feedId);
		if (!feed) {
			this.close();
			return;
		}

		const { contentEl } = this;
		const header = contentEl.createDiv({ cls: 'downlink-modal-header' });
		header.createEl('h2', { text: feed.title });

		const refreshButton = header.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Refresh now' } });
		setIcon(refreshButton, 'refresh-cw');
		refreshButton.addEventListener('click', () => {
			this.close();
			void refreshFeed(this.plugin, feed.feedId);
		});

		const status = contentEl.createDiv({ cls: 'downlink-modal-status' });
		const nextDueAt = getNextRefreshDueAt(feed, this.plugin.settings.refreshIntervalMinutes);
		status.createSpan({
			text: feed.lastRefreshedAt ? `Refreshed ${moment(feed.lastRefreshedAt).fromNow()}` : 'Never refreshed',
		});
		status.createSpan({
			text: !nextDueAt || nextDueAt.getTime() <= Date.now() ? ' · Next refresh due now' : ` · Next refresh ${moment(nextDueAt).fromNow()}`,
		});
		if (feed.lastRefreshError) {
			status.createSpan({ cls: 'downlink-feed-row-error', text: ` · Error: ${feed.lastRefreshError}` });
		}

		new Setting(contentEl)
			.setName('Feed URL')
			.setDesc(feed.feedUrl)
			.addExtraButton((button) =>
				button
					.setIcon('copy')
					.setTooltip('Copy feed URL')
					.onClick(async () => {
						await navigator.clipboard.writeText(feed.feedUrl);
						new Notice('Downlink: feed URL copied to clipboard.');
					}),
			);

		const defaultOption = REFRESH_INTERVAL_OPTIONS.find(
			(option) => option.value === this.plugin.settings.refreshIntervalMinutes,
		);
		new Setting(contentEl)
			.setName('Refresh interval')
			.setDesc('How often Downlink automatically checks this feed for new items. Overrides the global default.')
			.addDropdown((dropdown) => {
				dropdown.addOption(USE_DEFAULT, `Use default (${defaultOption?.label.toLowerCase() ?? 'unset'})`);
				for (const option of REFRESH_INTERVAL_OPTIONS) {
					dropdown.addOption(String(option.value), option.label);
				}
				dropdown
					.setValue(feed.refreshIntervalMinutes ? String(feed.refreshIntervalMinutes) : USE_DEFAULT)
					.onChange(async (value) => {
						feed.refreshIntervalMinutes = value === USE_DEFAULT ? undefined : Number(value);
						await this.plugin.feedRegistry.update(feed);
					});
			});

		// Podcasts only, so a YouTube feed doesn't get a control that can't do anything: a video note
		// is built from the Data API rather than from feed XML, and pendingXmlUpdates refuses YouTube
		// feeds outright. The subfolder structure is podcast-only for its own reason — see
		// DownlinkSubfolderStructure.
		if (feed.type === 'podcast') {
			this.addSubfolderStructureSetting(contentEl, feed);
			this.addEmbedSourceXmlSetting(contentEl, feed);
		}
	}

	/**
	 * The per-feed half of DownlinkSettings.subfolderStructure, and the one control that can refuse an
	 * option.
	 *
	 * Seasons is disabled for a show whose notes carry no season number, because there's no fetch here
	 * to hang the add-feed flow's modal off — so this refuses before the click rather than after it.
	 * Read off the notes rather than a stored flag, which is the same stance the chapters table takes:
	 * the note is the record, and metadataCache is already in memory so it costs nothing.
	 *
	 * Changing this files new episodes only. The button below is what moves the ones already here.
	 */
	private addSubfolderStructureSetting(contentEl: HTMLElement, feed: DownlinkFeed): void {
		const hasSeasons = this.feedNotesCarrySeasons(feed);

		const setting = new Setting(contentEl)
			.setName('Subfolder structure')
			.setDesc(
				'How this show’s episode notes are filed inside its folder. Overrides the global default. ' +
					'Applies to episodes added from now on — use “Reorganize episodes” below to move the ones ' +
					'you already have.',
			)
			.addDropdown((dropdown) => {
				dropdown.addOption(
					USE_DEFAULT,
					`Use default (${subfolderStructureLabel(this.plugin.settings.subfolderStructure)})`,
				);
				for (const option of SUBFOLDER_STRUCTURE_OPTIONS) dropdown.addOption(option.value, option.label);

				if (!hasSeasons) {
					// DropdownComponent exposes no way to disable one option, so the <option> element is
					// reached for directly. Left visible rather than removed: "this show has no seasons"
					// is the answer to the question, and an option that simply isn't there doesn't give it.
					const seasons = dropdown.selectEl.querySelector<HTMLOptionElement>('option[value="seasons"]');
					if (seasons) seasons.disabled = true;
				}

				dropdown.setValue(feed.subfolderStructure ?? USE_DEFAULT).onChange(async (value) => {
					feed.subfolderStructure = value === USE_DEFAULT ? undefined : (value as DownlinkSubfolderStructure);
					await this.plugin.feedRegistry.update(feed);
				});
			})
			.addButton((button) =>
				button
					.setButtonText('Reorganize episodes')
					// Here as well as in the command palette because this is where the structure was just
					// changed, and "what about the episodes I already have?" is asked at exactly this point.
					.setTooltip('Move this show’s existing episode notes into the folders above')
					.onClick(async () => {
						this.close();
						await reorganizeSubfolders(this.plugin, [feed]);
					}),
			);

		if (!hasSeasons) {
			setting.descEl.createDiv({
				cls: 'downlink-setting-warning',
				text: 'This podcast publishes no season metadata, so its episodes cannot be filed by season.',
			});
		}
	}

	/**
	 * Whether any of this show's episode notes records a season number.
	 *
	 * Stops at the first one that does, so a show with seasons costs a single lookup and only a show
	 * without them walks its whole catalogue — the cheap case is the common one either way, since this
	 * reads the metadata cache rather than the disk.
	 */
	private feedNotesCarrySeasons(feed: DownlinkFeed): boolean {
		return this.plugin.manifestStore.getByFeedUrl(feed.feedUrl).some((entry) => {
			if (entry.contentType !== 'podcast-episode') return false;
			const file = this.app.vault.getAbstractFileByPath(entry.path);
			if (!(file instanceof TFile)) return false;
			return this.app.metadataCache.getFileCache(file)?.frontmatter?.['season-number'] !== undefined;
		});
	}

	/**
	 * The per-feed half of DownlinkSettings.embedSourceXml.
	 *
	 * Three states rather than a toggle's two, for the reason the interval dropdown above has three:
	 * "inherit" has to stay reachable. A toggle would write an explicit value the first time it was
	 * touched and silently detach the feed from the global default forever, with no way back.
	 *
	 * Off here means exactly what off means globally — no new sections, nothing counted, and nothing
	 * removed from a note that already has one. See src/feeds/xml-section.ts.
	 */
	private addEmbedSourceXmlSetting(contentEl: HTMLElement, feed: DownlinkFeed): void {
		new Setting(contentEl)
			.setName('Embed source XML')
			.setDesc(
				'Keep a copy of the publisher’s own RSS markup in this show’s notes. Overrides the global ' +
					'default. Turning it off leaves sections already written in place; it only stops new ones.',
			)
			.addDropdown((dropdown) => {
				dropdown.addOption(USE_DEFAULT, `Use default (${this.plugin.settings.embedSourceXml ? 'on' : 'off'})`);
				dropdown.addOption('on', 'On');
				dropdown.addOption('off', 'Off');
				// `=== undefined`, not a truthiness test: a stored `false` is falsy and would read back
				// as "use default", making the off state unselectable.
				dropdown
					.setValue(feed.embedSourceXml === undefined ? USE_DEFAULT : feed.embedSourceXml ? 'on' : 'off')
					.onChange(async (value) => {
						feed.embedSourceXml = value === USE_DEFAULT ? undefined : value === 'on';
						await this.plugin.feedRegistry.update(feed);
					});
			});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
