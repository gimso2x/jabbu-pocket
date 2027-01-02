// Wires the ledger above the store onto its connection: `store.monitors` (the store cannot import it).
import { registerStoreLedgers } from "../store/db";
import { MonitorLedger } from "./ledger";

declare module "../store/db" {
	interface Store {
		/** Monitor definitions, slots and events; shares this connection so answers settle in the same transaction. */
		readonly monitors: MonitorLedger;
	}
}
registerStoreLedgers((db, options, alerts) => ({
	monitors: new MonitorLedger(db, { clock: options.clock, redact: options.redact, ...alerts }),
}));
