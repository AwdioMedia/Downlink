import { DataAdapter, Notice, Plugin } from 'obsidian';
import { moment } from './utils/moment';

/**
 * Reads `data.json` in place of `Plugin.loadData`, keeping a last-good copy beside it, putting that
 * copy back when the file is damaged or missing, and never letting a damaged one be written over.
 *
 * Losing this file costs Downlink every feed it follows, every setting, and the record of every note.
 * The notes can be picked up again (src/feeds/recover-notes.ts), but only once each feed has been added
 * back by hand, and without what the record alone knew: which sections the user had deleted or made
 * their own, and which updates were waiting for review. A crash mid-save, or a sync client
 * delivering a truncated copy, is all it takes, and `loadData` doesn't tell an unreadable file from
 * an absent one — Downlink would start empty and its first save would overwrite the only copy anyone
 * could have repaired by hand.
 *
 * So the copy is taken here, at load, from text that has just parsed — not on unload, which can't
 * await a write and never runs after a crash. There's no setting for it: nobody would choose to
 * leave the record unprotected. Rebuilding the list of feeds from the notes as well, which would cover
 * a lost file from any cause, is on ROADMAP.md.
 *
 * Returns the parsed object, or null for "start empty" — the same contract as `loadData`.
 */
export async function loadDataFile(plugin: Plugin): Promise<unknown> {
	const adapter = plugin.app.vault.adapter;
	const dir = plugin.manifest.dir ?? `${plugin.app.vault.configDir}/plugins/${plugin.manifest.id}`;
	const dataPath = `${dir}/data.json`;
	const backupPath = `${dir}/data.backup.json`;

	// A missing file beside a copy that follows feeds is a loss, not a fresh start. A fresh install has
	// no copy, and resetting Downlink is deleting both (PRIVACY.md says so). But a sync service midway
	// through replacing the file, or iCloud evicting it to save space, also leaves it missing, and
	// starting empty there is worse than on one computer: the first save sends an empty data.json to
	// every other device. A read that *throws* is let through: the plugin then fails to load, which
	// saves nothing, and that beats starting empty over a file we couldn't even look at.
	if (!(await adapter.exists(dataPath))) {
		const backup = await readBackup(adapter, backupPath);
		if (!backup || !followsFeeds(backup.parsed)) return null;
		return restoreFromBackup(
			adapter,
			dataPath,
			backupPath,
			backup,
			'was missing',
			'If you deleted it to reset Downlink, delete data.backup.json beside it too, then reload.',
		);
	}

	const raw = await adapter.read(dataPath);
	const parsed = parseDataFile(raw);
	if (parsed) {
		await keepBackup(adapter, backupPath, raw, parsed);
		return parsed;
	}

	// Moved aside rather than left in place, so the next save can't write over it. Timestamped to the
	// second, so a second damaged load the same day doesn't collide with the first.
	const keptName = `data.damaged-${moment().format('YYYY-MM-DD-HHmmss')}.json`;
	await adapter.rename(dataPath, `${dir}/${keptName}`);
	const kept = `The damaged file is kept in the plugin folder as ${keptName}.`;

	const backup = await readBackup(adapter, backupPath);
	if (!backup) {
		new Notice(
			'Downlink: its data file was damaged and there was no copy to restore, so it is starting empty. Add ' +
				`your feeds again and it will use the notes already in your vault. ${kept}`,
			0,
		);
		return null;
	}
	return restoreFromBackup(adapter, dataPath, backupPath, backup, 'was damaged', kept);
}

/** The last-good copy, if there is one and it parses. */
async function readBackup(
	adapter: DataAdapter,
	backupPath: string,
): Promise<{ raw: string; parsed: Record<string, unknown> } | undefined> {
	if (!(await adapter.exists(backupPath))) return undefined;
	const raw = await adapter.read(backupPath);
	const parsed = parseDataFile(raw);
	return parsed ? { raw, parsed } : undefined;
}

/**
 * Puts the copy back as data.json and says so. Written straight away rather than left to the next
 * save: a quit before anything saves would otherwise leave no data.json at all, which the next load
 * would have to judge all over again.
 */
async function restoreFromBackup(
	adapter: DataAdapter,
	dataPath: string,
	backupPath: string,
	backup: { raw: string; parsed: Record<string, unknown> },
	what: string,
	coda: string,
): Promise<Record<string, unknown>> {
	await adapter.write(dataPath, backup.raw);
	const taken = (await adapter.stat(backupPath))?.mtime;
	// Notes made since the copy are picked up by their feed's next refresh, so what's lost is the user's own
	// doing: a feed added or a setting changed. The copy is retaken every load, so that's one session's.
	new Notice(
		`Downlink: its data file ${what} and has been restored from the copy taken ` +
			`${taken ? moment(taken).format('LLL') : 'when Obsidian last started'}. If you added a feed or ` +
			`changed a setting after that, do it again: Downlink will use the notes already in your vault. ${coda}`,
		0,
	);
	return backup.parsed;
}

/** Whether a parsed file registers any feed: the line between a record worth keeping and a reset. */
function followsFeeds(parsed: Record<string, unknown>): boolean {
	const feeds = parsed.feeds;
	return !!feeds && typeof feeds === 'object' && Object.keys(feeds).length > 0;
}

/** The file's contents if they parse to the object Downlink saves; undefined for anything else. */
function parseDataFile(raw: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(raw);
		return value && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Copies a file that just parsed to `data.backup.json`. Skipped when it follows no feeds — a reset,
 * or a stale copy a sync client put back, mustn't replace a copy that does, and a copy that follows
 * nothing would never be restored — and when the copy
 * already says the same thing, so an unchanged file isn't rewritten (and re-synced) every launch.
 * A failure here is logged and nothing more: the load it's protecting has already succeeded.
 */
async function keepBackup(
	adapter: DataAdapter,
	backupPath: string,
	raw: string,
	parsed: Record<string, unknown>,
): Promise<void> {
	if (!followsFeeds(parsed)) return;
	try {
		if ((await adapter.exists(backupPath)) && (await adapter.read(backupPath)) === raw) return;
		await adapter.write(backupPath, raw);
	} catch (error) {
		console.warn('[Downlink] Could not write data.backup.json:', error);
	}
}
