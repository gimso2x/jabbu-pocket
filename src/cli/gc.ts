import { join } from "node:path";
import { parseArgs } from "node:util";
import { escapeControl } from "../escape-control";
import { readStamp } from "../ops/backup";
import { DEFAULT_SESSION_RETENTION_DAYS, type GcResult, gcSessions } from "../ops/gc";
import { backupCommand } from "./backup";
import { reportUnreadableDatabase } from "./db-error";
import { hasHomeDatabase, loadConfigIfPresent, lstatSafe } from "./home-config";

/** How old the last backup may be for `gc --after-backup` to prune on it; the timers run 15 minutes apart. */
const FRESH_BACKUP_MS = 60 * 60 * 1000;

/** Whether the last backup is recent, not dated in the future, and its files are still there. */
function justBackedUp(homeDir: string, now: number): boolean {
	const backupsDir = join(homeDir, "backups");
	const stamp = readStamp(backupsDir);
	if (stamp?.file === undefined) return false;
	const ageMs = now - stamp.ts.getTime();
	if (ageMs < 0 || ageMs > FRESH_BACKUP_MS) return false;
	// A home with nothing to bundle stamps no `bundle=`: that backup is complete without one.
	const files = stamp.bundle === undefined ? [stamp.file] : [stamp.file, stamp.bundle];
	return files.every((name) => lstatSafe(join(backupsDir, name))?.isFile() === true);
}

/**
 * `jabbu-pocket gc [--dry-run]`: removes what the retention windows have outlived and prints one line per removal.
 * `--after-backup` (the systemd unit's flag) prunes only what was just backed up: without a fresh backup it makes one
 * first, and when that fails it deletes nothing and returns the backup's exit code.
 */
export async function gcCommand(args: string[], homeDir: string): Promise<number> {
	const { values } = parseArgs({
		args,
		options: { "dry-run": { type: "boolean" }, "after-backup": { type: "boolean" } },
	});
	if (!hasHomeDatabase("gc", homeDir)) return 1;
	const dryRun = values["dry-run"] === true;
	const config = loadConfigIfPresent(homeDir, { checkTokens: false });
	const retentionDays = config?.sessionRetentionDays ?? DEFAULT_SESSION_RETENTION_DAYS;
	const now = Date.now();
	if (values["after-backup"] === true && !dryRun && !justBackedUp(homeDir, now)) {
		const code = await backupCommand([], homeDir);
		if (code !== 0) return code;
	}
	let result: GcResult;
	try {
		result = gcSessions({ homeDir, retentionDays, now, dryRun });
	} catch (error) {
		if (reportUnreadableDatabase(error, "gc")) return 1;
		throw error;
	}
	const verb = dryRun ? "would_remove" : "removed";
	for (const path of result.removed) process.stdout.write(`gc ${verb} path=${escapeControl(path)}\n`);
	for (const key of result.threadOriginsRemoved)
		process.stdout.write(`gc thread_${verb} origin=${escapeControl(key)}\n`);
	for (const key of result.monitorOriginsRemoved)
		process.stdout.write(`gc monitor_${verb} origin=${escapeControl(key)}\n`);
	for (const path of result.laneArtifactsRemoved)
		process.stdout.write(`gc lane_artifacts_${verb} path=${escapeControl(path)}\n`);
	for (const name of result.applyReceiptsRemoved)
		process.stdout.write(`gc apply_receipt_${verb} name=${escapeControl(name)}\n`);
	for (const name of result.sessionBackupsRemoved)
		process.stdout.write(`gc session_backup_${verb} name=${escapeControl(name)}\n`);
	process.stdout.write(
		`gc_done ${verb}=${result.removed.length} retained=${result.retained.length} threads=${result.threadOriginsRemoved.length} monitors=${result.monitorOriginsRemoved.length} work=${result.workOriginsRemoved.length} lane_artifacts=${result.laneArtifactsRemoved.length} lane_artifacts_skipped=${result.laneArtifactsSkipped.length} sessions_skipped=${result.sessionsSkipped.length} apply_receipts=${result.applyReceiptsRemoved.length} session_backups=${result.sessionBackupsRemoved.length} alert_incidents=${result.ledgerRemoved.alertIncidents} monitor_incidents=${result.ledgerRemoved.monitorIncidents} board_posts=${result.ledgerRemoved.boardPosts} board_reads=${result.ledgerRemoved.boardReads} inbound=${result.ledgerRemoved.inbound} inbound_orphans=${result.ledgerRemoved.inboundOrphans} deliveries=${result.ledgerRemoved.deliveries} monitor_events=${result.ledgerRemoved.monitorEvents} monitor_slots=${result.ledgerRemoved.monitorSlots} inbound_conflicts=${result.ledgerRemoved.inboundConflicts}\n`,
	);
	return 0;
}
