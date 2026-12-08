import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
import type { MailboxDeps } from "./mailbox-types";

/**
 * Rows whose id carries no Discord snowflake, so `sentAt` can never know when they were sent: web (`w_<hex>:<rowid>`),
 * lane steer/parent (`lane:<name>:…`) and slash commands (`slash:<channel>:<hex>`). Their only time is ingest time
 * (`inbound.created_at`). Discord-derived ids (`<channel>:<snowflake>`, `cut-…`, `#edit:…`, `#handoff`) are excluded:
 * their send time comes from the snowflake, or stays unknown by design — never from ingest time.
 */
function liveOnlyId(platformMessageId: string): boolean {
	return (
		platformMessageId.startsWith("w_") ||
		platformMessageId.startsWith("lane:") ||
		platformMessageId.startsWith("slash:")
	);
}

/**
 * Whether a row was sent after the `!stop` (both send times known and strictly later); unknown times never count as
 * later. A row with no send time but a live-only id falls back to its ingest time (`createdAtOf`), so a web/lane/slash
 * turn is not killed by a stop sent before it. The stop's own time NEVER falls back: a late-read stop's arrival time
 * would make it look fresh and resurrect the #1412 bug — an unknown stop time means the stop applies.
 */
export function sentAfterOf(
	sentAt: MailboxDeps["sentAt"],
	stopId: string,
	createdAtOf?: (platformMessageId: string) => number | undefined,
): (platformMessageId: string) => boolean {
	const stopAt = sentAt?.(stopId);
	return (id) =>
		stopAt !== undefined &&
		(sentAt?.(id) ?? (liveOnlyId(id) ? createdAtOf?.(id) : undefined) ?? Number.NEGATIVE_INFINITY) > stopAt;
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
