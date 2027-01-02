import type { Database } from "bun:sqlite";
import { INBOUND_DDL, INBOUND_INDEX_NAMES, INBOUND_INDEXES_DDL, INBOUND_THREAD_INDEX_DDL } from "./db-schema";

export function columnsOf(db: Database, table: string): string[] {
	return (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
}

/** True when `table` lacks at least one declared column (read-only `PRAGMA table_info` check). */
export function hasMissingColumns(
	db: Database,
	table: string,
	columns: ReadonlyArray<readonly [string, string]>,
): boolean {
	const existing = new Set(columnsOf(db, table));
	return columns.some(([column]) => !existing.has(column));
}

/** Adds the `[name, declaration]` columns an older `table` lacks. */
export function addMissingColumns(
	db: Database,
	table: string,
	columns: ReadonlyArray<readonly [string, string]>,
): void {
	const existing = new Set(columnsOf(db, table));
	for (const [column, ddl] of columns)
		if (!existing.has(column)) db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

/**
 * A CHECK constraint cannot be ALTERed in SQLite, so a table whose constraint lacks the status `added` is rebuilt
 * (rename, `create`, copy, drop) in one transaction: every column both tables have is copied as is, columns the old
 * table lacks stay NULL or default. Every open calls it, so a table already in shape takes no write lock.
 */
export function rebuildWithoutStatus(db: Database, table: string, added: string, create: () => void): void {
	if (!lacksStatus(db, table, added)) return;
	db.transaction(() => {
		if (!lacksStatus(db, table, added)) return;
		db.run(`ALTER TABLE ${table} RENAME TO ${table}_old`);
		create();
		const fresh = new Set(columnsOf(db, table));
		const kept = columnsOf(db, `${table}_old`).filter((name) => fresh.has(name));
		db.run(`INSERT INTO ${table} (${kept}) SELECT ${kept} FROM ${table}_old`);
		db.run(`DROP TABLE ${table}_old`);
	}).immediate();
}

function lacksStatus(db: Database, table: string, status: string): boolean {
	const current = db
		.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(table);
	return current !== null && !current.sql.includes(`'${status}'`);
}

/**
 * The `uncertain` and `sending` states widened the constraint of `inbound`. A RENAME keeps the old table's indexes under
 * their names, so they are dropped first and all seven recreated on the new table; `inbound_id` is copied too, so the
 * AUTOINCREMENT sequence carries on. `inbound.origin_key` references `origins`, and a long-lived ledger holds rows whose
 * origin is gone (2026-11-20: 522 answered rows of removed Slack threads), so the copy runs with `foreign_keys` off, as
 * SQLite's table-rebuild procedure prescribes; the pragma is a no-op inside a transaction, so it is switched around it.
 * The rows keep exactly the references they had.
 */
export function migrateInbound(db: Database): void {
	if (!lacksStatus(db, "inbound", "sending")) return;
	db.run("PRAGMA foreign_keys = OFF");
	try {
		rebuildWithoutStatus(db, "inbound", "sending", () => {
			for (const name of INBOUND_INDEX_NAMES) db.run(`DROP INDEX IF EXISTS ${name}`);
			db.run(INBOUND_DDL);
			db.run(INBOUND_INDEXES_DDL);
			db.run(INBOUND_THREAD_INDEX_DDL);
		});
	} finally {
		db.run("PRAGMA foreign_keys = ON");
	}
}
