import type { Database } from "bun:sqlite";
import { APPROVALS, BOARD_POSTS, DELIVERIES, INBOUND, ORIGINS } from "./db-rows";
import { APPROVALS_DDL, INBOUND_THREAD_INDEX_DDL, LANES_DDL } from "./db-schema";
import { addMissingColumns, migrateInbound, rebuildWithoutStatus } from "./db-sending";
import { FOLLOWUPS_DUE_INDEX_DDL, TIMERS } from "./followup-timers";
import { dropRemovedTables } from "./removed-tables";
import { migrateOldNames } from "./rename-migration";

/** Schema 13/15/21/27: tables of removed features that nothing reads or writes; `dropRemovedTables` drops them on open. */
const DROPPED_AT_13 = ["thread_mutes", "turn_feedback", "discord_board_posts", "delivery_posts", "turn_snapshots"];
const DROPPED_AT_15 = ["conversation_purposes"];
const DROPPED_AT_21 = ["web_messages"];
const DROPPED_AT_27 = ["promises"];

/**
 * The schema migrations every open runs after `SCHEMA` created what was missing: columns and indexes an older ledger
 * lacks are added, tables of removed features are dropped, and the tables whose CHECK constraint widened are
 * rebuilt. Idempotent, and the only thing between `SCHEMA` and the schema version stamp.
 */
export function migrateSchema(db: Database): void {
	for (const table of [ORIGINS, INBOUND, DELIVERIES]) addMissingColumns(db, table.name, table.declared);
	// Schema 18: a schema-17 `followups` table lacks the timer columns; the due index needs them, so it comes after.
	addMissingColumns(db, "followups", TIMERS.declared);
	db.run(FOLLOWUPS_DUE_INDEX_DDL);
	addMissingColumns(db, "board_posts", BOARD_POSTS.declared);
	dropRemovedTables(db, [...DROPPED_AT_13, ...DROPPED_AT_15, ...DROPPED_AT_21, ...DROPPED_AT_27]);
	if (db.query("SELECT 1 FROM inbound WHERE thread_ref IS NULL LIMIT 1").get() !== null)
		db.run("UPDATE inbound SET thread_ref = platform_message_id WHERE thread_ref IS NULL");
	db.run(INBOUND_THREAD_INDEX_DDL);
	migrateInbound(db);
	rebuildWithoutStatus(db, "approvals", "replied", () => db.run(APPROVALS_DDL));
	rebuildWithoutStatus(db, "lanes", "paused", () => db.run(LANES_DDL));
	// After the rebuild (which already creates the dashboard columns): a 'replied'-era table lacks them, and every
	// table lacks `mirror_ref` until this adds it.
	addMissingColumns(db, "approvals", APPROVALS.declared);
	// The approvals status index lives here, not in SCHEMA: the rebuild above drops the old table's indexes, so a
	// pre-'replied' ledger would end this open without it; run on every open, the 'pending' scan stays indexed.
	db.run("CREATE INDEX IF NOT EXISTS approvals_status ON approvals(status)");
	migrateOldNames(db);
	installStatementCache(db);
}

function installStatementCache(db: Database): void {
	const stmts = new Map<string, ReturnType<Database["prepare"]>>();
	const prepare = db.prepare.bind(db);
	const close = db.close.bind(db);
	db.query = ((sql: string) => {
		let stmt = stmts.get(sql);
		if (stmt !== undefined) return stmt;
		if (stmts.size >= 256) {
			const oldest = stmts.keys().next().value;
			if (oldest !== undefined) {
				stmts.get(oldest)?.finalize();
				stmts.delete(oldest);
			}
		}
		stmt = prepare(sql);
		stmts.set(sql, stmt);
		return stmt;
	}) as typeof db.query;
	db.close = ((throwOnError?: boolean) => {
		for (const stmt of stmts.values()) stmt.finalize();
		stmts.clear();
		return close(throwOnError);
	}) as typeof db.close;
}
