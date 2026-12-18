import type { Database } from "bun:sqlite";

/**
 * Promises a confirmed answer made to the owner ("30분 뒤에 알려드릴게요"): one row per promised deadline, keyed by the
 * answer's delivery and the sentence's ordinal in it, so reading the same answer twice (a re-confirm after a restart)
 * stores it once. `open` → `waking` (the wake turn is being put into the conversation) → `woken`; `closed` ends a
 * promise that needed no wake (`close_reason`). The row keeps the promising sentence's redacted summary and no other
 * text of the answer.
 */
export const PROMISES_DDL = `CREATE TABLE IF NOT EXISTS promises (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	origin_key TEXT NOT NULL,
	delivery_id INTEGER NOT NULL,
	sentence INTEGER NOT NULL,
	epoch INTEGER NOT NULL,
	said TEXT NOT NULL,
	due_at INTEGER NOT NULL,
	since INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','waking','woken','closed')),
	attempts INTEGER NOT NULL DEFAULT 0,
	marker_ts TEXT,
	closed_at INTEGER,
	close_reason TEXT,
	UNIQUE (delivery_id, sentence)
);
CREATE INDEX IF NOT EXISTS promises_open_due ON promises(due_at) WHERE state = 'open';`;

export type PromiseCloseReason =
	| "followed"
	| "covered"
	| "origin_gone"
	| "origin_reset"
	| "thread_gone"
	| "wake_failed";

export interface PromiseRow {
	id: number;
	originKey: string;
	deliveryId: number;
	epoch: number;
	said: string;
	dueAt: number;
	/** When the promising turn began: a timer, wait row or monitor created from here on is the model keeping its word another way. */
	since: number;
	attempts: number;
	markerTs: string | null;
}

interface RawPromise {
	id: number;
	origin_key: string;
	delivery_id: number;
	epoch: number;
	said: string;
	due_at: number;
	since: number;
	attempts: number;
	marker_ts: string | null;
}

const COLUMNS = "id, origin_key, delivery_id, epoch, said, due_at, since, attempts, marker_ts";

const toRow = (raw: RawPromise): PromiseRow => ({
	id: raw.id,
	originKey: raw.origin_key,
	deliveryId: raw.delivery_id,
	epoch: raw.epoch,
	said: raw.said,
	dueAt: raw.due_at,
	since: raw.since,
	attempts: raw.attempts,
	markerTs: raw.marker_ts,
});

/** What the watch needs of an inbound row to tell an owner's turn from one the bot started itself. */
export interface TurnInboundRow {
	platformMessageId: string;
	peerUserId: string | null;
	injected: boolean;
	textRef: string;
	dispatchedAt: number | null;
}

/**
 * The `promises` table, and the few reads of the other ledgers (`inbound`, `deliveries`, `followups`, `monitors`) a
 * promise's decisions rest on. Every state change is a compare-and-set on the state it expects, so a repeated sweep, a
 * restart or a second daemon cannot wake one promise twice.
 */
export class PromiseLedger {
	readonly #db: Database;

	constructor(db: Database) {
		this.#db = db;
	}

	/** Stores one promise; its id, or `undefined` when that sentence of that delivery is already stored. */
	insert(input: {
		originKey: string;
		deliveryId: number;
		sentence: number;
		epoch: number;
		said: string;
		dueAt: number;
		since: number;
		now: number;
	}): number | undefined {
		const raw = this.#db
			.query(
				"INSERT INTO promises (origin_key, delivery_id, sentence, epoch, said, due_at, since, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (delivery_id, sentence) DO NOTHING RETURNING id",
			)
			.get(
				...[input.originKey, input.deliveryId, input.sentence, input.epoch],
				...[input.said, input.dueAt, input.since, input.now],
			) as { id: number } | null;
		return raw?.id;
	}

	/** The inbound rows a turn of the origin answered (`op_ref` is the turn's op): empty for a command, a notice or a row the ledger never dispatched. */
	turnInbound(originKey: string, opRef: string): TurnInboundRow[] {
		const raws = this.#db
			.query(
				"SELECT platform_message_id, peer_user_id, injected, text_ref, dispatched_at FROM inbound WHERE origin_key = ? AND op_ref = ?",
			)
			.all(originKey, opRef) as Array<{
			platform_message_id: string;
			peer_user_id: string | null;
			injected: number;
			text_ref: string;
			dispatched_at: number | null;
		}>;
		return raws.map((raw) => ({
			platformMessageId: raw.platform_message_id,
			peerUserId: raw.peer_user_id,
			injected: raw.injected === 1,
			textRef: raw.text_ref,
			dispatchedAt: raw.dispatched_at,
		}));
	}

	/** Op refs of the origin's confirmed deliveries made after `deliveryId`, each once. */
	laterConfirmedOps(originKey: string, deliveryId: number): string[] {
		const raws = this.#db
			.query(
				"SELECT DISTINCT op_ref FROM deliveries WHERE origin_key = ? AND delivery_id > ? AND state = 'confirmed' ORDER BY delivery_id",
			)
			.all(originKey, deliveryId) as Array<{ op_ref: string }>;
		return raws.map((raw) => raw.op_ref);
	}

	/**
	 * Whether the model kept its word another way since `since`: a follow-up row of the thread (a wait for a detached job
	 * or a timer, unless it was disarmed again) armed from then on, or a monitor created from then on (a one-shot one
	 * is disabled once it fired, a removed one is gone: both are told apart by the row existing). A monitor carries no
	 * origin, so any monitor created in that window counts.
	 */
	coveredSince(threadRef: string | undefined, since: number): boolean {
		const row = (sql: string, ...params: Array<string | number>): boolean =>
			this.#db.query(sql).get(...params) !== null;
		return (
			(threadRef !== undefined &&
				row(
					"SELECT 1 FROM followups WHERE thread_ref = ? AND armed_at >= ? AND COALESCE(close_reason, '') <> 'disarmed' LIMIT 1",
					threadRef,
					since,
				)) ||
			row("SELECT 1 FROM monitors WHERE created_at >= ? LIMIT 1", since)
		);
	}

	/** Open promises whose deadline plus `graceMs` is up, earliest first. */
	due(now: number, graceMs: number): PromiseRow[] {
		const raws = this.#db
			.query(`SELECT ${COLUMNS} FROM promises WHERE state = 'open' AND due_at <= ? ORDER BY due_at, id`)
			.all(now - graceMs) as RawPromise[];
		return raws.map(toRow);
	}

	/** Promises a wake was started for that never finished (the daemon stopped mid-wake). */
	waking(): PromiseRow[] {
		return (
			this.#db.query(`SELECT ${COLUMNS} FROM promises WHERE state = 'waking' ORDER BY id`).all() as RawPromise[]
		).map(toRow);
	}

	/** Takes the wake of an open promise and counts the attempt; `true` only for the caller whose compare-and-set changed the row. */
	claim(id: number): boolean {
		return (
			this.#db
				.query("UPDATE promises SET state = 'waking', attempts = attempts + 1 WHERE id = ? AND state = 'open'")
				.run(id).changes === 1
		);
	}

	/** Links the claimed wake to the inbound id of the marker post it opens, so a restart can tell a delivered wake from one that never posted. */
	recordMarker(id: number, markerTs: string): void {
		this.#db.query("UPDATE promises SET marker_ts = ? WHERE id = ? AND state = 'waking'").run(markerTs, id);
	}

	/** The wake reached the conversation. `true` only for the call that moved the row. */
	markWoken(id: number, now: number): boolean {
		return (
			this.#db
				.query("UPDATE promises SET state = 'woken', closed_at = ? WHERE id = ? AND state = 'waking'")
				.run(now, id).changes === 1
		);
	}

	/** A wake that did not reach the conversation goes back to waiting for the next sweep. */
	release(id: number): boolean {
		return (
			this.#db.query("UPDATE promises SET state = 'open', marker_ts = NULL WHERE id = ? AND state = 'waking'").run(id)
				.changes === 1
		);
	}

	/** Ends a promise that needs no wake. `true` only for the call that closed it. */
	close(id: number, reason: PromiseCloseReason, now: number): boolean {
		return (
			this.#db
				.query(
					"UPDATE promises SET state = 'closed', closed_at = ?, close_reason = ? WHERE id = ? AND state IN ('open', 'waking')",
				)
				.run(now, reason, id).changes === 1
		);
	}
}
