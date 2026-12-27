import { statSync } from "node:fs";
import { readFileRange } from "../omp/tail-scan";

/** Bytes read from the end of a session file; a file this size or smaller is read whole once. */
export const TAIL_BYTES = 256 * 1024;

/** Reads `length` bytes of `file` from `offset` as UTF-8 text. */
export type ChunkReader = (file: string, offset: number, length: number) => string;

export const readChunk: ChunkReader = (file, offset, length) =>
	readFileRange(file, offset, offset + length).toString("utf8");

/** The lines in the last {@link TAIL_BYTES} of a file of `size` bytes. A tail starts mid-line: its first (partial) line is dropped. */
export function tailLines(file: string, size: number, read: ChunkReader = readChunk): string[] {
	const length = Math.min(size, TAIL_BYTES);
	return read(file, size - length, length)
		.split("\n")
		.slice(length < size ? 1 : 0);
}

/** Files (or windows) a cache remembers; old sessions are never asked for again, so past this it starts over. */
export const CACHE_ENTRIES = 1000;

/** What was read from each file, read again only when its size, mtime or `settings` changed. */
export function fileCache<T>() {
	const cache = new Map<string, { size: number; mtimeMs: number; settings: string; value: T }>();
	return {
		clear: (): void => cache.clear(),
		get(file: string, read: (size: number) => T, settings = ""): T {
			const { size, mtimeMs } = statSync(file);
			const hit = cache.get(file);
			if (hit?.size === size && hit.mtimeMs === mtimeMs && hit.settings === settings) return hit.value;
			const value = read(size);
			if (hit === undefined && cache.size >= CACHE_ENTRIES) cache.clear();
			cache.set(file, { size, mtimeMs, settings, value });
			return value;
		},
	};
}
