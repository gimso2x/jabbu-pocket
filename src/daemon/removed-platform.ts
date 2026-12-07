import { REMOVED_PLATFORM_PREFIXES } from "../core/origin-key";
import type { Logger } from "../log";
import type { Store } from "../store/db";

/**
 * Boot cleanup for removed platforms (`slack/…`, `teams/…`): their rows have no adapter to answer on, so they are
 * closed without running a turn. `sending` cannot go straight to `discarded` (`INBOUND_TRANSITIONS`), so it is
 * parked as uncertain first, like a send interrupted by the restart, then discarded — no adapter exists to answer
 * it either way, and an `uncertain` row left behind would keep its stillborn notice delivery coming every boot.
 */
export function discardRemovedPlatformRows(store: Store, log: Logger): void {
	for (const state of ["pending", "dispatched", "sending", "uncertain"] as const)
		for (const row of store.listInbound({ state })) {
			if (!REMOVED_PLATFORM_PREFIXES.some((prefix) => row.originKey.startsWith(prefix))) continue;
			if (row.state === "sending") store.markUncertain(row.platformMessageId, "send_interrupted");
			store.discard(row.platformMessageId);
			log.info("inbound_discarded", { reason: "platform_removed", id: row.platformMessageId, origin: row.originKey });
		}
}
