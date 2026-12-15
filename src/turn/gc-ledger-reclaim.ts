import type { Database } from "bun:sqlite";

/** Free pages one gc pass hands back on an incremental-auto-vacuum ledger; bounded so the pass stays short. */
const DEFAULT_INCREMENTAL_VACUUM_PAGES = 200;
/** Planner-statistics sample size for `PRAGMA optimize`, low enough that a pass never full-scans a big table. */
const ANALYSIS_LIMIT = 400;

/**
 * Reclaims ledger space after a gc pass deleted rows, without the exclusive lock a full `VACUUM` takes.
 * - `incremental_vacuum(200)` runs only when the ledger was created with `auto_vacuum = 2` (INCREMENTAL) and the
 *   freelist holds pages; the shipped ledger uses the NONE default, where the pragma would do nothing anyway.
 * - `analysis_limit = 400` then `optimize` refreshes planner statistics on a bounded sample.
 * - `wal_checkpoint(PASSIVE)` moves finished WAL frames into the database without blocking active readers; a busy
 *   result or a non-WAL ledger (`log = -1`) is a normal outcome, not an error.
 * Every stage is independent and best effort: `SQLITE_BUSY`, a read-only handle or a transient lock skips that
 * stage instead of failing the gc. A full `VACUUM` is never run here.
 */
export function reclaimLedgerSpace(db: Database): void {
	try {
		const mode = db.query("PRAGMA auto_vacuum").get() as { auto_vacuum?: number } | null;
		if (mode?.auto_vacuum === 2) {
			const free = db.query("PRAGMA freelist_count").get() as { freelist_count?: number } | null;
			if ((free?.freelist_count ?? 0) > 0) db.run(`PRAGMA incremental_vacuum(${DEFAULT_INCREMENTAL_VACUUM_PAGES})`);
		}
	} catch {
		// A read-only or busy ledger cannot hand pages back now; the next gc pass tries again.
	}
	try {
		db.run(`PRAGMA analysis_limit = ${ANALYSIS_LIMIT}`);
		db.run("PRAGMA optimize");
	} catch {
		// Statistics are an optimization: a locked or read-only ledger keeps the old ones.
	}
	try {
		db.run("PRAGMA wal_checkpoint(PASSIVE)");
	} catch {
		// A transient writer lock skips this pass; the WAL checkpoints itself on a later close or checkpoint.
	}
}
