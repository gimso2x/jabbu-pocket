// The conditional writes a drain takes on an inbound row. `#drain` lists pending rows once and never re-reads them, so
// the only staleness test left is the write itself: it matches `state = 'pending'`, and the row it returns is the claim.
// `undefined` means another writer (a nested drain from `/queue retry`, the drain `#onFinal` runs, the daemon's queue
// button, another process) went through the row first, so this caller sends nothing and leaves it alone.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { type InboundRow, type InboundSql, toInbound } from "./db-rows";

/** The dispatch record a claim writes: the op ref and the omp leafId cursor taken just before the send. */
export type DispatchInput = { opRef: string; entryCursor: string | null };

/** `UPDATE … RETURNING *`: the row the write moved, or `undefined` when its `WHERE` matched nothing. */
function claim(db: Database, sql: string, ...params: SQLQueryBindings[]): InboundRow | undefined {
	const row = db.query(`${sql} RETURNING *`).get(...params) as InboundSql | null;
	return row === null ? undefined : toInbound(row);
}

/** pending -> sending, only while the row is still pending: the claim right before a prompt or steer. */
export function claimPendingSending(
	db: Database,
	platformMessageId: string,
	entryCursor: string | null,
): InboundRow | undefined {
	return claim(
		db,
		"UPDATE inbound SET state = 'sending', entry_cursor = ? WHERE platform_message_id = ? AND state = 'pending'",
		entryCursor,
		platformMessageId,
	);
}

/** pending -> dispatched, unconditional: the caller's claim already owns the row (a `sending` row that got its prompt). */
export function markRowDispatched(db: Database, platformMessageId: string, input: DispatchInput, at: number): void {
	db.query(
		"UPDATE inbound SET state = 'dispatched', dispatched_at = ?, op_ref = ?, entry_cursor = ? WHERE platform_message_id = ?",
	).run(at, input.opRef, input.entryCursor, platformMessageId);
}

/** pending -> dispatched, only while the row is still pending: a command path's claim (`!status`, `!home`, a dialog answer). */
export function claimPendingDispatched(
	db: Database,
	platformMessageId: string,
	input: DispatchInput,
	at: number,
): InboundRow | undefined {
	return claim(
		db,
		"UPDATE inbound SET state = 'dispatched', dispatched_at = ?, op_ref = ?, entry_cursor = ? WHERE platform_message_id = ? AND state = 'pending'",
		at,
		input.opRef,
		input.entryCursor,
		platformMessageId,
	);
}
