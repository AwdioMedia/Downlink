// Adds "Refresh feed" / "Feed settings" to the right-click menu of a folder that holds a
// feed's episode notes. Silently no-ops for any folder the feed registry doesn't recognize.

import { TFolder } from 'obsidian';
import DownlinkPlugin from '../main';
import { refreshFeed } from '../feeds/refresh-feed';
import { FeedSettingsModal } from './feed-settings-modal';

export function registerFeedFolderContextMenu(plugin: DownlinkPlugin): void {
	plugin.registerEvent(
		plugin.app.workspace.on('file-menu', (menu, file) => {
			if (!(file instanceof TFolder)) return;

			const feed = plugin.feedRegistry.getByFolderPath(file.path);
			if (!feed) return;

			menu.addItem((item) =>
				item
					.setTitle('Refresh feed')
					.setIcon('refresh-cw')
					.onClick(() => void refreshFeed(plugin, feed.feedId)),
			);

			menu.addItem((item) =>
				item
					.setTitle('Feed settings')
					.setIcon('settings')
					.onClick(() => new FeedSettingsModal(plugin.app, plugin, feed.feedId).open()),
			);
		}),
	);
}
