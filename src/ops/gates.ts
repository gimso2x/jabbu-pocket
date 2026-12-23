import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	configuredDiscordChannelIds,
	DISCORD_QUARANTINE_PREFIX,
	DISCORD_QUARANTINE_RETRY_MS,
	discordQuarantineKey,
} from "../channel/backfill";
import { failureNoticeBody, isProviderLimitFailureNotice } from "../channel/failure-notice";
import type { DiscordChannelConfig, JabbuConfig } from "../config";
import { currentBootId, holderAlive } from "../lock";
import { HEAD_STAGE_SQL, nextFireOf, PENDING_COUNT_SQL, toMonitor } from "../monitors/ledger";
import { MONITOR_BACKLOG_MAX } from "../monitors/spec";
import { checkOmpRuntimeSync } from "../omp/runtime-check";
import { formatLedgerErrorDetail } from "../store/sqlite-error";
import { localDay } from "../time";
import { hasTable } from "../turn/gc-ledger";
import { type HostLoadReader, hostPressure, type StatfsReader } from "../turn/host-resources";
import { DEFAULT_HOST_SESSION_CEILING } from "../turn/host-sessions";
import { APPLY_LOCK_FILE, parseApplyLock } from "./apply-lock";
import { readStamp } from "./backup";
import { defaultDiskPaths, diskGate, openLaneRepos } from "./disk-gate";
import { readFreeze, readUnfrozenAt } from "./freeze";
import { readSweepHeartbeat } from "./heartbeat";
import { type HeartbeatObserver, sweepStalledGate, WallElapsed } from "./heartbeat-clock";
import { OFFSITE_STAMP_FILE } from "./offsite";
import { readRegularText } from "./stamp";

/** Opening a FIFO in the ledger's place blocks forever, so the ledger is opened only after this passes. */
export function assertRegularLedger(dbPath: string): void {
	if (!statSync(dbPath).isFile()) throw new Error("ledger is not a regular file");
}

export * from "./gate-thresholds";

import {
	AMBIGUOUS_STUCK_MS,
	BACKUP_FUTURE_TOLERANCE_MS,
	BACKUP_MAX_AGE_MS,
	DELIVERY_OVERDUE_MS,
	DRAIN_ORPHANED_MS,
	INBOUND_CONFLICT_WINDOW_MS,
	INBOUND_STARVATION_MS,
	LANE_STUCK_MS,
	MONITOR_FAILURE_WINDOW_MS,
	MONITOR_OVERDUE_MS,
	ORIGIN_SILENT_MS,
	SOCKET_DOWN_MS,
	TURNS_FAILING_THRESHOLD,
	TURNS_FAILING_WINDOW_MS,
} from "./gate-thresholds";

/**
 * `unknown`: nothing to judge from (no heartbeat stamp, no ledger file — a home no daemon has run in). It is neither
 * health nor a failure: `jabbu-pocket gates` counts it apart and fails on it only with `--strict`, and the daemon's own
 * gate sweep keeps the previous state.
 */
export type GateState = "open" | "closed" | "unknown";

export interface Gate {
	name: string;
	state: GateState;
	detail: string;
}

export interface GatesOptions {
	homeDir: string;
	now: number;
	/** Configured omp executable; when set, the `omp_runtime` gate checks it can still host an RPC child. */
	ompExecutable?: string;
	/** True when config.json has an `offsite` target; only then does the `offsite_age` gate exist. */
	offsiteConfigured?: boolean;
	/** True when config.json has `channels.discord`; only then does the `discord_disconnected` gate exist. */
	discordConfigured?: boolean;
	/** Configured Discord text channel IDs whose unreadable-channel quarantine `discord_channels_unreadable` checks. */
	discordChannelIds?: readonly string[];
	/** Paths whose filesystems `disk_low` judges; default `defaultDiskPaths` plus open lane repos. */
	diskPaths?: string[];
	/** Repos of open lanes; their filesystems join the `disk_low` paths when `diskPaths` is unset (default: read from the ledger). */
	laneRepos?: string[];
	/** Config `ompProfile`: its agent dir joins the default `disk_low` paths. */
	ompProfile?: string;
	/** Test seam: filesystem stats per path (default `statfsSync`). */
	statfs?: StatfsReader;
	/** Test seam: load average, CPU count and /proc/meminfo for `host_pressure` (default this machine's). */
	hostLoad?: Partial<HostLoadReader>;
	/** Test seam: whether a pid runs, for `drain_orphaned` (default `pidAlive`). */
	isAlive?: (pid: number) => boolean;
	/** Test seam: a pid's start time (ms) for `drain_orphaned`'s reused-pid check (default: the `/proc` read). */
	startedAt?: (pid: number) => number | undefined;
	/**
	 * `costCap.dailyUsd` and the bot's zone (`config.timezone`, where "today" is). With a ceiling the `cost_cap` gate
	 * exists and opens while today's ledger total has reached it (a warning only); without
	 * one there is nothing to judge and no gate.
	 */
	dailyCap?: { usd: number; timezone: string };
	/** Host-wide omp session ceiling (`hostSessionCeiling`, resolved default 8): no gate of its own, a start-gate input the status views carry along. */
	hostSessionCeiling?: number;
	/** Optional stateful observer for wall-clock-jump-tolerant `sweep_stalled` checks across sweeps. */
	heartbeatObserver?: HeartbeatObserver | undefined;
	/** Test seam: monotonic clock reading (ms) paired with `heartbeatObserver`. */
	monoNow?: number | undefined;
	/**
	 * Elapsed time of ledger stamps for the window comparisons (r50 F7); defaults to the plain difference from `now`.
	 * The daemon's gate sweep passes its jump-guarded reading, so a wall step neither opens every 24h gate at once nor
	 * hides a stall; one-shot callers saw no earlier time and pass nothing. The `cost_cap` calendar day still reads raw `now`.
	 */
	elapsed?: WallElapsed | undefined;
}

/** The part of {@link GatesOptions} config.json decides. */
export type ConfigGateOptions = Pick<
	GatesOptions,
	| "ompExecutable"
	| "ompProfile"
	| "offsiteConfigured"
	| "discordConfigured"
	| "discordChannelIds"
	| "dailyCap"
	| "hostSessionCeiling"
>;

/**
 * The config-derived gate options. The daemon's gate sweep, `/status`, `jabbu-pocket status`/`gates`/`apply` and the
 * dashboard all build their gates from this, so a gate the sweep alerts on is never missing from a status view. A
 * db-only home (no config.json) gets none: no omp to check, no offsite target, no ceiling. `timezone` is where the
 * cost ceiling's "today" is: the config's own zone unless the caller (the dashboard's partial config) names it.
 */
export function gateOptionsFromConfig(
	config:
		| (Partial<
				Pick<
					JabbuConfig,
					"agent" | "ompExecutable" | "ompProfile" | "offsite" | "costCap" | "hostSessionCeiling" | "timezone"
				>
		  > & {
				/** Only `discord` presence and configured channel ids are read (the dashboard's config carries a partial `channels`). */
				channels?: { discord?: Partial<DiscordChannelConfig> | undefined } | undefined;
		  })
		| undefined,
	timezone: string | undefined = config?.timezone,
): ConfigGateOptions {
	if (config === undefined) return {};
	const dailyUsd = config.costCap?.dailyUsd;
	const discordChannelIds = configuredDiscordChannelIds(config.channels?.discord);
	return {
		...((config.agent ?? "omp") === "omp" && config.ompExecutable !== undefined
			? { ompExecutable: config.ompExecutable }
			: {}),
		...(config.ompProfile === undefined ? {} : { ompProfile: config.ompProfile }),
		offsiteConfigured: config.offsite !== undefined,
		discordConfigured: config.channels?.discord !== undefined,
		...(discordChannelIds.length > 0 ? { discordChannelIds } : {}),
		hostSessionCeiling: config.hostSessionCeiling ?? DEFAULT_HOST_SESSION_CEILING,
		...(dailyUsd === undefined || timezone === undefined ? {} : { dailyCap: { usd: dailyUsd, timezone } }),
	};
}

function gate(name: string, open: boolean, detail: string): Gate {
	return { name, state: open ? "open" : "closed", detail };
}

/** Gates judged from the ledger; all `unknown` while `jabbu.db` does not exist. */
const LEDGER_GATES = [
	"inbound_starved",
	"origin_silent",
	"deliveries_overdue",
	"deliveries_ambiguous_stuck",
	"lanes_stuck",
	"monitors_failed",
	"monitors_stalled",
	"turns_failing",
] as const;

// Ledger gates plus `cost_cap` and `ledger_unreadable`: the names the sweep drops from `unevaluated` when a sweep opens
// `ledger_unreadable` — absent ledger gates were never judged, not removed.
export const LEDGER_GATE_NAMES = new Set<string>([
	...LEDGER_GATES,
	"discord_channels_unreadable",
	"cost_cap",
	"ledger_unreadable",
]);

/** Every known gate `collectGates` can emit; the dashboard's `gateText` must have a real label for each. */
export const GATE_NAMES = [
	...LEDGER_GATES,
	"inbound_identity_conflicts",
	"backup_age",
	"offsite_age",
	"sweep_stalled",
	"discord_disconnected",
	"discord_channels_unreadable",
	"omp_runtime",
	"frozen",
	"ledger_unreadable",
	"disk_low",
	"host_pressure",
	"drain_orphaned",
	"cost_cap",
] as const;

/**
 * `drain_orphaned`: heartbeat says draining while `<home>/apply.lock` names a dead apply (draining keeps `origin_silent`
 * and `monitors_stalled` closed, so without this a stuck drain goes unseen). Only judged when draining or locked.
 */
function drainOrphanedGate(
	homeDir: string,
	heartbeat: ReturnType<typeof readSweepHeartbeat>,
	now: number,
	isAlive: ((pid: number) => boolean) | undefined,
	startedAtProbe: ((pid: number) => number | undefined) | undefined,
): Gate | undefined {
	const name = "drain_orphaned";
	let lockText: string | undefined;
	try {
		lockText = readRegularText(join(homeDir, APPLY_LOCK_FILE));
	} catch (error) {
		lockText = (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "";
	}
	if (heartbeat?.draining !== true && lockText === undefined) return undefined;
	if (heartbeat === undefined) return unknownGate(name, "stamp=missing");
	if (heartbeat.draining !== true) return gate(name, false, "draining=0");
	const holder = lockText === undefined ? undefined : parseApplyLock(lockText);
	if (holder === undefined) return gate(name, false, lockText === undefined ? "apply=none" : "apply_lock=unreadable");
	const startedAt = Date.parse(holder.startedAt);
	// A reused pid started after the lock was written, so it is not the holder (same check as apply-lock-wait).
	if (
		holderAlive(
			holder.pid,
			holder.bootId,
			isAlive,
			currentBootId(),
			Number.isNaN(startedAt) ? undefined : startedAt,
			startedAtProbe,
		)
	)
		return gate(name, false, `apply=${holder.stamp} running`);
	const minutes = Number.isNaN(startedAt) ? undefined : Math.max(0, Math.floor((now - startedAt) / 60_000));
	const orphaned = Number.isNaN(startedAt) || now - startedAt >= DRAIN_ORPHANED_MS;
	return gate(name, orphaned, `apply=${holder.stamp} pid=${holder.pid} gone minutes=${minutes ?? "unknown"}`);
}

function unknownGate(name: string, detail: string): Gate {
	return { name, state: "unknown", detail };
}

/** The ledger is opened read-only, so a database the daemon has not migrated yet may lack newer columns. */
function columnExists(db: Database, table: string, column: string): boolean {
	return (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

function scalar(db: Database, sql: string): number {
	const row = db.query(sql).get() as Record<string, number> | null;
	return row == null ? 0 : Number(Object.values(row)[0] ?? 0);
}

/** Today's `usage_daily` total (`src/turn/cost-cap.ts` keys it by the bot zone's day). */
function dailySpend(db: Database, day: string): number {
	const row = db.query("SELECT COALESCE(SUM(cost), 0) AS cost FROM usage_daily WHERE day = ?").get(day) as {
		cost: number;
	} | null;
	return row?.cost ?? 0;
}

/** Whether a fire now would be held by the overlap rule — the gate's read-only mirror of `MonitorLedger.claimSlot`: an owed predecessor for `skip`, a full backlog for either. */
function monitorHeldByOverlap(db: Database, monitor: { id: string; overlap: string }): boolean {
	if (!hasTable(db, "monitor_events")) return false;
	const head = db.query(HEAD_STAGE_SQL).get(monitor.id) as { stage: string } | null;
	if (head === null) return false;
	if (monitor.overlap === "skip" && head.stage !== "failed") return true;
	return ((db.query(PENDING_COUNT_SQL).get(monitor.id) as { n: number } | null)?.n ?? 0) >= MONITOR_BACKLOG_MAX;
}

/**
 * Enabled monitors whose next fire is 15+ minutes past. Closed while draining (drain stops monitor ticks), while frozen
 * (the freeze holds every monitor back on purpose; the `frozen` gate reports it) and for a heartbeat without the
 * `draining` field (a daemon older than this gate: ops-check runs the new CLI against it). Unknown without a stamp. A fire the freeze held back
 * counts as due at the unfreeze (`thawedAt`), so it only opens if it still has not fired 15 minutes after it.
 * An `at` one-shot held by its own queue (see `monitorHeldByOverlap`) is waiting on purpose, not stalled, so it never counts.
 * How long a fire is overdue is judged on the jump-guarded `elapsed`.
 */
function monitorsStalled(
	db: Database,
	heartbeat: ReturnType<typeof readSweepHeartbeat>,
	elapsed: WallElapsed,
	frozen: boolean,
	thawedAt: number | undefined,
): Gate {
	const name = "monitors_stalled";
	if (heartbeat === undefined) return unknownGate(name, "stamp=missing");
	if (heartbeat.draining === undefined) return gate(name, false, "heartbeat=old");
	if (heartbeat.draining) return gate(name, false, "draining");
	if (frozen) return gate(name, false, "frozen");
	const requiredCols = ["trigger_json", "cursor_at", "enabled"];
	if (!hasTable(db, "monitors") || !requiredCols.every((c) => columnExists(db, "monitors", c)))
		return gate(name, false, "schema=old");
	let overdue = 0;
	for (const raw of db.query("SELECT * FROM monitors WHERE enabled = 1").all()) {
		let next: number | null;
		let held = false;
		try {
			const monitor = toMonitor(raw as Parameters<typeof toMonitor>[0]);
			next = nextFireOf(monitor);
			held = monitor.trigger.kind === "at" && monitorHeldByOverlap(db, monitor);
		} catch {
			overdue++; // an unparseable enabled row can never fire, so it counts as overdue
			continue;
		}
		if (next === null || held) continue;
		const due = thawedAt !== undefined && next < thawedAt ? thawedAt : next;
		if (elapsed.since(due) >= MONITOR_OVERDUE_MS) overdue++;
	}
	return gate(name, overdue > 0, `overdue=${overdue}`);
}

/**
 * Opens as soon as `ompExecutable` stops answering `--version` with `omp/<x.y.z>` (gone, not executable, not omp), so
 * the owner hears about it before chat turns start failing. Same check, and remembered versions, as the RPC driver.
 */
function ompRuntimeGate(ompExecutable: string): Gate {
	const problem = checkOmpRuntimeSync(ompExecutable);
	return gate("omp_runtime", problem !== undefined, problem === undefined ? "ok" : `${problem.code} ${problem.detail}`);
}

function hostPressureGate(read: Partial<HostLoadReader> | undefined): Gate {
	const pressure = hostPressure(read);
	const mem = pressure.memAvailableRatio === null ? "unknown" : String(Math.floor(pressure.memAvailableRatio * 100));
	const version = pressure.cgroupVersion;
	const cgroup = version === undefined ? "absent" : version === null ? "none" : `v${version}`;
	const pct = (ratio: number | null): string => (ratio === null ? "?" : String(Math.floor(ratio * 100)));
	const incomplete = pressure.cgroupIncomplete ? " cgroup_incomplete=1" : "";
	return gate(
		"host_pressure",
		pressure.open,
		`load15=${pressure.load15.toFixed(2)} cpus=${pressure.cpus} mem_avail_pct=${mem} cgroup=${cgroup} cgroup_high_free_pct=${pct(pressure.cgroupHighFreeRatio)} cgroup_hard_free_pct=${pct(pressure.cgroupHardFreeRatio)}${incomplete}`,
	);
}

/**
 * Read-only health projection over `<homeDir>`: opens the ledger read-only (never re-queues inflight deliveries,
 * unlike `openStore`) plus the backup stamp, and answers "does anything need a human?". Follows the upstream
 * `ops cycle` contract: any open gate means exit 1, so automation cannot mistake a sick bot for a healthy one. A gate
 * with nothing to judge from is `unknown`, not closed (`jabbu-pocket gates --strict` fails on those too).
 *
 * Held (`failed_ambiguous`) deliveries gate only once they are past the freshness window: nothing rescues a held row
 * automatically — no restart requeues it — and a newer one may just be waiting for the owner's look
 * (`jabbu-pocket deliveries ack|resend`). Gating on every held row would alert on each one the moment it happened.
 */
export function collectGates(options: GatesOptions): Gate[] {
	const { homeDir, now } = options;
	// The ledger windows below judge elapsed age, so they read the jump-guarded `elapsed`; stamp ages, the
	// approval-expiry deadline and the `cost_cap` calendar day stay on raw wall `now`.
	const elapsed = options.elapsed ?? new WallElapsed(now);
	const gates: Gate[] = [];

	const stamp = readStamp(join(homeDir, "backups"));
	// The stamp is the only record of the backup: a file deleted after the run (operator cleanup, a prune bug,
	// disk corruption) must open the gate, not keep reporting a fresh backup. Existence only — no hash here.
	if (stamp === undefined) gates.push(gate("backup_age", true, "stamp=missing"));
	else if (stamp.file !== undefined && !existsSync(join(homeDir, "backups", stamp.file)))
		gates.push(gate("backup_age", true, "file=missing"));
	else {
		const age = now - stamp.ts.getTime();
		if (age < -BACKUP_FUTURE_TOLERANCE_MS) gates.push(gate("backup_age", true, "ts_in_future"));
		else gates.push(gate("backup_age", age > BACKUP_MAX_AGE_MS, `hours=${(age / 3_600_000).toFixed(1)}`));
	}

	if (options.offsiteConfigured === true) {
		const offsite = readStamp(join(homeDir, "backups"), OFFSITE_STAMP_FILE);
		if (offsite === undefined) gates.push(gate("offsite_age", true, "stamp=missing"));
		else {
			const age = now - offsite.ts.getTime();
			if (age < -BACKUP_FUTURE_TOLERANCE_MS) gates.push(gate("offsite_age", true, "ts_in_future"));
			else gates.push(gate("offsite_age", age > BACKUP_MAX_AGE_MS, `hours=${(age / 3_600_000).toFixed(1)}`));
		}
	}

	// Filesystem-based like backup_age: reports even with an unreadable ledger. No stamp ever (fresh install) is unknown, the "cannot judge" stance, not health.
	const heartbeat = readSweepHeartbeat(homeDir);
	gates.push(
		sweepStalledGate(homeDir, heartbeat, now, { observer: options.heartbeatObserver, monoNow: options.monoNow }),
	);

	// Discord only when configured. A stamp without the discord field is not health: a Discord daemon always reports it.
	if (options.discordConfigured === true) {
		if (heartbeat === undefined) gates.push(unknownGate("discord_disconnected", "stamp=missing"));
		else if (heartbeat.discord === undefined) gates.push(unknownGate("discord_disconnected", "discord=missing"));
		else if (heartbeat.discord.state === "up") gates.push(gate("discord_disconnected", false, "discord=up"));
		else {
			const downMs = now - heartbeat.discord.since.getTime();
			gates.push(
				downMs < -BACKUP_FUTURE_TOLERANCE_MS
					? gate("discord_disconnected", true, `discord=${heartbeat.discord.state} ts_in_future`)
					: gate(
							"discord_disconnected",
							downMs >= SOCKET_DOWN_MS,
							`discord=${heartbeat.discord.state} minutes=${Math.max(0, Math.floor(downMs / 60_000))}`,
						),
			);
		}
	}

	// Open for as long as FROZEN exists, so a freeze the owner forgot keeps showing in `gates` and the gate alerts.
	const freeze = readFreeze(homeDir);
	const unfrozenAt = readUnfrozenAt(homeDir);
	// A stamp from the future (corruption, a jump nobody observed) would hide stalls until then: ignore it.
	const thawedAt = unfrozenAt !== undefined && elapsed.since(unfrozenAt) >= 0 ? unfrozenAt : undefined;
	const graceFloor = thawedAt !== undefined && elapsed.since(thawedAt) < ORIGIN_SILENT_MS ? thawedAt : 0;
	const frozenDetail =
		freeze === undefined
			? "off"
			: `since=${freeze.since}${freeze.reason === "" ? "" : ` reason=${freeze.reason.replace(/\s+/g, "_")}`}`;
	gates.push(gate("frozen", freeze !== undefined, frozenDetail));

	const orphaned = drainOrphanedGate(homeDir, heartbeat, now, options.isAlive, options.startedAt);
	if (orphaned !== undefined) gates.push(orphaned);

	if (options.ompExecutable !== undefined) gates.push(ompRuntimeGate(options.ompExecutable));

	// Host resources, like the stamps, report even when the ledger is unreadable: a full disk is often why it is.
	// A lane repo on another filesystem joins the judged paths, so a repo disk filling up mid-run opens `disk_low`.
	const diskPaths = options.diskPaths ?? [
		...defaultDiskPaths(homeDir, options.ompProfile),
		...(options.laneRepos ?? openLaneRepos(join(homeDir, "jabbu.db"))),
	];
	gates.push(diskGate(diskPaths, options.statfs));
	gates.push(hostPressureGate(options.hostLoad));

	const discordChannelIds =
		options.discordConfigured === true &&
		options.discordChannelIds !== undefined &&
		options.discordChannelIds.length > 0
			? [...new Set(options.discordChannelIds)]
			: [];
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) {
		for (const name of LEDGER_GATES) gates.push(unknownGate(name, "db=missing"));
		if (discordChannelIds.length > 0) gates.push(unknownGate("discord_channels_unreadable", "db=missing"));
		if (options.dailyCap !== undefined) gates.push(unknownGate("cost_cap", "db=missing"));
		return gates;
	}

	let db: Database | undefined;
	const ledger: Gate[] = [];
	try {
		assertRegularLedger(dbPath);
		db = new Database(dbPath, { readonly: true, strict: true });
		if (!hasTable(db, "inbound") || !hasTable(db, "deliveries")) throw new Error("ledger tables missing");
		const lastSign = columnExists(db, "inbound", "last_event_at")
			? "COALESCE(last_event_at, dispatched_at)"
			: "dispatched_at";
		// Origins waiting on a live approval card; one past `expires_at` (ms epoch) exempts nothing even if still `pending`.
		const pendingApprovals =
			hasTable(db, "approvals") && columnExists(db, "approvals", "origin_key")
				? `SELECT origin_key FROM approvals WHERE status = 'pending' AND origin_key IS NOT NULL${
						columnExists(db, "approvals", "expires_at") ? ` AND expires_at > ${now}` : ""
					}`
				: undefined;
		const waitingOnOwner = pendingApprovals === undefined ? "" : ` AND origin_key NOT IN (${pendingApprovals})`;
		const starved = scalar(
			db,
			`SELECT COUNT(*) AS n FROM inbound WHERE state = 'dispatched' AND dispatched_at IS NOT NULL AND ${elapsed.atLeast(lastSign, INBOUND_STARVATION_MS)}${waitingOnOwner}`,
		);
		ledger.push(gate("inbound_starved", starved > 0, `silent_old=${starved}`));

		// A restart drain holds pending rows on purpose; the next process dispatches them.
		if (heartbeat?.draining === true) ledger.push(gate("origin_silent", false, "draining"));
		else if (!["origin_key", "created_at"].every((c) => columnExists(db as Database, "inbound", c))) {
			// A pre-migration ledger must stay readable, never throw (same stance as the other column guards).
			ledger.push(gate("origin_silent", false, "schema=old"));
		} else {
			// A paused lane holds its owner messages until the owner resumes it: a wait on the owner, not a silence.
			const heldByPause =
				hasTable(db, "lanes") && columnExists(db, "lanes", "origin_key")
					? " AND origin_key NOT IN (SELECT origin_key FROM lanes WHERE status = 'paused')"
					: "";
			// A freeze holds autonomous rows (peer, lane, monitor) pending on purpose; the owner's rows still wait on a turn.
			const col = (c: string, absent: string) => (columnExists(db as Database, "inbound", c) ? c : absent);
			const waiting = db
				.query(
					`SELECT origin_key, created_at, platform_message_id AS platformMessageId, ${col("peer_user_id", "NULL")} AS peerUserId, ${col("injected", "0")} AS injected, text_ref AS textRef FROM inbound
					 WHERE state = 'pending' AND ${elapsed.atLeast("created_at", ORIGIN_SILENT_MS)} AND origin_key NOT LIKE 'monitor/%'${waitingOnOwner}${heldByPause}
					 AND origin_key NOT IN (SELECT origin_key FROM inbound WHERE state = 'dispatched' AND ${elapsed.under(lastSign, INBOUND_STARVATION_MS)})`,
				)
				.all() as Array<{
				origin_key: string;
				created_at: number;
				platformMessageId: string;
				peerUserId: string | null;
				injected: number;
				textRef: string;
			}>;
			// Freeze-held autonomous rows (incl. an injected auto-followup) count as silent only 15 min after the unfreeze
			// (mirrors `monitorsStalled`'s thawedAt); owner rows were never held and count as before.
			const mb = waiting.length ? (require("../core/mailbox") as typeof import("../core/mailbox")) : null;
			const counted = waiting.filter(
				(row) =>
					!mb?.isAutonomousRow(row.origin_key, { ...row, injected: row.injected === 1 }) ||
					(freeze === undefined && row.created_at >= graceFloor),
			);
			const silent = {
				n: counted.length,
				origins: new Set(counted.map((row) => row.origin_key)).size,
				oldestMs: Math.max(0, ...counted.map((row) => elapsed.since(row.created_at))),
			};
			const minutes = Math.floor(silent.oldestMs / 60_000);
			ledger.push(
				gate(
					"origin_silent",
					silent.n > 0,
					silent.n > 0 ? `waiting=${silent.n} origins=${silent.origins} oldest_min=${minutes}` : "waiting=0",
				),
			);
		}

		const overdue = scalar(
			db,
			`SELECT COUNT(*) AS n FROM deliveries WHERE state IN ('pending','inflight') AND ${elapsed.atLeast("next_at", DELIVERY_OVERDUE_MS)}`,
		);
		ledger.push(gate("deliveries_overdue", overdue > 0, `overdue=${overdue}`));

		// The owner's manual path exists (`jabbu-pocket deliveries`): a held row past the 24h freshness window (no restart requeue) is stuck, not self-resolving.
		const stuckAmbiguous = columnExists(db, "deliveries", "created_at")
			? scalar(
					db,
					`SELECT COUNT(*) AS n FROM deliveries WHERE state = 'failed_ambiguous' AND ${elapsed.atLeast("created_at", AMBIGUOUS_STUCK_MS)}`,
				)
			: 0;
		ledger.push(gate("deliveries_ambiguous_stuck", stuckAmbiguous > 0, `stuck=${stuckAmbiguous}`));

		// `updated_at` moves on every 15-minute status-message redraw, so it never ages while the daemon runs; the
		// newest history entry (created, progress, owner_reply, claim, not_done, reopened…) is the lane's real activity.
		const laneActivity = columnExists(db, "lanes", "history")
			? "CASE WHEN json_valid(history) THEN CASE WHEN json_type(history, '$[#-1].at') = 'integer' THEN json_extract(history, '$[#-1].at') ELSE updated_at END ELSE updated_at END"
			: "updated_at";
		// A quiet working lane is not stuck while a turn dispatched inside the same 24h window still runs on its origin,
		// or while it waits on the owner (a live approval card for that origin); only the rest are orphans. A turn
		// dispatched before the window has itself gone a day without lane progress, however many events it emits.
		const laneOrigin = hasTable(db, "lanes") && columnExists(db, "lanes", "origin_key");
		const laneRunning =
			laneOrigin && columnExists(db, "inbound", "origin_key")
				? `origin_key IN (SELECT origin_key FROM inbound WHERE state = 'dispatched' AND ${elapsed.under("dispatched_at", LANE_STUCK_MS)})`
				: "0";
		const laneApproval = laneOrigin && pendingApprovals !== undefined ? `origin_key IN (${pendingApprovals})` : "0";
		const quietLanes = (
			hasTable(db, "lanes")
				? db
						.query(
							`SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN ${laneRunning} THEN 1 ELSE 0 END), 0) AS running,
							 COALESCE(SUM(CASE WHEN NOT (${laneRunning}) AND ${laneApproval} THEN 1 ELSE 0 END), 0) AS approval
							 FROM lanes WHERE status = 'working' AND ${elapsed.atLeast(laneActivity, LANE_STUCK_MS)}`,
						)
						.get()
				: { total: 0, running: 0, approval: 0 }
		) as { total: number; running: number; approval: number };
		const orphanLanes = quietLanes.total - quietLanes.running - quietLanes.approval;
		// A closed lane whose merge is still pending or blocked is work nobody landed: no turn runs it, so it only ages.
		const unlandedLanes =
			hasTable(db, "lanes") && columnExists(db, "lanes", "meta")
				? scalar(
						db,
						`SELECT COUNT(*) AS n FROM lanes WHERE status = 'closed' AND ${elapsed.atLeast(laneActivity, LANE_STUCK_MS)}
						 AND json_valid(meta) AND json_extract(meta, '$.land.state') IN ('pending', 'blocked')`,
					)
				: 0;
		ledger.push(
			gate(
				"lanes_stuck",
				orphanLanes + unlandedLanes > 0,
				`working_old=${orphanLanes} running=${quietLanes.running} approval_wait=${quietLanes.approval} unlanded=${unlandedLanes}`,
			),
		);

		// A monitor whose run after the failure succeeded (delivered or deliberately silent) has recovered: the same
		// success resolves its incidents, so it no longer gates even while the failure is inside the window.
		const failedMonitors =
			hasTable(db, "monitor_events") && hasTable(db, "monitors")
				? scalar(
						db,
						`SELECT COUNT(DISTINCT e.monitor_id) AS n FROM monitor_events e JOIN monitors m ON m.id = e.monitor_id
						 WHERE e.stage = 'failed_no_retry' AND ${elapsed.under("e.updated_at", MONITOR_FAILURE_WINDOW_MS)} AND m.enabled = 1
						 AND NOT EXISTS (SELECT 1 FROM monitor_events later WHERE later.monitor_id = e.monitor_id
						   AND later.event_id > e.event_id AND later.stage IN ('delivered', 'no_report'))`,
					)
				: 0;
		ledger.push(gate("monitors_failed", failedMonitors > 0, `failed_recent=${failedMonitors}`));

		ledger.push(monitorsStalled(db, heartbeat, elapsed, freeze !== undefined, thawedAt));

		// Monitor failures never write a `[turn failed]` delivery (their notices are `⏰ …`), so this counts chat turns
		// only. `failureNoticeBody` is the single source of truth; provider-limit notices are skipped (mailbox owns them).
		const failing = elapsed.under("created_at", TURNS_FAILING_WINDOW_MS);
		const failedTurns =
			columnExists(db, "deliveries", "body") && columnExists(db, "deliveries", "created_at")
				? (db.query(`SELECT body FROM deliveries WHERE ${failing}`).all() as Array<{ body: string }>).filter(
						(row) => failureNoticeBody(row.body) && !isProviderLimitFailureNotice(row.body),
					).length
				: 0;
		ledger.push(gate("turns_failing", failedTurns >= TURNS_FAILING_THRESHOLD, `recent=${failedTurns}`));

		// Only reported, never open: a re-received id keeps its first row, so nothing is stuck. A pre-table ledger reads zero.
		const recentConflict = elapsed.under("created_at", INBOUND_CONFLICT_WINDOW_MS);
		const conflicts = hasTable(db, "inbound_conflicts")
			? scalar(db, `SELECT COUNT(*) AS n FROM inbound_conflicts WHERE ${recentConflict}`)
			: 0;
		ledger.push(gate("inbound_identity_conflicts", false, `last24h=${conflicts}`));

		// Configured Discord text channels quarantined by backfill as unreadable (10003/50001).
		if (discordChannelIds.length > 0) {
			if (
				!hasTable(db, "slack_cursors") ||
				!columnExists(db, "slack_cursors", "cursor_key") ||
				!columnExists(db, "slack_cursors", "last_ts")
			) {
				ledger.push(gate("discord_channels_unreadable", false, "schema=old"));
			} else {
				const keys = discordChannelIds.map(discordQuarantineKey);
				const rows = db
					.query(`SELECT cursor_key, last_ts FROM slack_cursors WHERE cursor_key IN (${keys.map(() => "?").join(",")})`)
					.all(...keys) as Array<{ cursor_key: string; last_ts: string }>;
				const active: string[] = [];
				for (const row of rows) {
					const at = Number(row.last_ts);
					if (Number.isFinite(at) && elapsed.since(at) < DISCORD_QUARANTINE_RETRY_MS) {
						active.push(row.cursor_key.slice(DISCORD_QUARANTINE_PREFIX.length));
					}
				}
				active.sort();
				ledger.push(
					gate(
						"discord_channels_unreadable",
						active.length > 0,
						active.length > 0
							? `unreadable=${active.length} channels=${active.slice(0, 5).join(",")}`
							: `unreadable=0 checked=${discordChannelIds.length}`,
					),
				);
			}
		}

		// The daily cost ceiling (`costCap.dailyUsd`): open while today's spend has reached it (a warning only, nothing is
		// stopped). A ledger without the table (a daemon that never finished a turn) reads as zero spend.
		if (options.dailyCap !== undefined) {
			const day = localDay(now, options.dailyCap.timezone);
			const spend = hasTable(db, "usage_daily") ? dailySpend(db, day) : 0;
			ledger.push(
				gate(
					"cost_cap",
					spend >= options.dailyCap.usd,
					`today=${spend.toFixed(2)} cap=${options.dailyCap.usd.toFixed(2)}`,
				),
			);
		}
		gates.push(...ledger);
	} catch (error) {
		gates.push(gate("ledger_unreadable", true, formatLedgerErrorDetail(error)));
	} finally {
		try {
			db?.close();
		} catch {
			// a handle that never opened has nothing to close
		}
	}

	return gates;
}
