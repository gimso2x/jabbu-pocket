// One side of the r27 F5 migration race: two openers on the same unmigrated ledger.
// usage: bun ledger-migrate-race-child.ts <db>; prints "ready", waits for stdin EOF
// (the test releases both children at once), then runs the real migrateMonitorSchema
// and prints "ok". A child that loses the ADD COLUMN race exits nonzero with `duplicate column name`.
import { Database } from "bun:sqlite";
import { migrateMonitorSchema } from "../../src/monitors/ledger";

const path = process.argv[2];
if (path === undefined) {
	console.error("usage: ledger-migrate-race-child.ts <db>");
	process.exit(2);
}
const db = new Database(path, { strict: true });
db.run("PRAGMA busy_timeout = 5000");
console.log("ready");
await new Response(Bun.stdin).text();
migrateMonitorSchema(db);
console.log("ok");
db.close();
