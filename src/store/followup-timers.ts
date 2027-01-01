import type { Database } from "bun:sqlite";
import { type Col, col, expr, flag, hidden, type RowOf, type RowsOf, Table } from "./table";

/** Schema 18: the sweep's lookup of open timers by next occurrence. Created after the timer columns exist. */
export const FOLLOWUPS_DUE_INDEX_DDL =
	"CREATE INDEX IF NOT EXISTS followups_open_due ON followups(due_at) WHERE closed_at IS NULL AND due_at IS NOT NULL";

/**
 * The columns of `followups`, wait rows and timers alike. The timer columns came with schema 18 and the fired marker
 * with schema 20: `migrateSchema` adds the ones an older table lacks.
 */
export const FOLLOWUP_COLUMNS = {
	id: col<number>("INTEGER PRIMARY KEY AUTOINCREMENT"),
	origin: col<string>("TEXT NOT NULL"),
	threadRef: col<string>("TEXT NOT NULL"),
	label: col<string>("TEXT NOT NULL"),
	armedAt: col<number>("INTEGER NOT NULL"),
	expiresAt: col<number>("INTEGER NOT NULL"),
	closedAt: hidden(col<number | null>("INTEGER")),
	closeReason: hidden(col<string>("TEXT")),
	/** Next occurrence of a timer; `null` for a wait row or a timer with nothing left to fire. */
	dueAt: col<number | null>("INTEGER"),
	note: col<string>("TEXT", ""),
	cron: col<string | null>("TEXT"),
	zone: col<string | null>("TEXT"),
	/** When a timer was set; `null` for a wait row, so a row is a timer iff this is not `null`. */
	setAt: col<number | null>("INTEGER"),
	fired: col<number>("INTEGER NOT NULL DEFAULT 0"),
	injected: col<number>("INTEGER NOT NULL DEFAULT 0"),
	closeOnPeer: flag,
	/** Inbound id (`<channel>:<marker message id>`) of the turn occurrence `fired` opened; `null` when none recorded. */
	firedMarkerTs: col<string | null>("TEXT"),
};

/** The timer rows of `followups` (`set_at IS NOT NULL`). */
export const TIMERS = new Table("followups", {
	...FOLLOWUP_COLUMNS,
	armedAt: hidden(FOLLOWUP_COLUMNS.armedAt),
	setAt: FOLLOWUP_COLUMNS.setAt as Col<number>,
});
export type TimerRow = RowOf<typeof TIMERS>;

const OPEN = { closedAt: null } as const;
const TIMER = "AND set_at IS NOT NULL";
/** A claimed occurrence that has not reached the thread. */
const UNSETTLED = `${TIMER} AND fired > injected`;

/** One missed occurrence `n`; `closed` when the row had no next one. */
interface MissedOccurrence {
	row: TimerRow;
	n: number;
	closed: boolean;
}

/**
 * Owner-thread follow-up timers, stored beside the wait rows in `followups`. Every state change is a compare-and-set
 * inside one transaction, so a repeated sweep, a restart or a second daemon can neither fire an occurrence twice nor
 * reopen a closed row.
 */
export class FollowupTimerLedger {
	readonly #db: Database;
	readonly #timers: RowsOf<typeof TIMERS>;

	constructor(db: Database) {
		this.#db = db;
		this.#timers = TIMERS.on(db);
	}

	/** Stores a timer with `armed_at = set_at = now`; its id. */
	arm(input: {
		origin: string;
		threadRef: string;
		label: string;
		note: string;
		cron: string | null;
		zone: string | null;
		dueAt: number;
		expiresAt: number;
		closeOnPeer: boolean;
		now: number;
	}): number {
		const { now, ...timer } = input;
		return this.#timers.insert({ ...timer, armedAt: now, setAt: now }).id;
	}

	/** One open timer by id; `undefined` when it is closed, a wait row, or unknown. */
	get(id: number): TimerRow | undefined {
		return this.#timers.get({ id, ...OPEN }, TIMER);
	}

	/**
	 * Moves an open cron timer past its expiry window to its next occurrence, without firing it; the row after the
	 * move, or `undefined` when it is not an open cron timer past its time. `whileAdvanced` records the skip warning
	 * inside the same transaction (the `expire()` pattern): a warning that fails to record rolls the move back, so
	 * the row stays unmoved for the next sweep instead of losing its warning forever.
	 */
	advancePastExpiry(
		id: number,
		dueAt: number,
		expiresAt: number,
		now: number,
		whileAdvanced: (row: TimerRow, nextAt: number) => void,
	): TimerRow | undefined {
		const write = this.#db.transaction((): TimerRow | undefined => {
			const row = this.#timers.get({ id, ...OPEN }, `${TIMER} AND cron IS NOT NULL AND expires_at <= ?`, now);
			if (row === undefined) return undefined;
			this.#timers.update({ id }, { dueAt, expiresAt });
			whileAdvanced(row, dueAt);
			return { ...row, dueAt, expiresAt };
		});
		return write.immediate();
	}

	/** Open timers, optionally of one origin, by next occurrence (none left last), then id. */
	open(origin?: string): TimerRow[] {
		return this.#timers.list({ ...OPEN, origin }, `${TIMER} ORDER BY due_at IS NULL, due_at, id`);
	}

	/** Whether the thread has an open timer with this label. */
	hasOpenLabel(threadRef: string, label: string): boolean {
		return this.#timers.has({ ...OPEN, threadRef, label }, TIMER);
	}

	/** Open timers of one origin. */
	openCountOfOrigin(origin: string): number {
		return this.#timers.count({ ...OPEN, origin }, TIMER);
	}

	/** Open timers whose next occurrence is up and still inside its expiry window. */
	due(now: number): TimerRow[] {
		const inWindow = "AND due_at IS NOT NULL AND due_at <= ? AND expires_at > ? ORDER BY id";
		return this.#timers.list(OPEN, inWindow, now, now);
	}

	/**
	 * Claims the occurrence after `expectedFired`: `fired` counts up and the row moves to its next occurrence (`null`: a
	 * one-shot has none, so `due_at` clears). `true` only for the caller whose compare-and-set changed the row.
	 */
	claimOccurrence(id: number, expectedFired: number, next: { dueAt: number; expiresAt: number } | null): boolean {
		const claim = { fired: expectedFired + 1, dueAt: next?.dueAt ?? null, expiresAt: next?.expiresAt };
		return this.#timers.update({ id, ...OPEN, fired: expectedFired }, claim) === 1;
	}

	/**
	 * Undoes a claimed occurrence that definitively never posted (e.g. Discord 429): puts `fired`, `due_at` and
	 * `expires_at` back so a later sweep retries it within its original expiry window. `true` only while the row is
	 * still open on that exact unsettled claim with no marker recorded.
	 */
	releaseOccurrence(id: number, claimedFired: number, previous: { dueAt: number | null; expiresAt: number }): boolean {
		if (claimedFired <= 0) return false;
		return (
			this.#timers.update(
				{ id, ...OPEN, fired: claimedFired, firedMarkerTs: null },
				{ fired: claimedFired - 1, dueAt: previous.dueAt, expiresAt: previous.expiresAt },
				UNSETTLED,
			) === 1
		);
	}

	/** Records that occurrence `n` reached the thread; `true` only when it raised `injected`. */
	markInjected(id: number, n: number): boolean {
		return this.#timers.update({ id }, { injected: n, firedMarkerTs: null }, "AND injected < ?", n) === 1;
	}

	/**
	 * Links occurrence `fired` to the inbound id of the turn it opened, so the settler can tell a delivered
	 * occurrence from one that never posted. `true` only while that occurrence is still unsettled (`fired` matches
	 * and `injected` has not caught up); re-recording the same link is a no-op success.
	 */
	recordFiredMarker(id: number, fired: number, markerTs: string): boolean {
		return this.#timers.update({ id, ...OPEN, fired }, { firedMarkerTs: markerTs }, UNSETTLED) === 1;
	}

	/** Open rows whose claimed occurrence is linked to a turn but not yet marked injected, by id. */
	unsettledMarked(): TimerRow[] {
		return this.#timers.list(OPEN, `${UNSETTLED} AND fired_marker_ts IS NOT NULL ORDER BY id`);
	}

	/** Closes every open `close_on_peer` timer of the thread as `peer_reply`; the rows it closed. */
	closeOnPeerReply(threadRef: string, now: number): TimerRow[] {
		const closed = { closedAt: now, closeReason: "peer_reply" };
		return this.#timers.patch({ ...OPEN, threadRef, closeOnPeer: true }, closed, TIMER);
	}

	/**
	 * Settles every open row whose claimed occurrence never reached the thread (`fired > injected`): `injected` catches
	 * up so it is reported once, and a one-shot (no cron) closes as `missed` in the same transaction. `whileSettled`
	 * records the row's warning inside that same transaction (the `expire()` pattern): a warning that fails to record
	 * rolls the settle back, so the row stays open for the next sweep instead of losing its warning forever. Each row
	 * has its own transaction; the rows it settled and the rows whose warning failed, with `n` the occurrence number.
	 */
	settleMissed(
		now: number,
		whileSettled: (settled: MissedOccurrence) => void,
	): { settled: MissedOccurrence[]; failed: Array<{ row: TimerRow; n: number; error: unknown }> } {
		const settled: MissedOccurrence[] = [];
		const failed: Array<{ row: TimerRow; n: number; error: unknown }> = [];
		const missed = (id: number): TimerRow | undefined => this.#timers.get({ id, ...OPEN }, UNSETTLED);
		for (const id of this.#timers.pluck<number>("id", OPEN, `${UNSETTLED} ORDER BY id`)) {
			try {
				const settle = this.#db.transaction((): MissedOccurrence | undefined => {
					const row = missed(id);
					if (row === undefined) return undefined;
					const closed = row.cron === null;
					const end = closed ? { closedAt: now, closeReason: "missed" } : {};
					this.#timers.update({ id }, { injected: expr("fired"), ...end });
					const done = { row, n: row.fired, closed };
					whileSettled(done);
					return done;
				});
				const one = settle.immediate();
				if (one !== undefined) settled.push(one);
			} catch (error) {
				// The warning failed, so the row's transaction rolled back: report the still-open row and leave it
				// for the next sweep instead of closing it without its warning.
				const row = missed(id);
				if (row !== undefined) failed.push({ row, n: row.fired, error });
			}
		}
		return { settled, failed };
	}
}
