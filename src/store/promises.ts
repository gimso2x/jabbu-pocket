import type { Database } from "bun:sqlite";
import type { InboundState } from "./transitions";

/**
 * Promises a confirmed answer made to the owner ("30분 뒤에 알려드릴게요"): one row per promised deadline, keyed by the
 * answer's delivery and the sentence's ordinal in it, so reading the same answer twice (a re-confirm after a restart)
 * stores it once, and one turn's interim and final answers saying the same sentence store it once (`turn_op`).
 * `open` → `waking` (the wake turn is being put into the conversation, since `claimed_at`) → `woken`; `closed` ends a
 * promise that needed no wake (`close_reason`). The row keeps the promising sentence's redacted summary and no other
 * text of the answer.
 */
export const PROMISES_DDL = `CREATE TABLE IF NOT EXISTS promises (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	origin_key TEXT NOT NULL,
	delivery_id INTEGER NOT NULL,
	sentence INTEGER NOT NULL,
	turn_op TEXT NOT NULL,
	epoch INTEGER NOT NULL,
	said TEXT NOT NULL,
	due_at INTEGER NOT NULL,
	since INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','waking','woken','closed')),
	attempts INTEGER NOT NULL DEFAULT 0,
	claimed_at INTEGER,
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
	turnOp: string;
	epoch: number;
	said: string;
	dueAt: number;
	/** When the promising turn began: a timer, wait row or monitor created from here on is the model keeping its word another way. */
	since: number;
	attempts: number;
	/** When the wake was claimed (`waking` rows); `null` while it was never claimed. */
	claimedAt: number | null;
	markerTs: string | null;
}

/** One promise to store. */
export interface NewPromise {
	originKey: string;
	deliveryId: number;
	sentence: number;
	/** The op ref of the turn that answered (an interim delivery's `:interim:<n>` stripped). */
	turnOp: string;
	epoch: number;
	said: string;
	dueAt: number;
	since: number;
	now: number;
}

/** Where a promise was made: the thread (`<channel>:<rootTs>`) it was made in, if any, and its channel or DM. */
export interface PromiseScope {
	threadRef: string | undefined;
	conversationId: string;
}

interface RawPromise {
	id: number;
	origin_key: string;
	delivery_id: number;
	turn_op: string;
	epoch: number;
	said: string;
	due_at: number;
	since: number;
	attempts: number;
	claimed_at: number | null;
	marker_ts: string | null;
}

const COLUMNS = "id, origin_key, delivery_id, turn_op, epoch, said, due_at, since, attempts, claimed_at, marker_ts";

const toRow = (raw: RawPromise): PromiseRow => ({
	id: raw.id,
	originKey: raw.origin_key,
	deliveryId: raw.delivery_id,
	turnOp: raw.turn_op,
	epoch: raw.epoch,
	said: raw.said,
	dueAt: raw.due_at,
	since: raw.since,
	attempts: raw.attempts,
	claimedAt: raw.claimed_at,
	markerTs: raw.marker_ts,
});

/** What the watch needs of an inbound row to tell an owner's turn from one the bot started itself. */
export interface TurnInboundRow {
	inboundId: number;
	state: InboundState;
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

	/**
	 * Stores the promises of one answer in one transaction (all or none); the ids of the rows stored. A sentence of that
	 * delivery already stored is skipped, so is one the same turn already promised in the same words (its interim answer
	 * said it, the final answer says it again): that one open promise moves to the later deadline instead.
	 */
	insertAll(inputs: readonly NewPromise[]): number[] {
		const twin = this.#db.query(
			"SELECT id, delivery_id, state FROM promises WHERE origin_key = ? AND turn_op = ? AND epoch = ? AND said = ? ORDER BY id LIMIT 1",
		);
		const extend = this.#db.query("UPDATE promises SET due_at = MAX(due_at, ?) WHERE id = ? AND state = 'open'");
		const insert = this.#db.query(
			"INSERT INTO promises (origin_key, delivery_id, sentence, turn_op, epoch, said, due_at, since, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (delivery_id, sentence) DO NOTHING RETURNING id",
		);
		return this.#db.transaction((): number[] => {
			const ids: number[] = [];
			for (const input of inputs) {
				const same = twin.get(input.originKey, input.turnOp, input.epoch, input.said) as {
					id: number;
					delivery_id: number;
				} | null;
				if (same !== null) {
					if (same.delivery_id !== input.deliveryId) extend.run(input.dueAt, same.id);
					continue;
				}
				const raw = insert.get(
					...[input.originKey, input.deliveryId, input.sentence, input.turnOp, input.epoch],
					...[input.said, input.dueAt, input.since, input.now],
				) as { id: number } | null;
				if (raw !== null) ids.push(raw.id);
			}
			return ids;
		})();
	}

	/** The inbound rows a turn of the origin answered (`op_ref` is the turn's op): empty for a command, a notice or a row the ledger never dispatched. */
	turnInbound(originKey: string, opRef: string): TurnInboundRow[] {
		const raws = this.#db
			.query(
				"SELECT inbound_id, state, platform_message_id, peer_user_id, injected, text_ref, dispatched_at FROM inbound WHERE origin_key = ? AND op_ref = ?",
			)
			.all(originKey, opRef) as Array<{
			inbound_id: number;
			state: InboundState;
			platform_message_id: string;
			peer_user_id: string | null;
			injected: number;
			text_ref: string;
			dispatched_at: number | null;
		}>;
		return raws.map((raw) => ({
			inboundId: raw.inbound_id,
			state: raw.state,
			platformMessageId: raw.platform_message_id,
			peerUserId: raw.peer_user_id,
			injected: raw.injected === 1,
			textRef: raw.text_ref,
			dispatchedAt: raw.dispatched_at,
		}));
	}

	/**
	 * Owner rows of the origin recorded after `inboundId`, at or after `from`, and not thrown away unrun: where a
	 * `!stop` or `/new` that ended an earlier turn shows.
	 */
	ownerRowsAfter(originKey: string, inboundId: number, from: number): { platformMessageId: string; textRef: string }[] {
		const raws = this.#db
			.query(
				"SELECT platform_message_id, text_ref FROM inbound WHERE origin_key = ? AND inbound_id > ? AND created_at >= ? AND peer_user_id IS NULL AND (state <> 'discarded' OR op_ref IS NOT NULL)",
			)
			.all(originKey, inboundId, from) as Array<{ platform_message_id: string; text_ref: string }>;
		return raws.map((raw) => ({ platformMessageId: raw.platform_message_id, textRef: raw.text_ref }));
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
	 * Whether the model kept its word another way since `since`, in the conversation the promise was made in: a
	 * follow-up row of its thread armed from then on (a wait or a timer that is still open or ended by firing; one that
	 * was disarmed, expired, reset or missed did not keep it), or a monitor created from then on that posts into its
	 * channel and is enabled or has already fired (a one-shot is disabled once it did; a skipped check is no fire). A monitor or timer of
	 * another conversation never counts.
	 */
	coveredSince(scope: PromiseScope, since: number): boolean {
		const row = (sql: string, ...params: Array<string | number>): boolean =>
			this.#db.query(sql).get(...params) !== null;
		return (
			(scope.threadRef !== undefined &&
				row(
					"SELECT 1 FROM followups WHERE thread_ref = ? AND armed_at >= ? AND (closed_at IS NULL OR close_reason IN ('fired', 'injected')) LIMIT 1",
					scope.threadRef,
					since,
				)) ||
			row(
				"SELECT 1 FROM monitors m WHERE m.channel = ? AND m.created_at >= ? AND (m.enabled = 1 OR EXISTS (SELECT 1 FROM monitor_events e WHERE e.monitor_id = m.id AND e.stage <> 'skipped')) LIMIT 1",
				scope.conversationId,
				since,
			)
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

	/** Takes the wake of an open promise at `now` and counts the attempt; `true` only for the caller whose compare-and-set changed the row. */
	claim(id: number, now: number): boolean {
		return (
			this.#db
				.query(
					"UPDATE promises SET state = 'waking', attempts = attempts + 1, claimed_at = ? WHERE id = ? AND state = 'open'",
				)
				.run(now, id).changes === 1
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
			this.#db
				.query(
					"UPDATE promises SET state = 'open', claimed_at = NULL, marker_ts = NULL WHERE id = ? AND state = 'waking'",
				)
				.run(id).changes === 1
		);
	}

	/**
	 * Ends every unfinished promise of the origins stored at or before `createdBy`, a claimed wake included, so no
	 * release reopens it; the rows closed.
	 */
	closeOrigins(
		originKeys: readonly string[],
		reason: PromiseCloseReason,
		now: number,
		createdBy = Number.MAX_SAFE_INTEGER,
	): { id: number; origin: string }[] {
		const close = this.#db.query(
			"UPDATE promises SET state = 'closed', closed_at = ?, close_reason = ? WHERE origin_key = ? AND created_at <= ? AND state IN ('open', 'waking') RETURNING id, origin_key AS origin",
		);
		return originKeys.flatMap((key) => close.all(now, reason, key, createdBy) as { id: number; origin: string }[]);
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
