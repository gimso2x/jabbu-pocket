import { parseArgs } from "node:util";
import { DEFAULT_SESSION_RETENTION_DAYS, gcSessions } from "../ops/gc";
import { gcRemoteSessions } from "../ops/gc-remote";
import { hasHomeDatabase, loadConfigIfPresent } from "./home-config";

/** `jabbu-pocket gc [--dry-run]`: removes what the retention windows have outlived and prints one line per removal. */
export async function gcCommand(args: string[], homeDir: string): Promise<number> {
	const { values } = parseArgs({ args, options: { "dry-run": { type: "boolean" } } });
	if (!hasHomeDatabase("gc", homeDir)) return 1;
	const dryRun = values["dry-run"] === true;
	const config = loadConfigIfPresent(homeDir, { checkTokens: false });
	const retentionDays = config?.sessionRetentionDays ?? DEFAULT_SESSION_RETENTION_DAYS;
	const now = Date.now();
	const result = gcSessions({ homeDir, retentionDays, now, dryRun });
	// The remote half runs after the local pass: a lane whose host cannot be reached is skipped, never fatal.
	const remote = await gcRemoteSessions({
		homeDir,
		dispatchHosts: config?.dispatchHosts,
		cutoff: now - retentionDays * 24 * 60 * 60 * 1000,
		dryRun,
	});
	const verb = dryRun ? "would_remove" : "removed";
	for (const path of result.removed) process.stdout.write(`gc ${verb} path=${path}\n`);
	for (const key of result.threadOriginsRemoved) process.stdout.write(`gc thread_${verb} origin=${key}\n`);
	for (const key of result.monitorOriginsRemoved) process.stdout.write(`gc monitor_${verb} origin=${key}\n`);
	for (const path of result.laneArtifactsRemoved) process.stdout.write(`gc lane_artifacts_${verb} path=${path}\n`);
	for (const name of result.applyReceiptsRemoved) process.stdout.write(`gc apply_receipt_${verb} name=${name}\n`);
	for (const name of result.sessionBackupsRemoved) process.stdout.write(`gc session_backup_${verb} name=${name}\n`);
	for (const path of remote.removed) process.stdout.write(`gc remote_${verb} path=${path}\n`);
	for (const path of remote.skipped) process.stdout.write(`gc remote_skipped path=${path}\n`);
	process.stdout.write(
		`gc_done ${verb}=${result.removed.length} retained=${result.retained.length} threads=${result.threadOriginsRemoved.length} monitors=${result.monitorOriginsRemoved.length} lane_artifacts=${result.laneArtifactsRemoved.length} lane_artifacts_skipped=${result.laneArtifactsSkipped.length} sessions_skipped=${result.sessionsSkipped.length} apply_receipts=${result.applyReceiptsRemoved.length} session_backups=${result.sessionBackupsRemoved.length} alert_incidents=${result.ledgerRemoved.alertIncidents} monitor_incidents=${result.ledgerRemoved.monitorIncidents} inbound=${result.ledgerRemoved.inbound} inbound_orphans=${result.ledgerRemoved.inboundOrphans} deliveries=${result.ledgerRemoved.deliveries} monitor_events=${result.ledgerRemoved.monitorEvents} monitor_slots=${result.ledgerRemoved.monitorSlots} inbound_conflicts=${result.ledgerRemoved.inboundConflicts} web_messages=${result.ledgerRemoved.webMessages}\n`,
	);
	process.stdout.write(
		`gc_remote_done ${verb}=${remote.removed.length} retained=${remote.retained.length} skipped=${remote.skipped.length}\n`,
	);
	return 0;
}
