// `jabbu-pocket check-backup-migrates <backup> [--home <dir>]`: exit 0 when this checkout's code can open the
// ledger snapshot (schema migration included). apply spawns it in a fresh process when HEAD moved after preflight:
// this process loaded its modules before the merge, so an in-process check would test the old code.
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
// Registers the ledger constructors Store calls; without it opening a store fails.
import "../monitors/store-ledgers";
import { openBotStore } from "../core/origin";
import { BackupUnusableError, findBun, isExecutableFile, SYSTEMCTL_TIMEOUT_MS, spawnRunner } from "../ops/apply";
import { findUntrustedSchemaObjects } from "../sqlite-mode";
import { CHECK_BACKUP_MIGRATES_USAGE } from "./usage";

/** Checkout holding this file's `src/main.ts` (src/cli/check-backup-migrates.ts → repo root). */
const REPO_DIR = resolve(import.meta.dir, "..", "..");

/**
 * Opens a throwaway copy of the snapshot with this checkout's code, schema migration included. A ledger the new code
 * cannot migrate fails the backup step, with nothing drained or restarted (apply 20261120-153002 found out only in the
 * restarted daemon: a crash loop, then the code rollback).
 */
export function checkBackupMigrates(backupFile: string): void {
	// The scratch lives next to the backup file (same filesystem, the home's headroom), never in os.tmpdir():
	// on this VM /tmp is a 512 MB tmpfs, and a ledger bigger than its free space failed the check as a migration
	// failure when it was only out of disk. Same shape as restore's `verifyRestoreCopy`.
	const dir = mkdtempSync(join(dirname(backupFile), "jabbu-apply-schema-"));
	try {
		const copy = join(dir, "jabbu.db");
		copyFileSync(backupFile, copy);
		const readonly = new Database(copy, { readonly: true, strict: true });
		try {
			readonly.run("PRAGMA trusted_schema = OFF");
			const untrusted = findUntrustedSchemaObjects(readonly);
			if (untrusted.length > 0) {
				throw new Error(
					`untrusted sqlite schema objects: ${untrusted.map((obj) => `${obj.type}:${obj.name}`).join(", ")}`,
				);
			}
		} finally {
			readonly.close();
		}
		openBotStore(copy, { now: () => Date.now() }).close();
	} catch (error) {
		throw new BackupUnusableError(
			backupFile,
			`this code cannot open the ledger snapshot: ${error instanceof Error ? error.message : error}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Runs `checkBackupMigrates` in a fresh process, for a backup taken with other code than the one the daemon is about to
 * load. Rejects with `BackupUnusableError` when that code cannot open the snapshot.
 */
export async function revalidateBackup(homeDir: string, pathEnv: string, backupFile: string): Promise<void> {
	const bun = findBun(pathEnv, isExecutableFile);
	if (bun === undefined) throw new Error(`bun을 PATH에서 찾지 못했습니다(${pathEnv})`);
	const checked = await spawnRunner(
		[bun, join(REPO_DIR, "src", "main.ts"), "check-backup-migrates", backupFile, "--home", homeDir],
		{ env: { PATH: pathEnv }, timeoutMs: SYSTEMCTL_TIMEOUT_MS },
	);
	if (checked.code === 0) return;
	const cause = checked.stderr.trim().split("\n").at(0) ?? "";
	throw new BackupUnusableError(backupFile, `the new code cannot open the ledger snapshot: ${cause}`);
}

/** Runs `checkBackupMigrates` and reports the outcome as an exit code (0 opens, 1 cannot, 2 usage). */
export function checkBackupMigratesCommand(args: string[]): number {
	// `--home` is still accepted and still passed by `revalidateBackup`: an apply of either version may spawn a
	// checkout of the other, and the check itself no longer reads the home.
	const { values, positionals } = parseArgs({
		args,
		options: { home: { type: "string" }, help: { type: "boolean" } },
		allowPositionals: true,
	});
	// `--help` takes no arguments: `check-backup-migrates --help extra` used to print usage and exit 0.
	if (values.help === true && positionals.length > 0) {
		process.stderr.write("check-backup-migrates: --help takes no arguments\n");
		return 2;
	}
	if (values.help === true) {
		process.stdout.write(`usage:\n${CHECK_BACKUP_MIGRATES_USAGE}`);
		return 0;
	}
	const [backupFile] = positionals;
	if (backupFile === undefined || positionals.length > 1) {
		process.stderr.write("check-backup-migrates: <backup> is required\n");
		return 2;
	}
	try {
		checkBackupMigrates(backupFile);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
	return 0;
}
