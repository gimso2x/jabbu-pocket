import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
// Registers the ledger constructors Store calls; without it opening a store fails.
import "../monitors/store-ledgers";
import { openBotStore } from "../core/origin";
import { findUntrustedSchemaObjects } from "../sqlite-mode";
import { newerSchemaMessage, readSchemaVersion, SCHEMA_VERSION } from "../store/schema-version";
import { errorCode } from "./apply-lock";

export type RestoreErrorCode =
	| "bad_source"
	| "daemon_running"
	| "newer_schema"
	| "integrity_check_failed"
	| "migration_failed"
	| "disk_full"
	| "restore_failed";

export class RestoreError extends Error {
	readonly code: RestoreErrorCode;

	constructor(code: RestoreErrorCode, detail: string) {
		super(`${code}: ${detail}`);
		this.name = "RestoreError";
		this.code = code;
	}
}

/** Core ledger tables every jabbu db has: a restore source without them is not a jabbu ledger. */
const REQUIRED_TABLES = ["origins", "inbound", "deliveries"] as const;

/**
 * Verifies a temp copy of a restore source before any file moves: the newer-schema refusal, `PRAGMA quick_check`,
 * the required tables, and — the check `install()` used to skip — a throwaway open with this checkout's code, schema
 * migration included. A ledger the current code cannot migrate (an old backup whose schema-9 rename collides, a row
 * outside a widened CHECK) is refused here instead of bricking the next daemon start. The migration check opens a
 * throwaway copy, never the install copy: migrating the install copy would stamp it at this code's version, and a
 * rollback restore must hand old code a ledger at the backup's own version (U1).
 */
export function verifyRestoreCopy(path: string, timezone: string): void {
	const copy = new Database(path, { readonly: true, strict: true });
	let check: string;
	let missing: string[];
	let untrusted: Array<{ type: string; name: string }>;
	let copyVersion: number;
	try {
		copy.run("PRAGMA trusted_schema = OFF");
		copyVersion = readSchemaVersion(copy);
		check = (copy.query("PRAGMA quick_check").get() as { quick_check?: string } | undefined)?.quick_check ?? "";
		// quick_check passes an empty file and any foreign sqlite db alike; the daemon would not start on either.
		const tables = new Set(
			(copy.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
				(row) => row.name,
			),
		);
		missing = REQUIRED_TABLES.filter((table) => !tables.has(table));
		untrusted = findUntrustedSchemaObjects(copy);
	} catch (error) {
		throw new RestoreError("integrity_check_failed", error instanceof Error ? error.message : String(error));
	} finally {
		copy.close();
	}
	if (copyVersion > SCHEMA_VERSION) {
		throw new RestoreError("newer_schema", newerSchemaMessage(copyVersion).replace(/^newer_schema: /, ""));
	}
	if (check !== "ok") throw new RestoreError("integrity_check_failed", `quick_check=${check}`);
	if (missing.length > 0) {
		throw new RestoreError(
			"integrity_check_failed",
			`not a jabbu ledger: missing table${missing.length > 1 ? "s" : ""} ${missing.join(", ")}`,
		);
	}
	if (untrusted.length > 0) {
		throw new RestoreError(
			"integrity_check_failed",
			`untrusted sqlite schema objects: ${untrusted.map((obj) => `${obj.type}:${obj.name}`).join(", ")}`,
		);
	}
	// Same shape as apply's checkBackupMigrates: a throwaway copy opened with this checkout's code, discarded after.
	// The scratch lives next to the copy being checked (same filesystem, the home's headroom), never in os.tmpdir():
	// on this VM /tmp is a 512 MB tmpfs, and a ledger bigger than its free space failed the check as a migration
	// failure when it was only out of disk.
	const dir = mkdtempSync(join(dirname(path), "jabbu-restore-migrate-"));
	try {
		const scratch = join(dir, "jabbu.db");
		copyFileSync(path, scratch);
		openBotStore(scratch, { now: () => Date.now() }, timezone).close();
	} catch (error) {
		throw migrationCheckError(error);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Maps a migration-check failure to the error it reports: disk exhaustion is not a broken backup. */
export function migrationCheckError(error: unknown): RestoreError {
	const detail = error instanceof Error ? error.message : String(error);
	if (errorCode(error) === "ENOSPC")
		return new RestoreError("disk_full", `not enough disk space to verify the backup: ${detail}`);
	return new RestoreError("migration_failed", `this code cannot open the backup: ${detail}`);
}

/**
 * Maps an `install()` failure to the error it reports: disk exhaustion while copying the ledger in is not a broken
 * backup either — the migration check maps the same condition the same way (`migrationCheckError`), and the operator
 * needs to hear "the disk is full" rather than "the backup is broken". A `RestoreError` keeps its own code;
 * anything else becomes `restore_failed`. The rollback suffix rides along either way.
 */
export function installError(error: unknown, rollback: string): RestoreError {
	const detail = error instanceof Error ? error.message : String(error);
	if (errorCode(error) === "ENOSPC")
		return new RestoreError("disk_full", `not enough disk space to restore the backup: ${detail}${rollback}`);
	return new RestoreError(error instanceof RestoreError ? error.code : "restore_failed", `${detail}${rollback}`);
}
