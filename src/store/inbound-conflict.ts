import type { InboundConflict } from "./db";
import { sha12 } from "./db-delivery-conflict";
import type { InboundRow } from "./db-rows";
import { inboundIdentity } from "./inbound-identity";

/** What a re-received message id would record, as `Store.recordInbound` reads it (its defaults included). */
interface IncomingInbound {
	platformMessageId: string;
	originKey: string;
	threadRef?: string | undefined;
	peerUserId?: string | null | undefined;
	injected?: boolean | undefined;
}

/**
 * The fields (`origin`, `text`, `thread`, `peer`, `injected`) in which a re-received id differs from its stored row,
 * with digest and length of the two texts as compared (`identityText` already redacted; a closed-lane notice and URL
 * signatures stripped); `undefined` when the delivery is the same message. Another origin in the same thread is no
 * difference: a lane taking or leaving the thread re-routes its older messages when a restart re-reads them.
 */
export function inboundDifference(
	row: InboundRow,
	incoming: IncomingInbound,
	identityText: string,
): { fields: string[]; storedSha: string; newSha: string; storedLength: number; newLength: number } | undefined {
	const stored = inboundIdentity(row.textRef);
	const received = inboundIdentity(identityText);
	const sameThread = row.threadRef === (incoming.threadRef ?? incoming.platformMessageId);
	const fields = [
		...(row.originKey === incoming.originKey || sameThread ? [] : ["origin"]),
		...(stored === received ? [] : ["text"]),
		...(sameThread ? [] : ["thread"]),
		...((row.peerUserId ?? null) === (incoming.peerUserId ?? null) ? [] : ["peer"]),
		...(row.injected === (incoming.injected === true) ? [] : ["injected"]),
	];
	if (fields.length === 0) return undefined;
	return {
		fields,
		storedSha: sha12(stored),
		newSha: sha12(received),
		storedLength: stored.length,
		newLength: received.length,
	};
}

/** The `inbound_identity_conflict` log payload: the fields that differ, with the compared texts' digests and lengths. */
export function conflictLogFields(conflict: InboundConflict): Record<string, string | number> {
	return {
		id: conflict.platformMessageId,
		origin: conflict.originKey,
		field: conflict.fields.join(","),
		stored: conflict.storedSha,
		received: conflict.newSha,
		storedLength: conflict.storedLength,
		receivedLength: conflict.newLength,
	};
}
