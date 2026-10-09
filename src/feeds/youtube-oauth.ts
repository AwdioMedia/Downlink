// The YouTube account behind caption ingestion: how Downlink connects to it, keeps the connection
// alive, and lets it go. See CLAUDE.md, "YouTube captions, and the account behind them".
//
// **The OAuth client is the user's own, in the same Google Cloud project as their API key.** Three
// facts settled that, each checked against Google's own documentation: its OAuth policy forbids
// committing client credentials to a public repository, so a Downlink-owned client's secret could not
// ship in a GPL bundle; YouTube charges quota to the project that owns the OAuth client, so one shared
// client would put every user's 250-units-per-video caption spend on a single 10,000-unit pool; and a
// user-owned client needs no app verification and no compliance audit. The price is a few steps in
// the console the user already opened for their key, documented at docs.downlink.io.
//
// **The token exchange sits behind a broker** (YouTubeTokenBroker), and a Downlink-hosted client behind
// a Cloudflare Worker was the second implementation it was shaped for. That was examined and **refused**;
// don't rebuild the case for it without new facts. Quota follows the OAuth client's project and nothing
// redirects it — a user's API key cannot be combined with someone else's client to move the charge, since
// on an OAuth-authorized request the key is neither needed nor used — so one hosted client would put every
// user's caption spend on one 10,000-unit pool: 40 videos a day across everyone, where CAPTIONS_PER_REFRESH
// alone is half that in a single refresh. Raising it means a compliance audit against Developer Policy
// III.E.4's 30-day cap on stored API data, which is a formal Google opinion on Downlink's permanent archive
// that a user-owned client is never asked for. And the saving was small: users create a Cloud project and
// an API key regardless, since everything except captions runs on the key. The broker interface stays
// because it names the three token operations in one place and lets googleTokenBroker be checked without a
// plugin. See ROADMAP.md.
//
// **Loopback redirect with PKCE is the only flow open to a desktop plugin** — see
// youtube-oauth-loopback.ts for why. Google still requires the client secret at the token endpoint for
// a Desktop-app client even with PKCE, which is the only reason the secret is stored at all: in the
// keychain, linked the way the API key is, and read at the moment of use.
//
// **No token or secret ever appears in a URL, a Notice, a console line or an error message.** The
// refresh token is written to the keychain — the one entry Downlink writes there, and only on a click —
// the access token lives in memory for its hour, and every message below is built from Google's error
// *code*, never from its response. Same rule youtube-api.ts applies to the key.

import { App, Notice, requestUrl } from 'obsidian';
import DownlinkPlugin from '../main';
import { DownlinkYouTubeAccount } from '../types';
import { downlinkUserAgent } from './user-agent';
import { YouTubeApiError, fetchMyYouTubeChannel } from './youtube-api';
import { LoopbackOutcome, listenForAuthorizationCode } from './youtube-oauth-loopback';

/** The one scope captions.list and captions.download accept besides the partner one. Sensitive, so
 *  Google's consent screen spells out "see, edit, and permanently delete" — Downlink only ever reads. */
export const YOUTUBE_OAUTH_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

/** Treat an access token as expired this long before Google says it is, so a call never starts on a
 *  token that dies mid-flight. */
const EXPIRY_MARGIN_MS = 60_000;

/** What Google answers the token endpoint with, in Downlink's spelling. */
export interface TokenGrant {
	accessToken: string;
	/** Issued on the first grant (`prompt=consent` with `access_type=offline`); a refresh may omit it. */
	refreshToken?: string;
	expiresInSeconds: number;
	/** Space-separated — what was actually granted, which the user can narrow on the consent screen. */
	scope: string;
}

/**
 * Where the secret lives. Today that is the user's own client secret, sent to Google's token endpoint
 * from here; a Downlink-hosted client would implement the same three calls against a Worker that holds
 * the secret instead, and nothing that calls a broker would know the difference.
 */
export interface YouTubeTokenBroker {
	exchange(input: { code: string; codeVerifier: string; redirectUri: string }): Promise<TokenGrant>;
	refresh(refreshToken: string): Promise<TokenGrant>;
	/** Best effort: a revoke that fails is logged and swallowed by the broker. */
	revoke(token: string): Promise<void>;
}

export type YouTubeOAuthErrorCode =
	/** Google no longer honours the grant: revoked, expired, or (on exchange) a code that didn't hold. */
	| 'invalid_grant'
	/** The client id or secret is wrong or missing — a settings problem, never a reconnect. */
	| 'invalid_client'
	/** The user declined on Google's screen. */
	| 'access_denied'
	/** Signed in, but with the YouTube permission unticked. */
	| 'scope'
	/** The Google account signed in with manages no channel. */
	| 'no-channel'
	/** No account is connected in settings. */
	| 'not-connected'
	| 'cancelled'
	| 'timeout'
	/** The redirect carried another attempt's state. */
	| 'state'
	| 'network'
	| 'unknown';

export class YouTubeOAuthError extends Error {
	constructor(
		message: string,
		readonly code: YouTubeOAuthErrorCode,
	) {
		super(message);
	}
}

// ---------------------------------------------------------------------------------------------------
// Pure helpers — RFC 7636 and the authorization URL, exported so they can be checked without Obsidian.

/** Base64url without padding, the encoding PKCE and every token here use. */
export function base64url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 32 random bytes as base64url — 43 characters, which is inside PKCE's 43–128 for a verifier. */
export function randomToken(byteLength = 32): string {
	const bytes = new Uint8Array(byteLength);
	crypto.getRandomValues(bytes);
	return base64url(bytes);
}

/** The S256 challenge for a verifier: base64url(SHA-256(verifier)). */
export async function pkceChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
	return base64url(new Uint8Array(digest));
}

/**
 * The URL the browser is sent to. `access_type=offline` with `prompt=consent` is what guarantees a
 * refresh token comes back — without the prompt Google re-issues one only on a first consent, and a
 * user reconnecting after a disconnect would get an hour-long access token and nothing behind it.
 */
export function authorizationUrl(input: {
	clientId: string;
	redirectUri: string;
	state: string;
	codeChallenge: string;
}): string {
	const params = new URLSearchParams({
		client_id: input.clientId,
		redirect_uri: input.redirectUri,
		response_type: 'code',
		scope: YOUTUBE_OAUTH_SCOPE,
		access_type: 'offline',
		prompt: 'consent',
		state: input.state,
		code_challenge: input.codeChallenge,
		code_challenge_method: 'S256',
	});
	return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

/** The scopes a grant actually carries — Google lets a user untick any of them on the consent screen. */
export function grantedScopes(scope: string): string[] {
	return scope.split(/\s+/).filter((entry) => entry.length > 0);
}

/**
 * The keychain id a channel's refresh token is stored under. `setSecret` accepts lowercase letters,
 * digits and dashes, and a channel id carries uppercase and underscores, so it is slugged — and the
 * result is **stored** on the account record rather than re-derived, so a change here can never lose
 * an entry a vault already holds.
 */
export function secretIdForChannel(channelId: string): string {
	const slug = channelId
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
	return `downlink-youtube-${slug || 'account'}`;
}

// ---------------------------------------------------------------------------------------------------
// The broker over Google's own token endpoint, with the user's client secret.

export function googleTokenBroker(clientId: string, clientSecret: string): YouTubeTokenBroker {
	const grant = async (form: Record<string, string>): Promise<TokenGrant> => {
		const { status, body } = await postForm(GOOGLE_TOKEN_URL, {
			...form,
			client_id: clientId,
			client_secret: clientSecret,
		});
		return readGrant(status, body);
	};

	return {
		exchange: ({ code, codeVerifier, redirectUri }) =>
			grant({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri }),
		refresh: (refreshToken) => grant({ grant_type: 'refresh_token', refresh_token: refreshToken }),
		revoke: async (token) => {
			try {
				await postForm(GOOGLE_REVOKE_URL, { token });
			} catch (error) {
				// A revoke that didn't get through leaves a grant the user can still remove at
				// myaccount.google.com/permissions; the disconnect on this side proceeds regardless.
				console.warn('[Downlink] Could not revoke the YouTube connection:', error);
			}
		},
	};
}

async function postForm(
	url: string,
	form: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> | undefined }> {
	let response;
	try {
		response = await requestUrl({
			url,
			method: 'POST',
			contentType: 'application/x-www-form-urlencoded',
			body: new URLSearchParams(form).toString(),
			throw: false,
			headers: { 'User-Agent': downlinkUserAgent() },
		});
	} catch {
		// The cause can carry the request, and the request carries the secret. Report the failure and
		// nothing about it.
		throw new YouTubeOAuthError("Couldn't reach Google's sign-in service. Check your connection and try again.", 'network');
	}
	return { status: response.status, body: parseJson(response.text) };
}

function readGrant(status: number, body: Record<string, unknown> | undefined): TokenGrant {
	if (status >= 200 && status < 300 && typeof body?.access_token === 'string') {
		return {
			accessToken: body.access_token,
			refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
			expiresInSeconds: typeof body.expires_in === 'number' ? body.expires_in : 3600,
			scope: typeof body.scope === 'string' ? body.scope : '',
		};
	}

	// Google's error *code* — one of a documented handful — and never its description, which can quote
	// the request.
	const code = typeof body?.error === 'string' ? body.error : undefined;
	switch (code) {
		case 'invalid_grant':
			return raise(
				"Google didn't accept the sign-in: the connection was revoked, has expired, or the sign-in didn't " +
					'complete in time.',
				'invalid_grant',
			);
		case 'invalid_client':
		case 'unauthorized_client':
			return raise('Google rejected the OAuth client ID or secret. Check both in Settings → Downlink → YouTube.', 'invalid_client');
		default:
			return raise(`Google's sign-in service answered ${code ?? `HTTP ${status}`}.`, 'unknown');
	}
}

function raise(message: string, code: YouTubeOAuthErrorCode): never {
	throw new YouTubeOAuthError(message, code);
}

function parseJson(text: string): Record<string, unknown> | undefined {
	try {
		return JSON.parse(text) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------------------------------
// Which client, and which account.

/** The client Downlink signs in with: today, always the user's own, read from settings and the keychain
 *  at the moment of use. Undefined until both halves are in place. */
export function resolveYouTubeOAuthClient(plugin: DownlinkPlugin): { clientId: string; broker: YouTubeTokenBroker } | undefined {
	const clientId = plugin.settings.youtubeOAuthClientId.trim();
	const secretId = plugin.settings.youtubeOAuthClientSecretId;
	if (!clientId || !secretId) return undefined;

	const clientSecret = plugin.app.secretStorage?.getSecret(secretId)?.trim();
	if (!clientSecret) return undefined;

	return { clientId, broker: googleTokenBroker(clientId, clientSecret) };
}

/** Whether both halves of the client are configured, judged without reading the secret — `listSecrets`
 *  says whether the linked entry still exists, which is all a settings tab or a gate needs to know. */
export function hasYouTubeOAuthClient(plugin: DownlinkPlugin): boolean {
	const secretId = plugin.settings.youtubeOAuthClientSecretId;
	return (
		plugin.settings.youtubeOAuthClientId.trim() !== '' &&
		secretId !== '' &&
		(plugin.app.secretStorage?.listSecrets() ?? []).includes(secretId)
	);
}

export type YouTubeAccountState =
	/**
	 * No client to connect with — or, with `account` set, to refresh the connection with: the record
	 * synced in, and this device has no client ID or no secret for it, so a Reconnect would fail with
	 * `invalid_client` before the keychain was even asked. The first thing to do is the client rows.
	 */
	| { state: 'client-missing'; account?: DownlinkYouTubeAccount }
	| { state: 'none' }
	| { state: 'connected'; account: DownlinkYouTubeAccount }
	/** The last refresh was refused: revoked, or expired under a consent screen still in Testing. */
	| { state: 'expired'; account: DownlinkYouTubeAccount }
	/** The record synced in from another device; this device's keychain holds no token for it. */
	| { state: 'secret-missing'; account: DownlinkYouTubeAccount };

/**
 * The connection as the settings tab, the dashboard tile and the caption gate should describe it.
 *
 * Read off `listSecrets()` and settings only — the token is never read to draw a state. The account
 * record syncs with the vault and the token does not, which is what makes `secret-missing` a state of
 * its own rather than a corrupted one.
 */
export function youtubeAccountState(plugin: DownlinkPlugin): YouTubeAccountState {
	const account = plugin.settings.youtubeAccount;
	// The client first, account or not: a token is only ever refreshed through it, so without one the
	// keychain's answer about the token is beside the point and "connected" would be a state that
	// fails on its first use.
	if (!hasYouTubeOAuthClient(plugin)) return account ? { state: 'client-missing', account } : { state: 'client-missing' };
	if (!account) return { state: 'none' };

	const secrets = plugin.app.secretStorage?.listSecrets() ?? [];
	if (!secrets.includes(account.secretId)) return { state: 'secret-missing', account };
	if (account.needsReconnect) return { state: 'expired', account };
	return { state: 'connected', account };
}

/** "@handle", or the channel's title where it has none — how the account is named to the user. */
export function accountLabel(account: DownlinkYouTubeAccount): string {
	return account.handle || account.title;
}

/**
 * How long Google lets a refresh token live while a consent screen is in Testing.
 *
 * Verified against Google's OAuth 2.0 documentation: the seven-day expiry applies to an **external** user
 * type at publishing status **Testing**, and to nothing else. Almost every Downlink user is exactly that,
 * because the alternatives are a Google Workspace organization (Internal) or pressing a "Publish app"
 * button whose own dialog talks about verification. So a connection dying weekly is the normal case here
 * rather than a fault, and it is worth predicting rather than only reporting.
 */
export const TESTING_TOKEN_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** Clock skew allowance before a success is read as proof of a connection that outlives Testing. */
const LONG_LIVED_MARGIN_MS = 60 * 60 * 1000;

function connectionAge(account: DownlinkYouTubeAccount, now: number): number | undefined {
	const connectedAt = Date.parse(account.connectedAt);
	return Number.isFinite(connectedAt) ? now - connectedAt : undefined;
}

/**
 * Whether the connection should be offered for reconnection, on the dashboard and in the settings tab.
 *
 * Two halves. `needsReconnect` is the certain one, set after a refresh Google actually refused. The other
 * is a prediction off `connectedAt`, and it exists to close a real gap: a token that dies at day seven is
 * only discovered when a refresh next runs, which can be a whole refresh interval later, during which
 * nothing on screen says captions have stopped.
 *
 * `longLived` is what keeps the prediction from becoming permanent noise — see the field. An unparseable
 * `connectedAt` predicts nothing rather than nagging forever; unlike captionDue's "when in doubt, ask",
 * the cost of being wrong here is a button that never goes away, and the certain half still catches it.
 */
export function youtubeReconnectDue(account: DownlinkYouTubeAccount, now = Date.now()): boolean {
	if (account.needsReconnect === true) return true;
	if (account.longLived === true) return false;
	const age = connectionAge(account, now);
	return age !== undefined && age >= TESTING_TOKEN_LIFETIME_MS;
}

/**
 * Whether the prediction above is the only thing speaking, and one request could settle it.
 *
 * `needsReconnect` and `longLived` are the two certain answers, so neither leaves anything to ask. What
 * is left is a connection past the Testing window that nothing has exercised — which is the ordinary
 * state of a published consent screen on a quiet channel, because the only caller of `accessToken` is
 * the caption pass and that returns before any request when there is nothing to ingest. Left alone the
 * prediction then stands forever, offering a reconnect about nothing.
 *
 * The **margin** bound rather than the bare window, so a success always lands inside `accessToken`'s own
 * promotion condition and settles this in one go. The hour between the two is a button that is visible
 * while the connection genuinely is unproven, which is the honest reading of it.
 */
export function youtubeLifetimeUnproven(account: DownlinkYouTubeAccount, now = Date.now()): boolean {
	if (account.needsReconnect === true || account.longLived === true) return false;
	const age = connectionAge(account, now);
	return age !== undefined && age > TESTING_TOKEN_LIFETIME_MS + LONG_LIVED_MARGIN_MS;
}

// ---------------------------------------------------------------------------------------------------
// Access tokens: in memory for their hour, refreshed on demand, once more on a 401.

let cached: { secretId: string; accessToken: string; expiresAt: number } | undefined;
/** The reconnect Notice is shown once per session — every captions-enabled feed would otherwise repeat
 *  it on every refresh for as long as the connection stays expired. */
let reconnectNoticeShown = false;

/** Forgets the access token. Called on unload (the cache closes over nothing, but a reload shouldn't
 *  inherit a token), and by every change of account. */
export function clearYouTubeAccessToken(): void {
	cached = undefined;
	reconnectNoticeShown = false;
}

/**
 * Runs `fn` with a valid bearer token for the connected account.
 *
 * A token YouTube rejects (a `YouTubeApiError` of kind `auth`) buys exactly one refresh and one retry:
 * an access token can be revoked and re-granted, or expire a moment before its stated time. A second
 * rejection, or a refresh Google refuses with `invalid_grant`, marks the account as needing
 * reconnection — a flag in settings that the tab and the tile read — says so once, and rethrows.
 *
 * Deliberately not gated on that flag: it syncs with the vault while the token lives on the device, so
 * a second machine whose own token is fine clears it by succeeding here.
 */
export async function withYouTubeBearer<T>(
	plugin: DownlinkPlugin,
	fn: (auth: { bearer: string }) => Promise<T>,
): Promise<T> {
	const account = plugin.settings.youtubeAccount;
	if (!account) {
		throw new YouTubeOAuthError('No YouTube account is connected. Connect one in Settings → Downlink → YouTube.', 'not-connected');
	}

	let bearer = await accessToken(plugin, account);
	try {
		return await fn({ bearer });
	} catch (error) {
		if (!(error instanceof YouTubeApiError) || error.kind !== 'auth') throw error;
		bearer = await accessToken(plugin, account, { force: true });
		try {
			return await fn({ bearer });
		} catch (retryError) {
			if (retryError instanceof YouTubeApiError && retryError.kind === 'auth') await markReconnect(plugin, account);
			throw retryError;
		}
	}
}

async function accessToken(
	plugin: DownlinkPlugin,
	account: DownlinkYouTubeAccount,
	options: { force?: boolean } = {},
): Promise<string> {
	if (!options.force && cached?.secretId === account.secretId && cached.expiresAt > Date.now()) {
		return cached.accessToken;
	}

	const client = resolveYouTubeOAuthClient(plugin);
	if (!client) {
		throw new YouTubeOAuthError(
			'The OAuth client ID or secret is missing, so the YouTube connection can\'t be refreshed. Check both in ' +
				'Settings → Downlink → YouTube.',
			'invalid_client',
		);
	}

	const refreshToken = plugin.app.secretStorage?.getSecret(account.secretId)?.trim();
	if (!refreshToken) {
		throw new YouTubeOAuthError(
			`This device's keychain has no entry named "${account.secretId}" for the connected YouTube account — ` +
				'connections are per device. Reconnect in Settings → Downlink → YouTube.',
			'not-connected',
		);
	}

	let grant: TokenGrant;
	try {
		grant = await client.broker.refresh(refreshToken);
	} catch (error) {
		if (error instanceof YouTubeOAuthError && error.code === 'invalid_grant') await markReconnect(plugin, account);
		throw error;
	}

	// A refresh that worked is the proof the flag was about another device's token, or a stale one. The
	// same success past the Testing window is proof of something else — that this connection isn't subject
	// to it — which is what stops the dashboard predicting a weekly reconnect that never comes.
	const live = plugin.settings.youtubeAccount;
	if (live?.secretId === account.secretId) {
		let changed = false;
		if (live.needsReconnect) {
			delete live.needsReconnect;
			changed = true;
		}
		const age = connectionAge(live, Date.now());
		if (live.longLived !== true && age !== undefined && age > TESTING_TOKEN_LIFETIME_MS + LONG_LIVED_MARGIN_MS) {
			live.longLived = true;
			changed = true;
		}
		if (changed) await plugin.saveSettings();
	}

	remember(account.secretId, grant);
	return grant.accessToken;
}

function remember(secretId: string, grant: TokenGrant): void {
	cached = {
		secretId,
		accessToken: grant.accessToken,
		expiresAt: Date.now() + grant.expiresInSeconds * 1000 - EXPIRY_MARGIN_MS,
	};
}

/**
 * Spends one token refresh to find out whether this connection outlives the Testing window.
 *
 * A refresh-token exchange is a POST to Google's token endpoint rather than to the Data API, so it costs
 * **no YouTube quota at all** — which is what makes it affordable to settle a question the prediction can
 * otherwise only guess at. Both answers are exact and both are recorded by `accessToken` itself: a
 * success past the window promotes `longLived`, and an `invalid_grant` has already gone through
 * `markReconnect` before it rethrows. So this writes nothing of its own; a second writer here would be
 * able to disagree with the one that runs on every other refresh.
 *
 * `force` is required, or an access token still inside its hour short-circuits the network call and the
 * probe proves nothing. Every failure is swallowed: `invalid_grant` is already recorded, and a network
 * failure or a missing client says nothing about the token's lifetime and must not take down the caption
 * pass that follows. Once either flag is set `youtubeLifetimeUnproven` is false and this never runs again.
 */
export async function verifyYouTubeConnectionLifetime(
	plugin: DownlinkPlugin,
	account: DownlinkYouTubeAccount,
): Promise<void> {
	if (!youtubeLifetimeUnproven(account)) return;
	try {
		await accessToken(plugin, account, { force: true });
	} catch {
		// Recorded where it matters, or irrelevant to the lifetime. Either way, not this pass's business.
	}
}

async function markReconnect(plugin: DownlinkPlugin, account: DownlinkYouTubeAccount): Promise<void> {
	cached = undefined;
	if (plugin.settings.youtubeAccount?.secretId === account.secretId) {
		plugin.settings.youtubeAccount.needsReconnect = true;
		await plugin.saveSettings();
	}
	if (!reconnectNoticeShown) {
		reconnectNoticeShown = true;
		new Notice(
			`Downlink: YouTube no longer accepts the connection to ${accountLabel(account)}. Reconnect it in ` +
				'Settings → Downlink → YouTube.',
			10000,
		);
	}
}

// ---------------------------------------------------------------------------------------------------
// Connecting and disconnecting.

/**
 * The whole connection sequence, dialog-free: PKCE, the loopback listener, the browser, the code, the
 * exchange, the scope check, the channel lookup, the keychain and settings. The UI around it
 * (src/ui/youtube-connect-modal.ts) supplies the signal and gets the sign-in URL back for a copy button.
 *
 * Nothing is recorded until everything has succeeded, and every early exit revokes the grant it got: a
 * half-made connection would be a token Google honours that nothing in Downlink knows about.
 */
export async function startYouTubeConnection(
	plugin: DownlinkPlugin,
	options: { signal: AbortSignal; onBrowserOpened?: (url: string) => void },
): Promise<DownlinkYouTubeAccount> {
	const client = resolveYouTubeOAuthClient(plugin);
	if (!client) {
		throw new YouTubeOAuthError(
			'Enter an OAuth client ID and link its secret in Settings → Downlink → YouTube before connecting.',
			'invalid_client',
		);
	}
	if (!plugin.app.secretStorage) {
		throw new YouTubeOAuthError("This version of Obsidian has no keychain, so the connection can't be stored.", 'unknown');
	}

	const state = randomToken();
	const codeVerifier = randomToken();
	const codeChallenge = await pkceChallenge(codeVerifier);

	const listener = await listenForAuthorizationCode({ expectedState: state, signal: options.signal });
	let grant: TokenGrant;
	try {
		const url = authorizationUrl({ clientId: client.clientId, redirectUri: listener.redirectUri, state, codeChallenge });
		// The system browser, as every external link Downlink opens: the consent screen must be Google's
		// own page in the user's own browser, where they're already signed in.
		window.open(url, '_blank');
		options.onBrowserOpened?.(url);

		const code = codeFrom(await listener.result);
		grant = await client.broker.exchange({ code, codeVerifier, redirectUri: listener.redirectUri });
	} finally {
		listener.close();
	}

	if (!grantedScopes(grant.scope).includes(YOUTUBE_OAUTH_SCOPE)) {
		await client.broker.revoke(grant.refreshToken ?? grant.accessToken);
		throw new YouTubeOAuthError(
			"The YouTube permission wasn't granted — it has to stay ticked on Google's consent screen for captions to " +
				'be readable. Try connecting again.',
			'scope',
		);
	}
	if (!grant.refreshToken) {
		await client.broker.revoke(grant.accessToken);
		throw new YouTubeOAuthError(
			"Google didn't issue a lasting connection. Try again; if it keeps happening, remove Downlink under your Google " +
				"account's third-party access and reconnect.",
			'unknown',
		);
	}

	const channel = await fetchMyYouTubeChannel({ bearer: grant.accessToken });
	if (!channel) {
		await client.broker.revoke(grant.refreshToken);
		throw new YouTubeOAuthError(
			"The Google account you signed in with doesn't manage a YouTube channel. Sign in with the account — or brand " +
				'account — that owns the channel.',
			'no-channel',
		);
	}

	const secretId = secretIdForChannel(channel.channelId);
	try {
		plugin.app.secretStorage.setSecret(secretId, grant.refreshToken);
	} catch {
		await client.broker.revoke(grant.refreshToken);
		throw new YouTubeOAuthError(`Obsidian's keychain refused to store the connection under "${secretId}".`, 'unknown');
	}

	// A different channel than last time leaves the old token behind in the keychain otherwise — still
	// valid, and known to nothing. Same channel, same id: the entry was just overwritten.
	const previous = plugin.settings.youtubeAccount;
	if (previous && previous.secretId !== secretId) await forgetAccount(plugin, previous);

	const account: DownlinkYouTubeAccount = {
		channelId: channel.channelId,
		title: channel.title,
		handle: channel.handle,
		secretId,
		connectedAt: new Date().toISOString(),
	};
	plugin.settings.youtubeAccount = account;
	await plugin.saveSettings();
	remember(secretId, grant);
	reconnectNoticeShown = false;
	return account;
}

/** Revokes the grant at Google, removes the keychain entry, and forgets the account. */
export async function disconnectYouTubeAccount(plugin: DownlinkPlugin): Promise<void> {
	const account = plugin.settings.youtubeAccount;
	if (!account) return;
	await forgetAccount(plugin, account);
	delete plugin.settings.youtubeAccount;
	await plugin.saveSettings();
}

async function forgetAccount(plugin: DownlinkPlugin, account: DownlinkYouTubeAccount): Promise<void> {
	cached = undefined;
	const client = resolveYouTubeOAuthClient(plugin);
	const refreshToken = plugin.app.secretStorage?.getSecret(account.secretId)?.trim();
	if (client && refreshToken) await client.broker.revoke(refreshToken);
	removeSecret(plugin.app, account.secretId);
}

/**
 * Removes a keychain entry. `deleteSecret` exists at runtime but isn't in obsidian.d.ts, so it's
 * soft-checked; where it's missing the entry is emptied instead and the user told where to remove it.
 */
function removeSecret(app: App, secretId: string): void {
	const storage = app.secretStorage as (App['secretStorage'] & { deleteSecret?: (id: string) => void }) | undefined;
	if (!storage) return;
	try {
		if (typeof storage.deleteSecret === 'function') {
			storage.deleteSecret(secretId);
			return;
		}
		storage.setSecret(secretId, '');
		new Notice(`Downlink: the keychain entry "${secretId}" was emptied. Remove it under Settings → Keychain if you like.`);
	} catch (error) {
		console.warn('[Downlink] Could not remove the keychain entry for the YouTube connection:', error);
	}
}

function codeFrom(outcome: LoopbackOutcome): string {
	switch (outcome.status) {
		case 'code':
			return outcome.code;
		case 'denied':
			return raise('The sign-in was declined, so nothing was connected.', 'access_denied');
		case 'state':
			return raise("The browser came back with a sign-in that wasn't this one, so it was ignored. Try again.", 'state');
		case 'timeout':
			return raise('The sign-in timed out after five minutes. Try again.', 'timeout');
		case 'cancelled':
			return raise('Cancelled.', 'cancelled');
	}
}
