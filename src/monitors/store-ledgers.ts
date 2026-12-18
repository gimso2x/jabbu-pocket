// Wires the ledgers above the store onto its connection: `store.monitors` (the store cannot import it) and
// `store.promises` (kept out of `db.ts`, which the mailbox model covers).
import { registerStoreLedgers } from "../store/db";
import { PromiseLedger } from "../store/promises";
import { MonitorLedger } from "./ledger";

declare module "../store/db" {
	interface Store {
		/** Monitor definitions, slots and events; shares this connection so answers settle in the same transaction. */
		readonly monitors: MonitorLedger;
		/** Promises a confirmed answer made to the owner (`src/daemon/daemon-promises.ts`); shares this connection. */
		readonly promises: PromiseLedger;
	}
}
registerStoreLedgers((db, options, alerts) => ({
	monitors: new MonitorLedger(db, { clock: options.clock, redact: options.redact, ...alerts }),
	promises: new PromiseLedger(db),
}));
