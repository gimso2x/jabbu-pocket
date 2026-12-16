// A second jabbu process holding a ledger's write lock, the way a WAL recovery (or another writer) does while the
// owner's CLI is opening the file. usage: bun ledger-lock-child.ts, then one `<db>\t<holdMs>` line on stdin per hold:
// it prints "locked" once the lock is held and "released <epoch ms>" once it let go. One process serves many holds.
import { Database } from "bun:sqlite";
import { createInterface } from "node:readline";

const epochMs = (): number => performance.timeOrigin + performance.now();

for await (const line of createInterface({ input: process.stdin })) {
	const [path, holdMs] = line.split("\t") as [string, string];
	const db = new Database(path, { strict: true });
	db.run("PRAGMA busy_timeout = 5000");
	db.run("BEGIN EXCLUSIVE");
	console.log("locked");
	// The opener is inside sqlite's own busy wait, so it cannot say when it got there: hold the lock until this bound
	// ends. The release time printed after lets the test check the opener started before it, i.e. met the lock.
	const until = epochMs() + Number(holdMs);
	// sleep-ok: a lock holder has no event to subscribe to; the bound is the release
	while (epochMs() < until) Bun.sleepSync(1);
	db.run("ROLLBACK");
	db.close();
	console.log(`released ${epochMs()}`);
}
