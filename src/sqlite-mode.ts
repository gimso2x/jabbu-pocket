import type { Database } from "bun:sqlite";
import { closeSync, constants, fchmodSync, fstatSync, openSync } from "node:fs";

const SQLITE_SIDECARS = ["-wal", "-shm", "-journal"] as const;

function errnoCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: undefined;
}

/**
 * Ensures a file-backed SQLite database and any existing sidecars (`-wal`, `-shm`, `-journal`) exist as regular
 * files (never symlinks) with `0o600` permissions before SQLite opens the path, so SQLite copies `0o600` to any
 * newly created sidecars and never recovers a world-readable journal.
 */
export function prepareOwnerOnlySqlite(dbPath: string): void {
	if (process.platform === "win32" || dbPath === "" || dbPath === ":memory:" || dbPath.startsWith("file:")) return;
	let fd: number;
	try {
		fd = openSync(
			dbPath,
			constants.O_CREAT | constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
			0o600,
		);
	} catch (error) {
		if (errnoCode(error) === "ELOOP") throw new Error(`refusing to open symlink sqlite path: ${dbPath}`);
		throw error;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Error(`sqlite path is not a regular file: ${dbPath}`);
		if ((st.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
	} finally {
		closeSync(fd);
	}
	for (const suffix of SQLITE_SIDECARS) {
		const sidecar = `${dbPath}${suffix}`;
		let sidecarFd: number;
		try {
			sidecarFd = openSync(sidecar, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
		} catch (error) {
			const code = errnoCode(error);
			if (code === "ENOENT") continue;
			if (code === "ELOOP") throw new Error(`refusing to open symlink sqlite sidecar: ${sidecar}`);
			throw error;
		}
		try {
			const st = fstatSync(sidecarFd);
			if (st.isFile() && (st.mode & 0o777) !== 0o600) fchmodSync(sidecarFd, 0o600);
		} finally {
			closeSync(sidecarFd);
		}
	}
}

/**
 * Finds untrusted schema objects (triggers, views, and virtual tables) in `sqlite_master` so restore/migration
 * checks refuse a foreign or tampered archive before opening it with full code.
 */
export function findUntrustedSchemaObjects(db: Database): Array<{ type: string; name: string }> {
	const rows = db
		.query("SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger', 'view', 'table') ORDER BY type, name")
		.all() as Array<{ type: string; name: string; sql: string | null }>;
	return rows
		.filter(
			(row) => row.type === "trigger" || row.type === "view" || /^\s*create\s+virtual\s+table\b/i.test(row.sql ?? ""),
		)
		.map(({ type, name }) => ({ type, name }));
}
