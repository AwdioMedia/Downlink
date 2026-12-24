'use strict';
// Several computers sharing one vault, through scripts/sync-test.py: the real helper, driven by typing at it.
// Computer A is the first, B syncs everything, C syncs notes but not plugins. The feed starts with 3 episodes.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const h = require('../harness.cjs');
const { add, dataFile, downlinkIds, expect, feedOf, info, notices, openVault, refresh, setFeed, sleep, tree } = h;

const HELPER = path.join(__dirname, '../../scripts/sync-test.py');
const DAY_MS = 24 * 60 * 60 * 1000;

async function startHelper() {
	const folder = path.join(h.FOLDER, 'vaults');
	const helper = spawn('python3', ['-u', HELPER, '--folder', folder, '--build', h.BUILD, '--port', '0']);
	let said = '';
	helper.stdout.on('data', (chunk) => (said += chunk));
	helper.stderr.on('data', (chunk) => (said += chunk));

	const answer = async () => {
		for (let i = 0; i < 400 && !said.endsWith('> '); i++) await sleep(50);
		if (!said.endsWith('> ')) throw new Error(`sync-test.py stopped answering:\n${said}`);
		const answered = said.slice(0, -'> '.length).trimEnd();
		said = '';
		return answered;
	};
	const type = async (command) => {
		helper.stdin.write(`${command}\n`);
		const answered = await answer();
		info(`> ${command}\n${answered.replace(/^/gm, '    ')}`);
		return answered;
	};

	const url = /Feed:\s+(\S+)/.exec(await answer())[1];
	return { url, type, vault: (computer) => path.join(folder, `Computer ${computer}`) };
}

const noDuplicates = (said) => !/DUPLICATED/.test(said);

module.exports = {
	/** One computer, for comparison. */
	async control() {
		const { url, type, vault } = await startHelper();
		const a = await openVault(vault('A'));
		await add(a, url);
		await type('publish');
		await refresh(a, url);
		expect(/A: 4 episodes, no duplicates/.test(await type('check')), 'a new episode arrives once');
	},

	async bothOpen() {
		const { url, type, vault } = await startHelper();
		const a = await openVault(vault('A'));
		await add(a, url);
		await type('sync');
		const b = await openVault(vault('B'));
		await type('publish');
		await refresh(a, url);
		await type('sync');
		await refresh(b, url);
		expect(noDuplicates(await type('check')), 'B carries on with the episode A already saved');

		notices();
		await h.repair(b);
		info('Repair note tracking said:', JSON.stringify(notices()));
		const tidy = noDuplicates(await type('check')) && b.app.fileManager.trashed.length === 0;
		expect(tidy, 'Repair note tracking has nothing to do, and trashes nothing');
	},

	async notesOnly() {
		const { url, type, vault } = await startHelper();
		const a = await openVault(vault('A'));
		await add(a, url);
		await type('sync');
		const c = await openVault(vault('C'));
		await add(c, url);
		const said = await type('check');
		expect(/C: 3 episodes, no duplicates/.test(said), 'adding the show on C uses the folder already there');
		const agree = downlinkIds(vault('A')).join() === downlinkIds(vault('C')).join();
		expect(agree, 'and A and C agree on every id');
	},

	/** One computer at a time, each waiting for sync to finish. */
	async oneAtATime() {
		const { url, type, vault } = await startHelper();
		let a = await openVault(vault('A'));
		await add(a, url);
		await type('publish');
		await refresh(a, url);
		await type('sync');
		const b = await openVault(vault('B'));
		await refresh(b, url);
		await type('publish');
		await refresh(b, url);
		await type('sync');
		a = await openVault(vault('A'));
		await refresh(a, url);
		expect(noDuplicates(await type('check')), 'nothing is made twice');
	},

	/** B starts, with its feed due, before the files have arrived. */
	async outdatedAtLaunch() {
		const { url, type, vault } = await startHelper();
		const a = await openVault(vault('A'));
		await add(a, url);
		await type('sync');
		await type('publish');
		await refresh(a, url);

		const data = JSON.parse(fs.readFileSync(dataFile(vault('B')), 'utf8'));
		const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS).toISOString();
		for (const feed of Object.values(data.feeds)) feed.lastRefreshedAt = twoDaysAgo;
		fs.writeFileSync(dataFile(vault('B')), JSON.stringify(data));

		const b = await openVault(vault('B'));
		const early = tree(vault('B')).filter((file) => /Episode 4/.test(file));
		expect(early.length === 1, "B makes the new episode itself, before A's copy arrives", early);
		await type('sync');
		await refresh(a, url);
		await refresh(b, url);
		expect(noDuplicates(await type('check')), "and carries on with A's once it does");
	},

	/** B starts with yesterday's record, the files arrive, and then its feed refreshes. */
	async launchThenSync() {
		const { url, type, vault } = await startHelper();
		const a = await openVault(vault('A'));
		await add(a, url);
		await type('sync');
		await type('publish');
		await refresh(a, url);
		const b = await openVault(vault('B'));
		await type('sync');
		await refresh(b, url);
		expect(noDuplicates(await type('check')), "B picks up A's note rather than making its own");
	},

	/** Both made the new episode, and the sync service kept A's note but B's record. */
	async mixedWinner() {
		const { url, type, vault } = await startHelper();
		const a = await openVault(vault('A'));
		await add(a, url);
		await type('sync');
		await type('publish');
		await refresh(a, url);
		let b = await openVault(vault('B'));
		await refresh(b, url);
		const episode = 'Sync Test Show/Episode 4.md';
		fs.copyFileSync(path.join(vault('A'), episode), path.join(vault('B'), episode));
		b = await openVault(vault('B'));
		await refresh(b, url);
		expect(noDuplicates(await type('check')), "B carries on with A's note after a restart");
	},

	/** Not solved: each computer writes the whole of data.json. See "Two computers" in ROADMAP.md. */
	async pause() {
		const { url, type, vault } = await startHelper();
		let a = await openVault(vault('A'));
		await add(a, url);
		await type('sync');
		const b = await openVault(vault('B'));
		await sleep(20);
		await setFeed(a, url, { paused: true });
		await type('sync');
		await sleep(20);
		await refresh(b, url);
		await type('sync');
		a = await openVault(vault('A'));
		expect(!feedOf(a, url).paused, 'a pause set on A is undone by B, which is why the README says one computer');
	},

	/** The steps at the top of sync-test.py, in order. */
	async walkthrough() {
		const { url, type, vault } = await startHelper();
		const a = await openVault(vault('A'));
		await add(a, url);
		await type('sync');
		const b = await openVault(vault('B'));
		const c = await openVault(vault('C'));
		await type('publish');
		await refresh(a, url);
		await type('sync');
		await refresh(b, url);
		expect(noDuplicates(await type('check')), 'step 3: no duplicates anywhere');
		await setFeed(a, url, { paused: true });
		await type('sync');
		await sleep(20);
		await refresh(b, url);
		expect(/A: .*\(not paused\)/.test(await type('sync')), 'step 4: the pause set on A is gone');
		await add(c, url);
		expect(/C: 4 episodes, no duplicates/.test(await type('check')), 'step 5: C uses the folder already there');
	},
};
