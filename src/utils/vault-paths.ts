// Helpers for turning feed/episode titles into safe, collision-free vault paths.

import { Vault } from 'obsidian';

const ILLEGAL_CHARS = /[\\/:*?"<>|#^[\]]/g;

export function sanitizeFileName(name: string): string {
	const cleaned = name.replace(ILLEGAL_CHARS, '-').trim();
	return cleaned.length > 0 ? cleaned : 'Untitled';
}

export async function ensureFolder(vault: Vault, path: string): Promise<void> {
	if (!vault.getAbstractFileByPath(path)) {
		await vault.createFolder(path);
	}
}

/** Creates `basePath`, or `basePath 2`, `basePath 3`, ... if it's already taken. Returns the created path. */
export async function createUniqueFolder(vault: Vault, basePath: string): Promise<string> {
	let candidate = basePath;
	let suffix = 2;
	while (vault.getAbstractFileByPath(candidate)) {
		candidate = `${basePath} ${suffix}`;
		suffix++;
	}
	await vault.createFolder(candidate);
	return candidate;
}

/** Returns `basePath.md`, or `basePath 2.md`, `basePath 3.md`, ... if it's already taken. Does not create the file. */
export function uniqueNotePath(vault: Vault, basePath: string): string {
	let candidate = `${basePath}.md`;
	let suffix = 2;
	while (vault.getAbstractFileByPath(candidate)) {
		candidate = `${basePath} ${suffix}.md`;
		suffix++;
	}
	return candidate;
}
