// The one place Downlink listens on the network: a loopback HTTP listener that catches the browser
// being sent back from Google's consent screen with an authorization code.
//
// It exists because it is the only way back. Google's device flow — a code the user types at
// google.com/device, which would need no listener at all — does not permit the youtube.force-ssl scope
// that captions need, and custom URI schemes (an obsidian:// redirect) are no longer supported for
// desktop OAuth clients. What Google recommends for a desktop app is exactly this: a listener on a
// random loopback port, registered with no one, because a Desktop-app client accepts any port on
// 127.0.0.1. The port is dynamic, so the redirect URI is built here and handed back for the
// authorization URL and the token exchange both, which Google requires to match byte for byte.
//
// Node's `http`, imported statically. The plugin is desktop-only (manifest.json), under which the
// obsidianmd lint rule against Node imports is switched off and Node's globals are on, while a bare
// `require()` is an error under the type-checked config — and esbuild externalizes Node built-ins, so
// the bundle emits `require("http")` at runtime, which is what works in Obsidian's renderer. The
// Platform guard is documentation of the same fact rather than a reachable branch.
//
// The listener reports what happened as data rather than throwing, and knows nothing about Downlink's
// OAuth vocabulary: youtube-oauth.ts turns an outcome into the error it means. That keeps this module
// free of an import back into the one that imports it.

import { Platform } from 'obsidian';
import { createServer, type ServerResponse } from 'http';

/** How long the browser has to come back before the connection attempt is given up. */
export const LOOPBACK_TIMEOUT_MS = 5 * 60 * 1000;

export type LoopbackOutcome =
	/** Google sent the browser back with an authorization code. */
	| { status: 'code'; code: string }
	/** The user declined on Google's screen, or Google reported some other error instead of a code. */
	| { status: 'denied' }
	/** The redirect carried a `state` other than the one this attempt sent — not this sign-in. */
	| { status: 'state' }
	| { status: 'timeout' }
	/** The caller's signal aborted — the user pressed Cancel. */
	| { status: 'cancelled' };

export interface LoopbackListener {
	/** `http://127.0.0.1:<port>` — the redirect URI the authorization URL and the exchange both use. */
	redirectUri: string;
	/** Settles exactly once, with what the browser (or the clock, or the user) did. */
	result: Promise<LoopbackOutcome>;
	/** Stops listening and drops any connection still open. Safe to call more than once. */
	close(): void;
}

/**
 * Starts listening for Google's redirect and resolves once the port is known.
 *
 * Only a request carrying `code` or `error` is treated as the redirect. Chrome asks a fresh origin for
 * `/favicon.ico` before anything else, and answering that with the outcome would end the attempt on a
 * request Google never made. The `state` check comes before anything is read off the request: a
 * redirect that doesn't carry this attempt's state is somebody else's, or a replay, and the code in it
 * is not accepted.
 *
 * Every response says `Connection: close` and the listener's `close()` also drops any socket still
 * open, so a browser holding a keep-alive connection can't keep the port bound after the attempt.
 */
export function listenForAuthorizationCode(options: {
	expectedState: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<LoopbackListener> {
	if (!Platform.isDesktopApp) {
		return Promise.reject(new Error('Connecting a YouTube account needs the Obsidian desktop app.'));
	}

	return new Promise<LoopbackListener>((resolveListener, rejectListener) => {
		let settle: (outcome: LoopbackOutcome) => void = () => undefined;
		const result = new Promise<LoopbackOutcome>((resolve) => {
			settle = resolve;
		});
		let settled = false;
		const finish = (outcome: LoopbackOutcome): void => {
			if (settled) return;
			settled = true;
			settle(outcome);
		};

		const server = createServer((request, response) => {
			const url = new URL(request.url ?? '/', 'http://127.0.0.1');
			const code = url.searchParams.get('code');
			const error = url.searchParams.get('error');

			if (code === null && error === null) {
				respond(response, 404, page('Nothing to see here.'));
				return;
			}
			if (url.searchParams.get('state') !== options.expectedState) {
				respond(response, 400, page('This sign-in did not come from Downlink, so it was ignored.'));
				finish({ status: 'state' });
				return;
			}
			if (error !== null || code === null || code === '') {
				respond(response, 200, page('Downlink was not connected to YouTube. You can close this tab.'));
				finish({ status: 'denied' });
				return;
			}
			respond(response, 200, page('Downlink is connected to YouTube. You can close this tab.'));
			finish({ status: 'code', code });
		});

		const close = (): void => {
			server.close();
			// Node 18.2+; soft-checked because the type ships with @types/node but the runtime is Electron's.
			(server as { closeAllConnections?: () => void }).closeAllConnections?.();
		};

		server.once('error', (error: Error) => {
			close();
			rejectListener(error);
		});

		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			if (!address || typeof address === 'string') {
				close();
				rejectListener(new Error("Couldn't open a loopback port for Google's redirect."));
				return;
			}

			// Obsidian's lint prefers the window's timers; the plugin never runs where they differ.
			const timer = window.setTimeout(() => finish({ status: 'timeout' }), options.timeoutMs ?? LOOPBACK_TIMEOUT_MS);
			options.signal?.addEventListener('abort', () => finish({ status: 'cancelled' }), { once: true });

			resolveListener({
				redirectUri: `http://127.0.0.1:${address.port}`,
				result,
				close: () => {
					window.clearTimeout(timer);
					close();
				},
			});
		});
	});
}

function respond(response: ServerResponse, status: number, body: string): void {
	response.writeHead(status, {
		'Content-Type': 'text/html; charset=utf-8',
		'Cache-Control': 'no-store',
		Connection: 'close',
	});
	response.end(body);
}

/** A page with nothing in it but the sentence — no script, no stylesheet, nothing fetched from anywhere. */
function page(message: string): string {
	return (
		'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Downlink</title>' +
		'<style>body{font:16px system-ui,sans-serif;margin:4rem auto;max-width:36rem;padding:0 1rem;text-align:center}</style>' +
		`</head><body><p>${message}</p></body></html>`
	);
}
