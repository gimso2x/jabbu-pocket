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
