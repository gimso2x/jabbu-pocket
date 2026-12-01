import { Database } from "bun:sqlite";
import { listAmbiguousDeliveries, resolveAmbiguousDelivery } from "./db-delivery-facts";
import type { DeliveryRow } from "./db-rows";
import { checkSchemaVersion } from "./schema-version";

/** A clock for the ledger's timestamps (the same shape as `StoreClock` in `store/db.ts`). */
interface DeliveryLedgerClock {
	now(): number;
}

/**
 * A second process's view of the ledger for `jabbu-pocket deliveries`: it resolves held rows the daemon owns without taking
 * over its work. The file must already exist (`create: false`), a newer schema is refused, and no boot recovery runs —
 * the daemon's inflight rows and its recovered ones are none of this connection's business.
 */
export class DeliveryLedger {
	readonly #db: Database;
	readonly #clock: DeliveryLedgerClock;

	constructor(db: Database, clock: DeliveryLedgerClock = { now: () => Date.now() }) {
		this.#db = db;
		this.#clock = clock;
	}

	listAmbiguous(): DeliveryRow[] {
		return listAmbiguousDeliveries(this.#db);
	}

	resolveAmbiguous(deliveryId: number, how: "ack" | "resend"): DeliveryRow {
		// IMMEDIATE: the resolve reads the row, then writes it. A deferred transaction that reads first fails at once with
		// SQLITE_BUSY (busy_timeout never applies) when the daemon commits in between; this one waits for the lock.
		return this.#db
			.transaction(() => resolveAmbiguousDelivery(this.#db, this.#clock.now(), deliveryId, how))
			.immediate();
	}

	close(): void {
		this.#db.close();
	}
}

/** Opens the ledger of an existing home for {@link DeliveryLedger}; missing file, bad schema and open errors throw. */
export function openDeliveryLedger(path: string, clock?: DeliveryLedgerClock): DeliveryLedger {
	const db = new Database(path, { create: false, strict: true });
	try {
		db.run("PRAGMA busy_timeout = 30000"); // owner CLI: a daemon busy on a slow disk (WSL2) can hold it past 5s
		checkSchemaVersion(db);
		db.run("PRAGMA synchronous = NORMAL"); // matches daemon Store (WAL): avoids FULL per-commit fsync stalls on slow disks
	} catch (error) {
		db.close();
		throw error;
	}
	return new DeliveryLedger(db, clock);
}
