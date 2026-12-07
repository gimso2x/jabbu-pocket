import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { timezoneOfHome } from "../config";
import { acquireLock, LockHeldError } from "../daemon/lock";
import { BACKUP_FILE_PATTERN, backupStamp, fsyncPath } from "./backup";
import { linkFile } from "./backup-files";
import { reapStaleBackupTmps } from "./backup-reap";
import { installError, RestoreError, verifyRestoreCopy } from "./restore-verify";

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

/** Maps the CLI argument to the backup file: a daily name (or `backups/<name>`) inside the home, or an absolute file. */
export function resolveRestoreSource(homeDir: string, source: string): string {
	const backupsDir = join(homeDir, "backups");
	let path: string;
	if (isAbsolute(source)) path = resolve(source);
	else {
		const name = source.startsWith("backups/") ? source.slice("backups/".length) : source;
		if (name !== basename(name) || !BACKUP_FILE_PATTERN.test(name)) {
			throw new RestoreError(
				"bad_source",
				`${source} is neither a jabbu-YYYYMMDD-HHMMSS.db in backups/ nor an absolute path`,
			);
		}
		path = join(backupsDir, name);
	}
	// `throwIfNoEntry: false`: a missing source reports `bad_source`, while any other stat failure still throws.
	const stat = statSync(path, { throwIfNoEntry: false });
	if (stat === undefined) throw new RestoreError("bad_source", `${path} does not exist`);
	if (!stat.isFile()) throw new RestoreError("bad_source", `${path} is not a regular file`);
	// A hard link hides where its other names live, and a live ledger's -wal sits beside one of those: refuse it.
	if (stat.nlink > 1)
		throw new RestoreError("bad_source", `${path} is a hard link (${stat.nlink} names): copy the backup file first`);
	// A -wal or -journal next to the source means a live or crashed ledger, not a self-contained backup: copying only
	// the main file would silently drop (or half-apply) its newest pages. A symlink is checked at its real path too.
	for (const sidecar of new Set([path, realpathSync(path)].flatMap((p) => [`${p}-wal`, `${p}-journal`])))
		if (existsSync(sidecar))
			throw new RestoreError(
				"bad_source",
				`${sidecar} exists: the source is not a self-contained backup (checkpoint it or use a backup file)`,
			);
	return path;
}

/**
 * Replaces `<home>/jabbu.db` with a verified backup while no daemon runs. The copy is made next to the target and
 * checked, the current db (+wal/shm) is hard-linked into `backups/pre-restore-<stamp>/`, and a rename installs the
 * copy — the rename overwrites the target atomically, so `jabbu.db` is never absent on disk, even on SIGKILL or
 * power loss mid-install. The single-instance lock is held throughout so a daemon cannot start halfway.
 */
export async function runRestore(options: RestoreOptions): Promise<RestoreResult> {
	const { homeDir } = options;
	// A killed restore leaves its `jabbu.db.restore-<uuid>.tmp` beside the ledger; reap it before the lock (r57 F1).
	reapStaleBackupTmps(homeDir);
	const rename = options.rename ?? renameSync;
	const source = resolveRestoreSource(homeDir, options.source);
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
		install(plan, rename, timezoneOfHome(homeDir));
		return { applied: true, plan };
	} finally {
		lock.release();
	}
}

function install(plan: RestorePlan, rename: (from: string, to: string) => void, timezone: string): void {
	const { source, target, preRestoreDir } = plan;
	const tmp = join(dirname(target), `jabbu.db.restore-${crypto.randomUUID()}.tmp`);
	// Hard links to the current files, parked before anything moves: the old generation stays reachable from
	// preRestoreDir, and the install rename then overwrites the target atomically — jabbu.db is never absent.
	const parked: Array<{ from: string; to: string }> = [];
	let placed = false;
	try {
		copyFileSync(source, tmp);
		chmodSync(tmp, 0o600);
		verifyRestoreCopy(tmp, timezone);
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
				rename(to, from);
			} catch (e) {
				rollbackErrors.push(`${basename(to)}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		const rollback = rollbackErrors.length > 0 ? `; rollback also failed: ${rollbackErrors.join("; ")}` : "";
		if (error instanceof RestoreError && rollback === "") throw error;
		throw installError(error, rollback);
	}
}
