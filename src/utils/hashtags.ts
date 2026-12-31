// What Obsidian takes for a tag, so that a publisher's `#hashtag` can be kept from becoming one. See
// CLAUDE.md's Tags section: the vault's tags are the user's.

/**
 * The characters that can't be in a tag, for use inside a negated class. Copied out of Obsidian's own tag
 * pattern (`obsidian.asar`) rather than approximated: it accepts emoji and a long tail of symbols that a
 * hand-written list of letters and digits would leave behind as live tags.
 */
export const NOT_IN_A_TAG = String.raw`\u2000-\u206F\u2E00-\u2E7F'!"#$%&()*+,.:;<=>?@^${'`'}{|}~[\]\\\s`;

/**
 * A `#` that would start a tag: at the start of the text or after a space, which is where Obsidian looks
 * for one, and followed by a tag's characters. `#1` is left out, since a number alone isn't a tag and in
 * prose means "number one".
 */
const TAG_START = new RegExp(String.raw`(^|\s)#(?!\d+(?:[${NOT_IN_A_TAG}]|$))(?=[^${NOT_IN_A_TAG}])`, 'gu');

/**
 * Writes `#hashtag` as `\#hashtag`, which Obsidian shows as `#hashtag` and doesn't make a tag of: the
 * backslash is markdown's own escape, and it also means nothing Obsidian looks after precedes the `#`.
 */
export function escapeHashtags(text: string): string {
	return text.replace(TAG_START, '$1\\#');
}

/** Undoes escapeHashtags, for text read back out of a note. */
export function unescapeHashtags(text: string): string {
	return text.replace(/(^|\s)\\#/g, '$1#');
}
