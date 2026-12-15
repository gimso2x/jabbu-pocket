import type { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { columnsOf } from "../store/db-sending";
import { reclaimLedgerSpace } from "./gc-ledger-reclaim";

const DAY_MS = 24 * 60 * 60 * 1000;

/** An older ledger may lack a table a gc pass reads: the pass then has nothing to do there. */
export function hasTable(db: Database, name: string): boolean {
	return db.query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
}

/** How long finished inbound, delivery and monitor-event rows stay in the ledger. */
export const LEDGER_RETENTION_DAYS = 90;

/** Options of `gcSessions` that the ledger-retention pass reads. */
interface LedgerGcOptions {
	now: number;
	dryRun?: boolean;
	removingOrigins?: readonly string[];
}

/** Row counts `gcLedger` removed per table; `inboundOrphans` are the finished inbound rows the age rule left. */
export interface LedgerRemoved {
	inbound: number;
	inboundOrphans: number;
	deliveries: number;
	monitorEvents: number;
	monitorSlots: number;
	inboundConflicts: number;
	/** Resolved incident rows past retention; `alerted` rows are never removed. */
	alertIncidents: number;
	monitorIncidents: number;
	boardPosts: number;
	boardReads: number;
}

export function emptyLedgerRemoved(): LedgerRemoved {
	return {
		inbound: 0,
		inboundOrphans: 0,
		deliveries: 0,
		monitorEvents: 0,
		monitorSlots: 0,
		inboundConflicts: 0,
		alertIncidents: 0,
		monitorIncidents: 0,
		boardPosts: 0,
		boardReads: 0,
	};
}

/**
 * Finished conversation rows past `LEDGER_RETENTION_DAYS` leave the ledger, in one transaction; a dry run only counts.
 * - inbound: `answered`/`failed_notified`/`discarded`, unless a pending approval card was asked from its thread
 *   (`origin_thread_ref`). Such a row whose origin is gone goes at any age (`inboundOrphans`, the younger ones):
 *   origins expire at 30 days, inbound at 90, and the orphans would fail a foreign-key table rebuild. The gc
 *   connection never turns `foreign_keys` on, so the origin delete before them is not refused.
 * - deliveries: `confirmed`/`failed_ambiguous`/`expired`.
 * - monitor_events: the final stages only, aged by `updated_at`; inbound_conflicts: every row aged by `created_at`.
 *   monitor_slots: every row aged by `created_at` whose event is not still owing (`admitted`/`dispatched`/
 *   `authored`/`failed`) — the slot row is `claimSlot`'s exactly-once guard while its event lives.
 * - alert_incidents / monitor_incidents: `resolved` rows aged by `last_at` (the resolution time); `alerted` rows
 *   stay, so a standing condition's suppression and count survive.
 * - board_posts: rows aged by `created_at`. Because `board_posts.id` is `INTEGER PRIMARY KEY` without `AUTOINCREMENT`,
 *   surviving `board_reads` cursors (`last_read`, `last_noticed`) are clamped to `MAX(id)` after deleting old posts so
 *   a reused id never falls behind an older cursor.
 * - board_reads: cursors whose `origin_key` is absent from both `origins` and open `lanes`, or belongs to a `closed`
 *   lane whose `updated_at` is past retention.
 * Waiting, running and uncertain rows, approvals and usage are never touched. A table missing from an old home
 * makes its rule empty instead of failing; so does a column the migration has not added yet (`thread_ref`):
 * an unmigrated ledger has no `thread_ref` backfill, so the pending-card carve-out cannot apply there.
 */
export function removeOriginWithDir(
	db: Database,
	removeRow: { run(...params: [string, string]): { changes: number } },
	originKey: string,
	originDir: string,
	rmDir: boolean,
): boolean {
	db.run("SAVEPOINT gc_origin");
	try {
		if (removeRow.run(originKey, originKey).changes === 0) {
			db.run("RELEASE gc_origin");
			return false;
		}
		if (rmDir) rmSync(originDir, { recursive: true, force: true });
		db.run("RELEASE gc_origin");
		return true;
	} catch {
		db.run("ROLLBACK TO gc_origin");
		db.run("RELEASE gc_origin");
		return false;
	}
}

export function gcLedger(db: Database, options: LedgerGcOptions): LedgerRemoved {
	const cutoff = options.now - LEDGER_RETENTION_DAYS * DAY_MS;
	// `thread_ref` arrives only with `Store.migrate()`; a ledger that was never migrated has the `approvals` table
	// but no column to join it on, so the pending-card term is omitted rather than throwing `no such column`.
	const hasThreadRef = columnsOf(db, "inbound").includes("thread_ref");
	const finished = [
		"i.state IN ('answered','failed_notified','discarded')",
		hasTable(db, "approvals") && hasThreadRef
			? "NOT EXISTS (SELECT 1 FROM approvals a WHERE a.status = 'pending' AND a.origin_thread_ref = i.thread_ref)"
			: undefined,
	]
		.filter((term) => term !== undefined)
		.join(" AND ");
	const inboundWhere = `i.created_at < ? AND ${finished}`;
	const orphansWhere = `i.created_at >= ? AND ${finished} AND NOT EXISTS (SELECT 1 FROM origins o WHERE o.origin_key = i.origin_key)`;
	const deliveriesWhere = "d.created_at < ? AND d.state IN ('confirmed','failed_ambiguous','expired')";
	const hasDeliveries = hasTable(db, "deliveries");
	const events = hasTable(db, "monitor_events");
	const slots = hasTable(db, "monitor_slots");
	const conflicts = hasTable(db, "inbound_conflicts");
	const alertIncidents = hasTable(db, "alert_incidents");
	const monitorIncidents = hasTable(db, "monitor_incidents");
	const hasBoardPosts = hasTable(db, "board_posts");
	const hasBoardReads = hasTable(db, "board_reads");
	const hasLanes = hasTable(db, "lanes");
	const eventsWhere = "stage IN ('delivered','failed_no_retry','skipped','no_report') AND updated_at < ?";
	// The live-event stages of PENDING_COUNT_SQL (src/monitors/ledger.ts): a slot whose event still owes a turn
	// stays, so `claimSlot` keeps its exactly-once guard. Without `monitor_events` there is no live event to keep.
	const slotsWhere = events
		? "s.created_at < ? AND NOT EXISTS (SELECT 1 FROM monitor_events e WHERE e.monitor_id = s.monitor_id AND e.slot_at = s.slot_at AND e.stage IN ('admitted','dispatched','authored','failed'))"
		: "s.created_at < ?";
	const count = (sql: string) => (db.query(`SELECT COUNT(*) AS n FROM ${sql}`).get(cutoff) as { n: number }).n;
	const incidentsWhere = "status = 'resolved' AND last_at < ?";
	const boardPostsWhere = "created_at < ?";
	const boardReadsWhere = hasLanes
		? "(NOT EXISTS (SELECT 1 FROM origins o WHERE o.origin_key = r.origin_key) AND NOT EXISTS (SELECT 1 FROM lanes l WHERE l.origin_key = r.origin_key AND l.status != 'closed')) OR EXISTS (SELECT 1 FROM lanes l WHERE l.origin_key = r.origin_key AND l.status = 'closed' AND l.updated_at < ?)"
		: "NOT EXISTS (SELECT 1 FROM origins o WHERE o.origin_key = r.origin_key)";
	const countBoardReads = (): number => {
		const stmt = db.query(`SELECT COUNT(*) AS n FROM board_reads AS r WHERE ${boardReadsWhere}`);
		return ((hasLanes ? stmt.get(cutoff) : stmt.get()) as { n: number }).n;
	};
	const removed: LedgerRemoved = {
		inbound: count(`inbound i WHERE ${inboundWhere}`),
		inboundOrphans: count(`inbound i WHERE ${orphansWhere}`),
		deliveries: hasDeliveries ? count(`deliveries d WHERE ${deliveriesWhere}`) : 0,
		monitorEvents: events ? count(`monitor_events WHERE ${eventsWhere}`) : 0,
		monitorSlots: slots ? count(`monitor_slots AS s WHERE ${slotsWhere}`) : 0,
		inboundConflicts: conflicts ? count("inbound_conflicts WHERE created_at < ?") : 0,
		alertIncidents: alertIncidents ? count(`alert_incidents WHERE ${incidentsWhere}`) : 0,
		monitorIncidents: monitorIncidents ? count(`monitor_incidents WHERE ${incidentsWhere}`) : 0,
		boardPosts: hasBoardPosts ? count(`board_posts WHERE ${boardPostsWhere}`) : 0,
		boardReads: hasBoardReads ? countBoardReads() : 0,
	};
	if (options.dryRun === true && options.removingOrigins !== undefined && options.removingOrigins.length > 0) {
		const unique = [...new Set(options.removingOrigins)];
		for (let i = 0; i < unique.length; i += 500) {
			const chunk = unique.slice(i, i + 500);
			const placeholders = chunk.map(() => "?").join(", ");
			const row = db
				.query(
					`SELECT COUNT(*) AS n FROM inbound i WHERE i.created_at >= ? AND ${finished} AND EXISTS (SELECT 1 FROM origins o WHERE o.origin_key = i.origin_key) AND i.origin_key IN (${placeholders})`,
				)
				.get(cutoff, ...chunk) as { n: number };
			removed.inboundOrphans += row.n;
			if (hasBoardReads) {
				const laneKeep = hasLanes
					? " AND NOT EXISTS (SELECT 1 FROM lanes l WHERE l.origin_key = r.origin_key AND (l.status != 'closed' OR l.updated_at < ?))"
					: "";
				const readsSql = `SELECT COUNT(*) AS n FROM board_reads AS r WHERE EXISTS (SELECT 1 FROM origins o WHERE o.origin_key = r.origin_key)${laneKeep} AND r.origin_key IN (${placeholders})`;
				const readsRow = (hasLanes ? db.query(readsSql).get(cutoff, ...chunk) : db.query(readsSql).get(...chunk)) as {
					n: number;
				};
				removed.boardReads += readsRow.n;
			}
		}
	}
	if (options.dryRun === true) return removed;
	const removedTotal = Object.values(removed).reduce((total, count) => total + count, 0);
	db.transaction(() => {
		if (hasDeliveries) db.query(`DELETE FROM deliveries AS d WHERE ${deliveriesWhere}`).run(cutoff);
		db.query(`DELETE FROM inbound AS i WHERE ${inboundWhere}`).run(cutoff);
		db.query(`DELETE FROM inbound AS i WHERE ${orphansWhere}`).run(cutoff);
		if (events) db.query(`DELETE FROM monitor_events WHERE ${eventsWhere}`).run(cutoff);
		if (slots) db.query(`DELETE FROM monitor_slots AS s WHERE ${slotsWhere}`).run(cutoff);
		if (conflicts) db.query("DELETE FROM inbound_conflicts WHERE created_at < ?").run(cutoff);
		if (alertIncidents) db.query(`DELETE FROM alert_incidents WHERE ${incidentsWhere}`).run(cutoff);
		if (monitorIncidents) db.query(`DELETE FROM monitor_incidents WHERE ${incidentsWhere}`).run(cutoff);
		if (hasBoardReads) {
			const del = db.query(`DELETE FROM board_reads AS r WHERE ${boardReadsWhere}`);
			if (hasLanes) del.run(cutoff);
			else del.run();
		}
		if (hasBoardPosts) {
			db.query(`DELETE FROM board_posts WHERE ${boardPostsWhere}`).run(cutoff);
			if (hasBoardReads) {
				const maxId = (db.query("SELECT COALESCE(MAX(id), 0) AS n FROM board_posts").get() as { n: number }).n;
				db.query(
					"UPDATE board_reads SET last_read = MIN(last_read, ?1), last_noticed = MIN(last_noticed, ?1) WHERE last_read > ?1 OR last_noticed > ?1",
				).run(maxId);
			}
		}
	})();
	// A dry run returned above; only a pass that actually deleted rows pays for the maintenance pragmas.
	if (removedTotal > 0) reclaimLedgerSpace(db);
	return removed;
}
