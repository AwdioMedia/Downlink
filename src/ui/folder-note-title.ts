// Makes a folder note read as the channel or playlist it stands for, everywhere Obsidian would
// otherwise show its filename. Every folder note is called `index.md` (see
// src/feeds/folder-note.ts), so left alone the tab, the view header breadcrumb and the inline title
// at the top of the note all read "index" — and a window full of them is unusable.
//
// `aliases` can't do this: it only adds names that *resolve* to a note (links, quick switcher), and
// never changes what's displayed. All three labels come from one method instead — verified against
// the installed Obsidian build, `FileView.loadFile` sets the header title from `getDisplayText()`
// and then calls `leaf.updateHeader()` (which sets the tab title from it too), and
// `MarkdownView.onLoadFile` sets the inline title from it as well. So overriding that single method
// covers all three, and the override is installed on MarkdownView's own prototype so it can't
// affect any other kind of view.
//
// The inline title is where this needs care: it's a rename field. Obsidian wires it up as
//   focus -> fileBeingRenamed = file;  blur -> saveTitle(el)
// and saveTitle renames the file whenever the element's text differs from its basename — it never
// checks whether anything was actually typed. Displaying a name that isn't the filename is
// therefore, by itself, an armed rename: one click on the title and one click away renames
// `index.md` to the channel's name.
//
// `contentEditable = "false"` does NOT prevent that, which is worth knowing before reaching for it
// again: the element carries `tabIndex = -1`, so it stays click-focusable, and focus + blur is the
// whole trigger. Editing was never the requirement. So saveTitle itself is overridden to refuse for
// folder notes, and it's the guard that matters; non-editability is kept only so the caret and
// typing don't suggest an edit that won't stick. Renaming stays available from the file menu.

import { debounce, MarkdownView, WorkspaceLeaf } from 'obsidian';
import DownlinkPlugin from '../main';
import { folderNoteTitle, isFolderNote } from '../feeds/folder-note';

type MarkdownViewInternals = MarkdownView & {
	/** The editable `# title` at the top of a note. Undocumented, so every use is optional. */
	inlineTitleEl?: HTMLElement;
	/** The view header's title, left of the breadcrumb separator. Also undocumented. */
	titleEl?: HTMLElement;
};

type LeafInternals = WorkspaceLeaf & { updateHeader?: () => void };

type DisplayTextHost = { getDisplayText: (this: MarkdownView) => string };

/** Undocumented, hence optional — a build without it just loses the guard rather than throwing. */
type SaveTitleHost = { saveTitle?: (this: MarkdownView, el: HTMLElement) => unknown };

export function registerFolderNoteTitles(plugin: DownlinkPlugin): void {
	// Viewed as a plain function-valued property rather than a method, so lifting it off the
	// prototype to call with an explicit receiver is what it looks like it is.
	const proto = MarkdownView.prototype as unknown as DisplayTextHost;
	const original = proto.getDisplayText;
	// getDisplayText is FileView's, inherited rather than MarkdownView's own — so cleanup deletes the
	// property to expose the inherited one again, instead of pinning a copy of it here forever.
	const hadOwnMethod = Object.prototype.hasOwnProperty.call(proto, 'getDisplayText');

	proto.getDisplayText = function (this: MarkdownView) {
		// Guarded because this runs for every markdown view in the app: a throw here would take out
		// every tab title in the vault, not just Downlink's.
		try {
			const title = this.file ? folderNoteTitle(plugin, this.file) : undefined;
			if (title) return title;
		} catch (error) {
			console.error('[Downlink] Failed to resolve a folder note title:', error);
		}
		return original.call(this);
	};

	plugin.register(() => {
		if (hadOwnMethod) proto.getDisplayText = original;
		else delete (proto as Partial<DisplayTextHost>).getDisplayText;
		// Explicitly restoring, not just re-syncing: the feed registry is still in memory during
		// unload, so "is this a folder note" still answers yes and would leave every folder note's
		// inline title non-editable after the plugin is gone.
		syncOpenViews(plugin, true);
	});

	blockFolderNoteRenames(plugin);

	// Debounced because 'data-changed' fires several times over one feed refresh, and each pass
	// writes to every open markdown tab's header.
	const scheduleSync = debounce(() => syncOpenViews(plugin), 100, true);

	// Views open before this point already drew their titles from the unpatched method, and nothing
	// redraws them on its own until the file is reloaded.
	plugin.app.workspace.onLayoutReady(scheduleSync);

	// A leaf that loads a different file reuses the same inline-title element, so editability has to
	// follow the file rather than being set once. The titles themselves are already correct by this
	// point — loadFile sets them from the patched method.
	plugin.registerEvent(plugin.app.workspace.on('file-open', scheduleSync));
	plugin.registerEvent(plugin.app.workspace.on('layout-change', scheduleSync));

	// The displayed name is the note's own `title` frontmatter, so a refresh that rewrites it (a
	// channel rebrands, a playlist is renamed) repaints here rather than waiting for the note to be
	// reopened. This also covers the gap right after a note is created, when the cache hasn't parsed
	// its frontmatter yet and getDisplayText has nothing to return but the filename.
	plugin.registerEvent(plugin.app.metadataCache.on('changed', scheduleSync));
}

/**
 * Refuses the inline title's rename for a folder note, and puts the displayed name back.
 *
 * This is the guard that actually matters — see this module's header. Obsidian calls saveTitle on
 * every blur of the title element, and it renames on nothing more than "the text differs from the
 * filename", which for a folder note is permanently true by design.
 *
 * Returning truthy is deliberate: Obsidian's onInlineTitleBlur resets the element to the file's
 * basename when saveTitle reports falsy, which would flash "index" back into the heading.
 */
function blockFolderNoteRenames(plugin: DownlinkPlugin): void {
	const proto = MarkdownView.prototype as unknown as SaveTitleHost;
	const original = proto.saveTitle;
	if (!original) return;

	const hadOwnMethod = Object.prototype.hasOwnProperty.call(proto, 'saveTitle');

	proto.saveTitle = function (this: MarkdownView, el: HTMLElement) {
		try {
			if (this.file && isFolderNote(plugin, this.file.path)) {
				el.setText(this.getDisplayText());
				return Promise.resolve(true);
			}
		} catch (error) {
			console.error('[Downlink] Failed to check a note before renaming it from its title:', error);
		}
		return original.call(this, el);
	};

	plugin.register(() => {
		if (hadOwnMethod) proto.saveTitle = original;
		else delete proto.saveTitle;
	});
}

/** `restoring` hands every view back to Obsidian's own behavior — see the unload path above. */
function syncOpenViews(plugin: DownlinkPlugin, restoring = false): void {
	for (const leaf of plugin.app.workspace.getLeavesOfType('markdown')) {
		const view = leaf.view;
		if (!(view instanceof MarkdownView) || !view.file) continue;

		const internals = view as MarkdownViewInternals;
		const displayText = view.getDisplayText();

		internals.titleEl?.setText(displayText);
		// Never while the user is typing in it — that would overwrite a rename mid-edit.
		if (internals.inlineTitleEl && internals.inlineTitleEl !== activeElementIn(internals.inlineTitleEl)) {
			internals.inlineTitleEl.setText(displayText);
		}
		(leaf as LeafInternals).updateHeader?.();

		// Locked only for a folder note, whose inline title now shows a name that isn't its filename —
		// see this module's header for what blurring an edited title does.
		const lockTitle = !restoring && isFolderNote(plugin, view.file.path);
		if (internals.inlineTitleEl) internals.inlineTitleEl.contentEditable = lockTitle ? 'false' : 'true';
	}
}

/** The focused element in the same document as `el` — popped-out windows have their own. */
function activeElementIn(el: HTMLElement): Element | null {
	return el.ownerDocument.activeElement;
}
