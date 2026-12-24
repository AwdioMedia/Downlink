'use strict';
// Runs one scenario, in a process of its own so that nothing carries over from another. Started by run.mjs.

const { JSDOM } = require('jsdom');
const { expect, serveFeeds } = require('./harness.cjs');
const { refused } = require('./obsidian.cjs');

// Downlink parses feeds with the browser's own DOMParser and XPath. In jsdom that takes version 31: the ones
// before it find nothing by XPath in a feed with a default namespace, which YouTube's has.
const { window } = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
for (const name of Object.getOwnPropertyNames(window)) {
	if (/^[A-Z]/.test(name) && !(name in globalThis)) globalThis[name] = window[name];
}
const { document } = window;
Object.assign(globalThis, { window, document, activeWindow: window, activeDocument: document });
// The five-minute timer: a scenario refreshes when it says so.
window.setInterval = () => 0;

if (!process.env.VERBOSE) console.debug = console.warn = () => {};

const [group, name] = process.argv.slice(2);
(async () => {
	await serveFeeds();
	await require(`./scenarios/${group}.cjs`)[name]();
	if (refused.length > 0) expect(false, 'nothing is asked of a real server', refused);
	process.exit();
})().catch((error) => {
	console.log('  NOT OK: the scenario stopped early');
	console.log(error);
	process.exit(1);
});
