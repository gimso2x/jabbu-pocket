import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { acquireLock, LockHeldError } from "../lock";
import { errorCode } from "./apply-lock";
import { backupStamp, fsyncPath, PRE_RESTORE_KEEP, PRE_RESTORE_PATTERN, readStamp, sha256File } from "./backup";
import { copyDurably, linkFile } from "./backup-files";
import { reapStaleBackupTmps } from "./backup-reap";
import { rollbackFailureSuffix } from "./restore-cleanup";
import { resolveRestoreSource } from "./restore-source";
import { installError, RestoreError, verifyRestoreCopy } from "./restore-verify";

export { resolveRestoreSource } from "./restore-source";
export { RestoreError } from "./restore-verify";

export interface RestoreOptions {
	homeDir: string;
	/** A daily backup name/path under `<home>/backups`, or an absolute path to any file. */
	source: string;
	/** Without `yes` nothing changes and the plan is returned. */
	yes: boolean;
	now?: Date;
	/** IPC probe: resolves when a daemon answers on the socket, rejects when nothing listens. */
	probeDaemon: () => Promise<unknown>;
	/** Rename seam (tests inject failures); defaults to `renameSync`. */
	rename?: (from: string, to: string) => void;
}

export interface RestorePlan {
	source: string;
	target: string;
	preRestoreDir: string;
	/** Files of the current ledger that move to `preRestoreDir`. */
	moves: string[];
}

export interface RestoreResult {
	applied: boolean;
	plan: RestorePlan;
}

const SIDECARS = ["", "-wal", "-shm", "-journal"] as const;

/** `backups/pre-restore-<stamp>`, or `-2`, `-3`… when a restore in the same second already used that name. */
function freshPreRestoreDir(homeDir: string, stamp: string): string {
	const base = join(homeDir, "backups", `pre-restore-${stamp}`);
	let dir = base;
	for (let n = 2; existsSync(dir); n += 1) dir = `${base}-${n}`;
	return dir;
}

/** The restore path is the only one that makes `pre-restore-*` generations: drop the ones older than the newest. */
function prunePreRestoreGenerations(backupsDir: string): void {
	// A plain file there has no generations to prune; other read errors still fail.
	if (!statSync(backupsDir, { throwIfNoEntry: false })?.isDirectory()) return;
	const entries = readdirSync(backupsDir, { withFileTypes: true });
	const names = entries
		.filter((e) => e.isDirectory() && PRE_RESTORE_PATTERN.test(e.name))
		.map((e) => e.name)
		.sort()
		.reverse();
	for (const name of names.slice(PRE_RESTORE_KEEP)) {
		try {
			rmSync(join(backupsDir, name), { recursive: true, force: true });
		} catch {
			// best effort: the restore already succeeded, and the next restore prunes again
		}
	}
}

/**
 * Replaces `<home>/jabbu.db` with a verified backup while no daemon runs. The copy is made next to the target and
 * checked, the current db (+wal/shm) is hard-linked (across filesystems: copied) into `backups/pre-restore-<stamp>/`, and a rename installs the
 * copy — the rename overwrites the target atomically, so `jabbu.db` is never absent on disk, even on SIGKILL or
 * power loss mid-install. The single-instance lock is held throughout so a daemon cannot start halfway.
 */
export async function runRestore(options: RestoreOptions): Promise<RestoreResult> {
	const { homeDir } = options;
	// A killed restore leaves its `jabbu.db.restore-<uuid>.tmp` beside the ledger; reap it before the lock (r57 F1).
	reapStaleBackupTmps(homeDir);
	const rename = options.rename ?? renameSync;
	const source = resolveRestoreSource(homeDir, options.source);
	// The stamp names the backup `runBackup` just verified: when it names this source and carries a hash, the file
	// on disk must still be that file — a restore must not install a copy that drifted after the backup.
	const stamped = readStamp(join(homeDir, "backups"));
	if (stamped?.file === basename(source) && stamped.sha256 !== undefined && stamped.sha256 !== sha256File(source))
		throw new RestoreError("integrity_check_failed", `${source} no longer matches its backup stamp`);
	const target = join(homeDir, "jabbu.db");
	const stamp = backupStamp(options.now ?? new Date());

	// Nothing listening is fine; an answer means a daemon runs.
	const answered = await options.probeDaemon().then(
		() => true,
		() => false,
	);
	if (answered)
		throw new RestoreError(
			"daemon_running",
			"a daemon answers on jabbu.sock; stop it first (systemctl --user stop jabbu)",
		);
	let lock: ReturnType<typeof acquireLock>;
	try {
		lock = acquireLock(join(homeDir, "jabbu.lock"));
	} catch (error) {
		if (error instanceof LockHeldError) throw new RestoreError("daemon_running", error.message);
		throw error;
	}
	try {
		// The name is picked while the lock is held: two restores starting in the same second used to compute
		// the same name before either took the lock, and the second overwrote the first's parked ledger.
		const preRestoreDir = freshPreRestoreDir(homeDir, stamp);
		// Listed under the lock: a -wal a dying writer left while the probe ran would otherwise stay beside the new db.
		const moves = SIDECARS.map((suffix) => `${target}${suffix}`).filter((path) => existsSync(path));
		const plan: RestorePlan = { source, target, preRestoreDir, moves };
		if (!options.yes) return { applied: false, plan };
		install(plan, rename);
		// Daily retention stays with `pruneBackups` (backup only): the restore path just prunes its own generations.
		prunePreRestoreGenerations(join(homeDir, "backups"));
		return { applied: true, plan };
	} finally {
		lock.release();
	}
}

/** Renames a parked file back over the live name; from another filesystem it goes through a full copy beside it. */
function putBack(parked: string, live: string, rename: (from: string, to: string) => void): void {
	try {
		rename(parked, live);
	} catch (error) {
		if (errorCode(error) !== "EXDEV") throw error;
		const tmp = join(dirname(live), `jabbu.db.restore-${crypto.randomUUID()}.tmp`);
		copyDurably(parked, tmp);
		try {
			rename(tmp, live);
		} catch (failed) {
			rmSync(tmp, { force: true });
			throw failed;
		}
		fsyncPath(dirname(live));
	}
}

function install(plan: RestorePlan, rename: (from: string, to: string) => void): void {
	const { source, target, preRestoreDir } = plan;
	const tmp = join(dirname(target), `jabbu.db.restore-${crypto.randomUUID()}.tmp`);
	// Hard links to (or copies of) the current files, parked before anything moves: the old generation stays reachable from
	// preRestoreDir, and the install rename then overwrites the target atomically — jabbu.db is never absent.
	const parked: Array<{ from: string; to: string }> = [];
	let placed = false;
	try {
		copyFileSync(source, tmp);
		chmodSync(tmp, 0o600);
		verifyRestoreCopy(tmp);
		for (const ext of SIDECARS.slice(1)) rmSync(`${tmp}${ext}`, { force: true });
		fsyncPath(tmp);

		if (plan.moves.length > 0) {
			mkdirSync(preRestoreDir, { recursive: true, mode: 0o700 });
			parked.push(...plan.moves.map((from) => ({ from, to: join(preRestoreDir, basename(from)) })));
			for (const { from, to } of parked) linkFile(from, to);
			for (const dir of [preRestoreDir, dirname(preRestoreDir)]) fsyncPath(dir);
		}
		// Sidecars go first (the main file stays until the rename overwrites it): a kill here leaves the old ledger in place.
		for (const from of plan.moves) if (from !== target) rmSync(from, { force: true });
		rename(tmp, target);
		placed = true;
		for (const path of [target, dirname(target)]) fsyncPath(path);
	} catch (error) {
		// The read-only check opens a WAL-mode copy, which leaves -wal/-shm beside it even when nothing is written.
		for (const ext of SIDECARS) rmSync(`${tmp}${ext}`, { force: true });
		// Put back whatever the live ledger is missing: after a failed install rename the sidecars come back
		// from the parked links; after a later failure the parked main file overwrites the installed copy.
		const rollbackErrors: string[] = [];
		for (const { from, to } of parked.reverse()) {
			if (!existsSync(to) || (!placed && (from === target || existsSync(from)))) continue;
			try {
				putBack(to, from, rename);
			} catch (e) {
				rollbackErrors.push(`${basename(to)}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		const rollback = rollbackFailureSuffix(rollbackErrors, parked.length > 0 ? preRestoreDir : undefined);
		if (error instanceof RestoreError && rollback === "") throw error;
		throw installError(error, rollback);
	}
}
