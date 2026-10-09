// Which file extension a downloaded enclosure or image gets, and where the answer comes from.
//
// Pure: no `obsidian` import, so it can be checked with the esbuild+node recipe the podcast-host
// list uses. The extension matters more here than it would for a note, because Obsidian indexes a
// file by its extension — one it doesn't recognise is invisible in the explorer and absent from the
// vault's file tree unless "Detect all file extensions" is on — and because the player picks a
// decoder by it. So a file is written only under an extension this map vouches for, and a download
// whose type can't be settled is refused rather than landed as `Episode 12` with no suffix.
//
// Three sources, in order, each stepping in only where the one before it had nothing to say:
//
// 1. The response's `Content-Type` — unless it is generic. Analytics prefixes and S3-style hosts
//    answer `application/octet-stream` for an mp3 all day long, and a `text/*` answer for an audio
//    URL is a consent page or a paywall wearing a 200, never the file.
// 2. The extension on the **final** URL's path, after redirects. A redirect chain through
//    `dts.podtrac.com/redirect.mp3/…` ends on the host's own filename, which usually says what it is.
//    This is one of two reasons the download engine follows redirects itself.
// 3. The feed's own `<enclosure type>` — what the publisher declared, and the weakest of the three
//    because it is the one least likely to have been checked against the bytes.

/** Lower-cased mime type (parameters stripped) → the extension Downlink writes. */
const EXTENSION_BY_MIME: Record<string, string> = {
	'audio/mpeg': 'mp3',
	'audio/mp3': 'mp3',
	'audio/mp4': 'm4a',
	'audio/x-m4a': 'm4a',
	'audio/m4a': 'm4a',
	'audio/aac': 'aac',
	'audio/ogg': 'ogg',
	'audio/opus': 'opus',
	'audio/wav': 'wav',
	'audio/x-wav': 'wav',
	'audio/wave': 'wav',
	'audio/flac': 'flac',
	'audio/x-flac': 'flac',
	'video/mp4': 'mp4',
	// An .m4v is an MP4 container under Apple's name. Obsidian indexes .mp4 and not .m4v, so it lands as the one it can see.
	'video/x-m4v': 'mp4',
	'video/quicktime': 'mov',
	'video/webm': 'webm',
	'image/jpeg': 'jpg',
	'image/jpg': 'jpg',
	'image/png': 'png',
	'image/webp': 'webp',
	'image/gif': 'gif',
};

/** Every extension the map above can produce — what a URL path's suffix is checked against. */
const KNOWN_EXTENSIONS = new Set(Object.values(EXTENSION_BY_MIME));

/** The extensions an enclosure can land under — what a note's own download is looked for by. */
export const MEDIA_EXTENSIONS: readonly string[] = extensionsFor(['audio/', 'video/']);
/** The extensions an image can land under. Kept apart from the media ones so `Episode 12.jpg` is never taken for the enclosure. */
export const IMAGE_EXTENSIONS: readonly string[] = extensionsFor(['image/']);

function extensionsFor(prefixes: string[]): string[] {
	const extensions = new Set<string>();
	for (const [mime, extension] of Object.entries(EXTENSION_BY_MIME)) {
		if (prefixes.some((prefix) => mime.startsWith(prefix))) extensions.add(extension);
	}
	return [...extensions];
}

/**
 * A `Content-Type` that says nothing about the bytes. `text/*` is here on purpose: for a media URL it
 * is never the file, and reading `text/html` as "unknown, try the URL" would write a consent page as
 * `Episode 12.mp3`. Callers test it before the map, and refuse outright on the text case.
 */
export function isGenericContentType(contentType: string | undefined): boolean {
	const type = mimeOf(contentType);
	return type === undefined || type === 'application/octet-stream' || type === 'binary/octet-stream' || type.startsWith('text/');
}

/** Whether the answer is a page rather than a file — the one `Content-Type` that refuses rather than falls through. */
export function isTextContentType(contentType: string | undefined): boolean {
	return mimeOf(contentType)?.startsWith('text/') === true;
}

/** `audio/mpeg; charset=…` → `audio/mpeg`, lower-cased; undefined for an empty header. */
export function mimeOf(contentType: string | undefined): string | undefined {
	const type = contentType?.split(';')[0]?.trim().toLowerCase();
	return type ? type : undefined;
}

/** The extension a mime type maps to, or undefined for one Downlink doesn't write. */
export function extensionForMime(contentType: string | undefined): string | undefined {
	const type = mimeOf(contentType);
	return type ? EXTENSION_BY_MIME[type] : undefined;
}

/** The known extension on a URL's path, ignoring the query — `…/ep.mp3?token=x` → `mp3`. */
export function extensionFromUrl(url: string | undefined): string | undefined {
	if (!url) return undefined;
	let path: string;
	try {
		path = new URL(url).pathname;
	} catch {
		path = url.split(/[?#]/)[0] ?? '';
	}
	const match = /\.([A-Za-z0-9]{2,5})$/.exec(path);
	const extension = match?.[1]?.toLowerCase();
	return extension && KNOWN_EXTENSIONS.has(extension) ? extension : undefined;
}

export interface ExtensionEvidence {
	/** The response's `Content-Type`, when it sent one. */
	contentType?: string;
	/** The URL the bytes actually came from, after every redirect. */
	finalUrl?: string;
	/** What the feed declared — `<enclosure type>` for an episode. Images declare nothing. */
	declaredType?: string;
}

/**
 * The extension to write, from the three sources in order, or undefined when none of them answers
 * — in which case the download is refused, never written suffix-less. A `text/*` answer short-circuits
 * to undefined whatever the URL or the feed says: that is a page, and the bytes are not the file.
 */
export function extensionFor(evidence: ExtensionEvidence): string | undefined {
	if (isTextContentType(evidence.contentType)) return undefined;
	if (!isGenericContentType(evidence.contentType)) {
		const fromHeader = extensionForMime(evidence.contentType);
		if (fromHeader) return fromHeader;
	}
	return extensionFromUrl(evidence.finalUrl) ?? extensionForMime(evidence.declaredType);
}
