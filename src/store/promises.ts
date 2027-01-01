import type { Database } from "bun:sqlite";
import { DELIVERIES, INBOUND_COLUMNS } from "./db-rows";
import { type Cell, col, expr, hidden, type RowOf, Table } from "./table";

export type PromiseCloseReason =
	| "followed"
	| "covered"
	| "origin_gone"
	| "origin_reset"
	| "thread_gone"
	| "wake_failed";

type PromiseState = "open" | "waking" | "woken" | "closed";

/**
 * Promises a confirmed answer made to the owner ("30분 뒤에 알려드릴게요"): one row per promised deadline, keyed by the
 * answer's delivery and the sentence's ordinal in it, so reading the same answer twice (a re-confirm after a restart)
 * stores it once, and one turn's interim and final answers saying the same sentence store it once (`turn_op`).
 * `open` → `waking` (the wake turn is being put into the conversation, since `claimed_at`) → `woken`; `closed` ends a
 * promise that needed no wake (`close_reason`). The row keeps the promising sentence's redacted summary and no other
 * text of the answer.
 */
const PROMISES = new Table("promises", {
	id: col<number>("INTEGER PRIMARY KEY AUTOINCREMENT"),
	originKey: col<string>("TEXT NOT NULL"),
	deliveryId: col<number>("INTEGER NOT NULL"),
	sentence: hidden(col<number>("INTEGER NOT NULL")),
	turnOp: col<string>("TEXT NOT NULL"),
	epoch: col<number>("INTEGER NOT NULL"),
	said: col<string>("TEXT NOT NULL"),
	dueAt: col<number>("INTEGER NOT NULL"),
	/** When the promising turn began: a timer, wait row or monitor created from here on is the model keeping its word another way. */
	since: col<number>("INTEGER NOT NULL"),
	createdAt: hidden(col<number>("INTEGER NOT NULL")),
	state: hidden(col<PromiseState>("TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','waking','woken','closed'))")),
	attempts: col<number>("INTEGER NOT NULL DEFAULT 0"),
	/** When the wake was claimed (`waking` rows); `null` while it was never claimed. */
	claimedAt: col<number | null>("INTEGER"),
	markerTs: col<string | null>("TEXT"),
	closedAt: hidden(col<number>("INTEGER")),
	closeReason: hidden(col<PromiseCloseReason>("TEXT")),
});
export const PROMISES_DDL = `${PROMISES.create([], "UNIQUE (delivery_id, sentence)")}
CREATE INDEX IF NOT EXISTS promises_open_due ON promises(due_at) WHERE state = 'open';`;
export type PromiseRow = RowOf<typeof PROMISES>;

const UNFINISHED = ["open", "waking"] as const;
const closed = (closeReason: PromiseCloseReason, now: number) =>
	({ state: "closed", closedAt: now, closeReason }) as const;

/** One promise to store; `turnOp` is the op ref of the turn that answered (an interim delivery's `:interim:<n>` stripped). */
export interface NewPromise extends Omit<PromiseRow, "id" | "attempts" | "claimedAt" | "markerTs"> {
	sentence: number;
	now: number;
}

/** Where a promise was made: the thread (`<channel>:<rootTs>`) it was made in, if any, and its channel or DM. */
export interface PromiseScope {
	threadRef: string | undefined;
	conversationId: string;
}

/** What the watch needs of an inbound row to tell an owner's turn from one the bot started itself. */
const { inboundId, state, platformMessageId, peerUserId, injected, textRef, dispatchedAt } = INBOUND_COLUMNS;
const TURN_INBOUND = new Table("inbound", {
	...{ inboundId, state, platformMessageId, peerUserId, injected, textRef, dispatchedAt },
	originKey: hidden(INBOUND_COLUMNS.originKey),
	opRef: hidden(INBOUND_COLUMNS.opRef),
});
export type TurnInboundRow = RowOf<typeof TURN_INBOUND>;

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
		const promises = PROMISES.on(this.#db);
		const write = this.#db.transaction((): number[] =>
			inputs.flatMap(({ now, ...input }) => {
				const { originKey, turnOp, epoch, said, deliveryId, dueAt } = input;
				const twin = promises.get({ originKey, turnOp, epoch, said }, "ORDER BY id");
				if (twin === undefined) {
					const once = "ON CONFLICT (delivery_id, sentence) DO NOTHING";
					return promises.insertOr(once, { ...input, createdAt: now })?.id ?? [];
				}
				if (twin.deliveryId !== deliveryId)
					promises.update({ id: twin.id, state: "open" }, { dueAt: Math.max(twin.dueAt, dueAt) });
				return [];
			}),
		);
		return write.immediate();
	}

	/** The inbound rows a turn of the origin answered (`op_ref` is the turn's op): empty for a command, a notice or a row the ledger never dispatched. */
	turnInbound(originKey: string, opRef: string): TurnInboundRow[] {
		return TURN_INBOUND.on(this.#db).list({ originKey, opRef });
	}

	/**
	 * Owner rows of the origin recorded after `inboundId`, at or after `from`, and not thrown away unrun: where a
	 * `!stop` or `/new` that ended an earlier turn shows.
	 */
	ownerRowsAfter(originKey: string, inboundId: number, from: number): TurnInboundRow[] {
		const later = "AND inbound_id > ? AND created_at >= ? AND (state <> 'discarded' OR op_ref IS NOT NULL)";
		return TURN_INBOUND.on(this.#db).list({ originKey, peerUserId: null }, later, inboundId, from);
	}

	/** Op refs of the origin's confirmed deliveries made after `deliveryId`, each once. */
	laterConfirmedOps(originKey: string, deliveryId: number): string[] {
		const later = "AND delivery_id > ? ORDER BY delivery_id";
		return DELIVERIES.on(this.#db).pluck("DISTINCT op_ref", { originKey, state: "confirmed" }, later, deliveryId);
	}

	/**
	 * Whether the model kept its word another way since `since`, in the conversation the promise was made in: a
	 * follow-up row of its thread armed from then on (a wait or a timer that is still open or ended by firing; one that
	 * was disarmed, expired, reset or missed did not keep it), or a monitor created from then on that posts into its
	 * channel and is enabled or has already fired (a one-shot is disabled once it did; a skipped check is no fire). A monitor or timer of
	 * another conversation never counts.
	 */
	coveredSince(scope: PromiseScope, since: number): boolean {
		const row = (sql: string, ...params: Cell[]): boolean => this.#db.query(sql).get(...params) !== null;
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
		return PROMISES.on(this.#db).list({ state: "open" }, "AND due_at <= ? ORDER BY due_at, id", now - graceMs);
	}

	/** Promises a wake was started for that never finished (the daemon stopped mid-wake). */
	waking(): PromiseRow[] {
		return PROMISES.on(this.#db).list({ state: "waking" }, "ORDER BY id");
	}

	/** Takes the wake of an open promise at `now` and counts the attempt; `true` only for the caller whose compare-and-set changed the row. */
	claim(id: number, now: number): boolean {
		const claim = { state: "waking", attempts: expr("attempts + 1"), claimedAt: now } as const;
		return PROMISES.on(this.#db).update({ id, state: "open" }, claim) === 1;
	}

	/** Links the claimed wake to the inbound id of the marker post it opens, so a restart can tell a delivered wake from one that never posted. */
	recordMarker(id: number, markerTs: string): void {
		PROMISES.on(this.#db).update({ id, state: "waking" }, { markerTs });
	}

	/** The wake reached the conversation. `true` only for the call that moved the row. */
	markWoken(id: number, now: number): boolean {
		return PROMISES.on(this.#db).update({ id, state: "waking" }, { state: "woken", closedAt: now }) === 1;
	}

	/** A wake that did not reach the conversation goes back to waiting for the next sweep. */
	release(id: number): boolean {
		const reopened = { state: "open", claimedAt: null, markerTs: null } as const;
		return PROMISES.on(this.#db).update({ id, state: "waking" }, reopened) === 1;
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
		const promises = PROMISES.on(this.#db);
		return originKeys.flatMap((originKey) =>
			promises
				.patch({ originKey, state: UNFINISHED }, closed(reason, now), "AND created_at <= ?", createdBy)
				.map(({ id }) => ({ id, origin: originKey })),
		);
	}

	/** Ends a promise that needs no wake. `true` only for the call that closed it. */
	close(id: number, reason: PromiseCloseReason, now: number): boolean {
		return PROMISES.on(this.#db).update({ id, state: UNFINISHED }, closed(reason, now)) === 1;
	}
}
