import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import { escapeControl } from "../escape-control";
import { createPendingBundle, type PendingBundle, TAR_CREATE_TIMEOUT_MS, TAR_LIST_TIMEOUT_MS } from "./backup-bundle";
import { BackupError } from "./backup-error";
import { fsyncFile, fsyncPath, placeFile, sha256File } from "./backup-files";
import { reapStaleBackupTmps } from "./backup-reap";
import { readStampFields } from "./stamp";

export { BUNDLE_SOURCES } from "./backup-bundle";
export { fsyncPath, sha256File };

/** Daily backup files live at `<home>/backups/jabbu-YYYYMMDD-HHMMSS.db`; the stamp sits next to them. */
export const BACKUP_FILE_PATTERN = /^jabbu-\d{8}-\d{6}\.db$/;
/** Daily bundle files live next to the db snapshots with the same timestamp: `jabbu-bundle-YYYYMMDD-HHMMSS.tar.gz`. */
export const BUNDLE_FILE_PATTERN = /^jabbu-bundle-\d{8}-\d{6}\.tar\.gz$/;
export const PRE_RESTORE_PATTERN = /^pre-restore-\d{8}-\d{6}(-\d+)?$/; // `backups/pre-restore-<stamp>` generations
/** How many `pre-restore-*` generations pruning keeps (newest first). */
export const PRE_RESTORE_KEEP = 5;
export const STAMP_FILE = "last-backup.ok";
export const DEFAULT_KEEP = 14;
/** Combined size ceiling of the bundle sources (sessions measured 88MB on 2026-11-03, workspace/ + scripts/ ~120KB; 512MB is two orders of headroom). */
export const DEFAULT_MAX_BUNDLE_BYTES = 512 * 1024 * 1024;

export interface BackupOptions {
	homeDir: string;
	/**
	 * How many days of daily backups to keep, per kind: every file of this run's day, the latest file of each other
	 * day (see `retentionDoomed`). 0 disables pruning. Default 14.
	 */
	keep?: number;
	/** Timestamp used for the file name (tests inject this). */
	now?: Date;
	/** Combined size ceiling of the bundle sources (tests inject this). Default 512MB. */
	maxBundleBytes?: number;
	/** The tar binary (tests inject this). Default `tar` on PATH. */
	tarBin?: string;
	/** Bound on the bundle's `tar -czf` (tests inject a small one). Default `TAR_CREATE_TIMEOUT_MS`. */
	tarCreateTimeoutMs?: number;
	/** Bound on the bundle's `tar -tzf` listing (tests inject a small one). Default `TAR_LIST_TIMEOUT_MS`. */
	tarListTimeoutMs?: number;
	/**
	 * Snapshot the db only (`apply`'s pre-restart backup): no bundle, and the stamp is left as it is - a stamp without a
	 * bundle would fail doctor's `backup bundle` check, and the daily backup keeps the stamp and its bundle fresh.
	 */
	skipBundle?: boolean;
}

export interface BackupResult {
	/** Absolute path of the verified backup file. */
	file: string;
	bytes: number;
	sha256: string;
	/** Absolute path of the sessions+config bundle, when the home had sources to bundle. */
	bundle: string | undefined;
	bundleBytes: number | undefined;
	bundleSha256: string | undefined;
	/** Path of the success stamp this run wrote; `undefined` with `skipBundle` (the stamp was left alone). */
	stamp: string | undefined;
	kept: string[];
	removed: string[];
	/** Files (from the home) deleted while the bundle was made and so not in it; each was also written to stderr. */
	skipped: string[];
}

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

/** Local-time stamp like `20261023-043000`, so file names sort chronologically. */
export function backupStamp(date: Date): string {
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * Creates a consistent single-file snapshot of `<homeDir>/jabbu.db` and verifies it before it counts, then bundles
 * `sessions/`, `config.json`, `workspace/` and `scripts/` (conversation memory, persona, collectors) into a verified tar.gz next to it.
 *
 * The snapshot is made with SQLite `VACUUM INTO` from a read-only connection, so the live WAL/SHM sidecars are never
 * copied and the daemon does not have to be involved (or even running). The copy is written to a temp name, checked
 * with `PRAGMA quick_check`, and only then linked into place - a failed backup never leaves a newest-mtime file
 * behind that a freshness check could mistake for a good one. The bundle is built and listed before either link,
 * so a bundle failure leaves no partial backup at all. The success stamp (`last-backup.ok`, including the bundle's
 * name and sha256) is written last, and pruning runs only after the new backup is on disk. `skipBundle` makes and
 * verifies the db snapshot alone and writes no stamp.
 */
export function runBackup(options: BackupOptions): BackupResult {
	const keep = options.keep ?? DEFAULT_KEEP;
	const homeDir = options.homeDir;
	const dbPath = join(homeDir, "jabbu.db");
	// A FIFO in the ledger's place would block the read-only open forever: it counts as missing.
	// Guarded (`throwIfNoEntry: false`): a ledger deleted between the check and the stat must report `db_missing`,
	// not throw a raw ENOENT — the CLI catches only `BackupError`.
	if (statSync(dbPath, { throwIfNoEntry: false })?.isFile() !== true) throw new BackupError("db_missing", dbPath);

	const backupsDir = join(homeDir, "backups");
	// A file or dangling link in the directory's place would die in mkdir with a raw EEXIST.
	const backupsStat = statSync(backupsDir, { throwIfNoEntry: false });
	if (!backupsStat?.isDirectory() && lstatSync(backupsDir, { throwIfNoEntry: false }) !== undefined)
		throw new BackupError("backups_not_a_directory", backupsDir);
	mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
	// Orphans from a killed run are reaped before this run mints its own tmp (r34 F7). The restore migration
	// check scratches next to the ledger, not in backups/, so the home dir is reaped too (r43 F7).
	reapStaleBackupTmps(backupsDir);
	reapStaleBackupTmps(homeDir);

	const now = options.now ?? new Date();
	const stamp = backupStamp(now);
	const target = join(backupsDir, `jabbu-${stamp}.db`);
	if (existsSync(target)) throw new BackupError("target_exists", target);
	const tmp = `${target}.tmp-${crypto.randomUUID()}`;

	let bundle: PendingBundle | undefined;
	// Targets this run linked into place: only those are this run's to remove on failure.
	let placedDb = false;
	let placedBundle = false;
	try {
		const source = new Database(dbPath, { readonly: true, strict: true });
		try {
			source.run("PRAGMA busy_timeout=5000");
			// A file that is not a database fails here as SQLite's own error, apart from a snapshot that failed.
			source.query("PRAGMA schema_version").get();
			try {
				source.query("VACUUM INTO ?").run(tmp);
			} catch (error) {
				throw new BackupError("vacuum_failed", error instanceof Error ? error.message : String(error));
			}
		} finally {
			source.close();
		}
		chmodSync(tmp, 0o600);
		fsyncFile(tmp);

		const sidecar = ["-wal", "-shm", "-journal"].map((suffix) => `${tmp}${suffix}`).find((path) => existsSync(path));
		if (sidecar !== undefined) throw new BackupError("not_self_contained", sidecar);

		const copy = new Database(tmp, { readonly: true, strict: true });
		let check: string;
		try {
			check = (copy.query("PRAGMA quick_check").get() as { quick_check?: string } | undefined)?.quick_check ?? "";
		} finally {
			copy.close();
		}
		if (check !== "ok") throw new BackupError("integrity_check_failed", `quick_check=${check}`);

		bundle =
			options.skipBundle === true
				? undefined
				: createPendingBundle(
						homeDir,
						backupsDir,
						stamp,
						options.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES,
						options.tarBin ?? "tar",
						options.tarCreateTimeoutMs ?? TAR_CREATE_TIMEOUT_MS,
						options.tarListTimeoutMs ?? TAR_LIST_TIMEOUT_MS,
					);
		placeFile(tmp, target);
		placedDb = true;
		if (bundle !== undefined) {
			placeFile(bundle.tmp, bundle.target);
			placedBundle = true;
		}
		fsyncPath(backupsDir);
	} catch (error) {
		for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(`${tmp}${suffix}`, { force: true });
		if (bundle !== undefined) rmSync(bundle.tmp, { force: true });
		// A placed target without its bundle or stamp is a newest-mtime file that would fake a good backup, so
		// this run's own placed files go too — but never a target another run placed.
		if (placedDb) rmSync(target, { force: true });
		if (bundle !== undefined && placedBundle) rmSync(bundle.target, { force: true });
		throw error;
	}

	// A concurrent run can no longer delete this run's placed targets, but a prune (or an operator) still could:
	// a vanished target is a BackupError, never a raw ENOENT, and no stamp is written for a missing file.
	// The stats are guarded (`throwIfNoEntry: false`), so they are the check themselves: a delete between placement and this point reports `backup_vanished`, not a raw ENOENT from an unguarded stat.
	// With no bundle the target's stat stands in, so the check below stays one shape.
	const targetStat = statSync(target, { throwIfNoEntry: false });
	const bundleStat = bundle === undefined ? targetStat : statSync(bundle.target, { throwIfNoEntry: false });
	if (targetStat === undefined || bundleStat === undefined) throw new BackupError("backup_vanished", target);
	const bytes = targetStat.size;
	const sha256 = sha256File(target);
	const bundleBytes = bundle === undefined ? undefined : bundleStat?.size;
	const bundleSha256 = bundle === undefined ? undefined : sha256File(bundle.target);
	const bundleName = bundle === undefined ? undefined : bundle.target.split("/").pop();
	let stampPath: string | undefined;
	if (options.skipBundle !== true) {
		try {
			const bundlePart =
				bundle === undefined ? "" : ` bundle=${bundleName} bundle_bytes=${bundleBytes} bundle_sha256=${bundleSha256}`;
			stampPath = writeFileAtomic(
				join(backupsDir, STAMP_FILE),
				`ts=${now.toISOString()} file=${target.split("/").pop()} bytes=${bytes} sha256=${sha256} integrity=ok check=quick_check${bundlePart}\n`,
				PRIVATE_DURABLE,
			);
		} catch (error) {
			// Without their stamp only this run's own placed files are leftovers, never another run's backup.
			if (placedDb) rmSync(target, { force: true });
			if (bundle !== undefined && placedBundle) rmSync(bundle.target, { force: true });
			throw error;
		}
	}

	const removed =
		keep > 0 ? pruneBackups(backupsDir, keep, bundle === undefined ? target : [target, bundle.target]) : [];
	const kept = readdirSync(backupsDir)
		.filter((name) => BACKUP_FILE_PATTERN.test(name))
		.sort()
		.reverse()
		.map((name) => join(backupsDir, name));

	// Here, not in the callers: the daemon's first-install backup has no other way to its log.
	const skipped = bundle?.skipped ?? [];
	for (const name of skipped)
		process.stderr.write(`backup skipped path=${escapeControl(name)} reason=deleted_while_reading\n`);

	return {
		file: target,
		bytes,
		sha256,
		bundle: bundle?.target,
		bundleBytes,
		bundleSha256,
		stamp: stampPath,
		kept,
		removed,
		skipped,
	};
}

/**
 * Day retention for one kind of daily file (`pattern`), shared by the local prune and the off-site pass. A day is
 * the `YYYYMMDD` of the name's stamp (no time zone conversion). The base day is the day of the `protect` names (the
 * files this run made) - or, without one, the newest stamp's day - and every file of it stays; the other `keep - 1`
 * newest days keep only their latest file, so a clock that stepped back (future-dated names) cannot shrink the run's
 * own day. Returns the names to delete, newest name first; names outside `pattern` and `protect` are never in it.
 */
export function retentionDoomed(
	names: readonly string[],
	keep: number,
	protect: readonly string[],
	pattern: RegExp,
): string[] {
	const daily = names.filter((name) => pattern.test(name));
	daily.sort().reverse();
	const dayOf = (name: string) => name.match(/(\d{8})-\d{6}/)?.[1] ?? "";
	const baseDays = new Set(protect.filter((name) => pattern.test(name)).map(dayOf));
	if (baseDays.size === 0) {
		// A run that skipped this kind (skipBundle) still anchors on its other files' day - but only when this kind
		// really has files of that day, so a day without any does not eat one of the `keep` days.
		const dailyDays = new Set(daily.map(dayOf));
		for (const name of protect) if (dailyDays.has(dayOf(name))) baseDays.add(dayOf(name));
	}
	if (baseDays.size === 0 && daily[0] !== undefined) baseDays.add(dayOf(daily[0]));
	const otherDays = [...new Set(daily.map(dayOf))].filter((day) => !baseDays.has(day));
	const keptDays = new Set(otherDays.slice(0, Math.max(0, keep - baseDays.size)));
	// A protected name's day is a base day, so protect is never doomed; daily is newest-first, so the first name
	// seen of a kept day is its latest.
	return daily.filter((name) => {
		const day = dayOf(name);
		if (baseDays.has(day)) return false;
		if (keptDays.delete(day)) return false;
		return true;
	});
}

/**
 * Applies `retentionDoomed` to the db snapshots and the bundles separately (`keep` days per kind, `protect` = the
 * absolute paths this run made), deleting newest-first by name. The patterns only match the timestamped daily
 * names, so manual copies (`jabbu-pre-upgrade-…db`, `.bak-…`) and the stamp are never touched. The files the success
 * stamp names stay too, whatever their day: `backup_age` and doctor judge the backup by them, and a `skipBundle` run
 * later the same day would otherwise push them out.
 */
export function pruneBackups(backupsDir: string, keep: number, protect: string | readonly string[]): string[] {
	const guarded = (typeof protect === "string" ? [protect] : protect).map((path) => basename(path));
	const entries = readdirSync(backupsDir, { withFileTypes: true });
	const names = entries.filter((e) => e.isFile()).map((e) => e.name);
	const stamped = readStamp(backupsDir);
	const removed: string[] = [];
	const remove = (path: string): void => {
		try {
			rmSync(path, { recursive: true, force: true });
			removed.push(path);
		} catch {
			// retention is best effort: the new backup is already verified and stamped
		}
	};
	for (const kind of [BACKUP_FILE_PATTERN, BUNDLE_FILE_PATTERN])
		for (const name of retentionDoomed(names, keep, guarded, kind))
			if (name !== stamped?.file && name !== stamped?.bundle) remove(join(backupsDir, name));
	// `pre-restore-*` generations are directories, so the file retention above never sees them: keep the newest few.
	const preRestore = entries
		.filter((e) => e.isDirectory() && PRE_RESTORE_PATTERN.test(e.name))
		.map((e) => e.name)
		.sort()
		.reverse();
	for (const name of preRestore.slice(PRE_RESTORE_KEEP)) remove(join(backupsDir, name));
	return removed;
}

export interface StampInfo {
	/** ISO timestamp parsed from the stamp content; falls back to the file mtime. */
	ts: Date;
	file: string | undefined;
	bytes: number | undefined;
	sha256: string | undefined;
	/** Bundle fields (present once a backup also wrote a verified sessions+config bundle). */
	bundle: string | undefined;
	bundleBytes: number | undefined;
	bundleSha256: string | undefined;
}

/** Reads the success stamp written by `runBackup`; `undefined` when it does not exist or is unreadable. */
export function readStamp(backupsDir: string, name: string = STAMP_FILE): StampInfo | undefined {
	const stamp = readStampFields(join(backupsDir, name));
	if (stamp === undefined) return undefined;
	const { fields, ts } = stamp;
	return {
		ts,
		file: fields.get("file"),
		bytes: fields.get("bytes") === undefined ? undefined : Number(fields.get("bytes")),
		sha256: fields.get("sha256"),
		bundle: fields.get("bundle"),
		bundleBytes: fields.get("bundle_bytes") === undefined ? undefined : Number(fields.get("bundle_bytes")),
		bundleSha256: fields.get("bundle_sha256"),
	};
}
