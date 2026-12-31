'use strict';
// What the scenarios share: vaults on disk, Downlink running over them, and feeds served from this process.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const obsidian = require('./obsidian.cjs');

// Set by run.mjs: this scenario's own folder, and the one holding the plugin built from src.
const { SCENARIO_FOLDER: FOLDER, SCENARIO_BUILD: BUILD } = process.env;
const PLUGIN_FOLDER = '.obsidian/plugins/downlink';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const range = (count, from = 1) => Array.from({ length: count }, (_, i) => from + i);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- Reporting ---

/** One check. `got` is printed where it fails. */
function expect(ok, line, got) {
	console.log(`  ${ok ? 'ok' : 'NOT OK'}: ${line}`);
	if (ok) return;
	process.exitCode = 1;
	if (got === undefined) return;
	for (const one of Array.isArray(got) && got.length > 0 ? got : [got]) {
		console.log(`      got: ${typeof one === 'string' ? one : JSON.stringify(one)}`);
	}
}

/** Checks that two sets of notes, path to text, are the same, and shows where any that aren't first differ. */
function expectSame(before, after, line) {
	const different = changed(before, after).map((file) => {
		if (!(file in before)) return `${file} is new`;
		if (!(file in after)) return `${file} is gone`;
		const [was, is] = [before[file].split('\n'), after[file].split('\n')];
		const at = range(Math.max(was.length, is.length), 0).find((i) => was[i] !== is[i]);
		return `${file}: ${JSON.stringify(was[at])} is now ${JSON.stringify(is[at])}`;
	});
	expect(different.length === 0, line, different);
}

/** Something to read when a scenario is run by name. Not a check. */
const info = (...what) => console.log('   ', ...what);

// --- Vaults ---

/** A vault with Downlink installed. */
function vault(name = 'A') {
	const root = path.join(FOLDER, name);
	fs.mkdirSync(path.join(root, PLUGIN_FOLDER), { recursive: true });
	fs.copyFileSync(path.join(BUILD, 'manifest.json'), path.join(root, PLUGIN_FOLDER, 'manifest.json'));
	return root;
}

const dataFile = (root) => path.join(root, PLUGIN_FOLDER, 'data.json');

/** What removing Downlink and putting it back leaves: every note, and no record of any. */
function reinstall(root) {
	for (const name of ['data.json', 'data.backup.json']) {
		fs.rmSync(path.join(root, PLUGIN_FOLDER, name), { force: true });
	}
}

/** What a sync service does: every note, and with `data` Downlink's own file as well. */
function sync(from, to, { data = false } = {}) {
	for (const file of tree(from)) {
		fs.mkdirSync(path.dirname(onDisk(to, file)), { recursive: true });
		fs.copyFileSync(onDisk(from, file), onDisk(to, file));
	}
	if (data) fs.copyFileSync(dataFile(from), dataFile(to));
}

function newApp(root, { secrets = {}, unindexed, config }) {
	const vault = Object.assign(new obsidian.Vault(root), { config });
	const workspace = {
		layoutReady: false,
		getLeavesOfType: () => [],
		iterateAllLeaves() {},
		on: () => ({}),
		getActiveFile: () => null,
		ensureSideLeaf: async () => ({
			loadIfDeferred: async () => {},
			detach() {},
			view: { getViewType: () => 'downlink-preview' },
		}),
		containerEl: document.createElement('div'),
	};
	const local = {};
	const metadataCache = Object.assign(new obsidian.MetadataCache(vault), { unindexed });
	return {
		vault,
		// Whatever else is asked of the workspace is about drawing, and nothing is drawn.
		workspace: new Proxy(workspace, { get: (target, name) => (name in target ? target[name] : () => null) }),
		metadataCache,
		fileManager: new obsidian.FileManager(vault, metadataCache),
		secretStorage: { getSecret: (id) => secrets[id] ?? null, listSecrets: () => Object.keys(secrets) },
		internalPlugins: {
			getPluginById: () => ({ enabled: true, instance: {} }),
			getEnabledPluginById: () => ({}),
			plugins: { bases: { enabled: true } },
			on: () => ({}),
		},
		plugins: { plugins: {}, enabledPlugins: new Set() },
		loadLocalStorage: (name) => local[name] ?? null,
		saveLocalStorage: (name, value) => {
			local[name] = value;
		},
	};
}

/**
 * Opens a vault the way Obsidian does: loads the plugin, then says the layout is ready, and waits for
 * whatever Downlink does at startup.
 *
 * Every call loads the plugin afresh, as a restart or another computer would, so no copy sees what another
 * has in memory. With `sharing`, an already open vault, the new copy runs in the same Obsidian as that one,
 * as when the plugin is turned off and on again.
 *
 * `unindexed` says which files Obsidian hasn't read yet, `config` is the user's Obsidian settings, and
 * `secrets` is their keychain.
 */
async function openVault(root, { sharing, ...options } = {}) {
	const bundle = require.resolve(path.join(BUILD, 'main.js'));
	delete require.cache[bundle];
	const code = require(bundle);

	const app = sharing?.app ?? newApp(root, options);
	const whenReady = [];
	app.workspace.onLayoutReady = (callback) => whenReady.push(callback);
	const manifest = JSON.parse(fs.readFileSync(path.join(root, PLUGIN_FOLDER, 'manifest.json'), 'utf8'));
	const plugin = new code.DownlinkPlugin(app, { ...manifest, dir: PLUGIN_FOLDER });

	await plugin.onload();
	app.workspace.layoutReady = true;
	for (const callback of whenReady) callback();
	if (!options.unindexed) app.metadataCache.trigger('resolved');
	await sleep(250);
	while (code.isRefreshingAllFeeds()) await sleep(50);
	return { plugin, code, app };
}

// --- Downlink ---

const feedOf = (v, url) => v.plugin.feedRegistry.getByFeedUrl(url);

/** What Downlink has on record for each of a feed's notes. */
const records = (v, url) => v.plugin.manifestStore.getByFeedUrl(url);
const pathsOf = (v, url) => records(v, url).map(({ path: file }) => file).sort();
/** Those of notes that were picked up and still have a section whose source hasn't been read. */
const unread = (v, url) => records(v, url).filter(({ recovered }) => recovered);

/** How many notes of each kind are on record, in alphabetical order. */
function kindsOf(v, url) {
	const kinds = {};
	const all = records(v, url).map(({ contentType }) => contentType);
	for (const kind of all.sort()) kinds[kind] = (kinds[kind] ?? 0) + 1;
	return kinds;
}

function mustHaveWorked(v, url) {
	const error = feedOf(v, url).lastRefreshError;
	if (error) throw new Error(`refreshing ${url} failed: ${error}`);
}

async function add(v, url, options = {}, type = 'podcast') {
	await v.code.addFeed(v.plugin, url, type, options);
	mustHaveWorked(v, url);
}

async function refresh(v, url) {
	await v.code.refreshFeed(v.plugin, feedOf(v, url).feedId);
	mustHaveWorked(v, url);
}

/** Changes something about a feed, as its settings would. */
async function setFeed(v, url, change) {
	await v.plugin.feedRegistry.update(Object.assign(feedOf(v, url), change));
}

/** Runs "Repair note tracking", which always ends by saying what it found. */
async function repair(v) {
	const before = obsidian.notices.length;
	const finished = (notice) => /^Downlink: (all tracked notes|repaired)/.test(notice);
	v.plugin.commands['repair-manifest'].callback();
	while (!obsidian.notices.slice(before).some(finished)) await sleep(20);
}

/** How many updates of each kind are waiting in Downlink Review. */
function pending(v, url) {
	const waiting = {};
	for (const kind of ['Description', 'Chapter', 'Transcript', 'Xml', 'Base']) {
		waiting[kind] = v.code[`pending${kind}Updates`](v.plugin, feedOf(v, url)).length;
	}
	return waiting;
}

function expectNothingPending(v, url) {
	const waiting = pending(v, url);
	const none = Object.values(waiting).every((count) => count === 0);
	expect(none, 'nothing is waiting in Downlink Review', waiting);
}

/** The Notices shown since this was last asked. */
const notices = () => obsidian.notices.splice(0);

// --- Notes ---

/** Every file in a vault, leaving out hidden folders. */
function tree(root) {
	const files = [];
	const walk = (folder) => {
		for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
			if (entry.name.startsWith('.')) continue;
			const at = path.posix.join(folder, entry.name);
			if (entry.isDirectory()) walk(at);
			else files.push(at);
		}
	};
	walk('');
	return files.sort();
}

const onDisk = (root, file) => path.join(root, file);
const exists = (root, file) => fs.existsSync(onDisk(root, file));
const text = (root, file) => fs.readFileSync(onDisk(root, file), 'utf8');
const infoOf = (root, file) => obsidian.getFrontMatterInfo(text(root, file));
const props = (root, file) => obsidian.parseYaml(infoOf(root, file).frontmatter) ?? {};
const body = (root, file) => text(root, file).slice(infoOf(root, file).contentStart);
/** The headings of a note's sections, in order. */
const sections = (root, file) => [...body(root, file).matchAll(/^# (.+)$/gm)].map(([, heading]) => heading);
const downlinkIds = (root) => tree(root).map((file) => props(root, file)['downlink-id']);

function write(root, file, content) {
	fs.mkdirSync(path.dirname(onDisk(root, file)), { recursive: true });
	fs.writeFileSync(onDisk(root, file), content);
}

const append = (root, file, content) => write(root, file, text(root, file) + content);

function edit(root, file, from, to) {
	const before = text(root, file);
	const after = before.replace(from, to);
	if (after === before) throw new Error(`${file} has no ${from} to replace`);
	write(root, file, after);
}

function copy(root, from, to) {
	fs.cpSync(onDisk(root, from), onDisk(root, to), { recursive: true });
}

/** Moves a file or folder in Finder or by sync, where Obsidian isn't told. */
function moveOutsideObsidian(root, from, to) {
	fs.mkdirSync(path.dirname(onDisk(root, to)), { recursive: true });
	fs.renameSync(onDisk(root, from), onDisk(root, to));
}

/** Moves a note in Obsidian. */
async function moveNote(v, from, to) {
	fs.mkdirSync(path.dirname(path.join(v.app.vault.root, to)), { recursive: true });
	await v.app.fileManager.renameFile(v.app.vault.getAbstractFileByPath(from), to);
	await sleep(20);
}

/** Deletes a section, heading and all, as a user would. */
function dropSection(root, file, heading) {
	const note = text(root, file);
	const start = note.indexOf(`# ${heading}\n`);
	if (start < 0) throw new Error(`${file} has no "# ${heading}" to delete`);
	const next = note.indexOf('\n# ', start);
	write(root, file, note.slice(0, start) + (next < 0 ? '' : note.slice(next + 1)));
}

const notesIn = (root) => tree(root).filter((file) => file.endsWith('.md'));
/** Every note's text below its properties, by path. */
const bodies = (root) => Object.fromEntries(notesIn(root).map((file) => [file, body(root, file)]));
/** The same with its properties. */
const wholeNotes = (root) => Object.fromEntries(notesIn(root).map((file) => [file, text(root, file)]));

/** The paths whose text differs, or that only one side has. */
function changed(before, after) {
	const files = new Set([...Object.keys(before), ...Object.keys(after)]);
	return [...files].filter((file) => before[file] !== after[file]);
}

// --- Feeds ---

/** What this process serves, by path. A scenario can replace a page at any time. */
const pages = {};
let origin;

async function serveFeeds() {
	const server = http.createServer(async (request, response) => {
		const page = (await pages[request.url]?.(request)) ?? { status: 404, body: 'no such page' };
		const { status = 200, type = 'application/rss+xml', headers, body: content } = page;
		response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
		response.end(content);
	});
	await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
	origin = `http://127.0.0.1:${server.address().port}`;
}

const escapeXml = (raw) => raw.replace(/&/g, '&amp;').replace(/</g, '&lt;');

function itemXml({ n, guid = `guid-${n}`, title = `Episode ${n}`, at, notes, season, chapters, transcript }) {
	return [
		`<item><title>${escapeXml(title)}</title><guid isPermaLink="false">${guid}</guid>`,
		`<pubDate>${new Date(at ?? Date.UTC(2026, 10, n, 9)).toUTCString()}</pubDate>`,
		`<description>${escapeXml(notes ?? `Show notes for episode ${n}.`)}</description>`,
		`<enclosure url="${origin}/audio/${n}.mp3" type="audio/mpeg" length="1000"/>`,
		season ? `<itunes:season>${season}</itunes:season>` : '',
		chapters ? `<podcast:chapters url="${origin}${chapters}" type="application/json+chapters"/>` : '',
		transcript ? `<podcast:transcript url="${origin}${transcript}" type="application/srt"/>` : '',
		'</item>',
	].join('');
}

/** Publishes a show and returns its feed URL. Changing `feed` afterwards changes what's published. */
function show(at, feed) {
	pages[at] = () => ({
		body: [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"',
			' xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel>',
			`<title>${escapeXml(feed.title)}</title><link>http://localhost/</link><language>en</language>`,
			'<description>What the show is about.</description>',
			...[...feed.episodes].reverse().map(itemXml),
			'</channel></rss>',
		].join(''),
	});
	return `${origin}${at}`;
}

const plain = (numbers) => numbers.map((n) => ({ n }));

/** Episodes with a chapters file and a transcript each. */
function full(numbers, extra = {}) {
	return numbers.map((n) => {
		const chapters = `/chapters/${n}.json`;
		const transcript = `/transcripts/${n}.srt`;
		const marks = [{ startTime: 0, title: `Intro ${n}` }, { startTime: 60, title: `Main ${n}` }];
		const json = JSON.stringify({ version: '1.2.0', chapters: marks });
		const words = srt(`Words of episode ${n}.`, 'And a second line.');
		pages[chapters] = () => ({ type: 'application/json', body: json });
		pages[transcript] = () => ({ type: 'application/srt', body: words });
		return { n, chapters, transcript, ...extra };
	});
}

/** The same episodes under guids of their own. */
const withGuids = (prefix, episodes) => episodes.map((episode) => ({ ...episode, guid: `${prefix}-${episode.n}` }));

const srt = (...lines) =>
	lines.map((line, i) => `${i + 1}\n00:00:0${i * 5},000 --> 00:00:0${i * 5 + 4},000\n${line}\n`).join('\n');

/** Takes a page down, and returns what brings it back. */
function takeDown(at) {
	const page = pages[at];
	pages[at] = () => ({ status: 503, body: 'down' });
	return () => {
		pages[at] = page;
	};
}

module.exports = {
	BUILD, FOLDER, routes: obsidian.routes,
	sleep, range, same, expect, expectSame, info,
	vault, dataFile, reinstall, sync, openVault,
	feedOf, records, pathsOf, unread, kindsOf, add, refresh, setFeed, repair, pending, expectNothingPending, notices,
	tree, onDisk, exists, text, props, body, sections, downlinkIds, bodies, wholeNotes, changed,
	write, append, edit, copy, moveOutsideObsidian, moveNote, dropSection,
	pages, serveFeeds, show, plain, full, withGuids, srt, takeDown,
};
