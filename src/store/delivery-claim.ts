import type { Database } from "bun:sqlite";
import type { ChatPlatform } from "../core/origin-key";

/**
 * Whether an earlier delivery for this thread is still waiting to go out (`pending`, whatever its `next_at`):
 * a later row for the same thread waits behind it instead of overtaking it (round 42 D-F3). A held
 * (`failed_ambiguous`) row does not block: the hold is the owner's to resolve, and later rows still go out.
 */
export function hasEarlierPendingDelivery(db: Database, threadRef: string, beforeDeliveryId: number): boolean {
	const earlier = db
		.query("SELECT 1 FROM deliveries WHERE thread_ref = ? AND delivery_id < ? AND state = 'pending' LIMIT 1")
		.get(threadRef, beforeDeliveryId);
	return earlier !== null;
}

/**
 * SQL predicate matching `platformOfThreadRef` for one platform, read from the conversation id at the head of the
 * thread ref (`<conversationId>:<threadId>`): a Discord snowflake is 1-20 digits, a web id is `w_` + 8-32 lowercase
 * alnum. A thread ref no platform's grammar accepts matches neither, as in the in-memory filter.
 */
function platformThreadRefSql(platform: ChatPlatform): string {
	return platform === "discord"
		? "instr(thread_ref, ':') BETWEEN 2 AND 21 AND substr(thread_ref, 1, instr(thread_ref, ':') - 1) NOT GLOB '*[^0-9]*'"
		: "instr(thread_ref, ':') BETWEEN 11 AND 35 AND substr(thread_ref, 1, instr(thread_ref, ':') - 1) GLOB 'w_[a-z0-9]*'";
}

/**
 * The `claimDue` WHERE clause: due pending rows, of `platform` when given, oldest first, capped at `limit` rows.
 * The cap is a query bound, not a post-filter, so a pump reads at most `limit` rows however deep the backlog is.
 */
export function deliveryClaimWhere(platform?: ChatPlatform): string {
	return platform === undefined
		? "state = 'pending' AND next_at <= ? ORDER BY delivery_id LIMIT ?"
		: `state = 'pending' AND next_at <= ? AND ${platformThreadRefSql(platform)} ORDER BY delivery_id LIMIT ?`;
}
