import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { BACKUP_FILE_PATTERN } from "./backup";
import { RestoreError } from "./restore-verify";

/**
 * Maps the CLI argument to the backup file: a daily name (or `backups/<name>`) inside the home, or an absolute file.
 * A filesystem failure that is not "missing" (ELOOP, ENOTDIR, EACCES, …) is a `bad_source`, not a raw Node error:
 * the CLI only knows how to report a `RestoreError`.
 */
export function resolveRestoreSource(homeDir: string, source: string): string {
	const backupsDir = join(homeDir, "backups");
	let path: string;
	// As given: folding `link/..` as text names another file than the one the kernel opens.
	if (isAbsolute(source)) path = source;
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
	let stat: ReturnType<typeof statSync> | undefined;
	try {
		stat = statSync(path, { throwIfNoEntry: false });
	} catch (error) {
		throw new RestoreError(
			"bad_source",
			`${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (stat === undefined) throw new RestoreError("bad_source", `${path} does not exist`);
	if (!stat.isFile()) throw new RestoreError("bad_source", `${path} is not a regular file`);
	// A hard link hides where its other names live, and a live ledger's -wal sits beside one of those: refuse it.
	if (stat.nlink > 1)
		throw new RestoreError("bad_source", `${path} is a hard link (${stat.nlink} names): copy the backup file first`);
	// A -wal or -journal next to the source means a live or crashed ledger, not a self-contained backup: copying only
	// the main file would silently drop (or half-apply) its newest pages. A symlink is checked at its real path too.
	let real: string;
	try {
		real = realpathSync.native(path);
	} catch (error) {
		throw new RestoreError(
			"bad_source",
			`${path} cannot be resolved: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	for (const sidecar of new Set([path, real].flatMap((p) => [`${p}-wal`, `${p}-journal`])))
		if (existsSync(sidecar))
			throw new RestoreError(
				"bad_source",
				`${sidecar} exists: the source is not a self-contained backup (checkpoint it or use a backup file)`,
			);
	return path;
}
