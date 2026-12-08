import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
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
