import { accessSync, constants, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writeExclusiveNoFollow } from "../atomic-write";
import { acquireLock } from "../lock";

/** Earlier versions of one skill live at `<skills>/<name>/revisions/<time>.md`. */
export const SKILL_REVISIONS_DIR = "revisions";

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

/**
 * The inter-process lock for one skill (`<agent>/.skill_locks/<name>.lock`): next to the skills root, outside the
 * hashed tree, so the lock file itself never shows up in a skill content hash.
 */
export function skillLockPath(dir: string): string {
	return join(dirname(dirname(dir)), ".skill_locks", `${basename(dir)}.lock`);
}

/**
 * Runs `fn` holding the skill's inter-process lock (the daemon's `acquireLock`: exclusive create, stale-holder
 * reclaim). The check-backup-write span of a sync mirror of one skill cannot interleave with another writer of it. Throws
 * `LockHeldError` when another process holds it.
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

/** Throws on the paths a SKILL.md backup refuses, writing nothing. False when there is no SKILL.md to keep. */
export function assertSkillBackupSafe(dir: string): boolean {
	assertSafeSkillPath(dir, "backup", { requireDir: true });
	if (!assertSafeSkillPath(join(dir, "SKILL.md"), "backup", { requireFile: true, checkHardLink: true })) return false;
	assertSafeSkillPath(join(dir, SKILL_REVISIONS_DIR), "backup", { requireDir: true });
	// A dry run stops here, so it must refuse the unreadable file the real backup would.
	accessSync(join(dir, "SKILL.md"), constants.R_OK);
	return true;
}

/** Copies the skill's current SKILL.md to `revisions/<timestamp>.md` so a sync overwrites a saved copy, not
 * the only one. Returns the revision path, or undefined when there is nothing to keep (first copy). */
export function backupSkillRevision(dir: string, now: number): string | undefined {
	if (!assertSkillBackupSafe(dir)) return undefined;
	const current = join(dir, "SKILL.md");
	const revisions = join(dir, SKILL_REVISIONS_DIR);
	mkdirSync(revisions, { recursive: true, mode: 0o700 });
	const content = readFileSync(current);
	const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
	for (let n = 1; ; n += 1) {
		const path = join(revisions, n === 1 ? `${stamp}.md` : `${stamp}-${n}.md`);
		try {
			writeExclusiveNoFollow(path, content, { mode: 0o600 });
			return path;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}
