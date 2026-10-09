// Streams one URL to one file on disk. The engine behind local downloads — see
// src/feeds/media-downloads.ts for the policy around it and .claude/rules/media-downloads.md for why
// it is shaped this way.
//
// Node's `http`/`https` rather than Obsidian's `requestUrl`, for one reason: `requestUrl` hands back
// the whole body as one buffer, and a video podcast's episode is routinely a gigabyte or two. That
// has to go to disk as it arrives. The plugin is desktop-only (manifest.json), under which Node's
// built-ins are available and esbuild externalizes them — the arrangement youtube-oauth-loopback.ts
// already relies on for `http`.
//
// Redirects are followed here, by hand, which buys two things `requestUrl` can't give: the **final**
// URL, whose path is often the only honest word on what the file is once an analytics prefix has
// answered `application/octet-stream`; and a cap, so a prefix looping on itself fails in ten hops
// rather than never. The hop count also tells the hosting-provider rule what the real host was.
//
// The User-Agent is the caller's. Downlink's own string goes on every request it makes itself, and
// these are the requests it makes to a media host — the episode file, and `fetchText`'s HLS
// playlists — where a play goes through Chromium's loader, which exposes no header hook (see
// ROADMAP.md, "Identify Downlink in podcast analytics").
//
// Pure Node: no `obsidian` import, nothing about feeds or notes. Everything here reports what
// happened as a typed error, the FeedFetchError mould, so the caller can say *why* in one word.

import { request as httpsRequest } from 'https';
import { request as httpRequest } from 'http';
import type { IncomingMessage, ClientRequest } from 'http';
import { createWriteStream, promises as fsp } from 'fs';
import { dirname } from 'path';
import { formatBytes } from '../ui/format';

export type DownloadErrorKind =
	/** The server answered with a status that isn't the file. */
	| 'http'
	/** Nothing answered, or the connection dropped part way. */
	| 'network'
	/** More redirects than the cap allows. */
	| 'redirects'
	/** Fewer bytes arrived than the server said there were. */
	| 'size'
	/** The caller's `rejectType` refused what the server said the bytes were. */
	| 'type'
	/** The caller's signal fired. */
	| 'aborted'
	/** The disk refused: no room, or the file couldn't be written. */
	| 'disk';

export class DownloadError extends Error {
	constructor(
		public readonly kind: DownloadErrorKind,
		message: string,
		public readonly url: string,
		public readonly status?: number,
	) {
		super(message);
		this.name = 'DownloadError';
	}
}

export interface DownloadHead {
	/** The URL the bytes are coming from, after every redirect. */
	finalUrl: string;
	contentType?: string;
	/** From `Content-Length`, when the server sent one. */
	contentLength?: number;
}

export interface DownloadToFileOptions {
	userAgent: string;
	signal?: AbortSignal;
	/** Called as bytes land; `total` is undefined when the server sent no `Content-Length`. */
	onProgress?: (received: number, total: number | undefined) => void;
	/**
	 * Asked once, with the final response's headers, before a byte is written. A string refuses the
	 * download with that reason (`kind: 'type'`); undefined lets it through. This is where a `text/html`
	 * answer to an audio URL is turned away.
	 */
	rejectType?: (head: DownloadHead) => string | undefined;
	/** Hops followed before giving up. Default 10. */
	maxRedirects?: number;
	/** Idle time on the socket before the attempt is abandoned. Default 30 s. */
	timeoutMs?: number;
}

export interface DownloadResult extends DownloadHead {
	/** Bytes written to `destPath`. */
	bytes: number;
}

const DEFAULT_MAX_REDIRECTS = 10;
const DEFAULT_TIMEOUT_MS = 30_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Downloads `url` to `destPath`, creating the parent folder if needed. On any failure the partial
 * file is removed and a DownloadError says what went wrong; on success the file is complete and its
 * length has been checked against `Content-Length` when the server sent one.
 *
 * Never resumes: `destPath` is overwritten. A caller wanting `Range` resume builds it on top.
 */
export async function downloadToFile(
	url: string,
	destPath: string,
	options: DownloadToFileOptions,
): Promise<DownloadResult> {
	const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	if (options.signal?.aborted) throw new DownloadError('aborted', 'Download cancelled.', url);

	const { response, finalUrl } = await openFinalResponse(url, options.userAgent, timeoutMs, maxRedirects, options.signal);
	const head: DownloadHead = {
		finalUrl,
		contentType: response.headers['content-type'],
		contentLength: parseLength(response.headers['content-length']),
	};
	const refusal = options.rejectType?.(head);
	if (refusal !== undefined) {
		response.destroy();
		throw new DownloadError('type', refusal, finalUrl, response.statusCode);
	}

	await assertRoom(destPath, head.contentLength, finalUrl);
	const bytes = await writeBody(response, destPath, head, finalUrl, options);
	return { ...head, bytes };
}

export interface FetchTextOptions {
	userAgent: string;
	signal?: AbortSignal;
	/** Hops followed before giving up. Default 10. */
	maxRedirects?: number;
	/** Idle time on the socket before the attempt is abandoned. Default 30 s. */
	timeoutMs?: number;
	/** The most the body may hold before it is refused (`kind: 'size'`). Default 2 MB. */
	maxBytes?: number;
}

export interface FetchTextResult {
	/** The URL the text came from, after every redirect — what a relative path inside it resolves against. */
	finalUrl: string;
	text: string;
}

const DEFAULT_MAX_TEXT_BYTES = 2 * 1024 * 1024;

/**
 * Fetches a small text file into memory, following redirects by hand the way `downloadToFile` does.
 * For a file whose contents name other files by relative path — an HLS playlist (see
 * src/feeds/hls-duration.ts) — the final URL is the only thing those paths resolve against, and
 * `requestUrl` doesn't report it. The body is capped, so a URL that turns out to be a video file is
 * refused a few megabytes in rather than buffered whole.
 */
export async function fetchText(url: string, options: FetchTextOptions): Promise<FetchTextResult> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_TEXT_BYTES;
	if (options.signal?.aborted) throw new DownloadError('aborted', 'Request cancelled.', url);

	const { response, finalUrl } = await openFinalResponse(
		url,
		options.userAgent,
		timeoutMs,
		options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
		options.signal,
	);
	const declared = parseLength(response.headers['content-length']);
	if (declared !== undefined && declared > maxBytes) {
		response.destroy();
		throw new DownloadError('size', `${hostOf(finalUrl)} sent ${formatBytes(declared)}, more than a text file.`, finalUrl);
	}

	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let received = 0;
		let settled = false;
		const fail = (error: DownloadError): void => {
			if (settled) return;
			settled = true;
			response.destroy();
			reject(error);
		};
		response.socket?.setTimeout(timeoutMs, () => {
			fail(new DownloadError('network', `${hostOf(finalUrl)} stopped sending.`, finalUrl));
		});
		response.on('data', (chunk: Buffer) => {
			received += chunk.length;
			if (received > maxBytes) {
				fail(new DownloadError('size', `${hostOf(finalUrl)} sent more than a text file.`, finalUrl));
				return;
			}
			chunks.push(chunk);
		});
		response.on('error', (error: unknown) => {
			fail(asDownloadError(error, 'network', `Connection to ${hostOf(finalUrl)} dropped`, finalUrl));
		});
		response.on('close', () => {
			if (!response.complete) fail(new DownloadError('network', `Connection to ${hostOf(finalUrl)} dropped.`, finalUrl));
		});
		response.on('end', () => {
			if (settled) return;
			settled = true;
			resolve({ finalUrl, text: Buffer.concat(chunks).toString('utf8') });
		});
	});
}

/**
 * Follows redirects by hand to a 2xx answer, resolved on its headers with the body unread. Anything
 * else — a non-2xx, a redirect with nowhere to go, too many hops — is a DownloadError.
 */
async function openFinalResponse(
	url: string,
	userAgent: string,
	timeoutMs: number,
	maxRedirects: number,
	signal: AbortSignal | undefined,
): Promise<{ response: IncomingMessage; finalUrl: string }> {
	let current = url;
	for (let hop = 0; ; hop++) {
		const response = await openResponse(current, url, userAgent, timeoutMs, signal);

		const status = response.statusCode ?? 0;
		if (REDIRECT_STATUSES.has(status)) {
			const location = response.headers.location;
			response.resume();
			if (!location) {
				throw new DownloadError('http', `${hostOf(current)} answered HTTP ${status} with nowhere to go.`, current, status);
			}
			if (hop + 1 > maxRedirects) {
				throw new DownloadError('redirects', `Gave up after ${maxRedirects} redirects from ${hostOf(url)}.`, current, status);
			}
			current = resolveRedirect(location, current, url);
			continue;
		}

		if (status < 200 || status >= 300) {
			response.resume();
			throw new DownloadError('http', `${hostOf(current)} answered HTTP ${status}.`, current, status);
		}
		return { response, finalUrl: current };
	}
}

/** One hop: the request, resolved on headers. The body is the caller's to consume or discard. */
function openResponse(
	url: string,
	originalUrl: string,
	userAgent: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		let target: URL;
		try {
			target = new URL(url);
		} catch {
			reject(new DownloadError('http', `Not a URL: ${url}`, originalUrl));
			return;
		}
		const make = target.protocol === 'https:' ? httpsRequest : target.protocol === 'http:' ? httpRequest : undefined;
		if (!make) {
			reject(new DownloadError('http', `Only http and https can be downloaded, not ${target.protocol}`, originalUrl));
			return;
		}

		const req: ClientRequest = make(
			target,
			{ method: 'GET', headers: { 'User-Agent': userAgent, Accept: '*/*' } },
			(response) => {
				signal?.removeEventListener('abort', onAbort);
				resolve(response);
			},
		);
		const onAbort = (): void => {
			req.destroy(new DownloadError('aborted', 'Download cancelled.', originalUrl));
		};
		req.setTimeout(timeoutMs, () => {
			req.destroy(new DownloadError('network', `${hostOf(url)} stopped answering.`, originalUrl));
		});
		req.on('error', (error: unknown) => {
			signal?.removeEventListener('abort', onAbort);
			reject(asDownloadError(error, 'network', `Couldn't reach ${hostOf(url)}`, originalUrl));
		});
		signal?.addEventListener('abort', onAbort, { once: true });
		req.end();
	});
}

/** Streams the body to disk, verifying the length. Removes the partial on every failure. */
function writeBody(
	response: IncomingMessage,
	destPath: string,
	head: DownloadHead,
	currentUrl: string,
	options: DownloadToFileOptions,
): Promise<number> {
	return new Promise((resolve, reject) => {
		let received = 0;
		let settled = false;
		const { signal, onProgress, timeoutMs } = options;
		const file = createWriteStream(destPath);

		const fail = (error: DownloadError): void => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener('abort', onAbort);
			response.destroy();
			file.destroy();
			void fsp.unlink(destPath).catch(() => undefined).then(() => reject(error));
		};
		const onAbort = (): void => fail(new DownloadError('aborted', 'Download cancelled.', currentUrl));
		signal?.addEventListener('abort', onAbort, { once: true });
		// An abort that landed between the headers arriving and this listener going on — during the
		// free-space check — would otherwise be missed, and the body written in full.
		if (signal?.aborted) {
			onAbort();
			return;
		}

		// The socket's idle timeout, carried into the body: a server that sends headers and then
		// nothing would otherwise hold the queue for good.
		response.socket?.setTimeout(timeoutMs ?? DEFAULT_TIMEOUT_MS, () => {
			fail(new DownloadError('network', `${hostOf(currentUrl)} stopped sending.`, currentUrl));
		});

		response.on('data', (chunk: Buffer) => {
			received += chunk.length;
			onProgress?.(received, head.contentLength);
		});
		response.on('error', (error: unknown) => {
			fail(asDownloadError(error, 'network', `Connection to ${hostOf(currentUrl)} dropped`, currentUrl));
		});
		// A response that ends early — a closed socket, a server that gave up — never fires 'end', so
		// `pipe` never ends the file and 'finish' never comes. `complete` is Node's own word on whether
		// the whole message arrived; a close without it is the connection dropping, whatever the length
		// check would have said.
		response.on('close', () => {
			if (!response.complete) fail(new DownloadError('network', `Connection to ${hostOf(currentUrl)} dropped.`, currentUrl));
		});
		file.on('error', (error: unknown) => {
			fail(asDownloadError(error, 'disk', `Couldn't write the file`, currentUrl));
		});
		file.on('finish', () => {
			if (settled) return;
			if (head.contentLength !== undefined && received !== head.contentLength) {
				fail(
					new DownloadError(
						'size',
						`Only ${received} of ${head.contentLength} bytes arrived from ${hostOf(currentUrl)}.`,
						currentUrl,
					),
				);
				return;
			}
			settled = true;
			signal?.removeEventListener('abort', onAbort);
			resolve(received);
		});

		response.pipe(file);
	});
}

/**
 * Refuses up front when the disk can't hold a file of the stated size — plus a margin, because a
 * disk written to its last byte is a worse state than a download that didn't happen. Only when the
 * server said how big the file is; `statfs` is Node 18.15+, which every Obsidian this plugin runs on
 * ships, but it is guarded anyway so an older Electron degrades to the write failing later.
 */
async function assertRoom(destPath: string, contentLength: number | undefined, url: string): Promise<void> {
	await fsp.mkdir(dirname(destPath), { recursive: true });
	if (contentLength === undefined) return;
	const statfs = (fsp as { statfs?: (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }> }).statfs;
	if (!statfs) return;
	try {
		const stats = await statfs(dirname(destPath));
		const free = Number(stats.bavail) * Number(stats.bsize);
		const margin = 256 * 1024 * 1024;
		if (free < contentLength + margin) {
			throw new DownloadError('disk', `Not enough free disk space for a ${formatBytes(contentLength)} file.`, url);
		}
	} catch (error) {
		if (error instanceof DownloadError) throw error;
		// A filesystem statfs can't read (a network share, a sandbox) is not a reason to refuse.
	}
}

function resolveRedirect(location: string, from: string, originalUrl: string): string {
	try {
		return new URL(location, from).toString();
	} catch {
		throw new DownloadError('http', `${hostOf(from)} redirected somewhere unreadable.`, originalUrl);
	}
}

function parseLength(header: string | undefined): number | undefined {
	if (!header) return undefined;
	const value = Number.parseInt(header, 10);
	return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asDownloadError(error: unknown, kind: DownloadErrorKind, prefix: string, url: string): DownloadError {
	if (error instanceof DownloadError) return error;
	const code = (error as { code?: string } | undefined)?.code;
	if (code === 'ENOSPC') return new DownloadError('disk', 'The disk is full.', url);
	const reason = error instanceof Error ? error.message : String(error);
	return new DownloadError(kind, `${prefix}: ${reason}`, url);
}

/** The host a message can name — never the whole URL, which may carry a signed token. */
export function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return 'the server';
	}
}
