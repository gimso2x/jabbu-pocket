import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
import type { MailboxDeps } from "./mailbox-types";

/** Whether a row was sent after the `!stop` (both send times known and strictly later); unknown times never count as later. */
export function sentAfterOf(sentAt: MailboxDeps["sentAt"], stopId: string): (platformMessageId: string) => boolean {
	const stopAt = sentAt?.(stopId);
	return (id) => stopAt !== undefined && (sentAt?.(id) ?? Number.NEGATIVE_INFINITY) > stopAt;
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
