import { Database } from "bun:sqlite";
import { dirname } from "node:path";
import { type MonitorRow, type MonitorSql, nextFireOf, toMonitor } from "../monitors/ledger";
import type { AgyAccountsStatus } from "../omp/agy-account-pool";
import { type FreezeState, readFreeze } from "../ops/freeze";
import { assertRegularLedger, type ConfigGateOptions, collectGates } from "../ops/gates";
import { readSlo } from "../ops/slo-store";
import { type DeliveryState, INBOUND_COUNT_SQL, type InboundState, type Store } from "../store/db";
import { formatLedgerErrorDetail } from "../store/sqlite-error";
import type { HostLoadReader, StatfsReader } from "../turn/host-resources";
import { type HostSessionsInfo, hostSessionsInfo } from "../turn/host-sessions";
import type { DetachedAdapter } from "./adapter-loss";
import { type LogHealth, logHealth } from "./log-health";

export { renderStatusText } from "./status-render";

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
	/** Open health gates (the same projection as `jabbu-pocket gates`; the daemon reuses its last gate evaluation for up to a minute, `GateSummaryCache`); empty when every gate is closed. */
	openGates: OpenGateSummary[];
	/** Present while `<home>/FROZEN` exists: no autonomous action runs, owner conversation continues. */
	frozen?: FreezeState;
	/** Present while `jabbu-pocket drain` holds new work back for a restart: what is still unfinished. */
	drain?: DrainCounts;
	/** Running omp RPC sessions on this host and ceiling (0 = off). */
	hostSessions?: HostSessionsInfo;
	providerConcurrency?: Record<string, { inFlight: number; limit: number; waiting: number }>; // A-2 실황(한도 설정 프로바이더만), 없으면 상한 없음
	agyAccounts?: AgyAccountsStatus; // active and blocked aliases of the `agy` account pool, when enabled
	/** Live log file (`<home>/logs/jabbu.log`): path, size and writability; absent before the first daemon start. */
	log?: LogHealth;
	slo?: ReturnType<typeof readSlo> | undefined; // 7-day availability, restarts, failed turns by cause
	detachedAdapters?: DetachedAdapter[]; // chat adapters dropped since boot; absent when none lost
}

/** Unfinished work a restart drain waits for; the drain completes when all three are 0. */
export interface DrainCounts {
	turns: number;
	hostTools: number;
	approvals: number;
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

export function summarizeMonitors(rows: MonitorRow[]): MonitorsStatus {
	const enabled = rows.filter((row) => row.enabled).length;
	let next: { name: string; at: number } | null = null;
	for (const row of rows) {
		const at = nextFireOf(row);
		if (at !== null && (next === null || at < next.at)) next = { name: row.name, at };
	}
	return { count: enabled, next: next === null ? null : { name: next.name, at: new Date(next.at).toISOString() } };
}
export function summarizeMonitorRows(rows: MonitorSql[]): MonitorsStatus {
	const readable = rows.flatMap((raw) => {
		try {
			const row = toMonitor(raw);
			nextFireOf(row);
			return [row];
		} catch {
			return [];
		}
	});
	return { ...summarizeMonitors(readable), count: rows.filter((raw) => raw.enabled !== 0).length }; // bad rows count too
}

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
	const inbound = emptyInbound();
	for (const state of Object.keys(inbound) as Array<keyof typeof inbound>) inbound[state] = counts[state] ?? 0;
	const deliveryCounts = store.countDeliveriesByState();
	const origins: OriginStatus[] = [];
	for (const originKey of store.distinctInboundOrigins()) {
		const origin = store.getOrigin(originKey);
		if (origin) origins.push({ originKey, epoch: origin.epoch, ...live(originKey) });
	}
	return {
		ompVersion,
		...(version === undefined ? {} : { version }),
		...(head === undefined ? {} : { head }),
		timezone,
		daemonRunning: true,
		origins,
		ledger: ledgerFrom(deliveryCounts),
		inbound,
		monitors: summarizeMonitorRows(store.listMonitorRows()),
		openGates,
	};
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
	let counts: Pick<StatusReport, "inbound" | "ledger" | "origins" | "monitors" | "slo">;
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

/** Inbound and delivery counts, origins and monitors of a read-only handle; throws on an unreadable ledger. */
function readCoreCounts(db: Database): Pick<StatusReport, "inbound" | "ledger" | "origins" | "monitors" | "slo"> {
	// No prototype: a stored state named `__proto__` is counted like any other, not swallowed by the setter (qa-l #11).
	const inbound = Object.assign(Object.create(null) as Record<InboundState, number>, emptyInbound());
	for (const row of db.query(INBOUND_COUNT_SQL).all() as StateCount<InboundState>[]) inbound[row.state] = row.n;
	const deliveryCounts: Partial<Record<DeliveryState, number>> = {};
	const deliveryRows = db.query("SELECT state, COUNT(*) AS n FROM deliveries GROUP BY state").all();
	for (const row of deliveryRows as StateCount<DeliveryState>[]) deliveryCounts[row.state] = row.n;
	const originRows = db.query("SELECT origin_key, epoch FROM origins ORDER BY origin_key").all() as OriginRow[];
	const origins = originRows.map((r) => ({ originKey: r.origin_key, epoch: r.epoch, ompPid: null, busy: false }));
	const ledger = ledgerFrom(deliveryCounts);
	return { inbound, ledger, origins, monitors: readMonitorsStatus(db), slo: readSlo(dirname(db.filename), Date.now()) };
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
