import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readSchemaVersion } from "../store/schema-version";
import { shellPathArg } from "./apply-shell-arg";
import { runRestore } from "./restore";
import type { Runner, RunResult } from "./run-types";

/** How long `systemctl stop` gets before the db restore (the limit apply uses for systemctl). */
const STOP_TIMEOUT_MS = 120_000;

/** Whether the code rollback's ledger is safe to restart on, and what happened to it. */
export interface RollbackDbResult {
	ok: boolean;
	detail: string;
}

/** What `restoreLedgerForRollback` needs: a command runner and the snapshot restore (`runRestore` path). */
export interface RollbackDbDeps {
	run: Runner;
	restoreBackup?: (backupFile: string) => Promise<RollbackDbResult>;
}

/** `PRAGMA user_version` of a ledger or its backup (read-only); undefined when there is no readable one. */
function readDbVersion(path: string): number | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const db = new Database(path, { readonly: true });
		try {
			return readSchemaVersion(db);
		} finally {
			db.close();
		}
	} catch {
		return undefined; // unreadable ledger: the caller rolls back as before, the restart decides
	}
}

/** The `SCHEMA_VERSION` in the text of `src/store/schema-version.ts`; undefined when it names none. */
function parseSchemaVersion(source: string): number | undefined {
	const match = /SCHEMA_VERSION\s*=\s*(\d+)/.exec(source);
	return match?.[1] === undefined ? undefined : Number(match[1]);
}

/** The `SCHEMA_VERSION` the checked-out code stamps; undefined when the file is absent or unparsable. */
function readCheckoutSchemaVersion(repoDir: string): number | undefined {
	try {
		return parseSchemaVersion(readFileSync(join(repoDir, "src", "store", "schema-version.ts"), "utf8"));
	} catch {
		return undefined; // a checkout without the file rolls back as before
	}
}

/**
 * Why the code must not go back to `commit`, read before anything moves: the ledger is newer than the schema that
 * commit opens, and no backup of this apply is old enough to put back (an earlier apply migrated the ledger and never
 * recorded a new head.last-good, so this apply's own snapshot is as new as the ledger). Undefined when the ledger
 * opens there, when the backup can be restored, and when a version cannot be read (the rollback goes on as before).
 */
export async function ledgerBlocksRollback(
	git: (...args: string[]) => Promise<RunResult>,
	homeDir: string,
	commit: string,
	backupFile: string | undefined,
): Promise<string | undefined> {
	const ledger = readDbVersion(join(homeDir, "jabbu.db"));
	if (ledger === undefined) return undefined;
	const shown = await git("show", `${commit}:src/store/schema-version.ts`);
	const code = shown.code === 0 ? parseSchemaVersion(shown.stdout) : undefined;
	if (code === undefined || ledger <= code) return undefined;
	const newer = `원장 스키마 v${ledger}가 되돌릴 코드 ${commit.slice(0, 7)}의 v${code}보다 새것`;
	if (backupFile === undefined || !existsSync(backupFile)) return `${newer}인데 되돌릴 백업이 없음`;
	const backup = readDbVersion(backupFile);
	if (backup === undefined || backup <= code) return undefined;
	return `${newer}이고 이번 백업도 v${backup}라 그 코드로 열리지 않음`;
}

/** The manual recovery for a ledger newer than the rolled-back code: `jabbu-pocket restore <backup>`. */
function restoreCommand(backupFile: string | undefined): string {
	return backupFile === undefined
		? "jabbu-pocket restore <backup db>"
		: `jabbu-pocket restore ${shellPathArg(backupFile)}`;
}

/**
 * Before the code rollback restarts onto head.last-good: the new code already migrated the ledger, so a
 * schema-bumping release would restart old code onto a ledger it refuses (`newer_schema`) and stay down. When the
 * ledger is newer than the rolled-back code's schema, stop the daemon, restore the pre-apply snapshot, and only
 * then let the caller restart. Nothing to do (no ledger, unreadable versions, ledger not newer) is ok with an
 * empty detail; a restore that cannot run fails fast and names the manual restore command.
 */
export async function restoreLedgerForRollback(
	deps: RollbackDbDeps,
	home: { homeDir: string; repoDir: string; unit: string },
	backupFile: string | undefined,
): Promise<RollbackDbResult> {
	const ledgerVersion = readDbVersion(join(home.homeDir, "jabbu.db"));
	const rolledBackVersion = ledgerVersion === undefined ? undefined : readCheckoutSchemaVersion(home.repoDir);
	if (ledgerVersion === undefined || rolledBackVersion === undefined || ledgerVersion <= rolledBackVersion)
		return { ok: true, detail: "" };
	const note = `ledger schema v${ledgerVersion} > rolled-back code v${rolledBackVersion}: db restore first`;
	if (backupFile === undefined)
		return {
			ok: false,
			detail: `${note}; no pre-apply backup in the receipt — restore by hand: ${restoreCommand(undefined)}`,
		};
	if (deps.restoreBackup === undefined)
		return {
			ok: false,
			detail: `${note}; db restore unavailable in this apply — restore by hand: ${restoreCommand(backupFile)}`,
		};
	const stopped = await deps.run(["systemctl", "--user", "stop", home.unit], { timeoutMs: STOP_TIMEOUT_MS });
	if (stopped.code !== 0)
		return {
			ok: false,
			detail: `${note}; systemctl stop rc=${stopped.code}: ${stopped.stderr.trim()} — restore by hand: ${restoreCommand(backupFile)}`,
		};
	const restored = await deps.restoreBackup(backupFile);
	if (!restored.ok)
		return {
			ok: false,
			detail: `${note}; db restore failed: ${restored.detail} — restore by hand: ${restoreCommand(backupFile)}`,
		};
	return { ok: true, detail: `${note}; db restored from ${backupFile}: ${restored.detail}` };
}

/**
 * The `restoreBackup` an apply wires in (`homeDeps`): the pre-apply snapshot through the `runRestore` install
 * path. The daemon is already stopped by then, so the probe finds nothing listening.
 */
export async function restoreBackupFile(
	homeDir: string,
	probeDaemon: () => Promise<unknown>,
	backupFile: string,
): Promise<RollbackDbResult> {
	try {
		await runRestore({ homeDir, source: backupFile, yes: true, probeDaemon });
		return { ok: true, detail: `db restored from ${backupFile}` };
	} catch (error) {
		return { ok: false, detail: error instanceof Error ? error.message : String(error) };
	}
}
