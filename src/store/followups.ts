import type { Database } from "bun:sqlite";

/**
 * Armed background follow-ups: one row per detached job whose end will inject a `[자동 후속]` turn into a thread.
 * A thread with an open row (`closed_at IS NULL`) shows `[waiting]` instead of `[done]` when its turn ends.
 */
export const FOLLOWUPS_DDL = `CREATE TABLE IF NOT EXISTS followups (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	origin TEXT NOT NULL,
	thread_ref TEXT NOT NULL,
	label TEXT NOT NULL,
	armed_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	closed_at INTEGER,
	close_reason TEXT
);
CREATE INDEX IF NOT EXISTS followups_open_thread ON followups(thread_ref) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS followups_open_expiry ON followups(expires_at) WHERE closed_at IS NULL;`;

export type FollowupCloseReason = "injected" | "disarmed" | "expired" | "reset";

export interface FollowupRow {
	id: number;
	origin: string;
	threadRef: string;
	label: string;
	armedAt: number;
	expiresAt: number;
}

interface RawRow {
	id: number;
	origin: string;
	thread_ref: string;
	label: string;
	armed_at: number;
	expires_at: number;
}

const toRow = (raw: RawRow): FollowupRow => ({
	id: raw.id,
	origin: raw.origin,
	threadRef: raw.thread_ref,
	label: raw.label,
	armedAt: raw.armed_at,
	expiresAt: raw.expires_at,
});

const COLUMNS = "id, origin, thread_ref, label, armed_at, expires_at";

/** The `followups` table. Every close is a compare-and-set on `closed_at IS NULL`, so a repeated close does nothing. */
export class FollowupLedger {
	readonly #db: Database;

	constructor(db: Database) {
		this.#db = db;
	}

	arm(input: { origin: string; threadRef: string; label: string; now: number; ttlMs: number }): number {
		const result = this.#db
			.query("INSERT INTO followups (origin, thread_ref, label, armed_at, expires_at) VALUES (?, ?, ?, ?, ?)")
			.run(input.origin, input.threadRef, input.label, input.now, input.now + input.ttlMs);
		return Number(result.lastInsertRowid);
	}

	/** How many follow-ups of the thread are still open. */
	openCount(threadRef: string): number {
		const row = this.#db
			.query("SELECT COUNT(*) AS n FROM followups WHERE thread_ref = ? AND closed_at IS NULL")
			.get(threadRef) as { n: number };
		return row.n;
	}

	/** Closes one open row; the row it closed, or `undefined` when it is unknown or was closed already. */
	close(id: number, reason: FollowupCloseReason, now: number): FollowupRow | undefined {
		return this.#db.transaction((): FollowupRow | undefined => {
			const raw = this.#db
				.query(`SELECT ${COLUMNS} FROM followups WHERE id = ? AND closed_at IS NULL`)
				.get(id) as RawRow | null;
			if (raw === null) return undefined;
			this.#db.query("UPDATE followups SET closed_at = ?, close_reason = ? WHERE id = ?").run(now, reason, id);
			return toRow(raw);
		})();
	}

	/** Closes every open row of the thread; the rows it closed. */
	closeThread(threadRef: string, reason: FollowupCloseReason, now: number): FollowupRow[] {
		return this.#db.transaction((): FollowupRow[] => {
			const raws = this.#db
				.query(`SELECT ${COLUMNS} FROM followups WHERE thread_ref = ? AND closed_at IS NULL ORDER BY id`)
				.all(threadRef) as RawRow[];
			this.#db
				.query("UPDATE followups SET closed_at = ?, close_reason = ? WHERE thread_ref = ? AND closed_at IS NULL")
				.run(now, reason, threadRef);
			return raws.map(toRow);
		})();
	}

	/** Ids of the open rows whose time is up. */
	dueIds(now: number): number[] {
		const rows = this.#db
			.query("SELECT id FROM followups WHERE closed_at IS NULL AND expires_at <= ? ORDER BY id")
			.all(now) as Array<{ id: number }>;
		return rows.map((row) => row.id);
	}

	/**
	 * Closes one due row as `expired` and runs `whileClosed` in the same transaction, so the row closes together with
	 * the warning it records: a rescan or a restart finds it closed and warns no more. `undefined`: not open or not due.
	 */
	expire(id: number, now: number, whileClosed: (row: FollowupRow) => void): FollowupRow | undefined {
		return this.#db.transaction((): FollowupRow | undefined => {
			const raw = this.#db
				.query(`SELECT ${COLUMNS} FROM followups WHERE id = ? AND closed_at IS NULL AND expires_at <= ?`)
				.get(id, now) as RawRow | null;
			if (raw === null) return undefined;
			this.#db.query("UPDATE followups SET closed_at = ?, close_reason = 'expired' WHERE id = ?").run(now, id);
			const row = toRow(raw);
			whileClosed(row);
			return row;
		})();
	}
}
