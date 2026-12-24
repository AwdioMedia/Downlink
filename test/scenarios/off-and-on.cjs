'use strict';
// Downlink turned off and on again, or updated, while a feed is still coming in. Obsidian starts a new copy and
// doesn't stop what the old one was doing, so without care both make every note that's left.

const h = require('../harness.cjs');
const yt = require('../fake-youtube.cjs');
const { add, expect, feedOf, kindsOf, openVault, range, refresh, same, sleep, tree, vault } = h;
const { CHANNEL_URL, openSignedIn, publishChannel, upload, videoId } = yt;

/** Turns Downlink off once it has made this many notes that match, and `delay` ms later than that. */
function offAfter(v, notes, matching, delay = 0) {
	// Slow enough for the old copy to still be at it when the new one starts.
	v.app.vault.slow = 4;
	let made = 0;
	return new Promise((resolve) => {
		const turnOff = () => {
			v.plugin.onunload();
			resolve();
		};
		v.app.vault.on('create', ({ path }) => {
			if (!matching.test(path) || ++made !== notes) return;
			if (delay > 0) setTimeout(turnOff, delay);
			else turnOff();
		});
	});
}

module.exports = {
	async offAndOnChannel() {
		publishChannel({ videos: range(300).map(upload) });
		const root = vault();
		const old = await openSignedIn(root);
		const off = offAfter(old, 60, /\/Video /);
		const adding = add(old, CHANNEL_URL, {}, 'youtube');
		await off;
		const v = await openSignedIn(root, { sharing: old });
		await adding;
		await refresh(v, CHANNEL_URL);
		const videos = tree(root).filter((file) => /video/i.test(file));
		const twins = videos.filter((file) => /\d 2\.md$/.test(file));
		expect(twins.length === 0, 'no video has two notes', twins);
		expect(videos.length === 301, 'each of the 301 has one', videos.length);
		const tracked = kindsOf(v, CHANNEL_URL)['youtube-video'];
		expect(tracked === 301, 'and is tracked', tracked);
	},

	async offAndOnPlaylists() {
		const playlists = range(30).map((n) => {
			return { id: `PL${n}`, title: `List ${n}`, podcast: false, ids: [n, n + 1].map(videoId) };
		});
		publishChannel({ playlists });
		const root = vault('interrupted');
		const old = await openSignedIn(root);
		const off = offAfter(old, 10, /Playlists\/List/);
		const adding = add(old, CHANNEL_URL, {}, 'youtube');
		await off;
		const v = await openSignedIn(root, { sharing: old });
		await adding;
		await refresh(v, CHANNEL_URL);

		const whole = vault('never interrupted');
		const calm = await openSignedIn(whole);
		await add(calm, CHANNEL_URL, {}, 'youtube');
		await refresh(calm, CHANNEL_URL);
		const files = [tree(root), tree(whole)];
		const extra = files[0].filter((file) => !files[1].includes(file));
		expect(same(...files), "it ends up with a channel's usual files", extra);
		const kinds = [kindsOf(v, CHANNEL_URL), kindsOf(calm, CHANNEL_URL)];
		expect(same(...kinds), 'all of them tracked', kinds);
		expect(feedOf(v, CHANNEL_URL).libraryWalkVersion !== undefined, 'and the library read to the end');
		const listed = h.props(root, 'Chan A/Video 2.md').playlists;
		expect(listed?.length === 2, 'a video still says which playlists it is in', listed);
	},

	/** While an episode's transcript is downloading. */
	async offAndOnPodcast() {
		const episodes = range(12).map((n) => {
			const transcript = `/transcripts/${n}.srt`;
			h.pages[transcript] = async () => {
				await sleep(120);
				return { type: 'application/srt', body: h.srt(`Words of episode ${n}.`) };
			};
			return { n, transcript };
		});
		const url = h.show('/a.xml', { title: 'Show A', episodes });
		const root = vault();
		const old = await openVault(root);
		const off = offAfter(old, 4, /Episode/, 60);
		const adding = add(old, url);
		await off;
		const v = await openVault(root, { sharing: old });
		await adding;
		const { lastRefreshError, lastRefreshedAt } = feedOf(v, url);
		expect(!lastRefreshError && lastRefreshedAt, 'the copy that takes over finishes the show', lastRefreshError);
		await refresh(v, url);
		const notes = tree(root).filter((file) => /Episode/.test(file));
		expect(notes.length === 12 && h.records(v, url).length === 13, 'each of 12 episodes has one note', notes);
		const sections = notes.map((note) => h.sections(root, note).join());
		const whole = sections.every((names) => names === 'Show Notes,Transcript,XML');
		expect(whole, 'with everything in it, and nothing twice', sections);
	},
};
