import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readPeerHealth } from "../src/dashboard/peer-health";
import { resolvePeers } from "../src/dashboard/peers";
import { closeReadDbs, readDb } from "../src/dashboard/read-db";
import { buildSnapshot, type SnapshotDeps } from "../src/dashboard/snapshot";
import { openStore } from "../src/store/db";

// The dashboard keeps one read-only handle per peer database between snapshot builds. What matters to its users: the
// handle shows what the daemon wrote since, follows a restored (renamed-over) file, does not hold back the daemon's WAL
// checkpoint, and does not collect a statement per build.

const NOW = Date.parse("2026-11-05T10:00:00Z");
const MINUTE = 60_000;

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-read-db-"));
});
afterEach(() => {
	closeReadDbs();
	rmSync(dir, { recursive: true, force: true });
});

function makeDb(path: string, rows: number[], journal = "WAL"): Database {
	const db = new Database(path, { strict: true });
	db.exec(`PRAGMA journal_mode = ${journal}; CREATE TABLE t (a INTEGER)`);
	for (const row of rows) db.run("INSERT INTO t (a) VALUES (?)", [row]);
	return db;
}

const column = (db: Database): number[] =>
	(db.query("SELECT a FROM t ORDER BY a").all() as Array<{ a: number }>).map((r) => r.a);

describe("readDb", () => {
	test("one handle per file that shows what another connection wrote since", () => {
		const path = join(dir, "jabbu.db");
		const writer = makeDb(path, [1, 2]);
		const reader = readDb(path);
		expect(readDb(path)).toBe(reader);
		expect(column(reader)).toEqual([1, 2]);
		writer.run("INSERT INTO t (a) VALUES (3)");
		expect(column(readDb(path))).toEqual([1, 2, 3]);
		writer.close();
	});

	test("a file renamed over the path is read fresh, the way a restore installs its copy", () => {
		const path = join(dir, "jabbu.db");
		makeDb(path, [1]).close();
		const before = readDb(path);
		expect(column(before)).toEqual([1]);
		const copy = join(dir, "restored.db");
		makeDb(copy, [7, 8]).close();
		renameSync(copy, path);
		const after = readDb(path);
		expect(after).not.toBe(before);
		expect(column(after)).toEqual([7, 8]);
		expect(() => before.query("SELECT 1").get()).toThrow(); // the old handle was closed, not leaked
	});

	test("an idle handle does not stop the daemon's WAL checkpoint, but an unfinished read would", () => {
		const path = join(dir, "jabbu.db");
		const writer = makeDb(path, [1, 2, 3]);
		const reader = readDb(path);
		expect(column(reader)).toEqual([1, 2, 3]);
		reader.query("SELECT a FROM t").get(); // a `get` of a many-row query ends its read too
		for (const row of [4, 5, 6]) writer.run("INSERT INTO t (a) VALUES (?)", [row]);
		expect(writer.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toEqual({ busy: 0, log: 0, checkpointed: 0 });
		// The contrast that makes the check above mean something: a read left half-way blocks the same checkpoint.
		const unfinished = reader.query("SELECT a FROM t").iterate();
		unfinished.next();
		writer.run("INSERT INTO t (a) VALUES (7)");
		expect(writer.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 1 });
		for (const _ of unfinished) {
			// drain
		}
		writer.close();
	});

	test("a statement the handle already ran sees a schema the daemon upgraded since", () => {
		const path = join(dir, "jabbu.db");
		const writer = makeDb(path, [1]);
		const read = () => Object.keys(readDb(path).query("SELECT * FROM t").get() as object);
		expect(read()).toEqual(["a"]);
		writer.exec("ALTER TABLE t ADD COLUMN b TEXT DEFAULT 'x'");
		expect(read()).toEqual(["a", "b"]);
		writer.close();
	});

	test("handles of files that are gone are closed when the next file is opened, and a missing file fails as before", () => {
		const first = join(dir, "first.db");
		makeDb(first, [1]).close();
		const gone = readDb(first);
		rmSync(first);
		const second = join(dir, "second.db");
		makeDb(second, [2]).close();
		expect(column(readDb(second))).toEqual([2]);
		expect(() => gone.query("SELECT 1").get()).toThrow();
		expect(() => readDb(join(dir, "missing.db"))).toThrow(/unable to open database file/);
	});

	test("a handle whose statement fails on a damaged file is replaced by the next call, in place of being kept until restart", () => {
		const path = join(dir, "jabbu.db");
		makeDb(path, [1, 2], "DELETE").close(); // a rollback-journal file, so the damage reaches the open handle at once
		const sound = readFileSync(path);
		const handle = readDb(path);
		expect(column(handle)).toEqual([1, 2]);
		const clobber = (bytes: Buffer): void => {
			const fd = openSync(path, "r+"); // the same file (same dev and ino), damaged in place
			writeSync(fd, bytes, 0, bytes.length, 0);
			closeSync(fd);
		};
		clobber(Buffer.alloc(100, 0x41));
		expect(() => column(handle)).toThrow(/not a database/);
		const fresh = readDb(path);
		expect(fresh).not.toBe(handle);
		expect(() => handle.query("SELECT 1").get()).toThrow(); // closed, not left open
		expect(() => column(fresh)).toThrow(/not a database/); // the file is still damaged, the new handle says so too
		writeFileSync(path, sound);
		const healed = readDb(path);
		expect(healed).not.toBe(fresh);
		expect(column(healed)).toEqual([1, 2]);
		expect(readDb(path)).toBe(healed); // a sound handle is kept
	});

	test("a missing table or column fails the handle's statement without costing the handle", () => {
		const path = join(dir, "jabbu.db");
		makeDb(path, [1]).close();
		const handle = readDb(path);
		expect(() => handle.query("SELECT * FROM nope").all()).toThrow(/no such table/);
		expect(() => handle.query("SELECT zz FROM t").get()).toThrow(/no such column/);
		expect(readDb(path)).toBe(handle);
	});

	test("a peer read that swallows the database error still gets a fresh handle on the next build", () => {
		const home = join(dir, "peer");
		mkdirSync(home);
		const path = join(home, "jabbu.db");
		const seed = new Database(path, { strict: true });
		seed.exec(
			"PRAGMA journal_mode = DELETE; CREATE TABLE inbound (state TEXT, last_event_at INTEGER, dispatched_at INTEGER, created_at INTEGER);" +
				"CREATE TABLE alert_incidents (status TEXT); INSERT INTO inbound VALUES ('answered', 1, 1, 1); INSERT INTO alert_incidents VALUES ('alerted')",
		);
		seed.close();
		const sound = readFileSync(path);
		const peers = [{ name: "bot-a", home, workspaceDir: join(home, "w"), timezone: "Asia/Seoul" }];
		const first = readPeerHealth(peers, 2);
		expect(first[0]).toMatchObject({ turns24h: { answered: 1, open: 0, failed: 0 }, openAlerts: 1 });
		const handle = readDb(path);
		const fd = openSync(path, "r+");
		writeSync(fd, Buffer.alloc(100, 0x41), 0, 100, 0);
		closeSync(fd);
		const damaged = readPeerHealth(peers, 2); // both reads fail inside the function and are swallowed
		expect(damaged[0]?.turns24h).toBeUndefined();
		expect(damaged[0]?.openAlerts).toBe(0);
		writeFileSync(path, sound);
		const after = readPeerHealth(peers, 2);
		expect(after[0]).toMatchObject({ turns24h: { answered: 1, open: 0, failed: 0 }, openAlerts: 1 });
		expect(readDb(path)).not.toBe(handle);
	});
});

describe("snapshot builds over peer databases", () => {
	function deps(home: string, now: number): SnapshotDeps {
		return {
			homeDir: home,
			repoDir: "/srv/jabbu",
			timezone: "Asia/Seoul",
			config: undefined,
			now: () => now,
			callDaemon: async () => {
				throw new Error("no daemon");
			},
			run: async () => ({ code: 1, stdout: "", timedOut: false }),
			ompVersion: async () => "omp-stub 0.0.0",
			hostOps: () => {
				throw new Error("no hosts");
			},
			collectGates: () => [],
		};
	}

	test("a peer's handle holds the same statements after each build, however the clock moves", async () => {
		const home = join(dir, "own");
		const peerHome = join(dir, "peer");
		const peerDb = join(peerHome, "jabbu.db");
		for (const path of [join(home, "jabbu.db"), peerDb]) {
			mkdirSync(dirname(path), { recursive: true });
			openStore({ timezone: "Asia/Seoul", path, clock: { now: () => NOW }, redact: (text) => text }).close();
		}
		const peers = resolvePeers({ port: 1, peerHomes: [{ name: "bot-a", home: peerHome }] }, "Asia/Seoul");
		const statements = new Set<string>();
		const prototype = Database.prototype as unknown as { query: (sql: string, ...rest: unknown[]) => unknown };
		const original = prototype.query;
		prototype.query = function (this: Database, sql: string, ...rest: unknown[]) {
			if (this.filename === peerDb) statements.add(sql);
			return original.call(this, sql, ...rest);
		};
		try {
			const sizes: number[] = [];
			for (const build of [0, 1, 2]) {
				await buildSnapshot({ ...deps(home, NOW + build * 7 * MINUTE), peers });
				sizes.push(statements.size);
			}
			expect(sizes[0]).toBeGreaterThan(0);
			expect(new Set(sizes).size).toBe(1);
		} finally {
			prototype.query = original;
		}
	});
});
