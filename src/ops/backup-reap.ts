import { readdirSync, rmSync, type Stats, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Temp names a backup run mints in `backups/`: the db snapshot (`jabbu-<stamp>.db.tmp-<uuid>`), the bundle
 * (`jabbu-bundle-<stamp>.tar.gz.tmp-<uuid>`), the success stamp (`last-backup.ok.tmp-<uuid>`), and the db tmp's
 * `-wal`/`-shm`/`-journal` sidecars. Only a full UUID matches, so look-alikes like `.tmp-abc` are never reaped.
 * A restore run mints the same shape next to the ledger (`jabbu.db.restore-<uuid>.tmp`, r57 F1): a killed restore
 * never runs its `catch` cleanup, so its full-size copy (+sidecars) is reaped by the same rule.
 * Migration-check scratch dirs (`jabbu-apply-schema-*` next to a backup, `jabbu-restore-migrate-*` next to the
 * ledger) are reaped by the same rule: a killed check never runs its `finally` cleanup, so the full-size copies
 * would otherwise accumulate unboundedly (r43 F7).
 */
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const STALE_TMP_PATTERN = new RegExp(
	`^jabbu-(?:bundle-\\d{8}-\\d{6}\\.tar\\.gz|\\d{8}-\\d{6}\\.db)\\.tmp-${UUID}(-wal|-shm|-journal)?$|^last-backup\\.ok\\.tmp-${UUID}$|^jabbu\\.db\\.restore-${UUID}\\.tmp(-wal|-shm|-journal)?$`,
);
const STALE_SCRATCH_PATTERN = /^jabbu-(?:apply-schema|restore-migrate)-[A-Za-z0-9]+$/;
/**
 * A tmp older than this cannot belong to a live run: the documented kill paths cap a run at 10 minutes (the backup
 * service's `TimeoutStartSec`, the boot backup's timeout), and a manual run rewrites its tmp throughout — an hour
 * leaves a wide margin. A younger tmp might be a concurrent run's, so it is left alone.
 */
const STALE_TMP_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Deletes the temp files a killed backup left in `backupsDir`: a run that dies — service timeout, boot-backup
 * timeout, daemon stop, power loss — never runs its cleanup, and `pruneBackups` only matches the timestamped daily
 * names, so the orphans would accumulate unboundedly. Runs at the start of `runBackup` (and of `runRestore`, for
 * the restore tmp beside the ledger — r57 F1), before the run mints its own tmp. Best effort — an entry that
 * cannot be removed is left for the next run, and a failure to list the directory never fails the backup.
 * Returns the removed paths.
 */
export function reapStaleBackupTmps(backupsDir: string, now: number = Date.now()): string[] {
	let names: string[];
	try {
		names = readdirSync(backupsDir);
	} catch {
		return [];
	}
	const removed: string[] = [];
	for (const name of names) {
		if (!STALE_TMP_PATTERN.test(name) && !STALE_SCRATCH_PATTERN.test(name)) continue;
		const path = join(backupsDir, name);
		let stat: Stats | undefined;
		try {
			stat = statSync(path, { throwIfNoEntry: false });
		} catch {
			continue;
		}
		if (stat === undefined || now - stat.mtimeMs <= STALE_TMP_MAX_AGE_MS) continue;
		try {
			rmSync(path, { recursive: true, force: true });
			removed.push(path);
		} catch {
			// Best effort: the next backup retries.
		}
	}
	return removed;
}
