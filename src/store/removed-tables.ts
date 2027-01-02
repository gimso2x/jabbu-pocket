import type { Database } from "bun:sqlite";

/**
 * Tables of removed features leave the ledger in one transaction, run on every open (a no-op once gone): schema 7
 * the Teams channel's tables (namespace `teams_`, with their indexes), schema 13 the `dead` tables nothing reads or
 * writes (no other table references them; the backup taken before an apply keeps their rows), schema 21 the web
 * chat's `web_messages` (its indexes go with it), schema 27 the promise watch's `promises`. Only tables still there
 * are dropped: a `DROP … IF EXISTS` of an absent one is a read, so the next drop would not wait for another process's
 * write lock.
 */
export function dropRemovedTables(db: Database, dead: readonly string[]): void {
	const left = db
		.query(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND (name GLOB 'teams[_]*' OR name IN (SELECT value FROM json_each(?)))",
		)
		.all(JSON.stringify(dead)) as Array<{ name: string }>;
	if (left.length === 0) return;
	db.transaction(() => {
		for (const { name } of left) db.run(`DROP TABLE IF EXISTS "${name}"`);
	}).immediate();
}
