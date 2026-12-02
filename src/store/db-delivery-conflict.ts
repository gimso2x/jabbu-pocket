import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { type DeliveryRow, type DeliverySql, toDelivery } from "./db-rows";

/** First 12 hex characters of the SHA-256 digest of `text`. */
export const sha12 = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);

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
		const inserted = this.db
			.query(
				"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(origin_key, op_ref, part) DO NOTHING",
			)
			.run(input.originKey, input.opRef, part, input.threadRef, redactedBody, now, now);
		const row = toDelivery(
			this.db
				.query("SELECT * FROM deliveries WHERE origin_key = ? AND op_ref = ? AND part = ?")
				.get(input.originKey, input.opRef, part) as DeliverySql,
		);
		if (inserted.changes === 1) return { row, inserted: true };
		const bodyDiff = row.body !== redactedBody;
		const threadDiff = row.threadRef !== input.threadRef;
		if (bodyDiff || threadDiff) {
			this.conflicts += 1;
			this.emit({
				originKey: input.originKey,
				opRef: input.opRef,
				part,
				bodyDiff,
				threadDiff,
				partsDiff: false,
				count: this.conflicts,
				...(bodyDiff
					? {
							storedSha: sha12(row.body),
							newSha: sha12(redactedBody),
							storedLength: row.body.length,
							newLength: redactedBody.length,
						}
					: {}),
				...(threadDiff ? { storedThreadRef: row.threadRef, newThreadRef: input.threadRef } : {}),
			});
		}
		return { row, inserted: false };
	}

	checkParts(originKey: string, opRef: string, newParts: number): void {
		const row = this.db
			.query("SELECT COUNT(*) AS n FROM deliveries WHERE origin_key = ? AND op_ref = ?")
			.get(originKey, opRef) as { n: number };
		if (row.n > 0 && row.n !== newParts) {
			this.conflicts += 1;
			this.emit({
				originKey,
				opRef,
				part: -1,
				bodyDiff: false,
				threadDiff: false,
				partsDiff: true,
				count: this.conflicts,
				storedParts: row.n,
				newParts,
			});
		}
	}

	private emit(conflict: DeliveryConflict): void {
		try {
			this.onConflict?.(conflict);
		} catch {
			return;
		}
	}
}
