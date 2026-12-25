'use strict';
// A stand-in for the parts of Obsidian that adding and refreshing a feed use, over a real folder on disk.
//
// It goes only as far as the scenarios need. One passing here says Downlink's own logic holds; it says
// nothing about how anything looks, about Bases or the Properties panel, or about a real sync service.
//
// `notices` collects every Notice shown. `routes` answers in place of real servers, and a request to one that
// nothing answers for is refused and listed in `refused`.

const fs = require('node:fs');
const path = require('node:path');
const moment = require('moment');
const YAML = require('yaml');

const notices = [];
const routes = [];
const refused = [];

class Events {
	constructor() {
		this.handlers = {};
	}
	on(name, callback, context) {
		(this.handlers[name] ??= []).push(context ? callback.bind(context) : callback);
		return { name, callback };
	}
	off() {}
	offref() {}
	trigger(name, ...args) {
		for (const handler of this.handlers[name] ?? []) handler(...args);
	}
}

class Component {
	register() {}
	registerEvent() {}
	registerDomEvent() {}
	registerInterval(id) {
		return id;
	}
	addChild(child) {
		return child;
	}
	load() {}
	unload() {}
}

class Plugin extends Component {
	constructor(app, manifest) {
		super();
		this.app = app;
		this.manifest = manifest;
		this.commands = {};
		/** How many times the data file has been written. */
		this.saves = 0;
	}
	addCommand(command) {
		this.commands[command.id] = command;
	}
	addRibbonIcon() {
		return document.createElement('div');
	}
	addStatusBarItem() {
		return document.createElement('div');
	}
	addSettingTab() {}
	registerView() {}
	registerExtensions() {}
	registerMarkdownPostProcessor() {}
	registerMarkdownCodeBlockProcessor() {}
	registerEditorExtension() {}
	registerHoverLinkSource() {}
	get dataPath() {
		return path.join(this.app.vault.root, this.manifest.dir, 'data.json');
	}
	async loadData() {
		try {
			return JSON.parse(fs.readFileSync(this.dataPath, 'utf8'));
		} catch {
			return null;
		}
	}
	async saveData(data) {
		fs.writeFileSync(this.dataPath, JSON.stringify(data, null, 2));
		this.saves++;
	}
}

class Notice {
	constructor(message) {
		notices.push(String(message?.textContent ?? message));
		this.noticeEl = this.messageEl = this.containerEl = document.createElement('div');
	}
	setMessage() {
		return this;
	}
	hide() {}
}

class TAbstractFile {
	get parent() {
		return this.path === '/' ? null : this.vault.lookup(path.posix.dirname(this.path));
	}
}

class TFile extends TAbstractFile {}

class TFolder extends TAbstractFile {
	isRoot() {
		return this.path === '/';
	}
	get children() {
		return fs
			.readdirSync(this.vault.onDisk(this.path))
			.filter((name) => !name.startsWith('.'))
			.map((name) => this.vault.lookup(this.path === '/' ? name : `${this.path}/${name}`))
			.filter(Boolean);
	}
}

function normalizePath(raw) {
	const clean = raw.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
	return clean.normalize('NFC') || '/';
}

class FileSystemAdapter {
	constructor(root) {
		this.root = root;
	}
	getBasePath() {
		return this.root;
	}
	getFullPath(file) {
		return path.join(this.root, file);
	}
	async exists(file) {
		return fs.existsSync(this.getFullPath(file));
	}
	async read(file) {
		return fs.readFileSync(this.getFullPath(file), 'utf8');
	}
	async write(file, data) {
		fs.writeFileSync(this.getFullPath(file), data);
	}
	async append(file, data, options) {
		fs.appendFileSync(this.getFullPath(file), data);
		if (options?.mtime) fs.utimesSync(this.getFullPath(file), new Date(), new Date(options.mtime));
	}
	async rename(from, to) {
		fs.renameSync(this.getFullPath(from), this.getFullPath(to));
	}
	async remove(file) {
		fs.rmSync(this.getFullPath(file));
	}
	async mkdir(folder) {
		fs.mkdirSync(this.getFullPath(folder), { recursive: true });
	}
	async stat(file) {
		try {
			const stat = fs.statSync(this.getFullPath(file));
			const type = stat.isDirectory() ? 'folder' : 'file';
			return { type, ctime: stat.birthtimeMs, mtime: stat.mtimeMs, size: stat.size };
		} catch {
			return null;
		}
	}
	async list(folder) {
		const found = fs.readdirSync(this.getFullPath(folder), { withFileTypes: true });
		const named = (entries) => entries.map((entry) => `${folder}/${entry.name}`);
		return {
			files: named(found.filter((entry) => entry.isFile())),
			folders: named(found.filter((entry) => entry.isDirectory())),
		};
	}
}

/** Reads the disk on every call, so a file a scenario puts there is in the vault at once, as after a sync. */
class Vault extends Events {
	constructor(root) {
		super();
		this.root = root;
		this.configDir = '.obsidian';
		this.adapter = new FileSystemAdapter(root);
		this.known = new Map();
		/** How long one write takes, in milliseconds, for scenarios about two things happening at once. */
		this.slow = 0;
	}
	onDisk(file) {
		return path.join(this.root, file);
	}
	getName() {
		return path.basename(this.root);
	}
	getConfig(key) {
		return this.config?.[key];
	}
	getRoot() {
		return this.lookup('/');
	}
	/** One object per path for as long as it exists, because callers compare them. */
	lookup(raw) {
		const at = raw === '.' ? '/' : normalizePath(raw);
		if (at.split('/').some((part) => part.startsWith('.'))) return null;

		let stat;
		try {
			stat = fs.statSync(this.onDisk(at));
		} catch {
			this.known.delete(at);
			return null;
		}

		const Kind = stat.isDirectory() ? TFolder : TFile;
		let file = this.known.get(at);
		if (!(file instanceof Kind)) {
			file = new Kind();
			file.vault = this;
			this.known.set(at, file);
		}
		file.path = at;
		file.name = at === '/' ? '' : path.posix.basename(at);
		if (Kind === TFile) {
			file.extension = path.posix.extname(at).slice(1);
			file.basename = path.posix.basename(at, `.${file.extension}`);
			file.stat = { ctime: stat.birthtimeMs, mtime: stat.mtimeMs, size: stat.size };
		}
		return file;
	}
	getAbstractFileByPath(at) {
		return this.lookup(at);
	}
	getFileByPath(at) {
		const file = this.lookup(at);
		return file instanceof TFile ? file : null;
	}
	getFolderByPath(at) {
		const folder = this.lookup(at);
		return folder instanceof TFolder ? folder : null;
	}
	getAllLoadedFiles() {
		const everything = [];
		const walk = (file) => {
			everything.push(file);
			if (file instanceof TFolder) file.children.forEach(walk);
		};
		walk(this.getRoot());
		return everything;
	}
	getFiles() {
		return this.getAllLoadedFiles().filter((file) => file instanceof TFile);
	}
	getMarkdownFiles() {
		return this.getFiles().filter((file) => file.extension === 'md');
	}
	async takeAMoment() {
		if (this.slow) await new Promise((resolve) => setTimeout(resolve, this.slow));
	}
	async create(at, data) {
		await this.takeAMoment();
		if (fs.existsSync(this.onDisk(at))) throw new Error('File already exists.');
		fs.writeFileSync(this.onDisk(at), data);
		const file = this.lookup(at);
		this.trigger('create', file);
		return file;
	}
	async createFolder(at) {
		if (fs.existsSync(this.onDisk(at))) throw new Error('Folder already exists.');
		fs.mkdirSync(this.onDisk(at), { recursive: true });
		const folder = this.lookup(at);
		this.trigger('create', folder);
		return folder;
	}
	async read(file) {
		return fs.readFileSync(this.onDisk(file.path), 'utf8');
	}
	async cachedRead(file) {
		return this.read(file);
	}
	async modify(file, data) {
		fs.writeFileSync(this.onDisk(file.path), data);
		this.trigger('modify', file);
	}
	async process(file, change) {
		await this.takeAMoment();
		const before = await this.read(file);
		const after = change(before);
		if (after !== before) await this.modify(file, after);
		return after;
	}
}

function getFrontMatterInfo(text) {
	const found = /^---\r?\n([\s\S]*?)(?:\r?\n)?---(?:\r?\n|$)/.exec(text);
	if (!found) return { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 };
	return { exists: true, frontmatter: found[1], from: 4, to: 4 + found[1].length, contentStart: found[0].length };
}

const parseYaml = (text) => YAML.parse(text);

const folderOf = (file) => (file.includes('/') ? path.posix.dirname(file) : '');

class MetadataCache extends Events {
	constructor(vault) {
		super();
		this.vault = vault;
		this.resolvedLinks = {};
	}
	/** Always up to date, except for files `unindexed` names, which stand for ones Obsidian hasn't got to yet. */
	getFileCache(file) {
		const at = this.vault.onDisk(file.path);
		if (!fs.existsSync(at) || this.unindexed?.(file.path)) return null;

		const text = fs.readFileSync(at, 'utf8');
		const info = getFrontMatterInfo(text);
		const headings = [];
		const line = /^(#{1,6})\s+(.*)$/gm;
		line.lastIndex = info.contentStart;
		for (let found; (found = line.exec(text)); ) {
			headings.push({
				heading: found[2].trim(),
				level: found[1].length,
				position: {
					start: { offset: found.index, line: text.slice(0, found.index).split('\n').length - 1, col: 0 },
					end: { offset: found.index + found[0].length, line: 0, col: 0 },
				},
			});
		}
		return { frontmatter: info.exists ? (parseYaml(info.frontmatter) ?? undefined) : undefined, headings };
	}
	/**
	 * Every file a link could mean, best first: the one at exactly that path; or else any file of that name
	 * whose path ends the way the link does, those under the linking note's own folder (or the one a relative
	 * link climbs to) before the rest, and the shorter path first in each.
	 */
	getLinkpathDest(link, source) {
		const files = this.vault.getFiles();
		const pathOf = (file) => file.path.toLowerCase();
		const called = (name) => files.filter((file) => file.name.toLowerCase() === path.posix.basename(name));

		// A name with a dot in it may already carry its extension. Any other is a note's.
		let wanted = link.toLowerCase();
		let candidates = path.posix.basename(wanted).includes('.') ? called(wanted) : [];
		if (candidates.length === 0) {
			wanted += '.md';
			candidates = called(wanted);
		}
		if (candidates.length === 1 && !wanted.includes('/')) return candidates;

		let here = folderOf(source).toLowerCase();
		const climb = /^(?:\.\.?\/)+/.exec(wanted)?.[0];
		if (climb) {
			here = path.posix.join('/', here, climb).slice(1);
			wanted = here + wanted.slice(climb.length);
		}
		const exact = candidates.find((file) => pathOf(file) === wanted.replace(/^\//, ''));
		if (exact) return [exact];
		if (wanted.startsWith('/')) return [];

		const matches = candidates
			.filter((file) => pathOf(file).endsWith(wanted))
			.sort((a, b) => a.path.length - b.path.length);
		const near = matches.filter((file) => pathOf(file).startsWith(here));
		return [...near, ...matches.filter((file) => !near.includes(file))];
	}
	getFirstLinkpathDest(link, source) {
		return this.getLinkpathDest(link, source)[0] ?? null;
	}
	/** Written the way the user's "New link format" asks: absolute, relative, or the shortest that isn't ambiguous. */
	fileToLinktext(file, source, omitMd = true) {
		const trimmed = file.extension === 'md' && omitMd;
		const full = trimmed ? file.path.slice(0, -'.md'.length) : file.path;
		const format = this.vault.getConfig('newLinkFormat');
		if (format === 'absolute') return full;
		if (format === 'relative') return path.posix.relative(`/${folderOf(source)}`, `/${full}`);

		const name = trimmed ? file.basename : file.name;
		const found = this.getLinkpathDest(name, source);
		return found.length === 1 && found[0] === file ? name : full;
	}
}

/** `[[target|alias]]`, taken apart. */
const partsOf = (link) => /^\[\[([^\]|]+)(?:\|([^\]]*))?\]\]$/.exec(typeof link === 'string' ? link : '')?.slice(1);

class FileManager {
	constructor(vault, metadataCache) {
		this.vault = vault;
		this.metadataCache = metadataCache;
		/** Paths of everything sent to the trash. */
		this.trashed = [];
	}
	async processFrontMatter(file, change) {
		await this.vault.process(file, (text) => {
			const info = getFrontMatterInfo(text);
			const properties = (info.exists && parseYaml(info.frontmatter)) || {};
			const before = JSON.stringify(properties);
			change(properties);
			if (JSON.stringify(properties) === before) return text;
			return `---\n${YAML.stringify(properties)}---\n${text.slice(info.contentStart)}`;
		});
	}
	async trashFile(file) {
		this.trashed.push(file.path);
		fs.rmSync(this.vault.onDisk(file.path));
		this.vault.trigger('delete', file);
	}
	/**
	 * Moves a note or folder, then rewrites the links in properties that now mean something else, as Obsidian does
	 * with "Automatically update internal links" on: in the user's link format, so the shortest one loses its
	 * folder again. An alias that was the note's name becomes its new name, but only on a link with a folder.
	 */
	async renameFile(file, to) {
		const from = file.path;
		const movedTo = (at) => (at === from || at.startsWith(`${from}/`) ? to + at.slice(from.length) : at);
		const meantBy = (link, source) => this.metadataCache.getLinkpathDest(partsOf(link)[0], source).map((each) => each.path);
		const links = [];
		for (const note of this.vault.getMarkdownFiles()) {
			for (const [key, value] of Object.entries(this.metadataCache.getFileCache(note)?.frontmatter ?? {})) {
				for (const link of [value].flat().filter(partsOf)) links.push({ at: note.path, key, link, meant: meantBy(link, note.path) });
			}
		}

		fs.renameSync(this.vault.onDisk(from), this.vault.onDisk(to));
		this.vault.known.delete(from);
		this.vault.known.set(to, file);
		this.vault.trigger('rename', this.vault.lookup(to), from);

		for (const { at, key, link, meant } of links) {
			const note = this.vault.lookup(movedTo(at));
			if (meant.length === 0 || String(meantBy(link, note.path)) === String(meant)) continue;
			const target = this.vault.lookup(movedTo(meant[0]));
			const linktext = this.metadataCache.fileToLinktext(target, note.path);
			const [before, alias] = partsOf(link);
			if (linktext === before) continue;
			const shown = before.includes('/') && alias === path.posix.basename(before) ? target.basename : alias;
			const now = `[[${linktext}${shown === undefined ? '' : `|${shown}`}]]`;
			await this.processFrontMatter(note, (properties) => {
				const value = properties[key];
				properties[key] = Array.isArray(value) ? value.map((each) => (each === link ? now : each)) : now;
			});
		}
	}
	async getAvailablePathForAttachment(name) {
		return name;
	}
}

async function requestUrl(options) {
	const request = typeof options === 'string' ? { url: options } : options;
	const respond = (status, headers, arrayBuffer) => {
		if (request.throw !== false && status >= 400) throw new Error(`Request failed, status ${status}`);
		const text = Buffer.from(arrayBuffer).toString('utf8');
		return {
			status,
			headers,
			text,
			arrayBuffer,
			get json() {
				return JSON.parse(text);
			},
		};
	};

	for (const route of routes) {
		const answer = route(request.url);
		if (!answer) continue;
		const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
		return respond(answer.status ?? 200, {}, Buffer.from(text));
	}
	const { url, method, headers, body } = request;
	if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
		refused.push(url);
		throw new Error(`Refused: ${url}`);
	}
	const response = await fetch(url, { method, headers, body });
	return respond(response.status, Object.fromEntries(response.headers), await response.arrayBuffer());
}

function debounce(callback, delay) {
	let timer;
	const debounced = (...args) => {
		clearTimeout(timer);
		timer = setTimeout(() => callback(...args), delay);
		timer.unref();
		return debounced;
	};
	debounced.cancel = () => {
		clearTimeout(timer);
		return debounced;
	};
	debounced.run = () => callback();
	return debounced;
}

/** Interface classes Downlink extends or constructs, which nothing here ever draws. */
const undrawn = [
	'App',
	'ButtonComponent',
	'ItemView',
	'MarkdownView',
	'Menu',
	'Modal',
	'PluginSettingTab',
	'Scope',
	'SecretComponent',
	'Setting',
	'ToggleComponent',
	'View',
	'Workspace',
	'WorkspaceLeaf',
];

module.exports = {
	...Object.fromEntries(undrawn.map((name) => [name, class {}])),
	Component,
	Events,
	FileManager,
	FileSystemAdapter,
	Keymap: { isModEvent: () => false },
	MarkdownRenderer: { render: async () => {} },
	MetadataCache,
	Notice,
	Platform: { isDesktop: true, isDesktopApp: true, isMacOS: true, isWin: false, isLinux: false, isMobile: false },
	Plugin,
	TAbstractFile,
	TFile,
	TFolder,
	Vault,
	debounce,
	getFrontMatterInfo,
	moment,
	normalizePath,
	notices,
	parseYaml,
	refused,
	requestUrl,
	routes,
	setIcon() {},
	setTooltip() {},
};
