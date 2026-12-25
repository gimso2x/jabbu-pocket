import type { Database } from "bun:sqlite";
import { FollowupTimerLedger } from "./followup-timers";

/**
 * Armed background follow-ups: one row per detached job whose end will inject a `[자동 후속]` turn into a thread.
 * A thread with an open row (`closed_at IS NULL`) shows `⏳` instead of `✅` when its turn ends.
 */
export const FOLLOWUPS_DDL = `CREATE TABLE IF NOT EXISTS followups (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	origin TEXT NOT NULL,
	thread_ref TEXT NOT NULL,
	label TEXT NOT NULL,
	armed_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	closed_at INTEGER,
	close_reason TEXT,
	due_at INTEGER,
	note TEXT,
	cron TEXT,
	zone TEXT,
	set_at INTEGER,
	fired INTEGER NOT NULL DEFAULT 0,
	injected INTEGER NOT NULL DEFAULT 0,
	close_on_peer INTEGER NOT NULL DEFAULT 0,
	fired_marker_ts TEXT
);
CREATE INDEX IF NOT EXISTS followups_open_thread ON followups(thread_ref) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS followups_open_expiry ON followups(expires_at) WHERE closed_at IS NULL;`;

/**
 * The timer columns of schema 18, plus the fired marker of schema 20, as `[name, declaration]`: `migrateSchema`
 * adds the ones a schema-17 table lacks. Keep in step with `FOLLOWUPS_DDL`.
 */
export const FOLLOWUP_TIMER_COLUMNS: ReadonlyArray<readonly [string, string]> = [
	["due_at", "INTEGER"],
	["note", "TEXT"],
	["cron", "TEXT"],
	["zone", "TEXT"],
	["set_at", "INTEGER"],
	["fired", "INTEGER NOT NULL DEFAULT 0"],
	["injected", "INTEGER NOT NULL DEFAULT 0"],
	["close_on_peer", "INTEGER NOT NULL DEFAULT 0"],
	["fired_marker_ts", "TEXT"],
];

export type FollowupCloseReason =
	| "injected"
	| "disarmed"
	| "expired"
	| "reset"
	| "fired"
	| "peer_reply"
	| "missed"
	| "thread_gone";

export interface FollowupRow {
	id: number;
	origin: string;
	threadRef: string;
	label: string;
	armedAt: number;
	expiresAt: number;
	/** Next occurrence of a timer; `null` for a wait row or a timer with nothing left to fire. */
	dueAt: number | null;
	/** When a timer was set; `null` for a wait row, so a row is a timer iff this is not `null`. */
	setAt: number | null;
}

interface RawRow {
	id: number;
	origin: string;
	thread_ref: string;
	label: string;
	armed_at: number;
	expires_at: number;
	due_at: number | null;
	set_at: number | null;
}

const toRow = (raw: RawRow): FollowupRow => ({
	id: raw.id,
	origin: raw.origin,
	threadRef: raw.thread_ref,
	label: raw.label,
	armedAt: raw.armed_at,
	expiresAt: raw.expires_at,
	dueAt: raw.due_at,
	setAt: raw.set_at,
});

const COLUMNS = "id, origin, thread_ref, label, armed_at, expires_at, due_at, set_at";

/** The `followups` table. Every close is a compare-and-set on `closed_at IS NULL`, so a repeated close does nothing. */
export class FollowupLedger {
	readonly #db: Database;
	/** The timer rows (`set_at IS NOT NULL`) of the same table. */
	readonly timers: FollowupTimerLedger;

	constructor(db: Database) {
		this.#db = db;
		this.timers = new FollowupTimerLedger(db);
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

	/** Whether any follow-up of the thread was ever armed, open or closed: the thread existed. */
	hasRow(threadRef: string): boolean {
		return this.#db.query("SELECT 1 FROM followups WHERE thread_ref = ? LIMIT 1").get(threadRef) !== null;
	}

	/** Thread refs (`<channel>:<thread>`) with an open row, each once: threads the recovery must still read. */
	openThreadRefs(): string[] {
		const rows = this.#db
			.query("SELECT DISTINCT thread_ref AS ref FROM followups WHERE closed_at IS NULL")
			.all() as Array<{ ref: string }>;
		return rows.map((row) => row.ref);
	}

	/** The open row of that id, or `undefined` when it is unknown or closed. */
	open(id: number): FollowupRow | undefined {
		const raw = this.#db
			.query(`SELECT ${COLUMNS} FROM followups WHERE id = ? AND closed_at IS NULL`)
			.get(id) as RawRow | null;
		return raw === null ? undefined : toRow(raw);
	}

	/**
	 * Closes one open row; the row it closed, or `undefined` when it is unknown or was closed already. `injected` closes
	 * wait rows only: a timer does not end by an inject.
	 */
	close(id: number, reason: FollowupCloseReason, now: number): FollowupRow | undefined {
		const waitOnly = reason === "injected" ? " AND set_at IS NULL" : "";
		const raw = this.#db
			.query(
				`UPDATE followups SET closed_at = ?, close_reason = ? WHERE id = ? AND closed_at IS NULL${waitOnly} RETURNING ${COLUMNS}`,
			)
			.get(now, reason, id) as RawRow | null;
		return raw === null ? undefined : toRow(raw);
	}

	/**
	 * Closes every open wait row of the thread; timer rows (`set_at IS NOT NULL`) survive — a timer is an alarm on
	 * the thread, not a wait for a detached job, so it ends only via disarm / fire / expiry / peer-reply / missed.
	 * `armedBy` leaves rows armed after it open. The rows it closed.
	 */
	closeThread(
		threadRef: string,
		reason: FollowupCloseReason,
		now: number,
		armedBy = Number.MAX_SAFE_INTEGER,
	): FollowupRow[] {
		const openWaits = "thread_ref = ? AND closed_at IS NULL AND set_at IS NULL AND armed_at <= ?";
		const raws = this.#db
			.query(`UPDATE followups SET closed_at = ?, close_reason = ? WHERE ${openWaits} RETURNING ${COLUMNS}`)
			.all(now, reason, threadRef, armedBy) as RawRow[];
		return raws.map(toRow);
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
