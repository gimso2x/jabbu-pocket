import type { Database } from "bun:sqlite";

/** Distinct inbound origins with epoch in first-appearance order (one JOIN, avoiding N+1 in /status). */
export function listInboundOriginsWithEpoch(db: Database): Array<{ originKey: string; epoch: number }> {
	return db
		.query(
			"SELECT o.origin_key AS originKey, o.epoch FROM origins o JOIN (SELECT origin_key, MIN(inbound_id) AS first_id FROM inbound GROUP BY origin_key) i ON i.origin_key = o.origin_key ORDER BY i.first_id",
		)
		.all() as Array<{ originKey: string; epoch: number }>;
}

/** Notices of recent failed_notified turns for SLO reporting without opening a second db handle. */
export function listFailedTurnNoticesSince(db: Database, since: number): Array<string | null> {
	return (
		db
			.query(
				"SELECT d.body AS notice FROM inbound i LEFT JOIN deliveries d ON d.origin_key = i.origin_key AND d.op_ref = i.op_ref AND d.part = 0 WHERE i.state = 'failed_notified' AND COALESCE(i.last_event_at, i.dispatched_at, i.created_at) >= ?",
			)
			.all(since) as Array<{ notice: string | null }>
	).map((row) => row.notice);
}

/** `failed_notified` inbound rows since `since` by `fail_reason` (NULL or empty = `unknown`); a ledger that predates the column has none. */
export function countInboundFailuresSince(db: Database, since: number): Record<string, number> {
	try {
		const rows = db
			.query(
				"SELECT COALESCE(NULLIF(fail_reason, ''), 'unknown') AS reason, COUNT(*) AS n FROM inbound WHERE state = 'failed_notified' AND COALESCE(last_event_at, dispatched_at, created_at) >= ? GROUP BY reason",
			)
			.all(since) as Array<{ reason: string; n: number }>;
		return Object.fromEntries(rows.map((row) => [row.reason, row.n]));
	} catch (error) {
		if (error instanceof Error && /no such column/.test(error.message)) return {};
		throw error;
	}
}

/** What waits for the owner; an item is absent when the ledger predates its table or column. */
export interface OwnerAttention {
	/** Approval cards still `pending` before their expiry. */
	approvals?: number;
	/** Lanes in `not-done`. */
	notDoneLanes?: number;
	/** Closed lanes whose landing is the owner's to start or repair: a `pending` one already asked for is not. */
	mergeLanes?: number;
}

/** Counts `OwnerAttention` at `now` (ms). `done-claimed` waits for the bot and `pr-open` for CI, so neither counts. */
export function countOwnerAttention(db: Database, now: number): OwnerAttention {
	const count = (sql: string, ...params: number[]): number | undefined => {
		try {
			return (db.query(sql).get(...params) as { n: number }).n;
		} catch (error) {
			if (error instanceof Error && /no such (?:table|column)/.test(error.message)) return undefined;
			throw error;
		}
	};
	const approvals = count("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expires_at > ?", now);
	const notDoneLanes = count("SELECT COUNT(*) AS n FROM lanes WHERE status = 'not-done'");
	const mergeLanes = count(
		"SELECT COUNT(*) AS n FROM lanes WHERE status = 'closed' AND (json_extract(meta, '$.land.state') IN ('blocked', 'merged-not-pushed') OR (json_extract(meta, '$.land.state') = 'pending' AND json_extract(meta, '$.land.requestedBy') IS NULL))",
	);
	return {
		...(approvals === undefined ? {} : { approvals }),
		...(notDoneLanes === undefined ? {} : { notDoneLanes }),
		...(mergeLanes === undefined ? {} : { mergeLanes }),
	};
}
