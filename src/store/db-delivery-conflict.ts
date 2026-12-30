import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { DELIVERIES, type DeliveryRow } from "./db-rows";

/** First 12 hex characters of the SHA-256 digest of `text`. */
export const sha12 = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** Runs an observer hook: a failing one (e.g. a full disk under the logger) must never abort or roll back a ledger write. */
export function observe(hook: () => void): void {
	try {
		hook();
	} catch {
		// observers only; what they are told about is already recorded
	}
}

/** Details emitted when `insertDelivery` hits an existing `(originKey, opRef, part)` with differing obligation or part count. */
export interface DeliveryConflict {
	originKey: string;
	opRef: string;
	/** Part index of a row conflict, or -1 for a part-count mismatch on `(originKey, opRef)`. */
	part: number;
	bodyDiff: boolean;
	threadDiff: boolean;
	partsDiff: boolean;
	count: number;
	storedSha?: string;
	newSha?: string;
	storedLength?: number;
	newLength?: number;
	storedThreadRef?: string;
	newThreadRef?: string;
	storedParts?: number;
	newParts?: number;
}

/**
 * Tracks first-writer-wins `(originKey, opRef, part)` insert collisions and part-count mismatches for observability
 * without altering ledger transitions or aborting callers.
 */
export class DeliveryConflictTracker {
	private conflicts = 0;

	constructor(
		private readonly db: Database,
		private readonly onConflict?: (info: DeliveryConflict) => void,
	) {}

	get count(): number {
		return this.conflicts;
	}

	insert(
		input: { originKey: string; opRef: string; threadRef: string },
		part: number,
		redactedBody: string,
		now: number,
	): { row: DeliveryRow; inserted: boolean } {
		const { originKey, opRef, threadRef } = input;
		const deliveries = DELIVERIES.on(this.db);
		const first = "ON CONFLICT(origin_key, op_ref, part) DO NOTHING";
		const values = { originKey, opRef, part, threadRef, body: redactedBody, nextAt: now, createdAt: now };
		const inserted = deliveries.insertOr(first, values);
		if (inserted !== undefined) return { row: inserted, inserted: true };
		const row = deliveries.get({ originKey, opRef, part }) as DeliveryRow;
		const bodyDiff = row.body !== redactedBody;
		const threadDiff = row.threadRef !== threadRef;
		if (bodyDiff || threadDiff)
			this.emit({
				originKey,
				opRef,
				part,
				bodyDiff,
				threadDiff,
				partsDiff: false,
				...(bodyDiff && {
					storedSha: sha12(row.body),
					newSha: sha12(redactedBody),
					storedLength: row.body.length,
					newLength: redactedBody.length,
				}),
				...(threadDiff && { storedThreadRef: row.threadRef, newThreadRef: threadRef }),
			});
		return { row, inserted: false };
	}

	checkParts(originKey: string, opRef: string, newParts: number): void {
		const storedParts = DELIVERIES.on(this.db).count({ originKey, opRef });
		if (storedParts === 0 || storedParts === newParts) return;
		const same = { bodyDiff: false, threadDiff: false, partsDiff: true };
		this.emit({ originKey, opRef, part: -1, ...same, storedParts, newParts });
	}

	private emit(conflict: Omit<DeliveryConflict, "count">): void {
		this.conflicts += 1;
		observe(() => this.onConflict?.({ ...conflict, count: this.conflicts }));
	}
}
