import type { Database } from "bun:sqlite";
import { APPROVALS_DDL, INBOUND_THREAD_INDEX_DDL, LANES_DDL } from "./db-schema";
import { columnsOf, migrateInbound } from "./db-sending";
import { FOLLOWUPS_DUE_INDEX_DDL } from "./followup-timers";
import { FOLLOWUP_TIMER_COLUMNS } from "./followups";
import { dropRemovedTables } from "./removed-tables";
import { migrateOldNames } from "./rename-migration";

/** Schema 13/15/21: tables of removed features that nothing reads or writes; `dropRemovedTables` drops them on open. */
const DROPPED_AT_13 = ["thread_mutes", "turn_feedback", "discord_board_posts", "delivery_posts", "turn_snapshots"];
const DROPPED_AT_15 = ["conversation_purposes"];
const DROPPED_AT_21 = ["web_messages"];

/**
 * The schema migrations every open runs after `SCHEMA` created what was missing: columns and indexes an older ledger
 * lacks are added, tables of removed features are dropped, and the two tables whose CHECK constraint widened are
 * rebuilt. Idempotent, and the only thing between `SCHEMA` and the schema version stamp.
 */
export function migrateSchema(db: Database): void {
	const originColumns = new Set(columnsOf(db, "origins"));
	for (const column of ["session_file", "model", "thinking"]) {
		if (!originColumns.has(column)) db.run(`ALTER TABLE origins ADD COLUMN ${column} TEXT`);
	}
	const columns = db.query("PRAGMA table_info(inbound)").all() as Array<{ name: string }>;
	for (const [column, ddl] of [
		["thread_ref", "TEXT"],
		["last_event_at", "INTEGER"],
		["peer_user_id", "TEXT"],
		["injected", "INTEGER NOT NULL DEFAULT 0"],
		["fail_reason", "TEXT"],
	]) {
		if (!columns.some((c) => c.name === column)) db.run(`ALTER TABLE inbound ADD COLUMN ${column} ${ddl}`);
	}
	// Schema 18: a schema-17 `followups` table lacks the timer columns; the due index needs them, so it comes after.
	const followupColumns = new Set(columnsOf(db, "followups"));
	for (const [column, ddl] of FOLLOWUP_TIMER_COLUMNS) {
		if (!followupColumns.has(column)) db.run(`ALTER TABLE followups ADD COLUMN ${column} ${ddl}`);
	}
	db.run(FOLLOWUPS_DUE_INDEX_DDL);
	const deliveryColumns = db.query("PRAGMA table_info(deliveries)").all() as Array<{ name: string }>;
	if (!deliveryColumns.some((column) => column.name === "sent_parts"))
		db.run("ALTER TABLE deliveries ADD COLUMN sent_parts INTEGER");
	if (!deliveryColumns.some((column) => column.name === "reply_ts"))
		db.run("ALTER TABLE deliveries ADD COLUMN reply_ts TEXT");
	if (!deliveryColumns.some((column) => column.name === "auto_resent"))
		db.run("ALTER TABLE deliveries ADD COLUMN auto_resent INTEGER NOT NULL DEFAULT 0");
	if (!deliveryColumns.some((column) => column.name === "expired_handed_at"))
		db.run("ALTER TABLE deliveries ADD COLUMN expired_handed_at INTEGER");
	if (!columnsOf(db, "board_posts").includes("mentions")) db.run("ALTER TABLE board_posts ADD COLUMN mentions TEXT");
	dropRemovedTables(db, [...DROPPED_AT_13, ...DROPPED_AT_15, ...DROPPED_AT_21]);
	db.run("UPDATE inbound SET thread_ref = platform_message_id WHERE thread_ref IS NULL");
	db.run(INBOUND_THREAD_INDEX_DDL);
	migrateInbound(db);
	migrateApprovals(db);
	migrateLanes(db);
	// After the rebuild (which already creates the dashboard columns): a 'replied'-era table lacks them, and every
	// table lacks `mirror_ref` until this adds it.
	const approvalColumns = db.query("PRAGMA table_info(approvals)").all() as Array<{ name: string }>;
	for (const column of ["detail_json", "card_url", "origin_url", "mirror_ref"]) {
		if (!approvalColumns.some((existing) => existing.name === column))
			db.run(`ALTER TABLE approvals ADD COLUMN ${column} TEXT`);
	}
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

/**
 * The `replied` status widens a CHECK constraint, which SQLite cannot ALTER: an approvals table without it is
 * rebuilt (rename, create, copy, drop) in one transaction, copying every shared column and leaving new ones NULL.
 */
function migrateApprovals(db: Database): void {
	const current = db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approvals'").get() as {
		sql: string;
	} | null;
	if (current === null || current.sql.includes("'replied'")) return;
	db.transaction(() => {
		db.run("ALTER TABLE approvals RENAME TO approvals_old");
		db.run(APPROVALS_DDL);
		const fresh = new Set(columnsOf(db, "approvals"));
		const kept = columnsOf(db, "approvals_old").filter((name) => fresh.has(name));
		db.run(`INSERT INTO approvals (${kept}) SELECT ${kept} FROM approvals_old`);
		db.run("DROP TABLE approvals_old");
	})();
}

/**
 * The `paused` status widens a CHECK constraint, which SQLite cannot ALTER: a lanes table without it is
 * rebuilt (rename, create, copy, drop) in one transaction. Existing rows keep their data.
 */
function migrateLanes(db: Database): void {
	const current = db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'lanes'").get() as {
		sql: string;
	} | null;
	if (current === null || current.sql.includes("'paused'")) return;
	db.transaction(() => {
		db.run("ALTER TABLE lanes RENAME TO lanes_old");
		db.run(LANES_DDL);
		db.run(
			"INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at) SELECT name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at FROM lanes_old",
		);
		db.run("DROP TABLE lanes_old");
	})();
}
