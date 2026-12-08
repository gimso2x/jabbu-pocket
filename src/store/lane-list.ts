import type { Database } from "bun:sqlite";
import type { LaneSql } from "./db-rows";

/** Closed lanes the tick may skip, as `name <US> updated_at` strings: a row matching one has not changed since it was found settled. */
const NOT_SETTLED =
	" AND (status != 'closed' OR name || char(31) || updated_at NOT IN (SELECT value FROM json_each(?2)))";

/**
 * The lanes, oldest first. `settled` (name → `updated_at`): a closed lane remembered at the `updated_at` it still has
 * is left out, so its JSON is not read. `status` and `settled` narrow together.
 */
export function listLaneRows(
	db: Database,
	filter: { status?: string; settled?: ReadonlyMap<string, number> },
): LaneSql[] {
	const { status = null, settled } = filter;
	const sql = `SELECT * FROM lanes WHERE (?1 IS NULL OR status = ?1)${settled === undefined ? "" : NOT_SETTLED} ORDER BY created_at, name`;
	if (settled === undefined) return db.query(sql).all(status) as LaneSql[];
	const stamps = [...settled].map(([name, at]) => `${name}\u001f${at}`);
	return db.query(sql).all(status, JSON.stringify(stamps)) as LaneSql[];
}
