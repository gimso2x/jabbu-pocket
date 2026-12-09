// Wires the ledgers above the store onto its connection: `store.monitors` and `store.tasks` (the store cannot import them).
import { registerStoreLedgers } from "../store/db";
import { TaskLedger } from "../tasks/ledger";
import { MonitorLedger } from "./ledger";

declare module "../store/db" {
	interface Store {
		/** Monitor definitions, slots and events; shares this connection so answers settle in the same transaction. */
		readonly monitors: MonitorLedger;
		/** [TASK] registry; shares this connection. */
		readonly tasks: TaskLedger;
	}
}

registerStoreLedgers((db, options, alerts) => ({
	monitors: new MonitorLedger(db, { clock: options.clock, redact: options.redact, ...alerts }),
	tasks: new TaskLedger(db, { clock: options.clock, timezone: options.timezone }),
}));
