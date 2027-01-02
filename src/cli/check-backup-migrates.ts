// `jabbu-pocket check-backup-migrates <backup> [--home <dir>]`: exit 0 when this checkout's code can open the
// ledger snapshot (schema migration included). apply spawns it in a fresh process when HEAD moved after preflight:
// this process loaded its modules before the merge, so an in-process check would test the old code.
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { attempt, errorMessage } from "../attempt";
import { BackupUnusableError, findBun, isExecutableFile, SYSTEMCTL_TIMEOUT_MS, spawnRunner } from "../ops/apply";
import { RestoreError, verifyRestoreCopy } from "../ops/restore-verify";
import { JABBU_BUN_FLAGS } from "../safety/prompt";
import { command, fail } from "./command";
import { CHECK_BACKUP_MIGRATES_USAGE } from "./usage";

/** Checkout holding this file's `src/main.ts` (src/cli/check-backup-migrates.ts → repo root). */
const REPO_DIR = resolve(import.meta.dir, "..", "..");

/**
 * Runs restore's `verifyRestoreCopy` on the snapshot (newer-schema refusal, quick_check, required tables, untrusted
 * schema objects, a throwaway open with this checkout's code, schema migration included). A ledger the new code
 * cannot use fails the backup step, with nothing drained or restarted (apply 20261120-153002 found out only in the
 * restarted daemon: a crash loop, then the code rollback). Disk exhaustion is reported as such, not as a broken
 * snapshot.
 */
export function checkBackupMigrates(backupFile: string): void {
	try {
		verifyRestoreCopy(backupFile);
	} catch (error) {
		throw new BackupUnusableError(
			backupFile,
			error instanceof RestoreError && error.code === "disk_full"
				? error.message
				: `this code cannot open the ledger snapshot: ${errorMessage(error)}`,
		);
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
		[bun, ...JABBU_BUN_FLAGS, join(REPO_DIR, "src", "main.ts"), "check-backup-migrates", backupFile, "--home", homeDir],
		{ env: { PATH: pathEnv }, timeoutMs: SYSTEMCTL_TIMEOUT_MS },
	);
	if (checked.code === 0) return;
	const cause = checked.stderr.trim().split("\n").at(0) ?? "";
	throw new BackupUnusableError(backupFile, `the new code cannot open the ledger snapshot: ${cause}`);
}

/** Runs `checkBackupMigrates` and reports the outcome as an exit code (0 opens, 1 cannot, 2 usage). */
export const checkBackupMigratesCommand = command((args: string[]) => {
	// `--home` is still accepted and still passed by `revalidateBackup`: an apply of either version may spawn a
	// checkout of the other, and the check itself no longer reads the home.
	const { values, positionals } = parseArgs({
		args,
		options: { home: { type: "string" }, help: { type: "boolean" } },
		allowPositionals: true,
	});
	// `--help` takes no arguments: `check-backup-migrates --help extra` used to print usage and exit 0.
	if (values.help === true && positionals.length > 0) fail("check-backup-migrates: --help takes no arguments", 2);
	if (values.help === true) {
		process.stdout.write(`usage:\n${CHECK_BACKUP_MIGRATES_USAGE}`);
		return 0;
	}
	const [backupFile] = positionals;
	if (backupFile === undefined || positionals.length > 1) fail("check-backup-migrates: <backup> is required", 2);
	attempt(
		() => checkBackupMigrates(backupFile),
		(error) => fail(errorMessage(error)),
	);
	return 0;
});
