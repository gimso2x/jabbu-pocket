import type { Database } from "bun:sqlite";

/** Schema 18: the sweep's lookup of open timers by next occurrence. Created after the timer columns exist. */
export const FOLLOWUPS_DUE_INDEX_DDL =
	"CREATE INDEX IF NOT EXISTS followups_open_due ON followups(due_at) WHERE closed_at IS NULL AND due_at IS NOT NULL";

/** One timer row of the `followups` table (`set_at IS NOT NULL`). */
export interface TimerRow {
	id: number;
	origin: string;
	threadRef: string;
	label: string;
	note: string;
	cron: string | null;
	zone: string | null;
	setAt: number;
	dueAt: number | null;
	expiresAt: number;
	fired: number;
	injected: number;
	closeOnPeer: boolean;
	/** Inbound id (`<channel>:<marker message id>`) of the turn occurrence `fired` opened; `null` when none recorded. */
	firedMarkerTs: string | null;
}

interface RawTimer {
	id: number;
	origin: string;
	thread_ref: string;
	label: string;
	note: string | null;
	cron: string | null;
	zone: string | null;
	set_at: number;
	due_at: number | null;
	expires_at: number;
	fired: number;
	injected: number;
	close_on_peer: number;
	fired_marker_ts: string | null;
}

const COLUMNS =
	"id, origin, thread_ref, label, note, cron, zone, set_at, due_at, expires_at, fired, injected, close_on_peer, fired_marker_ts";
const OPEN = "closed_at IS NULL AND set_at IS NOT NULL";
const CLAIM_SQL =
	"UPDATE followups SET fired = ?, due_at = ?, expires_at = COALESCE(?, expires_at) WHERE id = ? AND closed_at IS NULL AND fired = ?";

const toTimer = (raw: RawTimer): TimerRow => ({
	id: raw.id,
	origin: raw.origin,
	threadRef: raw.thread_ref,
	label: raw.label,
	note: raw.note ?? "",
	cron: raw.cron,
	zone: raw.zone,
	setAt: raw.set_at,
	dueAt: raw.due_at,
	expiresAt: raw.expires_at,
	fired: raw.fired,
	injected: raw.injected,
	closeOnPeer: raw.close_on_peer === 1,
	firedMarkerTs: raw.fired_marker_ts,
});

/**
 * Owner-thread follow-up timers, stored beside the wait rows in `followups`. Every state change is a compare-and-set
 * inside one transaction, so a repeated sweep, a restart or a second daemon can neither fire an occurrence twice nor
 * reopen a closed row.
 */
export class FollowupTimerLedger {
	readonly #db: Database;

	constructor(db: Database) {
		this.#db = db;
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
		const result = this.#db
			.query(
				"INSERT INTO followups (origin, thread_ref, label, armed_at, expires_at, due_at, note, cron, zone, set_at, close_on_peer) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				...[input.origin, input.threadRef, input.label, input.now, input.expiresAt, input.dueAt],
				...[input.note, input.cron, input.zone, input.now, input.closeOnPeer ? 1 : 0],
			);
		return Number(result.lastInsertRowid);
	}

	/** One open timer by id; `undefined` when it is closed, a wait row, or unknown. */
	get(id: number): TimerRow | undefined {
		const raw = this.#db.query(`SELECT ${COLUMNS} FROM followups WHERE id = ? AND ${OPEN}`).get(id) as RawTimer | null;
		return raw === null ? undefined : toTimer(raw);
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
		return this.#db.transaction((): TimerRow | undefined => {
			const raw = this.#db
				.query(`SELECT ${COLUMNS} FROM followups WHERE id = ? AND ${OPEN} AND cron IS NOT NULL AND expires_at <= ?`)
				.get(id, now) as RawTimer | null;
			if (raw === null) return undefined;
			this.#db.query("UPDATE followups SET due_at = ?, expires_at = ? WHERE id = ?").run(dueAt, expiresAt, id);
			whileAdvanced(toTimer(raw), dueAt);
			return toTimer({ ...raw, due_at: dueAt, expires_at: expiresAt });
		})();
	}

	/** Open timers, optionally of one origin, by next occurrence (none left last), then id. */
	open(origin?: string): TimerRow[] {
		const sql = `SELECT ${COLUMNS} FROM followups WHERE ${OPEN} AND (? IS NULL OR origin = ?) ORDER BY due_at IS NULL, due_at, id`;
		return (this.#db.query(sql).all(origin ?? null, origin ?? null) as RawTimer[]).map(toTimer);
	}

	/** Whether the thread has an open timer with this label. */
	hasOpenLabel(threadRef: string, label: string): boolean {
		const sql = `SELECT 1 FROM followups WHERE ${OPEN} AND thread_ref = ? AND label = ? LIMIT 1`;
		return this.#db.query(sql).get(threadRef, label) !== null;
	}

	/** Open timers of one origin. */
	openCountOfOrigin(origin: string): number {
		return (
			this.#db.query(`SELECT COUNT(*) AS n FROM followups WHERE ${OPEN} AND origin = ?`).get(origin) as { n: number }
		).n;
	}

	/** Open timers whose next occurrence is up and still inside its expiry window. */
	due(now: number): TimerRow[] {
		const raws = this.#db
			.query(
				`SELECT ${COLUMNS} FROM followups WHERE closed_at IS NULL AND due_at IS NOT NULL AND due_at <= ? AND expires_at > ? ORDER BY id`,
			)
			.all(now, now) as RawTimer[];
		return raws.map(toTimer);
	}

	/**
	 * Claims the occurrence after `expectedFired`: `fired` counts up and the row moves to its next occurrence (`null`: a
	 * one-shot has none, so `due_at` clears). `true` only for the caller whose compare-and-set changed the row.
	 */
	claimOccurrence(id: number, expectedFired: number, next: { dueAt: number; expiresAt: number } | null): boolean {
		return this.#db.transaction((): boolean => {
			const result = this.#db
				.query(CLAIM_SQL)
				.run(expectedFired + 1, next?.dueAt ?? null, next?.expiresAt ?? null, id, expectedFired);
			return result.changes === 1;
		})();
	}

	/** Records that occurrence `n` reached the thread; `true` only when it raised `injected`. */
	markInjected(id: number, n: number): boolean {
		return this.#db.transaction((): boolean => {
			const result = this.#db
				.query("UPDATE followups SET injected = ?, fired_marker_ts = NULL WHERE id = ? AND injected < ?")
				.run(n, id, n);
			return result.changes === 1;
		})();
	}

	/**
	 * Links occurrence `fired` to the inbound id of the turn it opened, so the settler can tell a delivered
	 * occurrence from one that never posted. `true` only while that occurrence is still unsettled (`fired` matches
	 * and `injected` has not caught up); re-recording the same link is a no-op success.
	 */
	recordFiredMarker(id: number, fired: number, markerTs: string): boolean {
		return this.#db.transaction((): boolean => {
			const raw = this.#db
				.query(`SELECT id FROM followups WHERE id = ? AND ${OPEN} AND fired = ? AND injected < fired`)
				.get(id, fired) as { id: number } | null;
			if (raw === null) return false;
			this.#db.query("UPDATE followups SET fired_marker_ts = ? WHERE id = ?").run(markerTs, id);
			return true;
		})();
	}

	/** Open rows whose claimed occurrence is linked to a turn but not yet marked injected, by id. */
	unsettledMarked(): TimerRow[] {
		const raws = this.#db
			.query(
				`SELECT ${COLUMNS} FROM followups WHERE ${OPEN} AND fired > injected AND fired_marker_ts IS NOT NULL ORDER BY id`,
			)
			.all() as RawTimer[];
		return raws.map(toTimer);
	}

	/** Closes every open `close_on_peer` timer of the thread as `peer_reply`; the rows it closed. */
	closeOnPeerReply(threadRef: string, now: number): TimerRow[] {
		return this.#db.transaction((): TimerRow[] => {
			const raws = this.#db
				.query(`SELECT ${COLUMNS} FROM followups WHERE ${OPEN} AND thread_ref = ? AND close_on_peer = 1 ORDER BY id`)
				.all(threadRef) as RawTimer[];
			for (const raw of raws) {
				this.#db
					.query("UPDATE followups SET closed_at = ?, close_reason = 'peer_reply' WHERE id = ? AND closed_at IS NULL")
					.run(now, raw.id);
			}
			return raws.map(toTimer);
		})();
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
		whileSettled: (settled: { row: TimerRow; n: number; closed: boolean }) => void,
	): {
		settled: Array<{ row: TimerRow; n: number; closed: boolean }>;
		failed: Array<{ row: TimerRow; n: number; error: unknown }>;
	} {
		const ids = this.#db
			.query(`SELECT id FROM followups WHERE ${OPEN} AND fired > injected ORDER BY id`)
			.all() as Array<{ id: number }>;
		const settled: Array<{ row: TimerRow; n: number; closed: boolean }> = [];
		const failed: Array<{ row: TimerRow; n: number; error: unknown }> = [];
		for (const { id } of ids) {
			try {
				const one = this.#db.transaction((): { row: TimerRow; n: number; closed: boolean } | undefined => {
					const raw = this.#db
						.query(`SELECT ${COLUMNS} FROM followups WHERE id = ? AND ${OPEN} AND fired > injected`)
						.get(id) as RawTimer | null;
					if (raw === null) return undefined;
					const result = this.#db
						.query("UPDATE followups SET injected = fired WHERE id = ? AND injected < fired AND closed_at IS NULL")
						.run(id);
					if (result.changes !== 1) return undefined;
					const closed = raw.cron === null;
					if (closed)
						this.#db.query("UPDATE followups SET closed_at = ?, close_reason = 'missed' WHERE id = ?").run(now, id);
					const done = { row: toTimer(raw), n: raw.fired, closed };
					whileSettled(done);
					return done;
				})();
				if (one !== undefined) settled.push(one);
			} catch (error) {
				// The warning failed, so the row's transaction rolled back: report the still-open row and leave it
				// for the next sweep instead of closing it without its warning.
				const raw = this.#db
					.query(`SELECT ${COLUMNS} FROM followups WHERE id = ? AND ${OPEN} AND fired > injected`)
					.get(id) as RawTimer | null;
				if (raw !== null) failed.push({ row: toTimer(raw), n: raw.fired, error });
			}
		}
		return { settled, failed };
	}
}
