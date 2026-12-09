// One side of the r27 F5 migration race: two openers on the same unmigrated ledger.
// usage: bun ledger-migrate-race-child.ts <task|monitor> <db>; prints "ready", waits for stdin EOF
// (the test releases both children at once), then runs the real migrateTaskSchema / migrateMonitorSchema
// and prints "ok". A child that loses the ADD COLUMN race exits nonzero with `duplicate column name`.
import { Database } from "bun:sqlite";
import { migrateMonitorSchema } from "../../src/monitors/monitor-schema";
import { migrateTaskSchema } from "../../src/tasks/ledger-schema";

const [kind, path] = process.argv.slice(2) as ["task" | "monitor", string];
if ((kind !== "task" && kind !== "monitor") || path === undefined) {
	console.error("usage: ledger-migrate-race-child.ts <task|monitor> <db>");
	process.exit(2);
}
const db = new Database(path, { strict: true });
db.run("PRAGMA busy_timeout = 5000");
console.log("ready");
await new Response(Bun.stdin).text();
if (kind === "task") migrateTaskSchema(db);
else migrateMonitorSchema(db);
console.log("ok");
db.close();
