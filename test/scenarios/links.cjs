'use strict';
// Where the links Downlink writes lead. Every feed's own note is called index.md, so a link that gives only
// that name opens the right one only while the vault has no other (src/utils/wikilinks.ts).

const h = require('../harness.cjs');
const yt = require('../fake-youtube.cjs');
const { add, bodies, edit, expect, expectSame, moveNote, openVault, plain, props, range, refresh, show, vault } = h;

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

	/** Links written short by an earlier version. */
	async shortLinksPutRight() {
		const root = vault();
		const first = show('/a.xml', { title: LONG, episodes: seasons(3) });
		const v = await openVault(root);
		await add(v, first, { subfolderStructure: 'seasons' });
		for (const n of range(3)) {
			edit(root, `${LONG}/Season 1/Episode ${n}.md`, /podcast: .*/, `podcast: "[[index|${LONG}]]"`);
		}
		await add(v, show('/b.xml', { title: 'B', episodes: plain(range(1)) }));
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
};
