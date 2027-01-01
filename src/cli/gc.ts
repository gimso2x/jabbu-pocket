import { join } from "node:path";
import { parseArgs } from "node:util";
import { escapeControl } from "../escape-control";
import { readStamp } from "../ops/backup";
import { DEFAULT_SESSION_RETENTION_DAYS, gcSessions } from "../ops/gc";
import { backupCommand } from "./backup";
import { command, out, unreadableDatabase } from "./command";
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
export const gcCommand = command(async (args: string[], homeDir: string) => {
	const { values } = parseArgs({
		args,
		options: { "dry-run": { type: "boolean" }, "after-backup": { type: "boolean" } },
	});
	if (!hasHomeDatabase("gc", homeDir)) return 1;
	const dryRun = values["dry-run"] === true;
	const retentionDays = loadConfigIfPresent(homeDir)?.sessionRetentionDays ?? DEFAULT_SESSION_RETENTION_DAYS;
	const now = Date.now();
	if (values["after-backup"] === true && !dryRun && !justBackedUp(homeDir, now)) {
		const code = await backupCommand([], homeDir);
		if (code !== 0) return code;
	}
	const result = gcSessions({ homeDir, retentionDays, now, dryRun });
	const verb = dryRun ? "would_remove" : "removed";
	const { ledgerRemoved: rows } = result;
	for (const [what, field, removed] of [
		["", "path", result.removed],
		["thread_", "origin", result.threadOriginsRemoved],
		["monitor_", "origin", result.monitorOriginsRemoved],
		["lane_artifacts_", "path", result.laneArtifactsRemoved],
		["apply_receipt_", "name", result.applyReceiptsRemoved],
		["session_backup_", "name", result.sessionBackupsRemoved],
		["stale_tmp_", "path", result.staleAtomicTmpsRemoved],
	] as const)
		for (const value of removed) out(`gc ${what}${verb} ${field}=${escapeControl(value)}`);
	const counts = {
		[verb]: result.removed.length,
		retained: result.retained.length,
		threads: result.threadOriginsRemoved.length,
		monitors: result.monitorOriginsRemoved.length,
		work: result.workOriginsRemoved.length,
		lane_artifacts: result.laneArtifactsRemoved.length,
		lane_artifacts_skipped: result.laneArtifactsSkipped.length,
		sessions_skipped: result.sessionsSkipped.length,
		apply_receipts: result.applyReceiptsRemoved.length,
		session_backups: result.sessionBackupsRemoved.length,
		stale_tmps: result.staleAtomicTmpsRemoved.length,
		alert_incidents: rows.alertIncidents,
		monitor_incidents: rows.monitorIncidents,
		board_posts: rows.boardPosts,
		board_reads: rows.boardReads,
		inbound: rows.inbound,
		inbound_orphans: rows.inboundOrphans,
		deliveries: rows.deliveries,
		monitor_events: rows.monitorEvents,
		monitor_slots: rows.monitorSlots,
		inbound_conflicts: rows.inboundConflicts,
	};
	const summary = Object.entries(counts).map(([name, count]) => `${name}=${count}`);
	out(`gc_done ${summary.join(" ")}`);
	return 0;
}, unreadableDatabase("gc"));
