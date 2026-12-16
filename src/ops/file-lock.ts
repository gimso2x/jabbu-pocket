// A tiny inter-process mutex for one JSON file's read-modify-write cycle: the lock file is created
// exclusively (`O_EXCL`), held only for the synchronous update, and removed on release. A lock older
// than `STALE_MS` is a crashed holder's leftover and is stolen; a live holder is waited on up to
// `LOCK_TIMEOUT_MS`, then the update throws instead of writing over it. Same-process nesting re-enters
// without touching the file again (the CLI and the daemon are separate processes; a nested call in one
// process must not deadlock itself). Only the holder's own token may remove the file.
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";

/** A live holder finishes in milliseconds; older than this the lock is a crashed holder's leftover. */
export const FILE_LOCK_STALE_MS = 5_000;
/** How long an update waits for a live holder before throwing instead of writing over it. */
export const FILE_LOCK_TIMEOUT_MS = 2_000;
const FILE_LOCK_RETRY_MS = 10;

/** The clock a live holder is waited on and the pause between tries (a test seam; wall clock and a real sleep). */
export interface FileLockWait {
	now(): number;
	sleep(ms: number): void;
}
const REAL_WAIT: FileLockWait = { now: () => Date.now(), sleep: (ms) => Bun.sleepSync(ms) };

const heldLocks = new Map<string, { token: string; count: number }>();

function tryAcquire(lockPath: string, token: string): boolean {
	try {
		const fd = openSync(lockPath, "wx", 0o600);
		try {
			writeFileSync(fd, token);
		} finally {
			closeSync(fd);
		}
		return true;
	} catch {
		return false;
	}
}

function lockIsStale(lockPath: string, now: number): boolean {
	try {
		return now - statSync(lockPath).mtimeMs > FILE_LOCK_STALE_MS;
	} catch {
		return false;
	}
}

function releaseFileLock(lockPath: string, token: string): void {
	const held = heldLocks.get(lockPath);
	if (held !== undefined) {
		if (held.count > 1) {
			heldLocks.set(lockPath, { token: held.token, count: held.count - 1 });
			return;
		}
		heldLocks.delete(lockPath);
	}
	// Never remove another holder's lock (it may have stolen this one as stale while this process was away).
	try {
		if (readFileSync(lockPath, "utf8") === token) rmSync(lockPath, { force: true });
	} catch {
		// Already gone (stolen as stale and removed by its new holder, or cleaned up): nothing to remove.
	}
}

/**
 * Runs `fn` while holding the exclusive lock for `lockPath`. Throws when the lock stays held past
 * {@link FILE_LOCK_TIMEOUT_MS} — the caller reports it and retries, instead of silently racing the holder.
 */
export function withFileLock<T>(lockPath: string, fn: () => T, wait: FileLockWait = REAL_WAIT): T {
	const held = heldLocks.get(lockPath);
	if (held !== undefined) {
		heldLocks.set(lockPath, { token: held.token, count: held.count + 1 });
		try {
			return fn();
		} finally {
			releaseFileLock(lockPath, held.token);
		}
	}
	const token = `${process.pid}:${Date.now()}:${randomUUID()}`;
	const startedAt = wait.now();
	for (;;) {
		if (tryAcquire(lockPath, token)) {
			heldLocks.set(lockPath, { token, count: 1 });
			try {
				return fn();
			} finally {
				releaseFileLock(lockPath, token);
			}
		}
		if (lockIsStale(lockPath, wait.now())) {
			rmSync(lockPath, { force: true });
			continue;
		}
		if (wait.now() - startedAt >= FILE_LOCK_TIMEOUT_MS) {
			throw new Error(`${lockPath}: quota file is locked by another process`);
		}
		wait.sleep(FILE_LOCK_RETRY_MS);
	}
}
