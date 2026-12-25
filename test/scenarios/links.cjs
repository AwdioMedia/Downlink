'use strict';
// Where the links Downlink writes lead. Every feed's own note is called index.md, and two shows can each have a
// "Trailer", so a link that gives only a note's name opens the right one only while the vault has no other
// (src/utils/wikilinks.ts, src/feeds/link-folders.ts).

const h = require('../harness.cjs');
const yt = require('../fake-youtube.cjs');
const { add, bodies, edit, expect, expectSame, moveNote, openVault, plain, props, range, refresh, show, vault, withGuids } = h;

/** The path of the note a property's link opens, clicked in the note at `file`. */
function opens(v, file, link) {
	const linkpath = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(link ?? '')?.[1];
	return linkpath && v.app.metadataCache.getFirstLinkpathDest(linkpath, file)?.path;
}

/** Which notes under a folder have a link up that opens anything but `target`. */
function astray(v, root, folder, key, target) {
	return Object.keys(bodies(root))
		.filter((file) => file.startsWith(`${folder}/`) && props(root, file)[key] !== undefined)
		.map((file) => [file, props(root, file)[key], opens(v, file, props(root, file)[key])])
		.filter(([, , opened]) => opened !== target);
}

const LONG = 'A much longer show name';
const seasons = (count) => range(count).map((n) => ({ n, season: 1 }));

/** A channel whose podcast playlist is linked to a show, with its first three videos linked to their episodes. */
async function linkedVideos() {
	yt.publishChannel();
	const root = vault();
	const episodes = range(3).map((n) => {
		const notes = `Watch: https://www.youtube.com/watch?v=${yt.videoId(n)}`;
		return { n, at: yt.publishedAt(n), title: `Video ${n}!`, notes };
	});
	const podcast = show('/pod.xml', { title: 'The Pod', episodes });
	const v = await yt.openSignedIn(root);
	await add(v, podcast);
	await add(v, yt.CHANNEL_URL, { resolvePodcastLinks: async () => new Map([['PLpod', podcast]]) }, 'youtube');
	await refresh(v, podcast);
	await refresh(v, yt.CHANNEL_URL);
	return { v, root, podcast };
}

/** Adds a show whose episodes have the same names as the linked one's, in a folder with a shorter path. */
async function addNamesake(v) {
	const url = show('/b.xml', { title: 'B', episodes: withGuids('b', range(3).map((n) => ({ n, title: `Video ${n}!` }))) });
	await add(v, url);
	return url;
}

module.exports = {
	/** The second show's folder has the shorter name, which is the one Obsidian picks when it has to choose. */
	async firstFeedLinks() {
		for (const newLinkFormat of ['shortest', 'relative', 'absolute']) {
			const root = vault(newLinkFormat);
			const first = show(`/${newLinkFormat}-a.xml`, { title: LONG, episodes: seasons(3) });
			const second = show(`/${newLinkFormat}-b.xml`, { title: 'B', episodes: plain(range(2)) });
			const v = await openVault(root, { config: { newLinkFormat } });
			await add(v, first, { subfolderStructure: 'seasons' });
			const link = props(root, `${LONG}/Season 1/Episode 1.md`).podcast;
			expect(link?.endsWith(`/index|${LONG}]]`), `${newLinkFormat}: the link says which folder, and reads as the show`, link);

			await add(v, second);
			const wrong = [
				...astray(v, root, LONG, 'podcast', `${LONG}/index.md`),
				...astray(v, root, 'B', 'podcast', 'B/index.md'),
			];
			expect(wrong.length === 0, `${newLinkFormat}: with a second show, every episode opens its own`, wrong);
		}
	},

	/** An index.md of the user's own is as much a second one as another feed's is. */
	async usersOwnIndex() {
		const root = vault();
		const url = show('/a.xml', { title: LONG, episodes: seasons(2) });
		const v = await openVault(root);
		await add(v, url, { subfolderStructure: 'seasons' });
		await v.app.vault.create('index.md', 'My home page.\n');
		const wrong = astray(v, root, LONG, 'podcast', `${LONG}/index.md`);
		expect(wrong.length === 0, "the episodes still open their show, not the user's note", wrong);
	},

	/** An episode the user filed somewhere else. */
	async filedElsewhere() {
		const root = vault();
		const first = show('/a.xml', { title: LONG, episodes: plain(range(3)) });
		const v = await openVault(root);
		await add(v, first);
		await moveNote(v, `${LONG}/Episode 2.md`, 'Favourites/Episode 2.md');
		await add(v, show('/b.xml', { title: 'B', episodes: plain(range(1)) }));
		const wrong = astray(v, root, 'Favourites', 'podcast', `${LONG}/index.md`);
		expect(wrong.length === 0, 'it still opens its show', wrong);
	},

	/** Links that are already short when there's a second show, so that they open it. */
	async shortLinksPutRight() {
		const root = vault();
		const first = show('/a.xml', { title: LONG, episodes: seasons(3) });
		const v = await openVault(root);
		await add(v, first, { subfolderStructure: 'seasons' });
		await add(v, show('/b.xml', { title: 'B', episodes: plain(range(1)) }));
		for (const n of range(3)) {
			edit(root, `${LONG}/Season 1/Episode ${n}.md`, /podcast: .*/, `podcast: "[[index|${LONG}]]"`);
		}
		const before = bodies(root);
		const wrong = () => astray(v, root, LONG, 'podcast', `${LONG}/index.md`);
		expect(wrong().length === 3, 'short links open the other show', wrong());
		await refresh(v, first);
		expect(wrong().length === 0, 'a refresh puts them right', wrong());
		expectSame(before, bodies(root), 'and changes no text');
	},

	/** A network and the shows in it link to each other, and all of their notes are called index.md. */
	async networkLinks() {
		const root = vault();
		const v = await openVault(root);
		const url = show('/a.xml', { title: LONG, episodes: seasons(2) });
		await add(v, url, { network: 'My Network', networkIsNew: true, subfolderStructure: 'seasons' });
		await add(v, show('/b.xml', { title: 'B', episodes: plain(range(1)) }));
		const home = `My Network/${LONG}`;
		const wrong = [
			...astray(v, root, home, 'podcast', `${home}/index.md`),
			...astray(v, root, home, 'network', 'My Network/index.md'),
		];
		expect(wrong.length === 0, 'episodes open their show, and the show its network', wrong);
		const { podcasts } = props(root, 'My Network/index.md');
		const down = podcasts.map((link) => opens(v, 'My Network/index.md', link));
		expect(h.same(down, [`${home}/index.md`]), 'and the network opens the show', podcasts);
	},

	/** A channel added to an empty vault, then a show. */
	async firstChannelLinks() {
		yt.publishChannel();
		const root = vault();
		const v = await yt.openSignedIn(root);
		await add(v, yt.CHANNEL_URL, {}, 'youtube');
		await add(v, show('/b.xml', { title: 'B', episodes: plain(range(1)) }));
		const wrong = astray(v, root, 'Chan A', 'channel', 'Chan A/index.md');
		expect(wrong.length === 0, 'every video, playlist and Short opens its channel', wrong.slice(0, 4));
	},

	/**
	 * A video linked to its episode, and then a second show with an episode of the same name. The video keeps its
	 * link for good once it has one, so a refresh doesn't write it again.
	 */
	async sameEpisodeName() {
		const { v, root, podcast } = await linkedVideos();
		const video = 'Chan A/Video 1.md';
		const episode = 'The Pod/Video 1!.md';
		const link = props(root, video).episode;
		expect(link === '[[The Pod/Video 1!|Video 1!]]', 'the link says which folder, and reads as the episode', link);
		const other = await addNamesake(v);
		for (const url of [yt.CHANNEL_URL, podcast, other]) await refresh(v, url);

		const opened = opens(v, video, props(root, video).episode);
		expect(opened === episode, 'the video still opens its own episode', opened);
		const back = props(root, episode)['youtube-videos'];
		expect(back?.length === 1 && opens(v, episode, back[0]) === video, 'which still lists the video', back);
		const claimed = props(root, 'B/Video 1!.md')['youtube-videos'];
		expect(claimed === undefined, "and the other show's episode doesn't", claimed);
	},

	/** Obsidian leaves the folder out again when it updates a link to a note that has moved. */
	async linksAfterAMove() {
		const { v, root, podcast } = await linkedVideos();
		const video = 'Chan A/Video 1.md';
		await moveNote(v, 'The Pod/Video 1!.md', 'Favourites/Video 1!.md');
		const short = props(root, video).episode;
		expect(short === '[[Video 1!|Video 1!]]', "Obsidian's own link has no folder", short);
		const before = bodies(root);
		await refresh(v, yt.CHANNEL_URL);
		const link = props(root, video).episode;
		expect(link === '[[Favourites/Video 1!|Video 1!]]', 'a refresh puts it back', link);
		expectSame(before, bodies(root), 'and changes no text');

		await addNamesake(v);
		await refresh(v, podcast);
		const opened = opens(v, video, props(root, video).episode);
		expect(opened === 'Favourites/Video 1!.md', 'so the link outlasts a second episode of that name', opened);
	},

	/** The same for a show whose folder is renamed, on episodes that have dropped out of its feed. */
	async renamedShowFolder() {
		const root = vault();
		const feed = { title: LONG, episodes: seasons(3) };
		const url = show('/a.xml', feed);
		const v = await openVault(root);
		await add(v, url, { subfolderStructure: 'seasons' });
		feed.episodes = feed.episodes.slice(2);
		await v.app.fileManager.renameFile(v.app.vault.getAbstractFileByPath(LONG), 'My favourite show');
		const old = 'My favourite show/Season 1/Episode 1.md';
		expect(props(root, old).podcast === `[[index|${LONG}]]`, 'Obsidian leaves the folder out', props(root, old).podcast);

		await add(v, show('/b.xml', { title: 'B', episodes: plain(range(1)) }));
		const wrong = astray(v, root, 'My favourite show', 'podcast', 'My favourite show/index.md');
		expect(wrong.length === 0, 'adding a second show puts it back first', wrong);
	},

	/** Links the user wrote, in their own properties or to their own notes, and ones that could mean either note. */
	async linksLeftAlone() {
		const { v, root, podcast } = await linkedVideos();
		h.write(root, 'Ideas.md', 'Mine.\n');
		const mine = { 'see-also': '[[Video 2]]', episode: '[[Ideas]]' };
		await v.app.fileManager.processFrontMatter(v.app.vault.getFileByPath('Chan A/Video 3.md'), (fm) => Object.assign(fm, mine));
		edit(root, 'Chan A/Video 2.md', /episode: .*/, 'episode: "[[Video 2!]]"');
		h.write(root, 'Elsewhere/Video 2!.md', 'Mine too.\n');
		await refresh(v, podcast);
		await refresh(v, yt.CHANNEL_URL);
		const now = props(root, 'Chan A/Video 3.md');
		expect(h.same([now['see-also'], now.episode], Object.values(mine)), "the user's own links are as they wrote them", now);
		const either = props(root, 'Chan A/Video 2.md').episode;
		expect(either === '[[Video 2!]]', "and Downlink doesn't guess at one that could mean two notes", either);
	},

	/** A video's playlists, the list of playlists, and a show's: all short links until now. */
	async playlistLinks() {
		const { v, root } = await linkedVideos();
		const playlist = 'Chan A/Playlists/The Pod (Podcast).md';
		h.write(root, 'The Pod (Podcast).md', "A note of the user's.\n");
		const places = [
			['Chan A/Video 1.md', 'playlists'],
			['Chan A/Playlists/index.md', 'playlists'],
			['The Pod/index.md', 'youtube-playlists'],
		];
		for (const [file, key] of places) {
			const links = props(root, file)[key] ?? [];
			expect(links.some((link) => opens(v, file, link) === playlist), `${key} in ${file} opens the playlist`, links);
		}
		const settled = h.wholeNotes(root);
		await refresh(v, yt.CHANNEL_URL);
		expectSame(settled, h.wholeNotes(root), 'and another refresh rewrites nothing');
	},
};
