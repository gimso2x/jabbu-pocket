import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
import type { InboundRow } from "../store/db-rows";
import type { MailboxDeps } from "./mailbox-types";

/** Whether a row was sent after the `!stop` (both send times known and strictly later); unknown times never count as later. */
export function sentAfterOf(sentAt: MailboxDeps["sentAt"], stopId: string): (platformMessageId: string) => boolean {
	const stopAt = sentAt?.(stopId);
	return (id) => stopAt !== undefined && (sentAt?.(id) ?? Number.NEGATIVE_INFINITY) > stopAt;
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
