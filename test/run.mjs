// Runs the scenarios in test/scenarios against Downlink's source, with test/obsidian.cjs standing in for Obsidian.
//
//   npm test                        all of them
//   npm test -- reinstalled big   just these, with everything they print
//
// Each gets a process and a folder of its own, and several run at once. The folder is deleted if they all
// pass, and kept if any don't, so the notes they made can be looked at. Nothing here opens a real vault or
// calls a real server. Needs Python 3, for the ones that drive scripts/sync-test.py.

import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const TIMEOUT_MS = 120_000;
const AT_ONCE = Math.max(2, Math.min(8, availableParallelism() - 1));

/** Bundled the way esbuild.config.mjs does it, except that Obsidian and Electron are the stand-ins. */
async function buildPlugin() {
	const standIns = {
		name: 'stand-ins',
		setup({ onResolve }) {
			onResolve({ filter: /^(obsidian|electron)$/ }, ({ path: name }) => ({
				path: path.join(here, `${name}.cjs`),
				external: true,
			}));
		},
	};
	await esbuild.build({
		entryPoints: [path.join(here, 'entry.ts')],
		outfile: path.join(build, 'main.js'),
		bundle: true,
		format: 'cjs',
		target: 'es2021',
		loader: { '.png': 'dataurl' },
		external: ['@codemirror/*', '@lezer/*', ...builtinModules],
		plugins: [standIns],
		logLevel: 'warning',
	});
	for (const name of ['manifest.json', 'styles.css']) copyFileSync(path.join(repo, name), path.join(build, name));
	// Or Node goes by whichever package.json it finds above the temp folder, and may not run this as CommonJS.
	writeFileSync(path.join(build, 'package.json'), '{ "type": "commonjs" }\n');
}

function chooseScenarios(names) {
	const require = createRequire(import.meta.url);
	const all = readdirSync(path.join(here, 'scenarios'))
		.map((file) => path.basename(file, '.cjs'))
		.flatMap((group) => Object.keys(require(`./scenarios/${group}.cjs`)).map((name) => ({ group, name })));
	if (names.length === 0) return all;

	const unknown = names.filter((wanted) => !all.some(({ name }) => name === wanted));
	if (unknown.length > 0) {
		console.error(`No scenario is called ${unknown.join(' or ')}. The ones there are:`);
		for (const { group, name } of all) console.error(`  ${name} (${group})`);
		process.exit(1);
	}
	return all.filter(({ name }) => names.includes(name));
}

function runScenario({ group, name }) {
	const folder = path.join(work, name);
	mkdirSync(folder);
	const child = spawn(process.execPath, [path.join(here, 'scenario.cjs'), group, name], {
		env: { ...process.env, SCENARIO_FOLDER: folder, SCENARIO_BUILD: build },
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let said = '';
	child.stdout.on('data', (chunk) => (said += chunk));
	child.stderr.on('data', (chunk) => (said += chunk));
	const timer = setTimeout(() => {
		said += `  NOT OK: still running after ${TIMEOUT_MS / 1000} s\n`;
		child.kill();
	}, TIMEOUT_MS);
	return new Promise((resolve) => {
		child.on('close', (code) => {
			clearTimeout(timer);
			resolve({ name, said, passed: code === 0 });
		});
	});
}

const started = Date.now();
const names = process.argv.slice(2);
const waiting = chooseScenarios(names);
const work = mkdtempSync(path.join(tmpdir(), 'downlink-test-'));
const build = path.join(work, 'build');
await buildPlugin().catch(() => {
	// esbuild has already said what's wrong.
	rmSync(work, { recursive: true, force: true });
	process.exit(1);
});

const results = [];
const next = async () => {
	for (let scenario; (scenario = waiting.shift()); ) {
		const result = await runScenario(scenario);
		results.push(result);
		if (names.length === 0 && result.passed) continue;
		console.log(`${result.passed ? 'Passed' : 'FAILED'}: ${result.name}\n${result.said}`);
	}
};
await Promise.all(Array.from({ length: AT_ONCE }, next));

const failed = results.filter(({ passed }) => !passed);
const checks = results.reduce((count, { said }) => count + (said.match(/^ {2}ok: /gm) ?? []).length, 0);
const seconds = ((Date.now() - started) / 1000).toFixed(1);
const passed = results.length - failed.length;
console.log(`${passed} of ${results.length} scenarios passed, ${checks} checks, ${seconds} s`);
if (failed.length === 0) {
	rmSync(work, { recursive: true, force: true });
} else {
	console.log(`Failed: ${failed.map(({ name }) => name).join(', ')}. Their vaults are in ${work}`);
	process.exitCode = 1;
}
