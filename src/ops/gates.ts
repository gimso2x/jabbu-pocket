import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { attempt, errorCode } from "../attempt";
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
		ompExecutable: (config.agent ?? "omp") === "omp" ? config.ompExecutable : undefined,
		ompProfile: config.ompProfile,
		offsiteConfigured: config.offsite !== undefined,
		discordConfigured: config.channels?.discord !== undefined,
		discordChannelIds: discordChannelIds.length > 0 ? discordChannelIds : undefined,
		hostSessionCeiling: config.hostSessionCeiling ?? DEFAULT_HOST_SESSION_CEILING,
		dailyCap: dailyUsd === undefined || timezone === undefined ? undefined : { usd: dailyUsd, timezone },
	};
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

/** One gate's judgement: open or not (`undefined` = nothing to judge from) and its detail; none when it does not apply here. */
type Verdict = readonly [open: boolean | undefined, detail: string] | undefined;

/** What every gate judges from. */
interface Facts {
	options: GatesOptions;
	homeDir: string;
	now: number;
	elapsed: WallElapsed;
	heartbeat: ReturnType<typeof readSweepHeartbeat>;
	freeze: ReturnType<typeof readFreeze>;
	thawedAt: number | undefined;
	discordChannelIds: string[];
}

/** {@link Facts} plus the open ledger. */
interface LedgerFacts extends Facts {
	db: Database;
	/**
	 * Whether the ledger has `table` or `table.column`. It is opened read-only, so a database the daemon has not
	 * migrated yet may lack newer tables and columns.
	 */
	has: (...names: string[]) => boolean;
	/** The one number `sql` selects. */
	count: (sql: string) => number;
	/** SQL: the newest sign of life of a dispatched inbound row. */
	lastSign: string;
	/** SQL: the origins waiting on a live approval card; undefined on a ledger without approvals. */
	pendingApprovals: string | undefined;
	/** SQL condition leaving those origins out. */
	waitingOnOwner: string;
}

const toGate = (name: string, verdict: Verdict): Gate[] => {
	if (verdict === undefined) return [];
	const [open, detail] = verdict;
	return [{ name, state: open === undefined ? "unknown" : open ? "open" : "closed", detail }];
};

/** A backup stamp's age; one from the future is a clock jump or corruption, not a fresh backup. */
function stampAge({ homeDir, now }: Facts, stampFile?: string): Verdict {
	const stamp = readStamp(join(homeDir, "backups"), stampFile);
	if (stamp === undefined) return [true, "stamp=missing"];
	// The stamp is the only record of the backup: a file deleted after the run (operator cleanup, a prune bug,
	// disk corruption) must open the gate, not keep reporting a fresh backup. Existence only — no hash here.
	if (stampFile === undefined && stamp.file !== undefined && !existsSync(join(homeDir, "backups", stamp.file)))
		return [true, "file=missing"];
	const age = now - stamp.ts.getTime();
	if (age < -BACKUP_FUTURE_TOLERANCE_MS) return [true, "ts_in_future"];
	return [age > BACKUP_MAX_AGE_MS, `hours=${(age / 3_600_000).toFixed(1)}`];
}

/** Discord only when configured. A stamp without the discord field is not health: a Discord daemon always reports it. */
function discordDisconnected({ options, heartbeat, now }: Facts): Verdict {
	if (options.discordConfigured !== true) return undefined;
	if (heartbeat === undefined) return [undefined, "stamp=missing"];
	const { discord } = heartbeat;
	if (discord === undefined) return [undefined, "discord=missing"];
	if (discord.state === "up") return [false, "discord=up"];
	const downMs = now - discord.since.getTime();
	if (downMs < -BACKUP_FUTURE_TOLERANCE_MS) return [true, `discord=${discord.state} ts_in_future`];
	const minutes = Math.max(0, Math.floor(downMs / 60_000));
	return [downMs >= SOCKET_DOWN_MS, `discord=${discord.state} minutes=${minutes}`];
}

/** Open for as long as FROZEN exists, so a freeze the owner forgot keeps showing in `gates` and the gate alerts. */
function frozen({ freeze }: Facts): Verdict {
	if (freeze === undefined) return [false, "off"];
	const reason = freeze.reason === "" ? "" : ` reason=${freeze.reason.replace(/\s+/g, "_")}`;
	return [true, `since=${freeze.since}${reason}`];
}

/**
 * `drain_orphaned`: heartbeat says draining while `<home>/apply.lock` names a dead apply (draining keeps `origin_silent`
 * and `monitors_stalled` closed, so without this a stuck drain goes unseen). Only judged when draining or locked.
 */
function drainOrphaned({ homeDir, heartbeat, now, options }: Facts): Verdict {
	const lockText = attempt(
		() => readRegularText(join(homeDir, APPLY_LOCK_FILE)),
		(error) => (errorCode(error) === "ENOENT" ? undefined : ""),
	);
	if (heartbeat?.draining !== true && lockText === undefined) return undefined;
	if (heartbeat === undefined) return [undefined, "stamp=missing"];
	if (heartbeat.draining !== true) return [false, "draining=0"];
	if (lockText === undefined) return [false, "apply=none"];
	const holder = parseApplyLock(lockText);
	if (holder === undefined) return [false, "apply_lock=unreadable"];
	const parsed = Date.parse(holder.startedAt);
	const startedAt = Number.isNaN(parsed) ? undefined : parsed;
	// A reused pid started after the lock was written, so it is not the holder (same check as apply-lock-wait).
	if (holderAlive(holder.pid, holder.bootId, options.isAlive, currentBootId(), startedAt, options.startedAt))
		return [false, `apply=${holder.stamp} running`];
	const age = startedAt === undefined ? undefined : now - startedAt;
	const minutes = age === undefined ? "unknown" : Math.max(0, Math.floor(age / 60_000));
	const orphaned = age === undefined || age >= DRAIN_ORPHANED_MS;
	return [orphaned, `apply=${holder.stamp} pid=${holder.pid} gone minutes=${minutes}`];
}

/**
 * Opens as soon as `ompExecutable` stops answering `--version` with `omp/<x.y.z>` (gone, not executable, not omp), so
 * the owner hears about it before chat turns start failing. Same check, and remembered versions, as the RPC driver.
 */
function ompRuntime({ options: { ompExecutable } }: Facts): Verdict {
	if (ompExecutable === undefined) return undefined;
	const problem = checkOmpRuntimeSync(ompExecutable);
	return problem === undefined ? [false, "ok"] : [true, `${problem.code} ${problem.detail}`];
}

function hostPressureVerdict({ options }: Facts): Verdict {
	const pressure = hostPressure(options.hostLoad);
	const pct = (ratio: number | null, none = "?"): string => (ratio === null ? none : String(Math.floor(ratio * 100)));
	const version = pressure.cgroupVersion;
	const parts = {
		load15: pressure.load15.toFixed(2),
		cpus: pressure.cpus,
		mem_avail_pct: pct(pressure.memAvailableRatio, "unknown"),
		cgroup: version === undefined ? "absent" : version === null ? "none" : `v${version}`,
		cgroup_high_free_pct: pct(pressure.cgroupHighFreeRatio),
		cgroup_hard_free_pct: pct(pressure.cgroupHardFreeRatio),
		...(pressure.cgroupIncomplete ? { cgroup_incomplete: 1 } : {}),
	};
	const detail = Object.entries(parts).map(([key, value]) => `${key}=${value}`);
	return [pressure.open, detail.join(" ")];
}

function inboundStarved({ count, elapsed, lastSign, waitingOnOwner }: LedgerFacts): Verdict {
	const starved = count(
		`SELECT COUNT(*) AS n FROM inbound WHERE state = 'dispatched' AND dispatched_at IS NOT NULL AND ${elapsed.atLeast(lastSign, INBOUND_STARVATION_MS)}${waitingOnOwner}`,
	);
	return [starved > 0, `silent_old=${starved}`];
}

function originSilent(facts: LedgerFacts): Verdict {
	const { db, has, elapsed, heartbeat, freeze, thawedAt, lastSign, waitingOnOwner } = facts;
	// A restart drain holds pending rows on purpose; the next process dispatches them.
	if (heartbeat?.draining === true) return [false, "draining"];
	// A pre-migration ledger must stay readable, never throw (same stance as the other column guards).
	if (!has("inbound.origin_key", "inbound.created_at")) return [false, "schema=old"];
	// A paused lane holds its owner messages until the owner resumes it: a wait on the owner, not a silence.
	const heldByPause = has("lanes.origin_key")
		? " AND origin_key NOT IN (SELECT origin_key FROM lanes WHERE status = 'paused')"
		: "";
	// A freeze holds autonomous rows (peer, lane, monitor) pending on purpose; the owner's rows still wait on a turn.
	const waiting = db
		.query<
			{
				origin_key: string;
				created_at: number;
				platformMessageId: string;
				peerUserId: string | null;
				injected: number;
				textRef: string;
			},
			[]
		>(
			`SELECT origin_key, created_at, platform_message_id AS platformMessageId, ${has("inbound.peer_user_id") ? "peer_user_id" : "NULL"} AS peerUserId, ${has("inbound.injected") ? "injected" : "0"} AS injected, text_ref AS textRef FROM inbound
			 WHERE state = 'pending' AND ${elapsed.atLeast("created_at", ORIGIN_SILENT_MS)} AND origin_key NOT LIKE 'monitor/%'${waitingOnOwner}${heldByPause}
			 AND origin_key NOT IN (SELECT origin_key FROM inbound WHERE state = 'dispatched' AND ${elapsed.under(lastSign, INBOUND_STARVATION_MS)})`,
		)
		.all();
	if (waiting.length === 0) return [false, "waiting=0"];
	// Freeze-held autonomous rows (incl. an injected auto-followup) count as silent only 15 min after the unfreeze
	// (mirrors `monitorsStalled`'s thawedAt); owner rows were never held and count as before.
	const graceFloor = thawedAt !== undefined && elapsed.since(thawedAt) < ORIGIN_SILENT_MS ? thawedAt : 0;
	const { isAutonomousRow } = require("../core/mailbox") as typeof import("../core/mailbox");
	const counted = waiting.filter(
		(row) =>
			!isAutonomousRow(row.origin_key, { ...row, injected: row.injected === 1 }) ||
			(freeze === undefined && row.created_at >= graceFloor),
	);
	if (counted.length === 0) return [false, "waiting=0"];
	const origins = new Set(counted.map((row) => row.origin_key)).size;
	const oldestMs = Math.max(0, ...counted.map((row) => elapsed.since(row.created_at)));
	return [true, `waiting=${counted.length} origins=${origins} oldest_min=${Math.floor(oldestMs / 60_000)}`];
}

function deliveriesOverdue({ count, elapsed }: LedgerFacts): Verdict {
	const overdue = count(
		`SELECT COUNT(*) AS n FROM deliveries WHERE state IN ('pending','inflight') AND ${elapsed.atLeast("next_at", DELIVERY_OVERDUE_MS)}`,
	);
	return [overdue > 0, `overdue=${overdue}`];
}

/** The owner's manual path exists (`jabbu-pocket deliveries`): a held row past the 24h freshness window (no restart requeue) is stuck, not self-resolving. */
function deliveriesAmbiguousStuck({ has, count, elapsed }: LedgerFacts): Verdict {
	if (!has("deliveries.created_at")) return [false, "stuck=0"];
	const stuck = count(
		`SELECT COUNT(*) AS n FROM deliveries WHERE state = 'failed_ambiguous' AND ${elapsed.atLeast("created_at", AMBIGUOUS_STUCK_MS)}`,
	);
	return [stuck > 0, `stuck=${stuck}`];
}

function lanesStuck({ db, has, count, elapsed, pendingApprovals }: LedgerFacts): Verdict {
	if (!has("lanes")) return [false, "working_old=0 running=0 approval_wait=0 unlanded=0"];
	// `updated_at` moves on every 15-minute status-message redraw, so it never ages while the daemon runs; the
	// newest history entry (created, progress, owner_reply, claim, not_done, reopened…) is the lane's real activity.
	const activity = has("lanes.history")
		? "CASE WHEN json_valid(history) THEN CASE WHEN json_type(history, '$[#-1].at') = 'integer' THEN json_extract(history, '$[#-1].at') ELSE updated_at END ELSE updated_at END"
		: "updated_at";
	const quiet = elapsed.atLeast(activity, LANE_STUCK_MS);
	// A quiet working lane is not stuck while a turn dispatched inside the same 24h window still runs on its origin,
	// or while it waits on the owner (a live approval card for that origin); only the rest are orphans. A turn
	// dispatched before the window has itself gone a day without lane progress, however many events it emits.
	const isRunning = has("lanes.origin_key", "inbound.origin_key")
		? `origin_key IN (SELECT origin_key FROM inbound WHERE state = 'dispatched' AND ${elapsed.under("dispatched_at", LANE_STUCK_MS)})`
		: "0";
	const isWaiting =
		has("lanes.origin_key") && pendingApprovals !== undefined ? `origin_key IN (${pendingApprovals})` : "0";
	const { total, running, approval } = db
		.query<{ total: number; running: number; approval: number }, []>(
			`SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN ${isRunning} THEN 1 ELSE 0 END), 0) AS running,
			 COALESCE(SUM(CASE WHEN NOT (${isRunning}) AND ${isWaiting} THEN 1 ELSE 0 END), 0) AS approval
			 FROM lanes WHERE status = 'working' AND ${quiet}`,
		)
		.get() ?? { total: 0, running: 0, approval: 0 };
	const orphans = total - running - approval;
	// A closed lane whose merge is still pending or blocked is work nobody landed: no turn runs it, so it only ages.
	const unlanded = has("lanes.meta")
		? count(
				`SELECT COUNT(*) AS n FROM lanes WHERE status = 'closed' AND ${quiet}
				 AND json_valid(meta) AND json_extract(meta, '$.land.state') IN ('pending', 'blocked')`,
			)
		: 0;
	return [
		orphans + unlanded > 0,
		`working_old=${orphans} running=${running} approval_wait=${approval} unlanded=${unlanded}`,
	];
}

/**
 * A monitor whose run after the failure succeeded (delivered or deliberately silent) has recovered: the same
 * success resolves its incidents, so it no longer gates even while the failure is inside the window.
 */
function monitorsFailed({ has, count, elapsed }: LedgerFacts): Verdict {
	const failed = has("monitor_events", "monitors")
		? count(
				`SELECT COUNT(DISTINCT e.monitor_id) AS n FROM monitor_events e JOIN monitors m ON m.id = e.monitor_id
				 WHERE e.stage = 'failed_no_retry' AND ${elapsed.under("e.updated_at", MONITOR_FAILURE_WINDOW_MS)} AND m.enabled = 1
				 AND NOT EXISTS (SELECT 1 FROM monitor_events later WHERE later.monitor_id = e.monitor_id
				   AND later.event_id > e.event_id AND later.stage IN ('delivered', 'no_report'))`,
			)
		: 0;
	return [failed > 0, `failed_recent=${failed}`];
}

/** Whether a fire now would be held by the overlap rule — the gate's read-only mirror of `MonitorLedger.claimSlot`: an owed predecessor for `skip`, a full backlog for either. */
function monitorHeldByOverlap({ db, has }: LedgerFacts, monitor: { id: string; overlap: string }): boolean {
	if (!has("monitor_events")) return false;
	const head = db.query<{ stage: string }, [string]>(HEAD_STAGE_SQL).get(monitor.id);
	if (head === null) return false;
	if (monitor.overlap === "skip" && head.stage !== "failed") return true;
	return (db.query<{ n: number }, [string]>(PENDING_COUNT_SQL).get(monitor.id)?.n ?? 0) >= MONITOR_BACKLOG_MAX;
}

/**
 * Enabled monitors whose next fire is 15+ minutes past. Closed while draining (drain stops monitor ticks), while frozen
 * (the freeze holds every monitor back on purpose; the `frozen` gate reports it) and for a heartbeat without the
 * `draining` field (a daemon older than this gate: ops-check runs the new CLI against it). Unknown without a stamp. A fire the freeze held back
 * counts as due at the unfreeze (`thawedAt`), so it only opens if it still has not fired 15 minutes after it.
 * An `at` one-shot held by its own queue (see `monitorHeldByOverlap`) is waiting on purpose, not stalled, so it never counts.
 * How long a fire is overdue is judged on the jump-guarded `elapsed`.
 */
function monitorsStalled(facts: LedgerFacts): Verdict {
	const { db, has, heartbeat, elapsed, freeze, thawedAt } = facts;
	if (heartbeat === undefined) return [undefined, "stamp=missing"];
	if (heartbeat.draining === undefined) return [false, "heartbeat=old"];
	if (heartbeat.draining) return [false, "draining"];
	if (freeze !== undefined) return [false, "frozen"];
	if (!has("monitors.trigger_json", "monitors.cursor_at", "monitors.enabled")) return [false, "schema=old"];
	const isOverdue = (raw: unknown): boolean => {
		const monitor = toMonitor(raw as Parameters<typeof toMonitor>[0]);
		const next = nextFireOf(monitor);
		if (monitor.trigger.kind === "at" && monitorHeldByOverlap(facts, monitor)) return false;
		return next !== null && elapsed.since(Math.max(next, thawedAt ?? next)) >= MONITOR_OVERDUE_MS;
	};
	const overdue = db
		.query("SELECT * FROM monitors WHERE enabled = 1")
		.all()
		// an unparseable enabled row can never fire, so it counts as overdue
		.filter((raw) =>
			attempt(
				() => isOverdue(raw),
				() => true,
			),
		).length;
	return [overdue > 0, `overdue=${overdue}`];
}

/**
 * Monitor failures never write a `[turn failed]` delivery (their notices are `⏰ …`), so this counts chat turns
 * only. `failureNoticeBody` is the single source of truth; provider-limit notices are skipped (mailbox owns them).
 */
function turnsFailing({ db, has, elapsed }: LedgerFacts): Verdict {
	if (!has("deliveries.body", "deliveries.created_at")) return [false, "recent=0"];
	const failed = db
		.query<{ body: string }, []>(
			`SELECT body FROM deliveries WHERE ${elapsed.under("created_at", TURNS_FAILING_WINDOW_MS)}`,
		)
		.all()
		.filter((row) => failureNoticeBody(row.body) && !isProviderLimitFailureNotice(row.body)).length;
	return [failed >= TURNS_FAILING_THRESHOLD, `recent=${failed}`];
}

/** Only reported, never open: a re-received id keeps its first row, so nothing is stuck. A pre-table ledger reads zero. */
function inboundIdentityConflicts({ has, count, elapsed }: LedgerFacts): Verdict {
	const recent = elapsed.under("created_at", INBOUND_CONFLICT_WINDOW_MS);
	const conflicts = has("inbound_conflicts") ? count(`SELECT COUNT(*) AS n FROM inbound_conflicts WHERE ${recent}`) : 0;
	return [false, `last24h=${conflicts}`];
}

/** Configured Discord text channels quarantined by backfill as unreadable (10003/50001). */
function discordChannelsUnreadable({ db, has, elapsed, discordChannelIds: ids }: LedgerFacts): Verdict {
	if (ids.length === 0) return undefined;
	if (!has("slack_cursors.cursor_key", "slack_cursors.last_ts")) return [false, "schema=old"];
	const active = db
		.query<{ cursor_key: string; last_ts: string }, string[]>(
			`SELECT cursor_key, last_ts FROM slack_cursors WHERE cursor_key IN (${ids.map(() => "?").join(",")})`,
		)
		.all(...ids.map(discordQuarantineKey))
		.filter(({ last_ts }) => {
			const at = Number(last_ts);
			return Number.isFinite(at) && elapsed.since(at) < DISCORD_QUARANTINE_RETRY_MS;
		})
		.map((row) => row.cursor_key.slice(DISCORD_QUARANTINE_PREFIX.length))
		.sort();
	if (active.length === 0) return [false, `unreadable=0 checked=${ids.length}`];
	return [true, `unreadable=${active.length} channels=${active.slice(0, 5).join(",")}`];
}

/**
 * The daily cost ceiling (`costCap.dailyUsd`): open while today's spend has reached it (a warning only, nothing is
 * stopped). A ledger without the table (a daemon that never finished a turn) reads as zero spend.
 */
function costCap({ db, has, now, options: { dailyCap } }: LedgerFacts): Verdict {
	if (dailyCap === undefined) return undefined;
	// Today's `usage_daily` total (`src/turn/cost-cap.ts` keys it by the bot zone's day).
	const spend = has("usage_daily")
		? (db
				.query<{ cost: number }, [string]>("SELECT COALESCE(SUM(cost), 0) AS cost FROM usage_daily WHERE day = ?")
				.get(localDay(now, dailyCap.timezone))?.cost ?? 0)
		: 0;
	return [spend >= dailyCap.usd, `today=${spend.toFixed(2)} cap=${dailyCap.usd.toFixed(2)}`];
}

/** The ledger gates' judges, in the order the gates are listed. */
const LEDGER_JUDGES: Readonly<Record<string, (facts: LedgerFacts) => Verdict>> = {
	inbound_starved: inboundStarved,
	origin_silent: originSilent,
	deliveries_overdue: deliveriesOverdue,
	deliveries_ambiguous_stuck: deliveriesAmbiguousStuck,
	lanes_stuck: lanesStuck,
	monitors_failed: monitorsFailed,
	monitors_stalled: monitorsStalled,
	turns_failing: turnsFailing,
	inbound_identity_conflicts: inboundIdentityConflicts,
	discord_channels_unreadable: discordChannelsUnreadable,
	cost_cap: costCap,
};

function ledgerGates(db: Database, facts: Facts): Gate[] {
	const has = (...names: string[]): boolean =>
		names.every((name) => {
			const [table = "", column] = name.split(".");
			if (column === undefined) return hasTable(db, table);
			return db
				.query<{ name: string }, []>(`PRAGMA table_info(${table})`)
				.all()
				.some((c) => c.name === column);
		});
	if (!has("inbound", "deliveries")) throw new Error("ledger tables missing");
	// Origins waiting on a live approval card; one past `expires_at` (ms epoch) exempts nothing even if still `pending`.
	const live = has("approvals.expires_at") ? ` AND expires_at > ${facts.now}` : "";
	const pendingApprovals = has("approvals.origin_key")
		? `SELECT origin_key FROM approvals WHERE status = 'pending' AND origin_key IS NOT NULL${live}`
		: undefined;
	const ledger: LedgerFacts = {
		...facts,
		db,
		has,
		count: (sql) => db.query<{ n: number }, []>(sql).get()?.n ?? 0,
		lastSign: has("inbound.last_event_at") ? "COALESCE(last_event_at, dispatched_at)" : "dispatched_at",
		pendingApprovals,
		waitingOnOwner: pendingApprovals === undefined ? "" : ` AND origin_key NOT IN (${pendingApprovals})`,
	};
	return Object.entries(LEDGER_JUDGES).flatMap(([name, judge]) => toGate(name, judge(ledger)));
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
	const dbPath = join(homeDir, "jabbu.db");
	// The ledger windows below judge elapsed age, so they read the jump-guarded `elapsed`; stamp ages, the
	// approval-expiry deadline and the `cost_cap` calendar day stay on raw wall `now`.
	const elapsed = options.elapsed ?? new WallElapsed(now);
	const unfrozenAt = readUnfrozenAt(homeDir);
	const facts: Facts = {
		options,
		homeDir,
		now,
		elapsed,
		heartbeat: readSweepHeartbeat(homeDir),
		freeze: readFreeze(homeDir),
		// A stamp from the future (corruption, a jump nobody observed) would hide stalls until then: ignore it.
		thawedAt: unfrozenAt !== undefined && elapsed.since(unfrozenAt) >= 0 ? unfrozenAt : undefined,
		discordChannelIds: options.discordConfigured === true ? [...new Set(options.discordChannelIds)] : [],
	};
	// A lane repo on another filesystem joins the judged paths, so a repo disk filling up mid-run opens `disk_low`.
	const diskPaths = options.diskPaths ?? [
		...defaultDiskPaths(homeDir, options.ompProfile),
		...(options.laneRepos ?? openLaneRepos(dbPath)),
	];
	const { heartbeatObserver: observer, monoNow } = options;
	const gates: Gate[] = [
		...toGate("backup_age", stampAge(facts)),
		...toGate("offsite_age", options.offsiteConfigured === true ? stampAge(facts, OFFSITE_STAMP_FILE) : undefined),
		// Filesystem-based like backup_age: reports even with an unreadable ledger. No stamp ever (fresh install) is unknown, the "cannot judge" stance, not health.
		sweepStalledGate(homeDir, facts.heartbeat, now, { observer, monoNow }),
		...toGate("discord_disconnected", discordDisconnected(facts)),
		...toGate("frozen", frozen(facts)),
		...toGate("drain_orphaned", drainOrphaned(facts)),
		...toGate("omp_runtime", ompRuntime(facts)),
		// Host resources, like the stamps, report even when the ledger is unreadable: a full disk is often why it is.
		diskGate(diskPaths, options.statfs),
		...toGate("host_pressure", hostPressureVerdict(facts)),
	];

	if (!existsSync(dbPath)) {
		const names: string[] = [...LEDGER_GATES];
		if (facts.discordChannelIds.length > 0) names.push("discord_channels_unreadable");
		if (options.dailyCap !== undefined) names.push("cost_cap");
		return [...gates, ...names.flatMap((name) => toGate(name, [undefined, "db=missing"]))];
	}
	let db: Database | undefined;
	try {
		assertRegularLedger(dbPath);
		db = new Database(dbPath, { readonly: true, strict: true });
		return [...gates, ...ledgerGates(db, facts)];
	} catch (error) {
		return [...gates, ...toGate("ledger_unreadable", [true, formatLedgerErrorDetail(error)])];
	} finally {
		db?.close();
	}
}
