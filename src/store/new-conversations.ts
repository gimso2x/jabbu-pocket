import type { Database } from "bun:sqlite";

/**
 * The origin keys of the last `limit` chat conversations begun, newest first: one entry per origin and epoch, dated by
 * its first message, so a channel body or DM reset with `/new` counts again and a resumed conversation does not.
 */
export function newConversations(db: Database, limit: number): string[] {
	const rows = db
		.query(
			`SELECT origin_key FROM inbound WHERE origin_key LIKE 'discord/%' OR origin_key LIKE 'web/%'
			 GROUP BY origin_key, epoch ORDER BY MIN(inbound_id) DESC LIMIT ?`,
		)
		.all(limit) as Array<{ origin_key: string }>;
	return rows.map((row) => row.origin_key);
}
