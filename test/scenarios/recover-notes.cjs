'use strict';
// Downlink's own notes are in the vault with no record of them: after a reinstall, a lost data file or a sync.
// It has to carry on with them, make none of them twice and change none of their text (src/feeds/recover-notes.ts).

const fs = require('node:fs');
const h = require('../harness.cjs');
const { add, append, bodies, copy, dropSection, edit, expect, expectNothingPending, expectSame, feedOf } = h;
const { full, moveNote, moveOutsideObsidian, notices, openVault, pathsOf, pending, plain, props, range } = h;
const { records, refresh, reinstall, repair, same, sections, setFeed, show, sync, text, tree, unread } = h;
const { vault, wholeNotes, withGuids, write } = h;

module.exports = {
	/** On notes the user has worked in since. */
	async reinstalled() {
		const root = vault();
		const feed = { title: 'Show A', episodes: full(range(7)) };
		const url = show('/a.xml', feed);
		let v = await openVault(root);
		await add(v, url);
		dropSection(root, 'Show A/Episode 1.md', 'XML');
		dropSection(root, 'Show A/Episode 2.md', 'Show Notes');
		dropSection(root, 'Show A/Episode 3.md', 'Chapters');
		dropSection(root, 'Show A/Episode 4.md', 'Transcript');
		append(root, 'Show A/Episode 5.md', '\n# My thoughts\n\nLoved this one.\n');
		edit(root, 'Show A/Episode 6.md', 'Show notes for episode 6.', 'My own words.');
		dropSection(root, 'Show A/index.md', 'Episodes');
		dropSection(root, 'Show A/index.md', 'XML');
		const before = bodies(root);
		const ids = h.downlinkIds(root);

		reinstall(root);
		v = await openVault(root);
		expect(!feedOf(v, url), 'after a reinstall Downlink follows nothing');
		await add(v, url);
		expectSame(before, bodies(root), 'adding the show again makes no note, and brings back no deleted section');
		expect(same(ids, h.downlinkIds(root)), 'every note keeps its id');
		expect(records(v, url).length === 8, 'all 8 are tracked', pathsOf(v, url));
		expect(unread(v, url).length === 0, 'and read', unread(v, url));
		await refresh(v, url);
		await refresh(v, url);
		expectSame(before, bodies(root), 'two more refreshes change no text either');
		expectNothingPending(v, url);

		feed.episodes[4].notes = 'The publisher changed these.';
		feed.episodes[1].notes = 'And these.';
		await refresh(v, url);
		const waiting = pending(v, url);
		expect(waiting.Description === 2, "a publisher's later changes are offered for review", waiting);
		expectSame(before, bodies(root), 'and not written');

		feed.episodes.push(...full([8]));
		await refresh(v, url);
		const made = h.changed(before, bodies(root));
		expect(same(made, ['Show A/Episode 8.md']), 'a new episode still arrives as one new note', made);
		v = await openVault(root);
		await refresh(v, url);
		const files = tree(root);
		expect(files.length === 9 && same(files, pathsOf(v, url)), 'and it all holds after a restart', files);
	},

	/** Notes filed elsewhere or renamed, and then the show's folder renamed. */
	async moved() {
		const root = vault();
		const url = show('/a.xml', { title: 'Show A', episodes: full(range(6)) });
		const other = show('/b.xml', { title: 'Show B with a long name', episodes: withGuids('b', full(range(2))) });
		let v = await openVault(root);
		await add(v, other);
		await add(v, url);
		await moveNote(v, 'Show A/Episode 1.md', 'Favourites/Episode 1.md');
		await moveNote(v, 'Show A/Episode 2.md', 'Show A/The good one.md');
		await moveNote(v, 'Show A/Episode 3.md', 'Show A/Season 9/Episode 3.md');
		const before = bodies(root);

		reinstall(root);
		v = await openVault(root);
		await add(v, url);
		await add(v, other);
		expectSame(before, bodies(root), 'moved, renamed and refiled notes are all found');
		const tracked = pathsOf(v, url);
		expect(tracked.includes('Favourites/Episode 1.md'), 'the one outside the show included', tracked);

		reinstall(root);
		moveOutsideObsidian(root, 'Show A', 'My renamed folder');
		const renamed = bodies(root);
		v = await openVault(root);
		await add(v, url);
		const folder = feedOf(v, url).episodeFolderPath;
		expect(folder === 'My renamed folder', "the show's folder is found under its new name", folder);
		// Obsidian wasn't told of the rename, so the link in Favourites/Episode 1.md leads nowhere now.
		const made = h.changed(renamed, bodies(root));
		const broken = ['My renamed folder/Episode 1.md'];
		expect(same(made, broken), 'and only the note whose link that broke is made again', made);
	},

	/** The show's own note named after its folder. */
	async renamedFolderNote() {
		const root = vault();
		const url = show('/a.xml', { title: 'Show A', episodes: full(range(3)) });
		let v = await openVault(root);
		await add(v, url);
		moveOutsideObsidian(root, 'Show A/index.md', 'Show A/Show A.md');
		for (const n of range(3)) edit(root, `Show A/Episode ${n}.md`, /podcast: .*/, 'podcast: "[[Show A]]"');
		const before = bodies(root);

		reinstall(root);
		v = await openVault(root);
		await add(v, url);
		expectSame(before, bodies(root), 'the renamed note still brings its folder back');
		const note = v.plugin.manifestStore.get(feedOf(v, url).channelNoteDownlinkId).path;
		expect(note === 'Show A/Show A.md', "and is the one tracked as the show's", note);
	},

	/** Links up that are a bare [[index|Show]], as they once were, which could be any show's once there's another. */
	async firstShowLinks() {
		const root = vault();
		const first = show('/a.xml', { title: 'The very first show here', episodes: full(range(4), { season: 2 }) });
		const second = show('/b.xml', { title: 'B', episodes: withGuids('b', full(range(2))) });
		let v = await openVault(root);
		await add(v, first);
		for (const n of range(4)) {
			const bare = 'podcast: "[[index|The very first show here]]"';
			edit(root, `The very first show here/Season 2/Episode ${n}.md`, /podcast: .*/, bare);
		}
		await add(v, second);
		const before = bodies(root);

		reinstall(root);
		v = await openVault(root);
		await add(v, second);
		await add(v, first);
		expectSame(before, bodies(root), 'both shows come back whole, wherever those links lead now');
		const counts = [records(v, first).length, records(v, second).length];
		expect(same(counts, [5, 3]), 'and each has its own notes', counts);
	},

	/** Obsidian quit before the last save, or an older copy of the data file came back. */
	async lostRecords() {
		const root = vault();
		const feed = { title: 'Show A', episodes: full(range(3)) };
		const url = show('/a.xml', feed);
		let v = await openVault(root);
		await add(v, url);
		const older = fs.readFileSync(h.dataFile(root));
		feed.episodes.push(...full([4, 5]));
		await refresh(v, url);
		const before = bodies(root);

		fs.writeFileSync(h.dataFile(root), older);
		v = await openVault(root);
		notices();
		await refresh(v, url);
		expectSame(before, bodies(root), 'the notes it knows nothing about are picked up');
		expect(records(v, url).length === 6, 'and tracked', pathsOf(v, url));
		let said = notices();
		expect(/Picked up 2 notes already in this vault/.test(said), 'and Downlink says how many', said);

		fs.writeFileSync(h.dataFile(root), '{"half": ');
		v = await openVault(root);
		said = notices();
		expect(/was damaged and has been restored/.test(said) && feedOf(v, url), 'a damaged file is put right', said);
		reinstall(root);
		fs.writeFileSync(h.dataFile(root), '{"half": ');
		await openVault(root);
		said = notices();
		expect(/no copy to restore, so it is starting empty/.test(said), 'or, with no copy of it, reported', said);
	},

	/** Notes to leave alone: the user's own about an episode or a show, and copies of Downlink's. */
	async notOurs() {
		const root = vault();
		const feed = { title: 'Show A', episodes: full(range(3)) };
		const url = show('/a.xml', feed);
		let v = await openVault(root);
		await add(v, url);
		write(root, 'Show A/Episode 4.md', '---\nguid: guid-4\nmine: true\n---\nMy own note about episode 4.\n');
		write(root, 'Show A/index 2.md', `---\nfeed-url: ${url}\n---\nMine too.\n`);
		copy(root, 'Show A/Episode 1.md', 'Show A/Episode 1 (conflicted copy).md');
		copy(root, 'Show A/Episode 2.md', 'A.md');
		const theirs = ['Show A/Episode 4.md', 'Show A/index 2.md', 'Show A/Episode 1 (conflicted copy).md', 'A.md'];
		const read = () => Object.fromEntries(theirs.map((file) => [file, text(root, file)]));
		const before = read();

		feed.episodes.push(...full([4]));
		await refresh(v, url);
		const files = tree(root);
		expect(files.includes('Show A/Episode 4 2.md'), "Downlink makes its own note beside the user's", files);
		reinstall(root);
		v = await openVault(root);
		await add(v, url);
		expect(same(files, tree(root)), 'and only the once', tree(root));
		expectSame(before, read(), "the user's notes and the copies are untouched, byte for byte");
		const tracked = pathsOf(v, url);
		expect(!tracked.some((file) => theirs.includes(file)), 'and none of them is tracked', tracked);
	},

	/** Two shows that publish the same guids, one filed inside the other's folder. */
	async nested() {
		const root = vault();
		const outer = show('/a.xml', { title: 'Outer', episodes: full(range(3)) });
		const inner = show('/b.xml', { title: 'Inner', episodes: full(range(3)) });
		let v = await openVault(root);
		await add(v, outer);
		await add(v, inner, { network: 'Outer' });
		const before = bodies(root);

		reinstall(root);
		v = await openVault(root);
		await add(v, outer);
		await add(v, inner);
		expectSame(before, bodies(root), 'both come back whole');
		const isInner = (file) => file.startsWith('Outer/Inner/');
		const theirOwn = pathsOf(v, inner).every(isInner) && !pathsOf(v, outer).some(isInner);
		expect(records(v, inner).length === 4 && theirOwn, 'and neither has a note of the other', pathsOf(v, outer));
	},

	/** Shows in a podcast network, which has a folder and a note of its own. */
	async network() {
		const root = vault();
		const showA = show('/a.xml', { title: 'Show A', episodes: full(range(2)) });
		const showB = show('/b.xml', { title: 'Show B', episodes: full(range(2)) });
		let v = await openVault(root);
		await add(v, showA, { network: 'My Network', networkIsNew: true });
		await add(v, showB, { network: 'My Network' });
		const before = bodies(root);
		const link = props(root, 'My Network/Show A/index.md').network;
		const id = props(root, 'My Network/index.md')['downlink-id'];

		reinstall(root);
		v = await openVault(root);
		await add(v, showA, { network: 'Somewhere else', networkIsNew: true });
		expectSame(before, bodies(root), 'the show stays in its network');
		expect(!h.exists(root, 'Somewhere else'), 'and the one picked this time gets no folder');
		const linkNow = props(root, 'My Network/Show A/index.md').network;
		expect(link !== undefined && linkNow === link, 'its note still links to its network', linkNow);
		const tracked = v.plugin.manifestStore.getByPath('My Network/index.md');
		expect(tracked?.downlinkId === id, "the network's note is tracked under the id it had", tracked);
		await add(v, showB);
		const podcasts = props(root, 'My Network/index.md')['podcast-count'];
		expect(podcasts === 2, 'and goes on being kept up to date', podcasts);

		const mine = '---\nfoo: 1\n---\nMy folder note.\n';
		write(root, 'Mine/index.md', mine);
		await add(v, show('/c.xml', { title: 'Show C', episodes: full(range(1)) }), { network: 'Mine' });
		expect(text(root, 'Mine/index.md') === mine, "a folder note of the user's own is left alone");
	},

	/** Obsidian hasn't read the notes yet, as at a cold start or just after a sync. */
	async unindexed() {
		const root = vault();
		const url = show('/a.xml', { title: 'Show A', episodes: full(range(4)) });
		let v = await openVault(root);
		await add(v, url, { network: 'Net', networkIsNew: true });
		const before = bodies(root);

		reinstall(root);
		v = await openVault(root, { unindexed: () => true });
		await add(v, url);
		expectSame(before, bodies(root), 'no note is made twice, and no section added twice');
		v = await openVault(root);
		await refresh(v, url);
		expectSame(before, bodies(root), 'nor once Obsidian has caught up');
		expectNothingPending(v, url);
	},

	/** Two computers each add the show before their vaults have synced. */
	async bothAdded() {
		const [rootA, rootB] = [vault('A'), vault('B')];
		const url = show('/a.xml', { title: 'Show A', episodes: full(range(3)) });
		const a = await openVault(rootA);
		let b = await openVault(rootB);
		await add(a, url);
		await add(b, url);
		sync(rootA, rootB);
		const ids = h.downlinkIds(rootA);
		const before = bodies(rootB);

		b = await openVault(rootB);
		await refresh(b, url);
		expectSame(before, bodies(rootB), "B carries on with A's notes, which replaced its own");
		expect(same(ids, h.downlinkIds(rootB)), 'under the ids they came with');
		const tracked = Object.values(b.plugin.manifestStore.toJSON());
		const left = tracked.filter(({ downlinkId }) => !ids.includes(downlinkId));
		expect(tracked.length === 4 && left.length === 0, 'and keeps no record of the ones they replaced', tracked);

		// A paused show isn't refreshed, so it takes this to put it back on its note.
		b = await openVault(rootB);
		await setFeed(b, url, { paused: true, channelNoteDownlinkId: 'an-id-from-elsewhere' });
		await b.plugin.manifestStore.unregister(props(rootB, 'Show A/index.md')['downlink-id']);
		await repair(b);
		const note = b.plugin.manifestStore.get(feedOf(b, url).channelNoteDownlinkId)?.path;
		expect(note === 'Show A/index.md', 'Repair note tracking finds a paused show its note', note);
	},

	/** The files a section is written from can't be reached on the first refresh after a reinstall. */
	async transcriptDown() {
		const root = vault();
		const url = show('/a.xml', { title: 'Show A', episodes: full(range(2)) });
		let v = await openVault(root);
		await add(v, url);
		dropSection(root, 'Show A/Episode 1.md', 'Transcript');
		dropSection(root, 'Show A/Episode 2.md', 'Chapters');
		const before = bodies(root);

		reinstall(root);
		const back = [h.takeDown('/transcripts/1.srt'), h.takeDown('/chapters/2.json')];
		v = await openVault(root);
		await add(v, url);
		expect(unread(v, url).length === 2, 'both notes still have a file to be read', pathsOf(v, url));
		for (const bringBack of back) bringBack();
		await refresh(v, url);
		await refresh(v, url);
		expectSame(before, bodies(root), 'sections the user deleted stay deleted once the files are back');
		expect(unread(v, url).length === 0, 'and the notes count as read', unread(v, url));
	},

	/** What a publisher adds, or the user switches on, after the notes were picked up. */
	async later() {
		const root = vault();
		const feed = { title: 'Show A', episodes: plain(range(3)) };
		const url = show('/a.xml', feed);
		const notes = range(3).map((n) => `Show A/Episode ${n}.md`);
		let v = await openVault(root);
		v.plugin.settings.embedSourceXml = false;
		await add(v, url);
		reinstall(root);
		v = await openVault(root);
		v.plugin.settings.embedSourceXml = false;
		await add(v, url);

		feed.episodes = full(range(3));
		for (let i = 0; i < 3; i++) await refresh(v, url);
		let now = notes.map((note) => sections(root, note).join());
		const published = now.every((names) => names === 'Show Notes,Chapters,Transcript');
		expect(published, 'chapters and transcripts published later still arrive', now);
		v.plugin.settings.embedSourceXml = true;
		await refresh(v, url);
		await refresh(v, url);
		now = notes.map((note) => sections(root, note).join());
		const switchedOn = now.every((names) => names === 'Show Notes,Chapters,Transcript,XML');
		expect(switchedOn, 'and so does the source XML, once that is switched on', now);
	},

	/** Obsidian quit after making the show's note and before filling it in. */
	async cutOff() {
		const root = vault();
		const url = show('/a.xml', { title: 'Show A', episodes: full(range(3)) });
		let v = await openVault(root);
		await add(v, url);
		const whole = h.body(root, 'Show A/index.md');
		edit(root, 'Show A/index.md', whole, '');

		reinstall(root);
		v = await openVault(root);
		await add(v, url);
		await refresh(v, url);
		const now = h.body(root, 'Show A/index.md');
		expect(now.trim() === whole.trim(), "it's filled in like a new one", now);
	},

	/** Duplicates from before notes were picked up, and a copy of the whole folder. */
	async existingTwins() {
		const root = vault();
		const url = show('/a.xml', { title: 'Show A', episodes: full(range(3)) });
		let v = await openVault(root);
		await add(v, url);
		for (const n of range(3)) {
			copy(root, `Show A/Episode ${n}.md`, `Show A/Episode ${n} 2.md`);
			edit(root, `Show A/Episode ${n} 2.md`, /downlink-id: .*/, `downlink-id: twin-${n}`);
		}
		copy(root, 'Show A', 'Bak');
		const before = bodies(root);

		reinstall(root);
		v = await openVault(root);
		await add(v, url);
		await repair(v);
		expectSame(before, bodies(root), 'they are all left as they are');
		const originals = ['Show A/Episode 1.md', 'Show A/Episode 2.md', 'Show A/Episode 3.md', 'Show A/index.md'];
		expect(same(pathsOf(v, url), originals), 'and the originals are the ones tracked', pathsOf(v, url));
	},

	/** Another computer's note arrives while this one is reading the feed. */
	async midRefresh() {
		const [rootA, rootB] = [vault('A'), vault('B')];
		const feed = { title: 'Show A', episodes: full(range(2)) };
		const url = show('/a.xml', feed);
		const a = await openVault(rootA);
		await add(a, url);
		sync(rootA, rootB, { data: true });
		const b = await openVault(rootB);
		feed.episodes.push(...full([3]));
		await refresh(a, url);

		const page = h.pages['/a.xml'];
		h.pages['/a.xml'] = () => {
			sync(rootA, rootB);
			return page();
		};
		await refresh(b, url);
		h.pages['/a.xml'] = page;
		expect(tree(rootB).length === 4 && records(b, url).length === 4, 'B carries on with it', tree(rootB));
		await refresh(b, url);
		expectSame(bodies(rootA), bodies(rootB), 'and the notes are the same on both');
		const waiting = [pending(a, url), pending(b, url)];
		expect(same(...waiting), 'with the same updates waiting', waiting);
	},

	/** What the links up look like depends on Obsidian's "New link format" setting. */
	async linkFormats() {
		for (const newLinkFormat of ['shortest', 'relative', 'absolute']) {
			const root = vault(newLinkFormat);
			const config = { newLinkFormat };
			const episodes = full(range(4), { season: 1 });
			const long = show(`/${newLinkFormat}-a.xml`, { title: 'A much longer show name', episodes });
			const short = show(`/${newLinkFormat}-b.xml`, { title: 'B', episodes: full(range(3)) });
			let v = await openVault(root, { config });
			await add(v, long, { subfolderStructure: 'seasons' });
			await add(v, short);
			await refresh(v, long);
			await moveNote(v, 'B/Episode 2.md', 'Favourites/Episode 2.md');
			// Obsidian rewrites a relative link when it moves the note it's in.
			const moved = 'Favourites/Episode 2.md';
			if (newLinkFormat === 'relative') edit(root, moved, /podcast: .*/, 'podcast: "[[../B/index|B]]"');
			const before = bodies(root);

			reinstall(root);
			v = await openVault(root, { config });
			await add(v, short);
			await add(v, long);
			expectSame(before, bodies(root), `${newLinkFormat}: two shows with the same guids come back whole`);
			const counts = [records(v, long).length, records(v, short).length];
			expect(same(counts, [5, 4]), 'each with its own notes, one filed elsewhere included', counts);
		}
	},

	/** One show in the vault, and an episode filed elsewhere whose link up is a bare [[index|Show]]. */
	async oneShowMoved() {
		const root = vault();
		const url = show('/a.xml', { title: 'Show A', episodes: full(range(3)) });
		let v = await openVault(root);
		await add(v, url);
		await moveNote(v, 'Show A/Episode 2.md', 'Favourites/Episode 2.md');
		edit(root, 'Favourites/Episode 2.md', /podcast: .*/, 'podcast: "[[index|Show A]]"');
		const before = bodies(root);

		reinstall(root);
		v = await openVault(root);
		await add(v, url);
		expectSame(before, bodies(root), 'it is found');
		expect(pathsOf(v, url).includes('Favourites/Episode 2.md'), 'and tracked', pathsOf(v, url));
	},

	/** The show's own note was moved out of its folder, so there's no telling which folder is the show's. */
	async strayShowNote() {
		const root = vault();
		const url = show('/a.xml', { title: 'Show A', episodes: full(range(3)) });
		const other = show('/b.xml', { title: 'Show B', episodes: full(range(2)) });
		let v = await openVault(root);
		await add(v, other);
		await add(v, url);
		moveOutsideObsidian(root, 'Show A/index.md', 'Notes/All about Show A.md');
		const link = 'podcast: "[[All about Show A|Show A]]"';
		for (const n of range(3)) edit(root, `Show A/Episode ${n}.md`, /podcast: .*/, link);
		const before = bodies(root);

		reinstall(root);
		v = await openVault(root);
		await add(v, url);
		const made = h.changed(before, bodies(root));
		expect(same(made, ['Show A (RSS)/index.md']), 'it gets a new note, and no episode is made again', made);
		expect(records(v, url).length === 4, 'the episodes are tracked where they are', pathsOf(v, url));
	},

	/** What adding a show again used to leave: a second folder, with every episode in it and any since. */
	async leftoverTwin() {
		const root = vault();
		const feed = { title: 'Show A', episodes: full(range(3)) };
		const url = show('/a.xml', feed);
		let v = await openVault(root);
		await add(v, url);
		append(root, 'Show A/Episode 1.md', '\nMy own words.\n');
		feed.episodes.push(...full([4]));
		const twin = 'Show A (RSS)';
		copy(root, 'Show A', twin);
		copy(root, `${twin}/Episode 3.md`, `${twin}/Episode 4.md`);
		edit(root, `${twin}/Episode 4.md`, 'guid: guid-3', 'guid: guid-4');
		for (const n of range(4)) {
			edit(root, `${twin}/Episode ${n}.md`, /downlink-id: .*/, `downlink-id: twin-${n}`);
			edit(root, `${twin}/Episode ${n}.md`, /podcast: .*/, `podcast: "[[${twin}/index|Show A]]"`);
		}
		edit(root, `${twin}/index.md`, /downlink-id: .*/, 'downlink-id: twin-show');
		const emptied = vault('B');
		sync(root, emptied);

		const before = bodies(root);
		reinstall(root);
		v = await openVault(root);
		await add(v, url);
		expectSame(before, bodies(root), 'nothing is made a third time');
		let folder = feedOf(v, url).episodeFolderPath;
		expect(folder === 'Show A', "and the show's own folder is the one used", folder);

		for (const n of range(3)) fs.rmSync(h.onDisk(emptied, `Show A/Episode ${n}.md`));
		const left = bodies(emptied);
		v = await openVault(emptied);
		await add(v, url);
		expectSame(left, bodies(emptied), 'nor if the user has emptied it');
		folder = feedOf(v, url).episodeFolderPath;
		expect(folder === twin, 'when the other one is used', folder);
	},

	/** The user copied a note under a shorter name. The copy has the same id, which Obsidian doesn't show them. */
	async shorterCopy() {
		const root = vault();
		const url = show('/a.xml', { title: 'Show A', episodes: full(range(4)) });
		let v = await openVault(root);
		await add(v, url);
		const originals = tree(root);
		copy(root, 'Show A/Episode 1.md', 'Show A/Ep1.md');
		append(root, 'Show A/Ep1.md', '\nMy own version of this.\n');
		copy(root, 'Show A/Episode 2.md', 'Mine/E2.md');
		append(root, 'Mine/E2.md', '\nMine too.\n');
		const before = wholeNotes(root);

		reinstall(root);
		v = await openVault(root);
		await add(v, url);
		await refresh(v, url);
		await repair(v);
		expect(same(pathsOf(v, url), originals), 'the originals are the ones carried on with', pathsOf(v, url));
		expectSame(before, wholeNotes(root), 'and nothing is written to the copies, or to anything else');
	},

	/** How long a long-running show takes, and how often the data file is written. */
	async big() {
		const root = vault();
		const episodes = range(600).map((n) => ({ n: (n % 28) + 1, guid: `guid-${n}`, title: `Part ${n}` }));
		const url = show('/a.xml', { title: 'Big show', episodes });
		let v = await openVault(root);
		await add(v, url);
		const files = tree(root);

		reinstall(root);
		v = await openVault(root);
		v.plugin.saves = 0;
		const started = Date.now();
		await add(v, url);
		h.info(`600 episodes picked up in ${((Date.now() - started) / 1000).toFixed(1)} s`);
		expect(same(files, tree(root)) && records(v, url).length === 601, 'all 600 episodes are picked up');
		expect(v.plugin.saves < 20, 'without writing the data file for each', v.plugin.saves);
	},
};
