'use strict';
// The chapters table in an episode's note: what a publisher's hashtag becomes, and how a note written before
// that was settled is put right (src/utils/hashtags.ts, src/feeds/chapter-sync.ts).

const fs = require('node:fs');
const { add, body, dataFile, edit, expect, feedOf, openVault, pages, pending, records, refresh, same, show, text, vault } =
	require('../harness.cjs');

/** What Obsidian would make a tag of: its own pattern, less a number alone. */
const tagsIn = (markdown) =>
	[...markdown.matchAll(/(?:^|\s)#([^\u2000-\u206F\u2E00-\u2E7F'!"#$%&()*+,.:;<=>?@^`{|}~[\]\\\s]+)/gu)]
		.map(([, tag]) => tag)
		.filter((tag) => /[^0-9]/.test(tag));

/** A show whose episodes each have a chapters file, on a server that says when one hasn't changed. */
function chaptered(at, title, titles) {
	const asked = [];
	const episodes = titles.map((names, i) => {
		const n = i + 1;
		const chapters = `${at}-${n}.json`;
		const file = JSON.stringify({
			version: '1.2.0',
			chapters: names.map((name, at) => ({ startTime: at * 60, title: name, url: 'https://example.com/page#part' })),
		});
		pages[chapters] = ({ headers }) => {
			const unchanged = headers['if-none-match'] === '"v1"';
			asked.push(unchanged ? 304 : 200);
			return { status: unchanged ? 304 : 200, type: 'application/json', headers: { etag: '"v1"' }, body: unchanged ? undefined : file };
		};
		return { n, chapters };
	});
	return { url: show(`${at}.xml`, { title, episodes }), asked };
}

module.exports = {
	/** No chapter title adds a tag to the vault, and every one reads back as the publisher wrote it. */
	async chapterHashtags() {
		const titles = [
			'Giveaway — use #BuzzsproutPlayback by Dec. 27',
			'#sponsored',
			'#one #two and #a/b, then #1/2',
			'Our #1 tip in C# | #🎧 and #日本',
			'Plain',
		];
		const root = vault();
		const v = await openVault(root);
		await add(v, chaptered('/tags', 'Tags', [titles]).url);
		const note = body(root, 'Tags/Episode 1.md');

		const table = note.slice(note.indexOf('# Chapters\n') + '# Chapters\n'.length);
		expect(tagsIn(table).length === 0, 'no chapter title is a tag', tagsIn(table));
		expect(table.includes('use \\#BuzzsproutPlayback by'), 'a hashtag is escaped', table);
		expect(table.includes('Our #1 tip in C# \\|'), "a number or a C# isn't", table);
		expect(table.includes('https://example.com/page#part'), 'and nor is a link', table);
		const read = v.code.parseChaptersTable(table).map(({ title }) => title);
		expect(same(read, titles), 'every title reads back as it was published', read);
	},

	/** A note from 1.0.1 is offered the change once, though its chapters file hasn't changed, and only if it has one. */
	async oldChapterHashtags() {
		const root = vault();
		const { url, asked } = chaptered('/old', 'Old', [['Use #ThisTag'], ['Nothing to see']]);
		const before = await openVault(root);
		await add(before, url);
		// What the server said about each file is kept from the first refresh after its note was made.
		await refresh(before, url);
		asked.length = 0;
		await refresh(before, url);
		expect(same(asked, [304, 304]), 'the server says neither chapters file has changed', asked);
		before.plugin.onunload();

		// As 1.0.1 left them.
		const plainNote = text(root, 'Old/Episode 2.md');
		edit(root, 'Old/Episode 1.md', '\\#ThisTag', '#ThisTag');
		const data = JSON.parse(fs.readFileSync(dataFile(root), 'utf8'));
		delete data.settings.chapterHashtagsRechecked;
		const entry = Object.values(data.manifest).find(({ path }) => path === 'Old/Episode 1.md');
		entry.chaptersHash = entry.sourceChaptersHash = 'as 1.0.1 wrote it';
		fs.writeFileSync(dataFile(root), JSON.stringify(data));

		asked.length = 0;
		const v = await openVault(root);
		await refresh(v, url);
		expect(pending(v, url).Chapter === 1, 'the one with a hashtag is waiting in the review', pending(v, url));
		expect(body(root, 'Old/Episode 1.md').includes(' #ThisTag'), 'and is not changed before then');

		const { updates } = await v.code.collectChapterUpdates(v.plugin, feedOf(v, url));
		await v.code.applyUpdates(v.plugin, updates);
		expect(body(root, 'Old/Episode 1.md').includes(' \\#ThisTag'), 'accepting it escapes the hashtag');
		expect(text(root, 'Old/Episode 2.md') === plainNote, 'the other note is untouched');

		asked.length = 0;
		await refresh(v, url);
		expect(pending(v, url).Chapter === 0, 'nothing is waiting after that', pending(v, url));
		expect(same(asked, [304, 304]), 'and the files are only checked for changes again', asked);
		expect(records(v, url).length === 3, 'with every note still tracked');
	},
};
