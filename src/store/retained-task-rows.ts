import { Database } from "bun:sqlite";

/** Rows of the removed TASK feature that an older database still holds; they are kept, never read by any feature. */
export interface RetainedTaskRows {
	/** `tasks` rows that never finished (`working`, `blocked`, `review`). */
	tasks: number;
	/** Backlog rows still waiting to be dispatched (`queued`); 0 when the backlog table is gone. */
	queued: number;
}

const hasTable = (db: Database, name: string): boolean =>
	db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;

const countOf = (db: Database, sql: string): number => (db.query(sql).get() as { n: number }).n;

/**
 * What the database at `dbPath` still holds of the removed TASK feature: `undefined` when it has no `tasks` table (a
 * new database never creates one), else the unfinished and queued row counts. Opened read-only — no write, no DDL.
 */
export function retainedTaskRows(dbPath: string): RetainedTaskRows | undefined {
	const db = new Database(dbPath, { readonly: true });
	try {
		if (!hasTable(db, "tasks")) return undefined;
		return {
			tasks: countOf(db, "SELECT COUNT(*) AS n FROM tasks WHERE status IN ('working','blocked','review')"),
			queued: hasTable(db, "task_queue")
				? countOf(db, "SELECT COUNT(*) AS n FROM task_queue WHERE status = 'queued'")
				: 0,
		};
	} finally {
		db.close();
	}
}
