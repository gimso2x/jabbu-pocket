import { type Database, Database as Sqlite } from "bun:sqlite";
import { existsSync } from "node:fs";

const open = new Map<string, Database>();

/**
 * What a ledger's `PRAGMA data_version` says now: it moves when another connection commits, so a changed value means
 * "something was written" without reading any row. The read-only connection stays open for the life of the process.
 * A ledger that is not there reads `none`, an unreadable one `error`.
 */
export function ledgerVersion(path: string): string {
	let db = open.get(path);
	if (db === undefined) {
		if (!existsSync(path)) return "none";
		db = new Sqlite(path, { readonly: true, strict: true });
		open.set(path, db);
	}
	try {
		return String((db.query("PRAGMA data_version").get() as { data_version: number }).data_version);
	} catch {
		db.close();
		open.delete(path);
		return "error";
	}
}
