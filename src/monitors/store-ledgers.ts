// Wires the ledgers above the store onto its connection: `store.monitors` and `store.tasks` (the store cannot import them),
// and `store.promises` (kept out of `db.ts`, which the mailbox model covers).
import { registerStoreLedgers } from "../store/db";
import { PromiseLedger } from "../store/promises";
import { TaskLedger } from "../tasks/ledger";
import { MonitorLedger } from "./ledger";

declare module "../store/db" {
	interface Store {
		/** Monitor definitions, slots and events; shares this connection so answers settle in the same transaction. */
		readonly monitors: MonitorLedger;
		/** [TASK] registry; shares this connection. */
		readonly tasks: TaskLedger;
		/** Promises a confirmed answer made to the owner (`src/daemon/daemon-promises.ts`); shares this connection. */
		readonly promises: PromiseLedger;
	}
}
registerStoreLedgers((db, options, alerts) => ({
	monitors: new MonitorLedger(db, { clock: options.clock, redact: options.redact, ...alerts }),
	tasks: new TaskLedger(db, { clock: options.clock, timezone: options.timezone }),
	promises: new PromiseLedger(db),
}));
