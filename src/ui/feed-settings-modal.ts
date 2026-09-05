import { App, Modal, Notice, Setting, moment, setIcon } from 'obsidian';
import DownlinkPlugin from '../main';
import { refreshFeed } from '../feeds/refresh-feed';
import { getNextRefreshDueAt, REFRESH_INTERVAL_OPTIONS } from '../feeds/refresh-scheduler';
import { DownlinkFeed } from '../types';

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
		// feeds outright.
		if (feed.type === 'podcast') this.addEmbedSourceXmlSetting(contentEl, feed);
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
