// Each Downlink view lives in the area it was designed for, and this is what holds it there.
//
// The dashboard and Downlink Review are full-width main-area tabs — the review left its modal
// *for* that width — and Preview is a sidebar panel built around a narrow column. Obsidian's tab
// drag-and-drop, the tab context menu and a restored workspace layout can land any of them
// anywhere, and the result is a dashboard crushed into a 200px dock or a preview sprawled across
// the main area.
//
// There is no public hook to refuse a drop, so a wrong one is corrected after the fact: every
// `layout-change` (which fires after a drop lands and after a layout restore) sweeps the three view
// types, and a leaf sitting where its view doesn't belong is rebuilt where it does. "Rebuilt",
// not moved — the view instance can't be carried between leaves without undocumented internals,
// so the stray is detached and the view's own activate method opens it afresh. Pop-out windows
// count as allowed for all three: a pop-out is a whole window, which is width for the two tabs and
// the arrangement preview-panel.md already accounts for.

import { Notice, WorkspaceLeaf } from 'obsidian';
import DownlinkPlugin from '../main';
import { DOWNLINK_DASHBOARD_VIEW_TYPE } from './dashboard-view';
import { PREVIEW_VIEW_TYPE } from './preview-view';
import { REVIEW_UPDATES_VIEW_TYPE, ReviewUpdatesView } from './review-updates-view';

type Placement = 'main' | 'left' | 'right' | 'popout';

interface ViewHome {
	allowed: readonly Placement[];
	/** The Notice for a leaf sent home: a statement of where the view lives, never a scolding. */
	notice: string;
	/** Called with the stray leaf still alive, so whatever it holds that is worth carrying over can
	 *  be read off it synchronously; returns the step that opens the view where it belongs, which
	 *  runs after the stray is detached. */
	reopen: (plugin: DownlinkPlugin, stray: WorkspaceLeaf) => () => Promise<unknown>;
}

const VIEW_HOMES: Record<string, ViewHome> = {
	[DOWNLINK_DASHBOARD_VIEW_TYPE]: {
		allowed: ['main', 'popout'],
		notice: 'Downlink Dashboard lives in the main area, so it was moved back.',
		reopen: (plugin) => () => plugin.activateDashboardView(),
	},
	[REVIEW_UPDATES_VIEW_TYPE]: {
		allowed: ['main', 'popout'],
		notice: 'Downlink Review lives in the main area, so it was moved back and reloaded.',
		// The verdicts are lost with the view; the request is not, so a review dragged mid-session
		// comes back on the same feed and kind rather than on the index. One re-fetch, which is
		// what the dashboard button costs.
		reopen: (plugin, stray) => {
			const request = stray.view instanceof ReviewUpdatesView ? stray.view.currentRequest() : undefined;
			return () => plugin.activateReviewUpdatesView(request);
		},
	},
	[PREVIEW_VIEW_TYPE]: {
		allowed: ['left', 'right', 'popout'],
		notice: 'Downlink Preview lives in a sidebar, so it was moved back.',
		// The loaded episode, the lock and any playback go with the view; activatePreviewView
		// re-syncs to the active note, which is the most that can be recovered.
		reopen: (plugin) => () => plugin.activatePreviewView(),
	},
};

export function registerViewPlacement(plugin: DownlinkPlugin): void {
	let settling = false;
	let pending = false;

	// Relocating fires 'layout-change' itself, so a sweep in flight ignores the events it causes
	// and runs once more afterwards, in case a real change arrived while it worked.
	const settle = () => {
		if (settling) {
			pending = true;
			return;
		}
		settling = true;
		void (async () => {
			try {
				do {
					pending = false;
					await settlePlacements(plugin);
				} while (pending);
			} catch (err) {
				console.error('[Downlink] Failed to put a view back where it lives:', err);
			} finally {
				settling = false;
			}
		})();
	};

	// A layout saved by an older build can restore a view anywhere; the sweep at startup is what
	// catches that. Mid-session the callback runs synchronously, which is why the registration
	// in main.ts has to follow the registerView calls.
	plugin.app.workspace.onLayoutReady(settle);
	plugin.registerEvent(plugin.app.workspace.on('layout-change', settle));
}

function placementOf(plugin: DownlinkPlugin, leaf: WorkspaceLeaf): Placement {
	const { workspace } = plugin.app;
	const root = leaf.getRoot();
	if (root === workspace.rootSplit) return 'main';
	if (root === workspace.leftSplit) return 'left';
	if (root === workspace.rightSplit) return 'right';
	return 'popout';
}

async function settlePlacements(plugin: DownlinkPlugin): Promise<void> {
	const { workspace } = plugin.app;
	for (const [type, home] of Object.entries(VIEW_HOMES)) {
		const leaves = workspace.getLeavesOfType(type);
		const settled = leaves.find((leaf) => home.allowed.includes(placementOf(plugin, leaf)));
		for (const leaf of leaves) {
			if (home.allowed.includes(placementOf(plugin, leaf))) continue;

			// Remembered before the detach, which is what empties it.
			const group = leaf.parent;

			if (settled) {
				// The view already has a leaf where it belongs, and these views are one-instance
				// (activateDashboardView and activateReviewUpdatesView both reuse an existing leaf),
				// so the stray is simply dropped in favour of it.
				leaf.detach();
				await workspace.revealLeaf(settled);
			} else {
				// `reopen` reads the stray first (the review's request), then it goes, and only
				// then is the view opened again. The detach has to come first: ensureSideLeaf
				// finds-or-creates by type, and would otherwise find the very leaf being moved.
				const open = home.reopen(plugin, leaf);
				leaf.detach();
				await open();
			}

			dropBackfilledEmptyPane(plugin, group);
			new Notice(home.notice);
		}
	}
}

/**
 * Obsidian backfills a sidebar tab group with its own blank "Empty" pane when a detach leaves it
 * with zero tabs (the reason onunload leaves the preview leaf in place rather than detaching it).
 * A dashboard dropped into a sidebar lands in a group of its own, so sending it home would leave
 * that blank tab behind. Only the stray's former group is looked at, and only right after the
 * detach, so a user's own empty tab elsewhere is never touched.
 */
function dropBackfilledEmptyPane(plugin: DownlinkPlugin, group: WorkspaceLeaf['parent'] | undefined): void {
	if (!group) return;
	for (const leaf of plugin.app.workspace.getLeavesOfType('empty')) {
		if (leaf.parent === group) leaf.detach();
	}
}
