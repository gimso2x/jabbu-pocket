import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { INTERRUPTED_NOTICE } from "../channel/failure-notice";
import { classifyFailure } from "../core/failure-kind";
import { prepareOwnerOnlySqlite } from "../sqlite-mode";
import {
	evaluateSlo,
	type FailedTurnsByCause,
	SLO_RESTART_WINDOW_MS,
	SLO_WINDOW_DAYS,
	type SloKind,
	type SloReport,
	type SloRow,
} from "./slo";

/** Liveness ledger of the daemon, in its own `<home>/slo.db` (not `jabbu.db`: no schema version to raise there). */
const SLO_LEDGER_DDL = `CREATE TABLE IF NOT EXISTS slo_ledger (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	at INTEGER NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('alive','boot','restart'))
);
CREATE INDEX IF NOT EXISTS slo_ledger_at ON slo_ledger(at);`;

/** Rows older than this are dropped at boot; the report only reads the last `SLO_WINDOW_DAYS`. */
const KEEP_MS = 30 * 24 * 60 * 60_000;
export const SLO_DB_FILE = "slo.db";
const DAY_MS = 24 * 60 * 60_000;

/** One synchronous insert: the whole cost of a tick. */
export function insertSloRow(db: Database, at: number, kind: SloKind): void {
	db.query("INSERT INTO slo_ledger (at, kind) VALUES (?, ?)").run(at, kind);
}

/** Records a planned restart window starting at `at`, once: a window already recorded at that instant is kept. */
export function insertRestartWindow(db: Database, at: number): void {
	db.query(
		"INSERT INTO slo_ledger (at, kind) SELECT ?1, 'restart' WHERE NOT EXISTS (SELECT 1 FROM slo_ledger WHERE kind = 'restart' AND at = ?1)",
	).run(at);
}

export function pruneSlo(db: Database, now: number): void {
	db.query("DELETE FROM slo_ledger WHERE at < ?").run(now - KEEP_MS);
}

/**
 * The rows the report reads: the window from `now`, plus the last point before it (the gap that crosses the window start
 * is measured from that point) and the 30 minutes before it (a planned restart window that began just before the start).
 * The ledger keeps 30 days, but a report only spans 7, and the dashboard asks for it every 15 seconds.
 */
export function readSloRows(db: Database, now: number): SloRow[] {
	const since = now - SLO_WINDOW_DAYS * DAY_MS - SLO_RESTART_WINDOW_MS;
	const rows = db.query("SELECT at, kind FROM slo_ledger WHERE at >= ?1 ORDER BY at, id").all(since) as SloRow[];
	const before = db
		.query("SELECT at, kind FROM slo_ledger WHERE at < ?1 ORDER BY at DESC, id DESC LIMIT 1")
		.get(since) as SloRow | null;
	return before === null ? rows : [before, ...rows];
}

/** Cause of a failed turn from its owner notice (`[turn failed] <reason> — …` or `INTERRUPTED_NOTICE`); null is `other`. */
export function failureCauseOf(notice: string | null): keyof FailedTurnsByCause {
	if (notice === null) return "other";
	if (notice === INTERRUPTED_NOTICE || /interrupted_by_restart/.test(notice)) return "restart";
	if (classifyFailure(notice).kind === "provider_limit") return "limit";
	if (/\bloop|루프/i.test(notice)) return "loop";
	return "other";
}

/** `failed_notified` inbound rows of the last window by cause, read from the notice delivery of their turn. */
function failedTurnsByCause(db: Database, now: number): FailedTurnsByCause {
	const counts: FailedTurnsByCause = { limit: 0, loop: 0, restart: 0, other: 0 };
	let rows: Array<{ notice: string | null }>;
	try {
		rows = db
			.query(
				`SELECT d.body AS notice FROM inbound i
			LEFT JOIN deliveries d ON d.origin_key = i.origin_key AND d.op_ref = i.op_ref AND d.part = 0
			WHERE i.state = 'failed_notified' AND COALESCE(i.last_event_at, i.dispatched_at, i.created_at) >= ?`,
			)
			.all(now - SLO_WINDOW_DAYS * DAY_MS) as Array<{ notice: string | null }>;
	} catch (error) {
		// A ledger from before these tables or columns has no failed turns to count (the same stance as the monitors line).
		if (error instanceof Error && /no such (table|column)/.test(error.message)) return counts;
		throw error;
	}
	for (const row of rows) counts[failureCauseOf(row.notice)] += 1;
	return counts;
}

/** Opens (creating) `<home>/slo.db` for writing; the ledger lives apart from the mailbox ledger. */
export function openSloDb(homeDir: string): Database {
	const sloPath = join(homeDir, SLO_DB_FILE);
	prepareOwnerOnlySqlite(sloPath);
	const db = new Database(sloPath, { create: true, strict: true });
	try {
		db.run("PRAGMA busy_timeout = 1000");
		db.run("PRAGMA trusted_schema = OFF");
		db.run("PRAGMA journal_mode = WAL");
		db.run("PRAGMA synchronous = NORMAL");
		db.run(SLO_LEDGER_DDL);
	} catch (error) {
		db.close();
		throw error;
	}
	return db;
}

/**
 * The 7-day report of a home, read-only: liveness rows from `slo.db` (none before the daemon first wrote it) and
 * failed turns from `jabbu.db`. Opens and closes its own handles, so the daemon's and the CLI's `status` share it.
 */
export interface OpenSloSources {
	sloRows?: SloRow[];
	failedNotices?: (since: number) => readonly (string | null)[];
}

const SLO_REPORT_CACHE_MS = 2_000;
const sloReportCache = new Map<string, { rows: SloRow[]; at: number; report: SloReport }>();

export function readSlo(homeDir: string, now: number, open?: OpenSloSources): SloReport {
	if (open?.sloRows !== undefined && open?.failedNotices !== undefined) {
		const cached = sloReportCache.get(homeDir);
		if (
			cached !== undefined &&
			cached.rows === open.sloRows &&
			now >= cached.at &&
			now - cached.at < SLO_REPORT_CACHE_MS
		) {
			return cached.report;
		}
		const counts: FailedTurnsByCause = { limit: 0, loop: 0, restart: 0, other: 0 };
		for (const notice of open.failedNotices(now - SLO_WINDOW_DAYS * DAY_MS)) counts[failureCauseOf(notice)] += 1;
		const report: SloReport = { ...evaluateSlo(open.sloRows, now), failedTurnsByCause: counts };
		if (sloReportCache.size > 32) sloReportCache.clear();
		sloReportCache.set(homeDir, { rows: open.sloRows, at: now, report });
		return report;
	}
	let rows: SloRow[] = open?.sloRows ?? [];
	if (open?.sloRows === undefined) {
		const sloPath = join(homeDir, SLO_DB_FILE);
		if (existsSync(sloPath)) {
			const slo = new Database(sloPath, { readonly: true, strict: true });
			try {
				rows = readSloRows(slo, now);
			} finally {
				slo.close();
			}
		}
	}
	if (open?.failedNotices !== undefined) {
		const counts: FailedTurnsByCause = { limit: 0, loop: 0, restart: 0, other: 0 };
		for (const notice of open.failedNotices(now - SLO_WINDOW_DAYS * DAY_MS)) counts[failureCauseOf(notice)] += 1;
		return { ...evaluateSlo(rows, now), failedTurnsByCause: counts };
	}
	const ledger = new Database(join(homeDir, "jabbu.db"), { readonly: true, strict: true });
	try {
		return { ...evaluateSlo(rows, now), failedTurnsByCause: failedTurnsByCause(ledger, now) };
	} finally {
		ledger.close();
	}
}
