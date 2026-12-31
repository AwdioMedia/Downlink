// The Node built-ins Downlink uses, under types it writes down itself. Every other file imports them
// from here rather than from 'fs', 'http', 'https' or 'path'.
//
// The reason is Obsidian's review. It lints the source without `@types/node` installed, so there each
// built-in is a value of unknown type and every call on one is reported as unsafe: about 150 warnings
// in 1.0.1, none of them about anything wrong. Naming the types here leaves nothing for it to guess.
//
// `satisfies` is what keeps these honest. Where `@types/node` is installed (here, and in CI), the build
// fails if a built-in stops matching what is written below. Add a method to an interface when a caller
// first needs it.

import { createWriteStream as nodeCreateWriteStream, existsSync as nodeExistsSync, promises, statSync as nodeStatSync } from 'fs';
import { createServer as nodeCreateServer, request as nodeHttpRequest } from 'http';
import { request as nodeHttpsRequest } from 'https';
import * as nodePath from 'path';

/** A file being written. */
export interface FileWriter {
	on(event: 'error', listener: (error: Error) => void): unknown;
	on(event: 'finish', listener: () => void): unknown;
	destroy(): unknown;
}

/** An answer from a server, its headers read and its body still to come. */
export interface HttpResponse {
	readonly statusCode?: number;
	readonly headers: { 'content-type'?: string; 'content-length'?: string; location?: string };
	/** Whether the whole message arrived. */
	readonly complete: boolean;
	readonly socket: { setTimeout(ms: number, callback: () => void): unknown } | null;
	on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
	on(event: 'error', listener: (error: Error) => void): unknown;
	on(event: 'close' | 'end', listener: () => void): unknown;
	/** Reads the body and throws it away. */
	resume(): unknown;
	destroy(): unknown;
}

/** A request on its way out. */
export interface HttpRequest {
	on(event: 'error', listener: (error: Error) => void): unknown;
	setTimeout(ms: number, callback: () => void): unknown;
	destroy(error?: Error): unknown;
	end(): unknown;
}

type RequestFunction = (
	url: URL,
	options: { method: string; headers: Record<string, string> },
	onResponse: (response: HttpResponse) => void,
) => HttpRequest;

/** The reply to a request made to a server of ours. */
export interface ServerReply {
	writeHead(status: number, headers: Record<string, string>): unknown;
	end(body: string): unknown;
}

export interface HttpServer {
	once(event: 'error', listener: (error: Error) => void): unknown;
	listen(port: number, host: string, onListening: () => void): unknown;
	address(): { port: number } | string | null;
	close(): unknown;
	/** Node 18.2+, so callers check for it: the types say it's there, but the runtime is Electron's. */
	closeAllConnections?(): void;
}

type CreateServerFunction = (onRequest: (request: { readonly url?: string }, reply: ServerReply) => void) => HttpServer;

interface FilePromises {
	copyFile(from: string, to: string): Promise<void>;
	mkdir(path: string, options: { recursive: true }): Promise<unknown>;
	readdir(path: string): Promise<string[]>;
	rename(from: string, to: string): Promise<void>;
	unlink(path: string): Promise<void>;
	/** Node 18.15+, so callers check for it, as with `closeAllConnections`. */
	statfs?(path: string): Promise<{ bavail: number; bsize: number }>;
}

type CreateWriteStreamFunction = (path: string) => FileWriter;
type ExistsSyncFunction = (path: string) => boolean;
type StatSyncFunction = (path: string) => { size: number };

interface PathFunctions {
	dirname: (path: string) => string;
	join: (...parts: string[]) => string;
}

export const createWriteStream = (nodeCreateWriteStream satisfies CreateWriteStreamFunction) as unknown as CreateWriteStreamFunction;
export const existsSync = (nodeExistsSync satisfies ExistsSyncFunction) as unknown as ExistsSyncFunction;
export const statSync = (nodeStatSync satisfies StatSyncFunction) as unknown as StatSyncFunction;
export const fsp = (promises satisfies FilePromises) as unknown as FilePromises;
export const httpRequest = (nodeHttpRequest satisfies RequestFunction) as unknown as RequestFunction;
export const httpsRequest = (nodeHttpsRequest satisfies RequestFunction) as unknown as RequestFunction;
export const createServer = (nodeCreateServer satisfies CreateServerFunction) as unknown as CreateServerFunction;
export const { dirname, join } = (nodePath satisfies PathFunctions) as unknown as PathFunctions;

/**
 * Streams a response's body into a file. The one call here the build can't check: Node types `pipe` as
 * taking its whole stream interface, which FileWriter is deliberately only a part of. Both values come
 * from the functions above, so they are Node's own streams.
 */
export function pipeToFile(response: HttpResponse, file: FileWriter): void {
	(response as unknown as { pipe(file: FileWriter): void }).pipe(file);
}
