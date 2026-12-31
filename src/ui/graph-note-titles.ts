// Makes a folder note read as the channel, show, network or hub it stands for in **Graph View**.
//
// Every folder note is called `index.md` (see src/feeds/folder-note.ts), and src/ui/folder-note-title.ts
// already fixes what that costs in the three surfaces it can reach — the tab, the view-header
// breadcrumb, and the inline title — by overriding `MarkdownView.prototype.getDisplayText`. Graph
// View is the fourth surface and that patch cannot reach it, because **a graph node is not a view**.
// Left alone, the densest and most-linked nodes in the whole graph all read "index".
//
// `aliases` can't do it here either, for the reason it can't do it there: it adds names that
// *resolve*, never names that display. And the graph is a PIXI/WebGL canvas rather than DOM, so
// there is no CSS hook — see the note on `InfinityScroll` under "Note dates match publication
// dates" in CLAUDE.md for the neighbouring version of that lesson.
//
// Everything below was verified by reading `app.js` out of `obsidian-1.13.7.asar`.
//
// **The node class is not the thing to patch.** It's module-local (minified `p$`), so it isn't on
// the `obsidian` API and can't be reached by name — only through an instance. Patching its prototype
// would also run Downlink's resolver for *every* node in the vault's graph, thousands per `setData`,
// to serve the handful that are folder notes. So the override is stamped as an **own**
// `getDisplayText` property on the folder-note nodes themselves: the cost and the blast radius are
// scoped to exactly those nodes, and teardown is a `delete`.
//
// **The renderer is what's reachable.** Both graph views — `graph` and `localgraph` — build
// `this.renderer = new v$(this.contentEl, …)` in their own constructor, so `view.renderer` exists as
// soon as the leaf's view does, before any data arrives; and both construct the *same* renderer
// class, so `Object.getPrototypeOf(view.renderer)` from either leaf is one object covering both.
// Nodes are created and destroyed only in `renderer.setData(data)`, called from the data engine's
// `render()` on `metadataCache.on('resolved')` and on option changes — which is why that's the
// method wrapped.
//
// **A label is baked once and never re-read.** `getDisplayText()` is called exactly once per node,
// inside `initGraphics()`, and the string goes into a `PIXI.Text`; `initGraphics` bails immediately
// if `this.rendered`, and `render()` re-applies the text *style* when `fontDirty` is set without
// ever re-reading the text. So a title that lands late — the metadata cache catching up on a note
// created a moment ago, or a channel that rebrands — cannot reach the screen on its own. The only
// way back is `clearGraphics()` (which destroys circle, highlight and text and sets
// `rendered = false`) plus a scheduled frame. Hence `repaintStaleNodes`.
//
// **`changed()` is the frame to schedule, and it is safe.** `renderCallback` opens with
// `if (renderTimer = null, px && !(idleFrames > 60)) { … }`, so on a settled graph a frame scheduled
// by `queueRender()` alone does nothing at all. `changed()` is `idleFrames = 0; queueRender()`, and
// `idleFrames` is purely a *render*-loop counter — the force simulation is re-heated only by
// `worker.postMessage({ alpha: .3, run: true })`, which happens in `setData`, `setForces` and node
// dragging, never here. (`onWheel` calls `changed()`, and zooming plainly doesn't re-settle a
// layout.) So relabelling a node does not make the graph drift.
//
// Unlike the inline title, **a graph label is not a rename field** — it's a texture, there is no
// `saveTitle` counterpart, and none of `folder-note-title.ts`'s rename hazard applies. Don't go
// looking for the guard.
//
// This is display only, and the graph's own search box needs no help. It matches a note's whole text,
// properties included (read in `obsidian-1.16.2.asar`), so a channel's real name finds its folder note
// through the `title` and `aliases` written there. `index` still matches every one, by filename.

import { debounce, TFile, View } from 'obsidian';
import DownlinkPlugin from '../main';
import { folderNoteTitle, isFolderNote } from '../feeds/folder-note';

/**
 * Obsidian's graph node — minified `p$`, module-local, absent from `obsidian.d.ts`. Only what
 * Downlink touches is declared, and everything undocumented is optional so a restructured build
 * no-ops rather than throwing.
 */
type GraphNode = {
	/** The vault path for a file node (`Show/index.md`); a tag name or link text for the others. */
	id: string;
	/** True once initGraphics has built the PIXI objects, false again after clearGraphics. */
	rendered?: boolean;
	getDisplayText: (this: GraphNode) => string;
	clearGraphics?: (this: GraphNode) => void;
};

/** The graph renderer — minified `v$`, shared by the `graph` and `localgraph` views. */
type GraphRenderer = {
	nodes?: GraphNode[];
	/** `idleFrames = 0; queueRender()` — the only wake that survives a settled graph. */
	changed?: () => void;
};

/**
 * Viewed as a plain function-valued property rather than a method, so lifting it off the prototype
 * to call with an explicit receiver is what it looks like it is.
 */
type SetDataHost = { setData?: (this: GraphRenderer, ...args: unknown[]) => unknown };

/** Both graph views build `renderer` in the view constructor; a *deferred* leaf has no view at all. */
type GraphViewInternals = View & { renderer?: GraphRenderer };

type GraphTitleState = {
	/** Prototypes already wrapped — a `graph` and a `localgraph` leaf resolve to the same object. */
	patched: WeakSet<object>;
	/** What the stamp last returned for a node, i.e. what is baked into its PIXI.Text. */
	baked: WeakMap<GraphNode, string>;
	/** One restore per wrapped prototype. Closes over prototypes only — never over a renderer. */
	restores: (() => void)[];
};

export function registerGraphNoteTitles(plugin: DownlinkPlugin): void {
	const state: GraphTitleState = { patched: new WeakSet(), baked: new WeakMap(), restores: [] };

	// Debounced because 'data-changed' fires several times over one feed refresh, and each pass walks
	// every node in every open graph.
	const scheduleSync = debounce(() => syncOpenGraphs(plugin, state), 100, true);

	// Graphs restored from a saved workspace are already open by the time the plugin loads.
	plugin.app.workspace.onLayoutReady(scheduleSync);

	plugin.registerEvent(plugin.app.workspace.on('layout-change', scheduleSync));

	// A graph leaf restored in the background is *deferred* (1.7.2+) and carries no view to read a
	// renderer off, so the sweep above legitimately finds nothing to patch until it's focused. One
	// extra line, and the sweep is a no-op when nothing has changed.
	plugin.registerEvent(plugin.app.workspace.on('active-leaf-change', scheduleSync));

	// A feed's folder note appearing, moving or being deleted changes which nodes are folder notes.
	plugin.registerEvent(plugin.events.on('data-changed', () => scheduleSync()));

	// The name is the note's own `title` frontmatter, so a refresh that rewrites it — a channel
	// rebrands, a playlist is renamed — repaints here. This also covers the gap right after a note is
	// created, when the cache hasn't parsed its frontmatter yet and the stamp has nothing to return
	// but the filename. Guarded to folder notes — `getByPath` is a Map lookup — so an ordinary edit
	// anywhere else in the vault costs that and nothing more.
	plugin.registerEvent(
		plugin.app.metadataCache.on('changed', (file) => {
			if (!isFolderNote(plugin, file.path)) return;
			scheduleSync();
		}),
	);

	plugin.register(() => {
		// Restoring `setData` *first* is what stops the unstamp pass racing a `setData` that would
		// re-stamp the nodes it has just cleaned.
		for (const restore of state.restores) restore();
		state.restores.length = 0;

		// Explicitly restoring, not just leaving it: the manifest is still in memory during unload, so
		// every stamped node would keep answering with its title after the plugin is gone.
		syncOpenGraphs(plugin, state, true);
	});
}

/**
 * The renderers of every open graph leaf, global and local.
 *
 * A leaf whose view is still deferred has no renderer; skipped rather than forced to load, since
 * materializing a view to relabel nodes nobody is looking at would allocate a PIXI/WebGL context and
 * an iframe for nothing.
 */
function graphRenderers(plugin: DownlinkPlugin): GraphRenderer[] {
	const { workspace } = plugin.app;
	const leaves = [...workspace.getLeavesOfType('graph'), ...workspace.getLeavesOfType('localgraph')];

	return leaves
		.map((leaf) => (leaf.view as GraphViewInternals).renderer)
		.filter((renderer): renderer is GraphRenderer => renderer !== undefined && renderer !== null);
}

/**
 * Patches, stamps and repaints every open graph — the whole of what this module does per pass.
 *
 * Patching from here is what makes the wrap lazy-on-first-sight, and the sweep that follows in the
 * same synchronous pass is what closes the race with it: a view may well have called `setData`
 * before the plugin ever saw the leaf, and those nodes are stamped and repainted here rather than
 * waiting for data to change. Worst case is one flicker on the first graph ever opened.
 */
function syncOpenGraphs(plugin: DownlinkPlugin, state: GraphTitleState, restoring = false): void {
	for (const renderer of graphRenderers(plugin)) {
		if (!restoring) patchRenderer(plugin, renderer, state);

		if (restoring) unstampNodes(renderer);
		else stampNodes(plugin, renderer, state);

		repaintStaleNodes(renderer, state);
	}
}

/** Wraps `setData` on this renderer's prototype, once per prototype. */
function patchRenderer(plugin: DownlinkPlugin, renderer: GraphRenderer, state: GraphTitleState): void {
	const proto = Object.getPrototypeOf(renderer) as SetDataHost | null;
	if (!proto || state.patched.has(proto)) return;

	const original = proto.setData;
	if (typeof original !== 'function') return;

	// Today both views construct the renderer class directly, so this is that class's own method. The
	// check is kept for the day one of them is subclassed: the wrapper would then be a *new* own
	// property on the subclass, and a blind reassignment on restore would pin a copy of the inherited
	// method there forever. Same refinement folder-note-title.ts makes for FileView's getDisplayText.
	const hadOwnMethod = Object.prototype.hasOwnProperty.call(proto, 'setData');

	proto.setData = function (this: GraphRenderer, ...args: unknown[]) {
		const result = original.apply(this, args);

		// Guarded because this runs inside the graph engine's own render pass: a throw here would take
		// out the graph rather than one label. Stamping only — the nodes setData has just made are
		// unrendered, so there is nothing baked to be stale and a repaint would be pure cost on the one
		// path that runs with a few thousand nodes in hand.
		try {
			stampNodes(plugin, this, state);
		} catch (error) {
			console.error('[Downlink] Failed to label folder notes in the graph:', error);
		}

		return result;
	};

	state.patched.add(proto);
	state.restores.push(() => {
		if (hadOwnMethod) proto.setData = original;
		else delete proto.setData;
	});
}

/** Stamps every folder-note node in this renderer that isn't stamped already. */
function stampNodes(plugin: DownlinkPlugin, renderer: GraphRenderer, state: GraphTitleState): void {
	for (const node of renderer.nodes ?? []) {
		if (Object.prototype.hasOwnProperty.call(node, 'getDisplayText')) continue;

		// `isFolderNote` alone, and deliberately never `node.type`: the local graph's centre node is
		// created as `'focused'`, and that node is exactly the folder note whose local graph was just
		// opened. It's also the cheapest possible rejection — a manifest Map lookup — so every episode,
		// video, tag and unresolved node costs that and nothing more.
		if (!isFolderNote(plugin, node.id)) continue;

		stampNode(plugin, node, state);
	}
}

/**
 * Shadows one node's inherited `getDisplayText` with an own property.
 *
 * A live resolver rather than a cached string, so a note dragged out of its folder stops being a
 * folder note and heals back to its filename on the next repaint, with no bookkeeping to keep in
 * step.
 */
function stampNode(plugin: DownlinkPlugin, node: GraphNode, state: GraphTitleState): void {
	const original = node.getDisplayText;

	node.getDisplayText = function (this: GraphNode) {
		let label: string | undefined;
		try {
			label = graphNodeLabel(plugin, this.id);
		} catch (error) {
			console.error('[Downlink] Failed to resolve a folder note title for the graph:', error);
		}

		const text = label ?? original.call(this);
		// The fallback is recorded too, so a stamped node the cache hasn't caught up with yet never
		// reads as stale and can't drive a repaint on every pass.
		state.baked.set(this, text);
		return text;
	};
}

/**
 * What a folder note should be called in the graph.
 *
 * Two answers, because the folder notes fall into two kinds.
 *
 * A **hub** — a channel's `Playlists` or `Shorts` folder — carries the bare word "Playlists" or
 * "Shorts" as its `title`, named for the folder it stands for so that its tab reads like the folder.
 * In a tab that's right; in a graph you see every channel's at once, so a vault of twelve channels
 * draws twelve nodes reading "Playlists". These notes already carry `<Feed> playlists` / `<Feed>
 * shorts` in `aliases`, written for exactly this problem one surface over (the file is called
 * `index`, and every channel has one), so the graph reads the name that is already there rather than
 * inventing a fourth spelling of it.
 *
 * The **last** alias, because `ensureListEntry` appends and `ensureAlias` is add-only: a renamed
 * channel's hub keeps the name it was known by first and the current one last. The accepted wart is
 * that an alias the user typed in themselves is appended too and would win — which reads as a
 * feature rather than a bug, since it's the name they chose for that note.
 *
 * Everything else — a show, a network, a channel — takes its `title`, which is the same name the
 * tab, the breadcrumb and the inline title already show, so the graph agrees with every other
 * surface. Two feeds sharing a title (a podcast and its YouTube simulcast) read alike here exactly
 * as they already do in tabs; the folder name is what tells them apart, in the explorer, which is
 * where that ambiguity belongs.
 */
function graphNodeLabel(plugin: DownlinkPlugin, path: string): string | undefined {
	const file = plugin.app.vault.getAbstractFileByPath(path);
	if (!(file instanceof TFile)) return undefined;

	const title = folderNoteTitle(plugin, file);
	if (!title) return undefined;

	const contentType = plugin.manifestStore.getByPath(path)?.contentType;
	if (contentType !== 'youtube-playlists' && contentType !== 'youtube-shorts') return title;

	return lastAlias(plugin, file) ?? title;
}

/** The most recently written entry in a note's `aliases`, if it has any. */
function lastAlias(plugin: DownlinkPlugin, file: TFile): string | undefined {
	const aliases: unknown = plugin.app.metadataCache.getFileCache(file)?.frontmatter?.aliases;

	// Obsidian accepts a bare string as a one-entry list, the shape ensureListEntry normalizes.
	if (typeof aliases === 'string') {
		const trimmed = aliases.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	if (!Array.isArray(aliases)) return undefined;

	for (const entry of [...(aliases as unknown[])].reverse()) {
		if (typeof entry !== 'string') continue;
		const trimmed = entry.trim();
		if (trimmed.length > 0) return trimmed;
	}
	return undefined;
}

/**
 * Redraws the nodes whose label no longer matches what's baked into them.
 *
 * **Only nodes this module has touched are candidates**, and that test is load-bearing rather than an
 * optimization. A node is ours if it carries the stamp, or if `baked` remembers a label for it — the
 * second clause is what covers teardown, where the stamp has just been deleted and the whole point is
 * to notice that the inherited answer now differs. Without the test, every video, episode and tag
 * node in the graph has no baked entry, reads as stale, and gets cleared and redrawn on every sweep
 * for good: they are never stamped, so nothing ever writes them an entry to converge on.
 *
 * `baked` is read **before** `getDisplayText()`, because the stamp writes it as a side effect of
 * being called — reading after would compare the new value against itself and find nothing stale.
 * That is what leaves a stamped-but-unbaked node reading as stale, which is the first-open race: it
 * was drawn before the stamp landed, and it converges because the re-init writes the entry.
 *
 * Nothing is cleared unless there's a way to schedule the frame that would redraw it: a node with
 * destroyed graphics and no frame coming is a node drawn as nothing.
 */
function repaintStaleNodes(renderer: GraphRenderer, state: GraphTitleState): void {
	const stale: GraphNode[] = [];

	for (const node of renderer.nodes ?? []) {
		if (!node.rendered || typeof node.clearGraphics !== 'function') continue;

		const stamped = Object.prototype.hasOwnProperty.call(node, 'getDisplayText');
		if (!stamped && !state.baked.has(node)) continue;

		const baked = state.baked.get(node);
		if (baked !== undefined && baked === node.getDisplayText()) continue;
		stale.push(node);
	}

	// The common pass finds nothing, writes nothing and schedules no frame.
	if (stale.length === 0 || typeof renderer.changed !== 'function') return;

	for (const node of stale) node.clearGraphics?.();
	renderer.changed();
}

/**
 * Hands every node back to Obsidian's own label.
 *
 * The `baked` entry is deliberately left standing: it's what the node is still *drawn* with, and it's
 * what lets the repaint that follows notice the inherited answer now differs.
 */
function unstampNodes(renderer: GraphRenderer): void {
	for (const node of renderer.nodes ?? []) {
		if (!Object.prototype.hasOwnProperty.call(node, 'getDisplayText')) continue;
		delete (node as Partial<GraphNode>).getDisplayText;
	}
}
