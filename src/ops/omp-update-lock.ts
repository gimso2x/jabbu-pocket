import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeExclusiveNoFollow } from "../atomic-write";

/** `<home>/omp-update.lock`: the pid + start of the `omp update` holding the snapshot→swap→trial→rollback sequence. */
export const OMP_UPDATE_LOCK = "omp-update.lock";

/** A lock whose owner is gone (or whose content is unreadable and old) may be taken over after this long. */
const LOCK_STALE_MS = 3_600_000;

/** Whether `pid` is a live process (`EPERM` means alive but owned by someone else; `ESRCH` means gone). */
const pidAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

const lockPath = (homeDir: string): string => join(homeDir, OMP_UPDATE_LOCK);

export interface OmpUpdateLock {
	release: () => void;
}

/**
 * Takes the update lock (`O_CREAT | O_EXCL`, never following a link at the path) for the whole apply/rollback
 * sequence, so two concurrent `omp update` runs cannot overwrite each other's snapshot, swap or rollback. A lock
 * whose owner pid is gone is reclaimed; one whose content is unreadable is reclaimed only once it is old. Throws
 * when another run holds the lock.
 */
export const acquireOmpUpdateLock = (homeDir: string, now: () => number): OmpUpdateLock => {
	const path = lockPath(homeDir);
	const content = JSON.stringify({ pid: process.pid, startedAt: now() });
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			writeExclusiveNoFollow(path, content, { mode: 0o600 });
			return {
				release: () => {
					rmSync(path, { force: true });
				},
			};
		} catch (error) {
			if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		// Someone holds it (or left it): reclaim only a stale one, else refuse.
		let stale: boolean | undefined;
		let holder = "unknown";
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
			if (typeof raw.pid === "number" && Number.isSafeInteger(raw.pid) && raw.pid > 0) {
				holder = `pid ${raw.pid}`;
				stale = !pidAlive(raw.pid);
			}
		} catch {
			stale = undefined;
		}
		if (stale === undefined) {
			try {
				stale = Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS;
			} catch {
				stale = false;
			}
		}
		if (!stale)
			throw new Error(
				`another omp update is already running (lock ${path}, holder ${holder}); wait for it or remove the lock if its process is gone`,
			);
		rmSync(path, { force: true });
	}
	throw new Error(`could not take the omp update lock at ${path} after 3 attempts`);
};
