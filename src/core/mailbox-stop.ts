import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
import type { InboundRow } from "../store/db-rows";
import type { MailboxDeps } from "./mailbox-types";

/** The raw Discord snowflake inside a plain `<channel>:<snowflake>` id (a resumed `cut-` row by its original id); `undefined` for handoffs, lanes, web ids — and for edited rows, whose `#edit:` time is not a snowflake. */
function snowflakeOf(platformMessageId: string): bigint | undefined {
	const [, flake] = /^(?:cut-)?\d+:(\d+)$/.exec(platformMessageId) ?? [];
	if (flake === undefined) return undefined;
	try {
		return BigInt(flake);
	} catch {
		return undefined;
	}
}

/** Whether a row was sent after the `!stop` (both send times known and strictly later); unknown times never count as later. */
export function sentAfterOf(sentAt: MailboxDeps["sentAt"], stopId: string): (platformMessageId: string) => boolean {
	const stopAt = sentAt?.(stopId);
	const stopFlake = snowflakeOf(stopId);
	return (id) => {
		// Snowflakes order within a millisecond too: comparing truncated ms would call a steer sent in the same
		// millisecond as the stop "not after" and discard it with the stopped turn. Fall back to ms when either
		// side is not a plain Discord id (an edited row is judged by its edit time, as before).
		if (stopFlake !== undefined) {
			const flake = snowflakeOf(id);
			if (flake !== undefined) return flake > stopFlake;
		}
		return stopAt !== undefined && (sentAt?.(id) ?? Number.NEGATIVE_INFINITY) > stopAt;
	};
}

/**
 * Pending rows a late-read `!stop` cancels: by send time across all pending when the stop's send time is known
 * (a row sent before the stop but recorded after it — a slow attachment download, a drain-held row — still counts),
 * else the rows recorded before the stop.
 */
export function earlierPendingIds(
	sentAt: MailboxDeps["sentAt"],
	pendingIds: readonly string[],
	stopId: string,
): Set<string> {
	if (sentAt?.(stopId) === undefined) {
		return new Set(pendingIds.slice(0, Math.max(pendingIds.indexOf(stopId), 0)));
	}
	const sentAfterStop = sentAfterOf(sentAt, stopId);
	return new Set(pendingIds.filter((id) => id !== stopId && !sentAfterStop(id)));
}

/** Aborts the running turn; a failed abort stops the child. `droppedSteers` = steers the model never saw. */
export async function abortForStop(
	driver: OmpSessionDriver,
	turn: { opRef: string },
	log: Logger,
	originKey: string,
): Promise<{ stopChild: boolean; droppedSteers: number }> {
	let stopChild = false,
		droppedSteers = 0;
	try {
		if (driver.abortAndClearQueue !== undefined) await driver.abortAndClearQueue();
		else {
			const off = driver.onFinal((final) => {
				if (final.opRef === turn.opRef) droppedSteers = final.droppedSteers ?? 0;
			});
			await driver.abort().finally(off);
			stopChild = (await driver.state()).queuedMessageCount > 0;
		}
	} catch (error) {
		stopChild = true;
		log.warn("owner_stop_abort_failed", { origin: originKey, opRef: turn.opRef, error: String(error) });
	}
	return { stopChild, droppedSteers };
}

/** `/new`'s answer when the running turn was started by messages sent after it (a `/new` read late, by backfill). */
const STALE_NEW_TEXT = "이 새 대화 요청은 지금 작업보다 먼저 보낸 것이라 지금 작업과 대화는 그대로 둡니다.";

/**
 * What a `/new` read late (backfill) may not touch, judged like `!stop`: `turnLater` when the running turn's root was
 * sent after the `/new`, and `keep` = pending rows sent after it, which move to the new epoch instead of being discarded.
 */
export function lateNewScope(
	deps: Pick<MailboxDeps, "store" | "originKey" | "sentAt">,
	row: InboundRow,
	turnRootId: string | undefined,
): { turnLater: boolean; keep: Set<string> } {
	const sentAfterNew = sentAfterOf(deps.sentAt, row.platformMessageId);
	const pending = deps.store.listInbound({ originKey: deps.originKey, state: "pending" });
	return {
		turnLater: turnRootId !== undefined && sentAfterNew(turnRootId),
		keep: new Set(
			pending.map((p) => p.platformMessageId).filter((id) => id !== row.platformMessageId && sentAfterNew(id)),
		),
	};
}

/** A stale `/new` changes nothing but its own row, which is consumed so it is never dispatched again. */
export function settleStaleNew(deps: MailboxDeps, row: InboundRow, opRef: string, threadRef: string): void {
	const { store, originKey } = deps;
	store.discard(row.platformMessageId, opRef);
	deps.log.info("owner_new_stale", { origin: originKey });
	store.recordAnswer({ originKey, opRef, threadRef, parts: [STALE_NEW_TEXT] });
}

/** `store.newEpoch`, except that the pending rows in `keep` stay pending in the new epoch. */
export function newEpochKeeping(deps: MailboxDeps, sessionDir: string, opRef: string, keep: Set<string>): void {
	const { store, originKey } = deps;
	if (keep.size === 0) {
		store.newEpoch(originKey, sessionDir, opRef);
		return;
	}
	for (const pending of store.listInbound({ originKey, state: "pending" })) {
		if (!keep.has(pending.platformMessageId)) store.discard(pending.platformMessageId, opRef);
	}
	store.rotateEpochKeepPending(originKey, sessionDir);
}
