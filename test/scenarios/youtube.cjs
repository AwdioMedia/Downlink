'use strict';
// Picking a YouTube channel's notes back up. They come from more places than a show's: its feed, its whole
// library, its playlists and its captions, each with a cost in API calls.

const h = require('../harness.cjs');
const yt = require('../fake-youtube.cjs');
const { add, append, bodies, dropSection, expect, expectNothingPending, expectSame, kindsOf, pending, props } = h;
const { range, refresh, reinstall, same, sections, setFeed, sync, unread, vault, wholeNotes } = h;
const { CHANNEL_URL: url, callsTo, openSignedIn, publishChannel, upload, videoId } = yt;

module.exports = {
	/** Downlink removed and put back, on notes the user has worked in since. */
	async channel() {
		const channel = publishChannel();
		const root = vault();
		let v = await openSignedIn(root);
		await add(v, url, {}, 'youtube');
		await refresh(v, url);
		dropSection(root, 'Chan A/Video 1.md', 'Description');
		append(root, 'Chan A/Video 2.md', '\nMy own words.\n');
		dropSection(root, 'Chan A/Playlists/The Pod (Podcast).md', 'Videos');
		append(root, 'Chan A/Shorts/index.md', '\nMine.\n');
		dropSection(root, 'Chan A/index.md', 'Videos');
		append(root, 'Chan A/index.md', '\nMy notes on this channel.\n');
		const before = wholeNotes(root);

		reinstall(root);
		v = await openSignedIn(root);
		let asked = false;
		const resolvePodcastLinks = async () => {
			asked = true;
			return new Map();
		};
		await add(v, url, { resolvePodcastLinks }, 'youtube');
		expectSame(before, wholeNotes(root), 'adding the channel again makes no note and changes none');
		expect(!asked, "the user isn't asked again which show its podcast is");
		const kinds = Object.entries(kindsOf(v, url)).join();
		const all = 'youtube-channel,1,youtube-playlist,2,youtube-playlists,1,youtube-shorts,1,youtube-video,41';
		expect(kinds === all, 'every note is tracked', kinds);
		expectNothingPending(v, url);

		callsTo(channel);
		await refresh(v, url);
		const calls = callsTo(channel);
		expect(same(calls, { channels: 1, playlists: 1 }), 'the next refresh costs the usual two API calls', calls);
		expectSame(before, wholeNotes(root), 'and changes nothing');
		const others = unread(v, url).filter(({ contentType }) => contentType !== 'youtube-video');
		expect(others.length === 0, "all that's still to be read is videos too old for the feed", others);

		channel.videos.push(upload(41));
		channel.playlists[1].ids.push(videoId(41));
		channel.videos[38].about = 'The creator changed this.';
		await refresh(v, url);
		const made = Object.keys(wholeNotes(root)).filter((file) => !(file in before));
		expect(same(made, ['Chan A/Video 41.md']), 'a new video arrives as one new note', made);
		const { playlists } = props(root, 'Chan A/Video 41.md');
		expect(/The Pod/.test(playlists), 'that says which playlist it is in', playlists);
		const waiting = pending(v, url);
		expect(waiting.Description === 1, "and a creator's later edit is offered for review", waiting);
	},

	/** Videos too old for the channel's feed are read by a weekly check of descriptions, not by a refresh. */
	async olderVideos() {
		const channel = publishChannel();
		const root = vault();
		let v = await openSignedIn(root);
		await add(v, url, {}, 'youtube');
		dropSection(root, 'Chan A/Video 5.md', 'Description');
		const before = bodies(root);
		reinstall(root);
		v = await openSignedIn(root);
		await add(v, url, {}, 'youtube');

		const checkDescriptions = async () => {
			await setFeed(v, url, { descriptionSweepAt: '2026-01-01T00:00:00.000Z' });
			await refresh(v, url);
		};
		await checkDescriptions();
		expect(unread(v, url).length === 0, 'the check reads them all', unread(v, url));
		expectSame(before, bodies(root), 'changing no text');
		expectNothingPending(v, url);
		channel.videos[4].about = 'Changed much later.';
		await checkDescriptions();
		const waiting = pending(v, url);
		expect(waiting.Description === 1, 'an old video edited after that is offered for review', waiting);
	},

	/** Captions cost 250 units a video, so a note that has them mustn't be asked about again. */
	async captions() {
		const captions = Object.fromEntries(range(4, 36).map((n) => [videoId(n), `Words of video ${n}.`]));
		const channel = publishChannel({ captions });
		const root = vault();
		const start = async () => {
			const v = await openSignedIn(root);
			await add(v, url, {}, 'youtube');
			await setFeed(v, url, { ingestCaptions: true });
			return v;
		};
		let v = await start();
		for (let i = 0; i < 3; i++) await refresh(v, url);
		const holding = h.tree(root).filter((file) => sections(root, file).includes('Transcript'));
		const four = range(4, 36).map((n) => `Chan A/Video ${n}.md`);
		expect(same(holding, four), 'the four videos with captions have a transcript', holding);
		dropSection(root, 'Chan A/Video 39.md', 'Transcript');
		const before = bodies(root);

		reinstall(root);
		v = await start();
		callsTo(channel);
		channel.captionsAskedFor = [];
		for (let i = 0; i < 3; i++) await refresh(v, url);
		const again = channel.captionsAskedFor.filter((id) => id in captions);
		expect(again.length === 0, 'none of the four is asked about again', again);
		expect(!callsTo(channel)['captions.download'], 'or downloaded again');
		expectSame(before, bodies(root), 'and the transcript the user deleted stays deleted');
	},

	/** A show and its YouTube channel, linked to each other by the user. */
	async linkedShow() {
		publishChannel();
		const root = vault();
		const episodes = range(3).map((n) => {
			const notes = `Watch: https://www.youtube.com/watch?v=${videoId(n)}`;
			return { n, at: yt.publishedAt(n), title: `Video ${n}`, notes };
		});
		const podcast = h.show('/pod.xml', { title: 'The Pod', episodes });
		let v = await openSignedIn(root);
		await add(v, podcast);
		await add(v, url, { resolvePodcastLinks: async () => new Map([['PLpod', podcast]]) }, 'youtube');
		await refresh(v, podcast);
		await refresh(v, url);
		const links = {
			playlist: props(root, 'Chan A/Playlists/The Pod (Podcast).md').podcast,
			show: props(root, 'The Pod/index.md')['youtube-playlists'],
			video: props(root, 'Chan A/Video 1.md').episode,
			episode: props(root, 'The Pod/Video 1.md')['youtube-videos'],
		};
		expect(Object.values(links).every(Boolean), 'playlist and show, and video and episode, are linked', links);
		const before = wholeNotes(root);

		reinstall(root);
		v = await openSignedIn(root);
		await add(v, url, { resolvePodcastLinks: async () => new Map([['PLpod', null]]) }, 'youtube');
		await add(v, podcast);
		await refresh(v, url);
		await refresh(v, podcast);
		await refresh(v, url);
		expectSame(before, wholeNotes(root), 'after a reinstall every link is still there');
	},

	/** Two computers, each with Downlink following the channel. */
	async channelTwoComputers() {
		const channel = publishChannel();
		const [rootA, rootB] = [vault('A'), vault('B')];
		const a = await openSignedIn(rootA);
		await add(a, url, {}, 'youtube');
		sync(rootA, rootB, { data: true });
		const b = await openSignedIn(rootB);
		channel.videos.push(upload(41), upload(50));
		channel.playlists.push({ id: 'PLnew', title: 'New list', podcast: false, ids: [videoId(41)] });
		await refresh(a, url);
		sync(rootA, rootB);
		const before = wholeNotes(rootB);

		await refresh(b, url);
		await refresh(b, url);
		expectSame(before, wholeNotes(rootB), "B carries on with A's new video, Short and playlist");
		const kinds = [kindsOf(a, url), kindsOf(b, url)];
		expect(same(...kinds), 'and both track the same notes', kinds);
	},

	/** One computer's new notes reach the other while that one is asking YouTube about the same videos. */
	async channelMidRefresh() {
		const channel = publishChannel();
		const [rootA, rootB] = [vault('A'), vault('B')];
		const a = await openSignedIn(rootA);
		await add(a, url, {}, 'youtube');
		sync(rootA, rootB, { data: true });
		const b = await openSignedIn(rootB);
		channel.videos.push(upload(41));
		channel.playlists.push({ id: 'PLnew', title: 'New list', podcast: false, ids: [videoId(41)] });
		await refresh(a, url);

		let arrived = false;
		h.routes.unshift((asked) => {
			if (arrived || !asked.includes('/youtube/v3/videos?')) return;
			sync(rootA, rootB);
			arrived = true;
		});
		await refresh(b, url);
		expect(arrived, 'they arrive part-way through');
		await refresh(b, url);
		expectSame(wholeNotes(rootA), wholeNotes(rootB), 'B carries on with them');
		const kinds = [kindsOf(a, url), kindsOf(b, url)];
		expect(same(...kinds), 'and tracks them', kinds);
	},
};
