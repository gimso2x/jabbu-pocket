import type { Database } from "bun:sqlite";
import { DELIVERIES, type DeliveryRow } from "./db-rows";
import { type DeliveryFacts, StoreError, transitionDelivery } from "./transitions";

/** The columns every delivery transition writes; without an error the row keeps its stored one. */
export const deliveryUpdate = (next: DeliveryFacts, lastError?: string) => ({
	state: next.state,
	attempts: next.attempts,
	nextAt: next.nextAt,
	redelivered: next.redelivered,
	autoResent: next.autoResent,
	lastError,
});

/** The `failed_ambiguous` rows waiting for the owner, oldest id first (the `jabbu-pocket deliveries list` list). */
export function listAmbiguousDeliveries(db: Database): DeliveryRow[] {
	return DELIVERIES.on(db).list({ state: "failed_ambiguous" }, "ORDER BY delivery_id");
}

/**
 * The owner's manual resolution on a bare connection: `transitionDelivery` refuses any row that is not
 * `failed_ambiguous`, so the UPDATE only ever closes a held row. Shared by `Store.resolveAmbiguous` semantics; no
 * hooks fire on this path (the CLI process has none).
 */
export function resolveAmbiguousDelivery(
	db: Database,
	now: number,
	deliveryId: number,
	how: "ack" | "resend",
): DeliveryRow {
	const deliveries = DELIVERIES.on(db);
	const row = deliveries.get({ deliveryId });
	const next = row && transitionDelivery(row, how, now);
	const [written] = next ? deliveries.patch({ deliveryId }, deliveryUpdate(next)) : [];
	if (written === undefined) throw new StoreError("not_found", `delivery ${deliveryId}`);
	return written;
}
