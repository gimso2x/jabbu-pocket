import type { Database } from "bun:sqlite";
import { FOLLOWUP_COLUMNS, FollowupTimerLedger, TIMERS } from "./followup-timers";
import { type RowOf, type RowsOf, Table } from "./table";

/**
 * Armed background follow-ups: one row per detached job whose end will inject a `[자동 후속]` turn into a thread.
 * A thread with an open row (`closed_at IS NULL`) shows `⏳` instead of `✅` when its turn ends.
 */
export const FOLLOWUPS_DDL = `${TIMERS.create()}
CREATE INDEX IF NOT EXISTS followups_open_thread ON followups(thread_ref) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS followups_open_expiry ON followups(expires_at) WHERE closed_at IS NULL;`;

export type FollowupCloseReason =
	| "injected"
	| "disarmed"
	| "expired"
	| "reset"
	| "fired"
	| "peer_reply"
	| "missed"
	| "thread_gone";

/** The columns a wait row uses. */
const FOLLOWUPS = new Table("followups", {
	id: FOLLOWUP_COLUMNS.id,
	origin: FOLLOWUP_COLUMNS.origin,
	threadRef: FOLLOWUP_COLUMNS.threadRef,
	label: FOLLOWUP_COLUMNS.label,
	armedAt: FOLLOWUP_COLUMNS.armedAt,
	expiresAt: FOLLOWUP_COLUMNS.expiresAt,
	closedAt: FOLLOWUP_COLUMNS.closedAt,
	closeReason: FOLLOWUP_COLUMNS.closeReason,
	dueAt: FOLLOWUP_COLUMNS.dueAt,
	setAt: FOLLOWUP_COLUMNS.setAt,
});
export type FollowupRow = RowOf<typeof FOLLOWUPS>;

/** The `followups` table. Every close is a compare-and-set on `closed_at IS NULL`, so a repeated close does nothing. */
export class FollowupLedger {
	readonly #db: Database;
	readonly #rows: RowsOf<typeof FOLLOWUPS>;
	/** The timer rows (`set_at IS NOT NULL`) of the same table. */
	readonly timers: FollowupTimerLedger;

	constructor(db: Database) {
		this.#db = db;
		this.#rows = FOLLOWUPS.on(db);
		this.timers = new FollowupTimerLedger(db);
	}

	arm(input: { origin: string; threadRef: string; label: string; now: number; ttlMs: number }): number {
		const { origin, threadRef, label, now, ttlMs } = input;
		return this.#rows.insert({ origin, threadRef, label, armedAt: now, expiresAt: now + ttlMs }).id;
	}

	/** How many follow-ups of the thread are still open. */
	openCount(threadRef: string): number {
		return this.#rows.count({ threadRef, closedAt: null });
	}

	/** Whether any follow-up of the thread was ever armed, open or closed: the thread existed. */
	hasRow(threadRef: string): boolean {
		return this.#rows.has({ threadRef });
	}

	/** Thread refs (`<channel>:<thread>`) with an open row, each once: threads the recovery must still read. */
	openThreadRefs(): string[] {
		return this.#rows.distinct("thread_ref", { closedAt: null });
	}

	/** The open row of that id, or `undefined` when it is unknown or closed. */
	open(id: number): FollowupRow | undefined {
		return this.#rows.get({ id, closedAt: null });
	}

	/**
	 * Closes one open row; the row it closed, or `undefined` when it is unknown or was closed already. `injected` closes
	 * wait rows only: a timer does not end by an inject.
	 */
	close(id: number, reason: FollowupCloseReason, now: number): FollowupRow | undefined {
		const waitOnly = reason === "injected" ? "AND set_at IS NULL" : "";
		return this.#rows.patch({ id, closedAt: null }, { closedAt: now, closeReason: reason }, waitOnly)[0];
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
		const openWaits = { threadRef, closedAt: null, setAt: null };
		return this.#rows.patch(openWaits, { closedAt: now, closeReason: reason }, "AND armed_at <= ?", armedBy);
	}

	/** Ids of the open rows whose time is up. */
	dueIds(now: number): number[] {
		return this.#rows.pluck<number>("id", { closedAt: null }, "AND expires_at <= ? ORDER BY id", now);
	}

	/**
	 * Closes one due row as `expired` and runs `whileClosed` in the same transaction, so the row closes together with
	 * the warning it records: a rescan or a restart finds it closed and warns no more. `undefined`: not open or not due.
	 */
	expire(id: number, now: number, whileClosed: (row: FollowupRow) => void): FollowupRow | undefined {
		return this.#db.transaction((): FollowupRow | undefined => {
			const expired = { closedAt: now, closeReason: "expired" };
			const [row] = this.#rows.patch({ id, closedAt: null }, expired, "AND expires_at <= ?", now);
			if (row !== undefined) whileClosed(row);
			return row;
		})();
	}
}
