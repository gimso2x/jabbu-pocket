/*
 * What the dashboard needs from an origin's session directory: whether it holds an agy pointer, and the file omp would
 * resume (`newestSessionFile`). The dashboard asks this for hundreds of origins on every snapshot, so the directory
 * listing and the link-escape check (`staysInDir`: two `realpath`s per file) are kept while the directory is unchanged.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type ListedSession, listsBefore } from "../omp/session-heal";
import { staysInDir } from "../omp/session-tail";

const AGY_MARKER = "agy-conversation.json";
/** A directory changed less than this long ago is read again next time: two changes inside one clock tick look alike. */
const SETTLE_MS = 2_000;
/** Directories remembered. Past this the cache starts over (a board shows a few hundred origins per install). */
const MAX_DIRS = 2_000;

export interface SessionDirScan {
	/** The directory holds an `agy-conversation.json` (an agy session has no omp jsonl). */
	agy: boolean;
	/** The same file `newestSessionFile` picks; `undefined` for a missing directory or one without a session. */
	newest: string | undefined;
}

interface Entry {
	dev: number;
	ino: number;
	mtimeMs: number;
	agy: boolean;
	/** The `*.jsonl` names of the listing; their size, link count and type are checked again on every scan. */
	names: string[];
	/** `staysInDir` per name, valid while the file keeps its (dev, ino). */
	inside: Map<string, { dev: number; ino: number; ok: boolean }>;
}

/**
 * A scanner with its own memory. Same answer as `existsSync` of the marker plus `newestSessionFile`. A missing
 * directory costs one `stat`. An unchanged one (same device, inode and mtime, settled) costs one `stat` of it plus one
 * per `*.jsonl`: no listing, no `realpath`. A created, removed or renamed entry changes the directory's mtime and is
 * seen; a file written in place changes its own mtime and is seen by the per-file `stat`. Not seen: a symlink here
 * whose target is swapped for another file with the same inode number (the link check is kept per inode).
 */
export function createSessionDirScanner(
	now: () => number = Date.now,
	list: (dir: string) => string[] = readdirSync,
): (dir: string) => SessionDirScan {
	const entries = new Map<string, Entry>();
	return (dir) => {
		const stat = statSync(dir, { throwIfNoEntry: false });
		if (stat === undefined) return { agy: false, newest: undefined };
		let entry = entries.get(dir);
		if (entry === undefined || entry.dev !== stat.dev || entry.ino !== stat.ino || entry.mtimeMs !== stat.mtimeMs) {
			entry = {
				dev: stat.dev,
				ino: stat.ino,
				mtimeMs: stat.mtimeMs,
				agy: existsSync(join(dir, AGY_MARKER)),
				names: list(dir).filter((name) => name.endsWith(".jsonl")),
				inside: new Map(),
			};
			if (now() - stat.mtimeMs < SETTLE_MS) {
				entries.delete(dir);
			} else {
				if (!entries.has(dir) && entries.size >= MAX_DIRS) entries.clear();
				entries.set(dir, entry);
			}
		}
		let newest: (ListedSession & { file: string }) | undefined;
		for (const name of entry.names) {
			const file = join(dir, name);
			const found = statSync(file, { throwIfNoEntry: false });
			if (!found?.isFile() || found.size === 0 || found.nlink > 1) continue;
			let seen = entry.inside.get(name);
			if (seen === undefined || seen.dev !== found.dev || seen.ino !== found.ino) {
				seen = { dev: found.dev, ino: found.ino, ok: staysInDir(file, dir) };
				entry.inside.set(name, seen);
			}
			if (!seen.ok) continue;
			const listed = { file, mtimeMs: found.mtimeMs, createdMs: found.birthtimeMs, name };
			if (newest === undefined || listsBefore(listed, newest)) newest = listed;
		}
		return { agy: entry.agy, newest: newest?.file };
	};
}

/** The dashboard's shared scanner: one per process, so every snapshot after the first reuses the listings. */
export const scanSessionDir = createSessionDirScanner();
