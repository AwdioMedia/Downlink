// What a channel's playlist notes are called — and, where two playlists share a title, which of them
// is named for what it is rather than taking a number.

import { qualifiedFileName, sanitizeFileName } from '../utils/vault-paths';

/**
 * The qualifier a podcast playlist's note name carries. `Podcast` rather than `YouTube Podcast`
 * because the note is already inside a channel's `Playlists` folder, which says the rest — the same
 * economy `(RSS)` makes over `(Podcast)` one level up, where a show's folder sits at the vault root.
 */
export const PODCAST_QUALIFIER = 'Podcast';

/**
 * The naming facts a playlist carries. `YouTubePlaylist` satisfies it structurally, which is how this
 * module stays a pure function of two strings and a boolean with no reach into the API layer.
 */
export interface PlaylistNaming {
	readonly playlistId: string;
	readonly title: string;
	/** Tri-state, as YouTube answers it: `undefined` is "didn't say", which is not "no". */
	readonly isPodcast?: boolean;
}

export interface PlaylistNoteName {
	/** The name the note should carry: the sanitized title, or the qualified form when a sibling shares it. */
	readonly base: string;
	/**
	 * The sanitized title on its own, kept even where `base` has overruled it. It's the name a note
	 * being repaired is sitting on — the qualifier is only ever applied to a playlist that was
	 * previously called this — so namesPlaylist has to recognize it, and `base` no longer holds it.
	 */
	readonly title: string;
	/** `Title (Podcast)`, for a podcast playlist — the fallback when `base` is taken. Equals `base` when shared. */
	readonly qualified?: string;
}

/**
 * The form two names are compared in: NFC and case-folded, the fold `pathIsTaken` applies, so two
 * titles that would collide on Windows or macOS count here as the one title they'll be on disk.
 */
function fold(name: string): string {
	return name.normalize('NFC').toLowerCase();
}

/** Whether this name is one the qualifier has already been spent on, rather than one holding it in reserve. */
export function takesQualifier(name: PlaylistNoteName): boolean {
	return name.qualified !== undefined && name.qualified === name.base;
}

/**
 * What to call each of a channel's playlist notes, keyed by playlist id.
 *
 * A channel routinely publishes its podcast and a playlist of clips from it under one title, holding
 * fundamentally different things — and `Thanks Dad with Ego Nwodim 2` is the worst of the available
 * names for the second of them: it records which one Downlink happened to create first and nothing
 * else. Where YouTube has designated one of the two a podcast, that one is named for it, the same
 * answer `qualifiedFileName` already gives a feed folder colliding with its simulcast twin.
 *
 * **Decided from the fetched set rather than from a collision in the vault**, which is the whole
 * point: the result can't depend on which of the two the API happened to list first. A
 * collision-only rule hands the *ordinary* playlist the number whenever the podcast is created
 * first, which is the same defect wearing the other hat. `qualified` is carried for every podcast
 * playlist all the same, as the fallback for one whose title no sibling shares but whose name is
 * held by something else in the folder.
 *
 * `=== true` specifically — `undefined` means YouTube didn't say, the rule the `is-podcast` key and
 * the explorer's badge are already written under. And two *ordinary* playlists sharing a title still
 * fall through to a number: there is no fact to name either of them by, and a `(Playlist)` on a note
 * in the `Playlists` folder would be the folder saying it a second time.
 */
export function playlistNoteNames(playlists: readonly PlaylistNaming[]): Map<string, PlaylistNoteName> {
	const counts = new Map<string, number>();
	for (const playlist of playlists) {
		const key = fold(sanitizeFileName(playlist.title));
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}

	const names = new Map<string, PlaylistNoteName>();
	for (const playlist of playlists) {
		const title = sanitizeFileName(playlist.title);
		if (playlist.isPodcast !== true) {
			names.set(playlist.playlistId, { base: title, title });
			continue;
		}
		const qualified = qualifiedFileName(playlist.title, PODCAST_QUALIFIER);
		const shared = (counts.get(fold(title)) ?? 0) > 1;
		names.set(playlist.playlistId, { base: shared ? qualified : title, title, qualified });
	}
	return names;
}

/**
 * Whether `basename` is a name Downlink would have given *this* playlist — either of its two names,
 * or a ` 2`/` 3` dedupe variant of either.
 *
 * It lives beside the writer above for the reason `chaptersSection` and `parseChaptersTable` share a
 * file: the rename pass in refresh-feed.ts decides which notes it may touch by predicting what the
 * writer produced, so the two drifting apart means renaming a note the user named themselves.
 *
 * Asked only of a note against its own playlist's names, which is what makes it safe for a playlist
 * genuinely titled "Thanks Dad 2": that note's own `base` is "Thanks Dad 2", matched whole, and no
 * other playlist's names are ever tried against it.
 */
export function namesPlaylist(basename: string, name: PlaylistNoteName): boolean {
	const candidates = [name.base, name.title, name.qualified];
	const actual = fold(basename);
	return candidates.some((candidate) => {
		if (candidate === undefined) return false;
		const stem = fold(candidate);
		if (actual === stem) return true;
		if (!actual.startsWith(`${stem} `)) return false;
		return /^[0-9]+$/.test(actual.slice(stem.length + 1));
	});
}
