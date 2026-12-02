import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { acquireLock } from "../daemon/lock";

export interface SafeSkillPathOpts {
	requireFile?: boolean;
	requireDir?: boolean;
	checkHardLink?: boolean;
}

/** Refuses symlinks (live or dangling), unexpected entry types, and multi-hardlink files before touching `path`. */
export function assertSafeSkillPath(path: string, action: string, opts: SafeSkillPathOpts = {}): boolean {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat === undefined) return false;
	if (stat.isSymbolicLink()) throw new Error(`${action} refused: ${path} is a symbolic link`);
	if (opts.requireDir && !stat.isDirectory()) throw new Error(`${action} refused: ${path} is not a directory`);
	if (opts.requireFile && !stat.isFile()) throw new Error(`${action} refused: ${path} is not a regular file`);
	if (opts.checkHardLink && stat.nlink > 1) throw new Error(`${action} refused: ${path} has more than one hard link`);
	return true;
}

/** Unpredictable temp file path next to `target`. */
export function stageTempPath(target: string, tag: string): string {
	return `${target}.${randomUUID()}.${tag}`;
}

/**
 * The inter-process lock for one skill (`<agent>/.skill-locks/<name>.lock`): next to the skills root, outside the
 * hashed tree, so the lock file itself never shows up in `skills lock` / `verify`.
 */
export function skillLockPath(dir: string): string {
	return join(dirname(dirname(dir)), ".skill-locks", `${basename(dir)}.lock`);
}

/**
 * Runs `fn` holding the skill's inter-process lock (the daemon's `acquireLock`: exclusive create, stale-holder
 * reclaim). The check-backup-write span of an install/rollback and a sync mirror of one skill cannot interleave with
 * another writer of the same skill. Throws `LockHeldError` when another process holds it.
 */
export function withSkillLock<T>(dir: string, fn: () => T): T {
	const path = skillLockPath(dir);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const lock = acquireLock(path);
	try {
		return fn();
	} finally {
		lock.release();
	}
}
