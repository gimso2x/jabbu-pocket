import { Database } from "bun:sqlite";
import { dirname } from "node:path";
import type { Logger } from "../log";
import { type MonitorSql, nextFireOf, toMonitor } from "../monitors/ledger";
import type { AgyAccountsStatus } from "../omp/agy-account-pool";
import { redact } from "../redact";
import { type DeliveryState, INBOUND_COUNT_SQL, type InboundState, type Store } from "../store/db";
import { countInboundFailuresSince, countOwnerAttention, type OwnerAttention } from "../store/db-status";
import { formatLedgerErrorDetail } from "../store/sqlite-error";
import type { HostLoadReader, StatfsReader } from "../turn/host-resources";
import { type HostSessionsInfo, hostSessionsInfo } from "../turn/host-sessions";
import type { DrainCounts } from "./drain-types";
import { type FreezeState, readFreeze } from "./freeze";
import { assertRegularLedger, type ConfigGateOptions, collectGates } from "./gates";
import { type LogHealth, logHealth } from "./log-health";
import type { SloReport } from "./slo";
import { type OpenSloSources, readSlo } from "./slo-store";

/** A chat adapter the daemon dropped: the loss stays visible after the adapter itself is gone. */
export interface DetachedAdapter {
	platform: string;
	/** ISO instant the adapter was dropped. */
	at: string;
	/** Fatal gateway close code when the loss came from one (e.g. 4004); absent otherwise. */
	code?: number;
	/** One-line loss reason. */
	reason: string;
}

export interface OriginStatus {
	originKey: string;
	epoch: number;
	/** Pid of the live omp child; null when none is running. */
	ompPid: number | null;
	busy: boolean;
}

export type DaemonPhase = "starting" | "boot_backup" | "ready";

export interface StatusReport {
	ompVersion: string;
	version?: string; // daemon package.json version; absent when report is not from a daemon
	head?: string; // the HEAD the daemon loaded at boot; absent when the report is not from a daemon
	timezone: string; // the bot's zone (`config.timezone`) and whether the report came from the running daemon
	daemonRunning: boolean;
	phase?: DaemonPhase; // boot lifecycle phase when from a daemon
	origins: OriginStatus[];
	ledger: { pending: number; inflight: number; confirmed: number; ambiguous: number; expired: number };
	inbound: Record<Exclude<InboundState, "sending">, number>; // a `sending` row counts as dispatched (running)
	monitors: MonitorsStatus;
	/** `failed_notified` inbound rows of the last 24h by `fail_reason` (`unknown` = none recorded); empty when none or the ledger is unreadable. */
	inboundFailures24h?: Record<string, number>;
	ownerAttention?: OwnerAttention; // approvals and lanes that wait for the owner; absent when the ledger is unreadable
	/** Open health gates (the same projection as `jabbu-pocket gates`; the daemon reuses its last gate evaluation for up to a minute, `GateSummaryCache`); empty when every gate is closed. */
	openGates: OpenGateSummary[];
	/** Present while `<home>/FROZEN` exists: no autonomous action runs, owner conversation continues. */
	frozen?: FreezeState;
	/** Present while `jabbu-pocket drain` holds new work back for a restart: what is still unfinished. */
	drain?: DrainCounts;
	/** Running omp RPC sessions on this host and ceiling (0 = off). */
	hostSessions?: HostSessionsInfo;
	agyAccounts?: AgyAccountsStatus; // active and blocked aliases of the `agy` account pool, when enabled
	/** Live log file (`<home>/logs/jabbu.log`): path, size and writability; absent before the first daemon start. */
	log?: LogHealth;
	slo?: ReturnType<typeof readSlo> | undefined; // 7-day availability, restarts, failed turns by cause
	/** SHA-256 (64 lowercase hex) of the config.json body the daemon applied; absent when it booted without reading one. */
	configDigest?: string;
	/** The last reload's failure, masked and clipped to 200 characters; absent after a clean reload. */
	configError?: string;
	/** Restart-bound keys the running config holds back until a restart; absent when none. */
	restartRequired?: string[];
	detachedAdapters?: DetachedAdapter[]; // chat adapters dropped since boot; absent when none lost
}

export interface OpenGateSummary {
	name: string;
	detail: string;
}

export interface MonitorsStatus {
	count: number;
	/** The soonest fire among enabled monitors; `at` is an ISO instant. */
	next: { name: string; at: string } | null;
}

export function summarizeMonitorRows(rows: MonitorSql[]): MonitorsStatus {
	if (rows.length === 0) return { count: 0, next: null };
	let count = 0;
	let next: { name: string; at: number } | null = null;
	for (const raw of rows) {
		if (raw.enabled !== 0) count += 1;
		try {
			const row = toMonitor(raw);
			const at = nextFireOf(row);
			if (at !== null && (next === null || at < next.at)) next = { name: row.name, at };
		} catch {
			// bad rows still count when enabled above
		}
	}
	return { count, next: next === null ? null : { name: redact(next.name), at: new Date(next.at).toISOString() } };
}

const DAY_MS = 24 * 3_600_000;
const emptyInbound = () => ({ pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 });

function ledgerFrom(counts: Partial<Record<DeliveryState, number>>): StatusReport["ledger"] {
	return {
		pending: counts.pending ?? 0,
		inflight: counts.inflight ?? 0,
		confirmed: counts.confirmed ?? 0,
		ambiguous: counts.failed_ambiguous ?? 0,
		expired: counts.expired ?? 0,
	};
}

export type LiveOrigin = Pick<OriginStatus, "ompPid" | "busy">;

/** The `frozen` field of a status report: always a live read (a caller with its own freeze state builds the field itself). */
export function frozenField(homeDir: string): { frozen?: FreezeState } {
	const frozen = readFreeze(homeDir);
	return frozen === undefined ? {} : { frozen };
}

/** Open gates of a home, as the status lines list them (`gateOptions` and optional `hostLoad`/`statfs` test seams). */
export function openGateSummary(
	dbPath: string,
	now = Date.now(),
	gateOptions: ConfigGateOptions = {},
	hostLoad?: Partial<HostLoadReader>,
	statfs?: StatfsReader,
): OpenGateSummary[] {
	return collectGates({
		homeDir: dirname(dbPath),
		now,
		...gateOptions,
		...(hostLoad === undefined ? {} : { hostLoad }),
		...(statfs === undefined ? {} : { statfs }),
	})
		.filter((gate) => gate.state === "open")
		.map((gate) => ({ name: gate.name, detail: gate.detail }));
}

/** Report from the daemon's own store; `live` supplies the per-origin process facts only the daemon knows. */
export function buildStatus(
	store: Store,
	ompVersion: string,
	timezone: string,
	live: (originKey: string) => LiveOrigin,
	openGates: OpenGateSummary[] = [],
	version?: string,
	head?: string,
): StatusReport {
	const counts = store.countInboundByState();
	const inbound: StatusReport["inbound"] = {
		pending: counts.pending ?? 0,
		dispatched: counts.dispatched ?? 0,
		answered: counts.answered ?? 0,
		failed_notified: counts.failed_notified ?? 0,
		discarded: counts.discarded ?? 0,
		uncertain: counts.uncertain ?? 0,
	};
	const deliveryCounts = store.countDeliveriesByState();
	const origins: OriginStatus[] = [];
	for (const { originKey, epoch } of store.listInboundOriginsWithEpoch()) {
		const { ompPid, busy } = live(originKey);
		origins.push({ originKey, epoch, ompPid, busy });
	}
	const report: StatusReport = {
		ompVersion,
		timezone,
		daemonRunning: true,
		origins,
		ledger: ledgerFrom(deliveryCounts),
		inbound,
		monitors: summarizeMonitorRows(store.monitors.listMonitorRows()),
		inboundFailures24h: store.inboundFailuresSince(Date.now() - DAY_MS),
		ownerAttention: store.ownerAttention(Date.now()),
		openGates,
	};
	if (version !== undefined) report.version = version;
	if (head !== undefined) report.head = head;
	return report;
}

/** Read-only fallback when no daemon answers: never opens a `Store`, because opening one re-queues inflight deliveries. */
export function readStatusFromDb(
	dbPath: string,
	ompVersion: string,
	timezone: string,
	gateOptions: ConfigGateOptions = {},
	hostLoad?: Partial<HostLoadReader>,
	statfs?: StatfsReader,
): StatusReport {
	const openGates = (): OpenGateSummary[] => openGateSummary(dbPath, Date.now(), gateOptions, hostLoad, statfs);
	let db: Database | undefined;
	let counts: Pick<
		StatusReport,
		"inbound" | "ledger" | "origins" | "monitors" | "inboundFailures24h" | "ownerAttention" | "slo"
	>;
	try {
		assertRegularLedger(dbPath);
		db = new Database(dbPath, { readonly: true, strict: true });
		counts = readCoreCounts(db);
	} catch (error) {
		// A 0-byte, corrupt or table-less ledger still emits a report naming the open `ledger_unreadable` gate.
		const gates = openGates();
		return {
			ompVersion,
			timezone,
			daemonRunning: false,
			origins: [],
			ledger: ledgerFrom({}),
			inbound: emptyInbound(),
			monitors: { count: 0, next: null },
			inboundFailures24h: {},
			openGates: gates.some((gate) => gate.name === "ledger_unreadable")
				? gates
				: [{ name: "ledger_unreadable", detail: formatLedgerErrorDetail(error) }, ...gates],
			hostSessions: hostSessionsInfo(gateOptions.hostSessionCeiling), // reads /proc, not the ledger
			log: logHealth(dirname(dbPath)),
			...frozenField(dirname(dbPath)),
		};
	} finally {
		db?.close();
	}
	return {
		ompVersion,
		timezone,
		daemonRunning: false,
		...counts,
		openGates: openGates(),
		hostSessions: hostSessionsInfo(gateOptions.hostSessionCeiling),
		log: logHealth(dirname(dbPath)),
		...frozenField(dirname(dbPath)),
	};
}

type StateCount<S extends string> = { state: S; n: number };
type OriginRow = { origin_key: string; epoch: number };

/** The last `slo.db` failure told per home: `status` is asked every few seconds, a lasting failure is logged once. */
const sloFailureTold = new Map<string, string>();

interface QuietSloSources extends Pick<OpenSloSources, "failedNotices"> {
	/** Rows from the caller's open handle; called here, so a throwing read is caught too. */
	readRows?: (() => OpenSloSources["sloRows"]) | undefined;
	log?: Logger;
}

/** 가용성 원장(slo.db)은 별도 파일이다: 읽기 실패는 이 칸만 비우고(undefined) 나머지 상태를 막지 않는다. */
export function readSloQuietly(homeDir: string, now: number, sources: QuietSloSources = {}): SloReport | undefined {
	const { readRows, log, ...open } = sources;
	try {
		const report = readSlo(homeDir, now, { ...open, sloRows: readRows?.() });
		sloFailureTold.delete(homeDir);
		return report;
	} catch (error) {
		const text = String(error);
		if (log !== undefined && sloFailureTold.get(homeDir) !== text) {
			sloFailureTold.set(homeDir, text);
			log.warn("slo_read_failed", { error: text });
		}
		return undefined;
	}
}

/** Inbound and delivery counts, origins and monitors of a read-only handle; throws on an unreadable ledger. */
function readCoreCounts(
	db: Database,
): Pick<StatusReport, "inbound" | "ledger" | "origins" | "monitors" | "inboundFailures24h" | "ownerAttention" | "slo"> {
	// No prototype: a stored state named `__proto__` is counted like any other, not swallowed by the setter (qa-l #11).
	const inbound = Object.assign(Object.create(null) as Record<InboundState, number>, emptyInbound());
	for (const row of db.query(INBOUND_COUNT_SQL).all() as StateCount<InboundState>[]) inbound[row.state] = row.n;
	const deliveryCounts: Partial<Record<DeliveryState, number>> = {};
	const deliveryRows = db.query("SELECT state, COUNT(*) AS n FROM deliveries GROUP BY state").all();
	for (const row of deliveryRows as StateCount<DeliveryState>[]) deliveryCounts[row.state] = row.n;
	const originRows = db.query("SELECT origin_key, epoch FROM origins ORDER BY origin_key").all() as OriginRow[];
	const origins = originRows.map((r) => ({ originKey: r.origin_key, epoch: r.epoch, ompPid: null, busy: false }));
	const ledger = ledgerFrom(deliveryCounts);
	return {
		inbound,
		ledger,
		origins,
		monitors: readMonitorsStatus(db),
		inboundFailures24h: countInboundFailuresSince(db, Date.now() - DAY_MS),
		ownerAttention: countOwnerAttention(db, Date.now()),
		slo: readSloQuietly(dirname(db.filename), Date.now()),
	};
}

/** Monitor count and next fire from a read-only handle; a database that predates monitors has none. */
function readMonitorsStatus(db: Database): MonitorsStatus {
	try {
		const rows = db.query("SELECT * FROM monitors ORDER BY created_at, id").all() as MonitorSql[];
		return summarizeMonitorRows(rows);
	} catch (error) {
		if (error instanceof Error && /no such table/.test(error.message)) return { count: 0, next: null };
		throw error;
	}
}
