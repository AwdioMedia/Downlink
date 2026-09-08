// What Downlink calls itself on the requests it makes.
//
// Every `requestUrl` call carries this: the feed poll, the chapters poll, the Apple and Podcast
// Index searches, and the YouTube Data API. Before it they all arrived as Obsidian's default
// Electron string, so a publisher reading their own logs saw generic Chrome traffic with nothing in
// it saying what had been polling them every fifteen minutes. Feed hosts routinely break their
// traffic down by sniffing this header, and that breakdown is the one place a show's own producer
// would ever see Downlink named.
//
// It is identification, not telemetry: nothing is collected and nothing is reported back here. It's
// the courtesy every podcast app already extends to the servers it polls.
//
// The string replaces the Electron UA rather than bolting a token onto it, which is this
// ecosystem's convention — a feed host parses `Name/version (+url)`, where a half-browser
// half-client string reads as neither.
//
// Verified against obsidian-1.13.7.asar: `requestUrl` ships the whole param object to the main
// process over the `request-url` IPC channel, and the handler there applies every header verbatim
// through `net.request().setHeader()`. `User-Agent` is a forbidden header for a renderer's
// fetch/XHR and is not one here, because the request isn't made in the renderer. The only UA
// rewriting Obsidian does at all is for `https://accounts.google.com/`, which Downlink never asks
// for — googleapis.com is a different host.
//
// The YouTube channel-page scrape in `resolve-youtube-feed-url.ts` deliberately does not use this.
// That path is the last-resort fallback for legacy `/c/` vanity URLs, it is already fragile, and
// what YouTube serves depends on the UA asking — consent interstitials and cut-down bot templates
// included. There is no publisher on the other end to identify to, so the only thing a custom UA
// could do there is break it.
//
// See ROADMAP.md → "Identify Downlink in podcast analytics" for the separate question this doesn't
// answer: a play is counted from Chromium's own media loader, which exposes no header hook at all.

/** Set once from `onload`, where the plugin's manifest is the only thing that knows the version. */
let version: string | undefined;

export function setDownlinkVersion(next: string): void {
	version = next;
}

export function downlinkUserAgent(): string {
	return `Downlink/${version ?? '0.0.0'} (Obsidian plugin; +https://downlink.io)`;
}
