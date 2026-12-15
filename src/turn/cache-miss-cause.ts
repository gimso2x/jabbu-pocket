/**
 * Which side changed when a `child_restart` cache miss happens: jabbu's own spawn prompt (hash kept in a small file of
 * the session dir, so a daemon restart does not forget it) or omp's (the `system-prompt-digest` records omp appends to
 * the session file). Both read off the disk, never from mailbox memory.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import { openRegularFile } from "../safety/prompt-files";

export const SPAWN_PROMPT_FILE = ".jabbu-spawn-prompt.sha256";
const DIGEST_PATTERN = /"customType":"system-prompt-digest","data":"([^"]*)"/g;

export type CauseVerdict = "true" | "false" | "unknown";

/** The session file's digest records as they stood when a child was spawned. */
export interface SpawnSnapshot {
	sessionDir: string;
	file: string | undefined;
	/** Inode and byte size of `file` at spawn; a later scan only trusts the same inode that has grown past `offset`. */
	ino: number;
	offset: number;
	lastDigest: string | undefined;
}

/** Writes this spawn's prompt hash to the session dir, the previous spawn's hash on the second line. */
export function recordSpawnPrompt(sessionDir: string, prompt: string): void {
	const file = join(sessionDir, SPAWN_PROMPT_FILE);
	const previous = readHashes(sessionDir)[0] ?? "";
	mkdirSync(sessionDir, { recursive: true });
	writeFileAtomic(file, `${createHash("sha256").update(prompt).digest("hex")}\n${previous}\n`);
}

const MAX_HASH_FILE_BYTES = 4096;

/** The hash file's lines; empty when it is a symlink, not a regular file, over 4 KiB or unreadable. */
function readHashes(sessionDir: string): string[] {
	const file = join(sessionDir, SPAWN_PROMPT_FILE);
	let fd: number | undefined;
	try {
		if (!lstatSync(file).isFile()) return [];
		fd = openRegularFile(file);
		const size = fstatSync(fd).size;
		if (size > MAX_HASH_FILE_BYTES) return [];
		const buffer = Buffer.alloc(size);
		const got = size === 0 ? 0 : readSync(fd, buffer, 0, size, 0);
		return buffer.subarray(0, got).toString("utf8").split("\n");
	} catch {
		return [];
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

const CHUNK = 64 * 1024;
const NEWLINE = 0x0a;

function lastMatch(buffer: Buffer): string | undefined {
	let found: string | undefined;
	for (const match of buffer.toString("utf8").matchAll(DIGEST_PATTERN)) found = match[1] ?? "";
	return found;
}

/**
 * The newest digest in bytes [floor, end) of `fd`, scanning backwards in 64 KiB chunks. Each chunk starts right after
 * a newline (a line longer than a chunk is read in full by pulling earlier chunks in), so a record is never cut and
 * multibyte characters stay whole. Within a chunk the rightmost match wins.
 */
function lastDigestInRange(fd: number, floor: number, end: number): string | undefined {
	let hi = end;
	while (hi > floor) {
		let lo = Math.max(floor, hi - CHUNK);
		let buffer = Buffer.alloc(hi - lo);
		readSync(fd, buffer, 0, buffer.length, lo);
		const tail: Buffer[] = [];
		let cut = 0;
		while (lo > floor) {
			const newline = buffer.indexOf(NEWLINE);
			// On the first chunk, a trailing newline alone leaves nothing to scan.
			if (newline >= 0 && (newline < buffer.length - 1 || tail.length > 0)) {
				cut = newline + 1;
				break;
			}
			// Keep long lines in chunks so each byte is copied at most once.
			tail.push(buffer);
			const more = Math.max(floor, lo - CHUNK);
			buffer = Buffer.alloc(lo - more);
			readSync(fd, buffer, 0, buffer.length, more);
			lo = more;
		}
		const head = buffer.subarray(cut);
		const found = lastMatch(tail.length === 0 ? head : Buffer.concat([head, ...tail.reverse()]));
		if (found !== undefined) return found;
		hi = lo + cut;
		if (cut === 0) break;
	}
	return undefined;
}

/** Before the child starts: where `file` (the session it resumes) ends and the newest digest it holds. */
export function spawnSnapshot(sessionDir: string, file: string | undefined): SpawnSnapshot {
	const empty = { sessionDir, file, ino: 0, offset: 0, lastDigest: undefined };
	if (file === undefined) return empty;
	try {
		const fd = openSync(file, "r");
		try {
			const { ino, size } = fstatSync(fd);
			return { sessionDir, file, ino, offset: size, lastDigest: lastDigestInRange(fd, 0, size) };
		} finally {
			closeSync(fd);
		}
	} catch {
		return empty;
	}
}

/** The newest digest appended since the snapshot (undefined when the file shrank, was replaced or is gone). */
function digestSince(spawn: SpawnSnapshot): string | undefined {
	if (spawn.file === undefined) return undefined;
	try {
		const fd = openSync(spawn.file, "r");
		try {
			const { ino, size } = fstatSync(fd);
			if (ino !== spawn.ino || size <= spawn.offset) return undefined;
			return lastDigestInRange(fd, spawn.offset, size);
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

/**
 * `jabbu_prompt_changed`: this spawn's prompt hash against the previous spawn's (unknown without a previous one).
 * `omp_digest_changed`: the newest digest written since the spawn against the last one before it (unknown when either
 * does not exist).
 */
export function childRestartCause(spawn: SpawnSnapshot): Record<string, CauseVerdict> {
	const [current, previous] = readHashes(spawn.sessionDir);
	const before = spawn.lastDigest;
	const after = digestSince(spawn);
	return {
		jabbu_prompt_changed: !current || !previous ? "unknown" : (String(current !== previous) as CauseVerdict),
		omp_digest_changed:
			before === undefined || after === undefined ? "unknown" : (String(before !== after) as CauseVerdict),
	};
}
