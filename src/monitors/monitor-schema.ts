// The monitor tables' schema: the CREATE TABLEs, the columns added after the first schema, and the idempotent
// migration that creates them. Split out of `ledger.ts` (r70 F4) so the ledger stays under its line budget.
import type { Database } from "bun:sqlite";

export const MONITOR_SCHEMA = `
CREATE TABLE IF NOT EXISTS monitors (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	trigger_json TEXT NOT NULL,
	instruction TEXT NOT NULL,
	overlap TEXT NOT NULL DEFAULT 'queue' CHECK (overlap IN ('skip','queue')),
	enabled INTEGER NOT NULL DEFAULT 1,
	channel TEXT,
	copy_channel TEXT,
	model TEXT,
	thinking TEXT,
	deliver TEXT NOT NULL DEFAULT 'turn' CHECK (deliver IN ('turn','verbatim')),
	procedure_files TEXT,
	cursor_at INTEGER NOT NULL,
	last_script_state TEXT CHECK (last_script_state IN ('met','unmet')),
	last_check_error TEXT,
	last_check_error_at INTEGER,
	check_error_streak INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS monitor_slots (
	slot_id INTEGER PRIMARY KEY AUTOINCREMENT,
	monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
	slot_at INTEGER NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('claimed','skipped')),
	reason TEXT,
	created_at INTEGER NOT NULL,
	UNIQUE (monitor_id, slot_at)
);
CREATE TABLE IF NOT EXISTS monitor_events (
	event_id INTEGER PRIMARY KEY AUTOINCREMENT,
	monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
	slot_at INTEGER NOT NULL,
	stage TEXT NOT NULL CHECK (stage IN ('admitted','dispatched','authored','delivered','failed','failed_no_retry','skipped','no_report')),
	payload TEXT,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_attempt_at INTEGER,
	inbound_id TEXT,
	answer TEXT,
	error TEXT,
	delivery_id INTEGER,
	skipped_by INTEGER,
	manual INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS monitor_events_monitor_stage ON monitor_events(monitor_id, stage);
CREATE INDEX IF NOT EXISTS monitor_events_stage ON monitor_events(stage);
CREATE INDEX IF NOT EXISTS monitor_events_monitor_event ON monitor_events(monitor_id, event_id);
CREATE TABLE IF NOT EXISTS monitor_incidents (
	incident_id INTEGER PRIMARY KEY AUTOINCREMENT,
	monitor_id TEXT NOT NULL,
	signature TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'alerted' CHECK (status IN ('alerted','resolved')),
	count INTEGER NOT NULL DEFAULT 1,
	first_at INTEGER NOT NULL,
	last_at INTEGER NOT NULL,
	alerted_at INTEGER NOT NULL,
	UNIQUE (monitor_id, signature)
);
`;

/** Columns added after the first `monitors` schema, as `[name, ddl]`; rows that predate them read null. Rows that
 * predate edge triggering start with no observation (null); monitors that predate verbatim delivery keep running turns. */
const LATER_MONITOR_COLUMNS: Array<readonly [string, string]> = [
	["last_script_state", "TEXT CHECK (last_script_state IN ('met','unmet'))"],
	["last_output_hash", "TEXT"],
	["channel", "TEXT"],
	["copy_channel", "TEXT"],
	["model", "TEXT"],
	["thinking", "TEXT"],
	["deliver", "TEXT NOT NULL DEFAULT 'turn' CHECK (deliver IN ('turn','verbatim'))"],
	["procedure_files", "TEXT"],
	["last_check_error", "TEXT"],
	["last_check_error_at", "INTEGER"],
	["check_error_streak", "INTEGER NOT NULL DEFAULT 0"],
	["restore_state", "TEXT"],
];

/** Creates the monitor tables in a database that may predate them (every statement is idempotent, so opening an old
 * ledger only adds what is missing and never touches its rows). */
export function migrateMonitorSchema(db: Database): void {
	db.run(MONITOR_SCHEMA);
	// BEGIN IMMEDIATE, then re-read the columns inside it: two openers on an unmigrated ledger used to race their
	// ADD COLUMNs (`duplicate column name`); now the second waits on the write lock and re-reads, so its adds are no-ops.
	db.transaction(() => {
		const columns = db.query("PRAGMA table_info(monitors)").all() as Array<{ name: string }>;
		for (const [column, ddl] of LATER_MONITOR_COLUMNS)
			if (!columns.some((existing) => existing.name === column))
				db.run(`ALTER TABLE monitors ADD COLUMN ${column} ${ddl}`);
	}).immediate();
}
