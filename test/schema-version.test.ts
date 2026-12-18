import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMonitorLedger } from "../src/monitors/ledger";
import { gcSessions } from "../src/ops/gc";
import { RestoreError, runRestore } from "../src/ops/restore";
import { openStore } from "../src/store/db";
import { RENAMED_AT } from "../src/store/rename-migration";
import { NewerSchemaError, readSchemaVersion, SCHEMA_VERSION } from "../src/store/schema-version";
import { openTaskLedger } from "../src/tasks/ledger";

let home: string;
let path: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-schema-"));
	chmodSync(home, 0o700);
	path = join(home, "jabbu.db");
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

const clock = { now: () => 1_700_000_000_000 };
const open = () => openStore({ path, clock, timezone: "Asia/Seoul", redact: (text: string) => text });

function userVersion(file: string): number {
	const db = new Database(file, { readonly: true });
	try {
		return readSchemaVersion(db);
	} finally {
		db.close();
	}
}

function setVersion(file: string, version: number): void {
	const db = new Database(file);
	db.run(`PRAGMA user_version = ${version}`);
	db.close();
}

/** A ledger written by the current code, stamped with a version this code has not seen. */
function newerLedger(): number {
	open().close();
	const newer = SCHEMA_VERSION + 1;
	setVersion(path, newer);
	return newer;
}

describe("schema version stamp", () => {
	test("a new database ends up at SCHEMA_VERSION", () => {
		open().close();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
	});

	test("an old-shaped database at user_version 0 is migrated and stamped", () => {
		open().close();
		const old = new Database(path);
		old.run("ALTER TABLE origins DROP COLUMN thinking");
		old.run("ALTER TABLE deliveries DROP COLUMN reply_ts");
		old.run("PRAGMA user_version = 0");
		old.close();
		open().close();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
		const db = new Database(path, { readonly: true });
		const columns = (db.query("PRAGMA table_info(origins)").all() as Array<{ name: string }>).map((c) => c.name);
		db.close();
		expect(columns).toContain("thinking");
	});
});

describe("version-gated migrations", () => {
	test("SCHEMA_VERSION covers every version gate", () => {
		// A gate above SCHEMA_VERSION can never be reached: stampSchemaVersion only ever stamps up to
		// SCHEMA_VERSION, and checkSchemaVersion refuses anything above it, so every ledger this code
		// opens reads <= SCHEMA_VERSION — a migration gated higher re-runs on every open (defeating its
		// run-once gate) while the downgrade guard never sees the change. A new version-gated migration
		// therefore bumps SCHEMA_VERSION to (at least) its gate in the same commit; add its gate here.
		// This cannot catch a gate written with the *current* version number and no bump — at introduction
		// a gate legitimately equals SCHEMA_VERSION, so that mistake is statically indistinguishable from
		// the correct commit; the AGENTS.md bump rule still covers it.
		expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(RENAMED_AT);
	});
});

describe("inbound uncertain migration", () => {
	const INDEXES = [
		"inbound_origin_state",
		"inbound_state",
		"inbound_origin_op",
		"inbound_origin_created",
		"inbound_created",
		"inbound_state_dispatched",
		"inbound_thread",
	];
	const indexNames = (db: Database) =>
		(
			db
				.query(
					"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'inbound' AND name NOT LIKE 'sqlite_autoindex%'",
				)
				.all() as Array<{
				name: string;
			}>
		).map((row) => row.name);

	test("SCHEMA_VERSION is 25", () => {
		expect(SCHEMA_VERSION).toBe(25);
	});

	test("a version-10 inbound table (no 'sending') is rebuilt: every column kept, uncertain rows too, sending accepted", () => {
		open().close();
		const old = new Database(path);
		old.run("PRAGMA foreign_keys = OFF");
		const table = old.query("SELECT sql FROM sqlite_master WHERE name = 'inbound'").get();
		const ddl = table !== null && typeof table === "object" && "sql" in table ? String(table.sql) : "";
		expect(ddl).toContain("'sending'");
		old.run("ALTER TABLE inbound RENAME TO inbound_new");
		for (const name of INDEXES) old.run(`DROP INDEX IF EXISTS ${name}`);
		old.run(ddl.replace("'pending','sending',", "'pending',"));
		old.run("DROP TABLE inbound_new");
		old.run("CREATE INDEX inbound_state ON inbound(state)");
		old.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES ('o1', 1, '/s/o1', 1)");
		old.run(
			"INSERT INTO inbound (inbound_id, platform_message_id, origin_key, epoch, text_ref, state, created_at, entry_cursor, thread_ref, uncertain_reason, uncertain_at, injected) VALUES (4, 'm4', 'o1', 1, 'r4', 'uncertain', 5, 'c4', 't4', 'steer_threw', 6, 1), (5, 'm5', 'o1', 1, 'r5', 'pending', 7, NULL, 't5', NULL, NULL, 0)",
		);
		expect(() => old.run("UPDATE inbound SET state = 'sending' WHERE inbound_id = 5")).toThrow();
		old.run("PRAGMA user_version = 10");
		old.close();

		const store = open();
		const parked = store.getInbound("m4");
		expect(parked).toMatchObject({ state: "uncertain", uncertainReason: "steer_threw", uncertainAt: 6 });
		expect(parked).toMatchObject({ entryCursor: "c4", threadRef: "t4", injected: true });
		expect(store.claimSending("m5", "c5")).toMatchObject({ state: "sending", entryCursor: "c5" });
		store.close();

		const db = new Database(path, { readonly: true });
		expect(indexNames(db).sort()).toEqual([...INDEXES].sort());
		expect(db.query("SELECT name FROM sqlite_master WHERE name = 'inbound_old'").all()).toEqual([]);
		db.close();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
	});

	test("a pre-uncertain inbound table is rebuilt: rows, inbound_id, all 7 indexes kept, uncertain accepted", () => {
		open().close();
		// Recreate the version-1 shape: CHECK without 'uncertain', no uncertain_* columns, same indexes.
		const old = new Database(path);
		old.run("PRAGMA foreign_keys = OFF");
		old.run("ALTER TABLE inbound RENAME TO inbound_new");
		for (const name of INDEXES) old.run(`DROP INDEX IF EXISTS ${name}`);
		old.run(`CREATE TABLE inbound (
			inbound_id INTEGER PRIMARY KEY AUTOINCREMENT,
			platform_message_id TEXT NOT NULL UNIQUE,
			origin_key TEXT NOT NULL REFERENCES origins(origin_key),
			epoch INTEGER NOT NULL,
			text_ref TEXT NOT NULL,
			state TEXT NOT NULL DEFAULT 'pending'
				CHECK (state IN ('pending','dispatched','answered','failed_notified','discarded')),
			created_at INTEGER NOT NULL,
			dispatched_at INTEGER,
			op_ref TEXT,
			entry_cursor TEXT,
			thread_ref TEXT,
			last_event_at INTEGER,
			peer_user_id TEXT
		)`);
		old.run("DROP TABLE inbound_new");
		old.run("CREATE INDEX inbound_origin_state ON inbound(origin_key, state)");
		old.run("CREATE INDEX inbound_state ON inbound(state)");
		old.run("CREATE INDEX inbound_origin_op ON inbound(origin_key, op_ref)");
		old.run("CREATE INDEX inbound_origin_created ON inbound(origin_key, created_at)");
		old.run("CREATE INDEX inbound_created ON inbound(created_at)");
		old.run("CREATE INDEX inbound_state_dispatched ON inbound(state, dispatched_at)");
		old.run("CREATE INDEX inbound_thread ON inbound(thread_ref)");
		old.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES ('o1', 1, '/s/o1', 1)");
		old.run(
			"INSERT INTO inbound (inbound_id, platform_message_id, origin_key, epoch, text_ref, state, created_at, thread_ref) VALUES (7, 'm7', 'o1', 1, 'r7', 'pending', 5, 't7'), (9, 'm9', 'o1', 1, 'r9', 'answered', 6, 't9')",
		);
		// A row whose origin was deleted long ago (old ledgers hold hundreds): the rebuild must keep it, not abort.
		old.run(
			"INSERT INTO inbound (inbound_id, platform_message_id, origin_key, epoch, text_ref, state, created_at) VALUES (8, 'm8', 'gone', 1, 'r8', 'answered', 5)",
		);
		old.run("PRAGMA user_version = 1");
		old.close();

		const store = open();
		expect(store.getInbound("m7")?.state).toBe("pending");
		expect(store.getInbound("m9")?.state).toBe("answered");
		expect(store.getInbound("m7")?.threadRef).toBe("t7");
		store.markUncertain("m7", "steer_threw");
		expect(store.getInbound("m7")?.state).toBe("uncertain");
		const next = store.recordInbound({ originKey: "o1", platformMessageId: "m10", textRef: "r10" });
		expect(next.inserted).toBe(true);
		store.close();

		const db = new Database(path, { readonly: true });
		const ids = (
			db.query("SELECT inbound_id FROM inbound ORDER BY inbound_id").all() as Array<{ inbound_id: number }>
		).map((row) => row.inbound_id);
		expect(ids).toEqual([7, 8, 9, 10]); // inbound_id kept (the orphan too), sequence carries on
		expect(db.query("PRAGMA foreign_key_check(inbound)").all()).toHaveLength(1);
		expect(indexNames(db).sort()).toEqual([...INDEXES].sort());
		expect(db.query("SELECT name FROM sqlite_master WHERE name = 'inbound_old'").all()).toEqual([]);
		db.close();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
	});

	test("a current database is not rebuilt again", () => {
		open().close();
		const db = new Database(path, { readonly: true });
		expect(indexNames(db).sort()).toEqual([...INDEXES].sort());
		db.close();
	});
});

describe("dead tables (schema 13)", () => {
	const DEAD = ["thread_mutes", "turn_feedback", "discord_board_posts", "delivery_posts", "turn_snapshots"];
	const tableNames = (db: Database) =>
		(
			db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{
				name: string;
			}>
		).map((row) => row.name);
	const rowCounts = (db: Database, tables: string[]) =>
		Object.fromEntries(
			tables.map((name) => [name, (db.query(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]),
		);

	test("a new home never creates the five tables", () => {
		open().close();
		const db = new Database(path, { readonly: true });
		expect(tableNames(db).filter((name) => DEAD.includes(name))).toEqual([]);
		db.close();
	});

	for (const version of [11, 12]) {
		test(`a version-${version} ledger with rows in the five tables loses them; every other table keeps its rows`, () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "r1" });
			store.close();
			const old = new Database(path);
			for (const name of DEAD) {
				old.run(`DROP TABLE IF EXISTS ${name}`);
				old.run(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, note TEXT)`);
				old.run(`INSERT INTO ${name} (note) VALUES ('a'), ('b')`);
			}
			old.run(`PRAGMA user_version = ${version}`);
			const kept = tableNames(old).filter((name) => !DEAD.includes(name));
			const before = rowCounts(old, kept);
			old.close();
			expect(before.origins).toBe(1);
			expect(before.inbound).toBe(1);

			open().close();
			expect(userVersion(path)).toBe(SCHEMA_VERSION);
			const db = new Database(path, { readonly: true });
			expect(tableNames(db).filter((name) => DEAD.includes(name))).toEqual([]);
			expect(rowCounts(db, kept)).toEqual(before);
			db.close();
		});
	}
});

describe("removed conversation_purposes table (schema 15)", () => {
	const tableNames = (db: Database) =>
		(
			db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{
				name: string;
			}>
		).map((row) => row.name);
	const rowCounts = (db: Database, tables: string[]) =>
		Object.fromEntries(
			tables.map((name) => [name, (db.query(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]),
		);

	test("a new home never creates conversation_purposes", () => {
		open().close();
		const db = new Database(path, { readonly: true });
		expect(tableNames(db)).not.toContain("conversation_purposes");
		db.close();
	});

	test("a version-14 ledger drops conversation_purposes and preserves other tables and rows", () => {
		const store = open();
		store.ensureOrigin("o1", "/s/o1");
		store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "r1" });
		store.close();

		const old = new Database(path);
		old.run(
			"CREATE TABLE IF NOT EXISTS conversation_purposes (scope_key TEXT PRIMARY KEY, text TEXT NOT NULL, updated_at INTEGER NOT NULL)",
		);
		old.run("INSERT INTO conversation_purposes (scope_key, text, updated_at) VALUES ('discord:1', 'memo', 1)");
		old.run("PRAGMA user_version = 14");
		const kept = tableNames(old).filter((name) => name !== "conversation_purposes");
		const before = rowCounts(old, kept);
		old.close();
		expect(before.origins).toBe(1);
		expect(before.inbound).toBe(1);

		open().close();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
		const db = new Database(path, { readonly: true });
		expect(tableNames(db)).not.toContain("conversation_purposes");
		expect(rowCounts(db, kept)).toEqual(before);
		db.close();
	});
});

describe("expired handoff marker (schema 16)", () => {
	test("a version-15 ledger gains expired_handed_at on open and stamps to 16", () => {
		open().close();
		const old = new Database(path);
		old.run("ALTER TABLE deliveries DROP COLUMN expired_handed_at");
		old.run("PRAGMA user_version = 15");
		old.close();
		open().close();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
		const db = new Database(path, { readonly: true });
		const columns = (db.query("PRAGMA table_info(deliveries)").all() as Array<{ name: string }>).map((c) => c.name);
		db.close();
		expect(columns).toContain("expired_handed_at");
	});
});

describe("delivery auto resend marker (schema 24)", () => {
	test("a version-23 ledger gains deliveries.auto_resent on open, keeps its rows unmarked and stamps to the current version", () => {
		const store = open();
		const { deliveryId } = store.recordInterim({
			originKey: "discord/ch/111111111111111111",
			opRef: "op-1",
			threadRef: "111111111111111111:222222222222222222",
			index: 0,
			body: "답",
		});
		store.close();
		const old = new Database(path);
		old.run("ALTER TABLE deliveries DROP COLUMN auto_resent");
		old.run("PRAGMA user_version = 23");
		old.close();
		const reopened = open();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
		expect(reopened.listDeliveries().find((row) => row.deliveryId === deliveryId)).toMatchObject({
			body: "답",
			autoResent: false,
		});
		reopened.claimDue();
		expect(reopened.markAutoResend(deliveryId, 1, "1.1")).toMatchObject({ autoResent: true, sentParts: 1 });
		reopened.close();
		const db = new Database(path, { readonly: true });
		const columns = (db.query("PRAGMA table_info(deliveries)").all() as Array<{ name: string; dflt_value: string }>)
			.filter((c) => c.name === "auto_resent")
			.map((c) => c.dflt_value);
		db.close();
		expect(columns).toEqual(["0"]);
	});
});

describe("promise ledger (schema 25)", () => {
	test("a version-24 ledger gains the promises table and its due index on open, and a stored promise reads back", () => {
		open().close();
		const old = new Database(path);
		old.run("DROP TABLE promises");
		old.run("PRAGMA user_version = 24");
		old.close();
		const store = open();
		const ids = store.promises.insertAll([
			{
				originKey: "discord/dm/200000000000000001",
				deliveryId: 1,
				sentence: 0,
				turnOp: "op-1",
				epoch: 1,
				said: "30분 뒤에 알려드릴게요",
				dueAt: 5_000,
				since: 1_000,
				now: 1_000,
			},
		]);
		expect(ids).toEqual([1]);
		expect(store.promises.due(5_000, 0).map((row) => row.said)).toEqual(["30분 뒤에 알려드릴게요"]);
		store.close();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
		const db = new Database(path, { readonly: true });
		const indexes = (db.query("PRAGMA index_list(promises)").all() as Array<{ name: string }>).map((i) => i.name);
		db.close();
		expect(indexes).toContain("promises_open_due");
	});
});

describe("follow-up ledger (schema 17)", () => {
	test("a version-16 ledger gains the followups table on open and stamps to the current version", () => {
		open().close();
		const old = new Database(path);
		old.run("DROP TABLE followups");
		old.run("PRAGMA user_version = 16");
		old.close();
		open().close();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
		const db = new Database(path, { readonly: true });
		const columns = (db.query("PRAGMA table_info(followups)").all() as Array<{ name: string }>).map((c) => c.name);
		db.close();
		expect(columns).toEqual([
			"id",
			"origin",
			"thread_ref",
			"label",
			"armed_at",
			"expires_at",
			"closed_at",
			"close_reason",
			"due_at",
			"note",
			"cron",
			"zone",
			"set_at",
			"fired",
			"injected",
			"close_on_peer",
			"fired_marker_ts",
		]);
	});
});

describe("follow-up timer columns (schema 18)", () => {
	test("a version-17 ledger opens, gains the timer columns and the due index, and keeps its wait row", () => {
		open().close();
		const old = new Database(path);
		old.run("DROP TABLE followups");
		old.run(
			"CREATE TABLE followups (id INTEGER PRIMARY KEY AUTOINCREMENT, origin TEXT NOT NULL, thread_ref TEXT NOT NULL, label TEXT NOT NULL, armed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, closed_at INTEGER, close_reason TEXT)",
		);
		old.run(
			"INSERT INTO followups (origin, thread_ref, label, armed_at, expires_at) VALUES ('discord/ch/1', '1:2', 'job', 1, 2)",
		);
		old.run("PRAGMA user_version = 17");
		old.close();
		const store = open();
		const row = store.followups.close(1, "disarmed", 3);
		store.close();
		expect(row?.dueAt).toBeNull();
		expect(row?.setAt).toBeNull();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
		const db = new Database(path, { readonly: true });
		const columns = (db.query("PRAGMA table_info(followups)").all() as Array<{ name: string }>).map((c) => c.name);
		const indexes = (db.query("PRAGMA index_list(followups)").all() as Array<{ name: string }>).map((i) => i.name);
		db.close();
		expect(columns).toEqual(expect.arrayContaining(["due_at", "note", "fired", "injected", "close_on_peer"]));
		expect(indexes).toContain("followups_open_due");
	});
});

describe("lane board mentions (schema 19)", () => {
	test("a version-17 ledger gains board_posts.mentions on open, keeps its posts and stamps to 19", () => {
		open().close();
		const old = new Database(path);
		old.run("ALTER TABLE board_posts DROP COLUMN mentions");
		old.run(
			"INSERT INTO board_posts (channel, author_origin, author_label, text, created_at) VALUES ('general', 'o', 'l', 'kept', 1)",
		);
		old.run("PRAGMA user_version = 18");
		old.close();
		open().close();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
		const db = new Database(path, { readonly: true });
		const columns = (db.query("PRAGMA table_info(board_posts)").all() as Array<{ name: string }>).map((c) => c.name);
		const row = db.query("SELECT text, mentions FROM board_posts").get() as { text: string; mentions: string | null };
		db.close();
		expect(columns).toContain("mentions");
		expect(row).toEqual({ text: "kept", mentions: null });
	});
});

describe("removed web_messages table (schema 21)", () => {
	test("a version-20 ledger drops web_messages with its index and keeps other tables' rows", () => {
		const store = open();
		store.ensureOrigin("o1", "/s/o1");
		store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "r1" });
		store.close();

		const old = new Database(path);
		old.run("CREATE TABLE web_messages (id INTEGER PRIMARY KEY, conversation TEXT, text TEXT)");
		old.run("CREATE INDEX web_messages_conv_id ON web_messages(conversation, id)");
		old.run("INSERT INTO web_messages (conversation, text) VALUES ('c1', 'hi')");
		old.run("PRAGMA user_version = 20");
		old.close();

		open().close();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
		const db = new Database(path, { readonly: true });
		expect(db.query("SELECT name FROM sqlite_master WHERE name GLOB 'web_messages*'").all()).toEqual([]);
		expect((db.query("SELECT COUNT(*) AS n FROM inbound").get() as { n: number }).n).toBe(1);
		db.close();
	});
});

describe("timer fired marker (schema 20)", () => {
	test("a version-19 ledger gains followups.fired_marker_ts on open, keeps its timer row and stamps to 20", () => {
		const store = open();
		const id = store.followups.timers.arm({
			origin: "discord/ch/111111111111111111",
			threadRef: "111111111111111111:222222222222222222",
			label: "코드 지도",
			note: "점검해",
			cron: null,
			zone: null,
			dueAt: 1_700_000_600_000,
			expiresAt: 1_700_000_600_000 + 86_400_000,
			closeOnPeer: false,
			now: 1_700_000_000_000,
		});
		store.close();
		const old = new Database(path);
		old.run("ALTER TABLE followups DROP COLUMN fired_marker_ts");
		old.run("PRAGMA user_version = 19");
		old.close();
		open().close();
		expect(userVersion(path)).toBe(SCHEMA_VERSION);
		const db = new Database(path, { readonly: true });
		const columns = (db.query("PRAGMA table_info(followups)").all() as Array<{ name: string }>).map((c) => c.name);
		const row = db.query("SELECT label, fired_marker_ts FROM followups WHERE id = ?").get(id) as {
			label: string;
			fired_marker_ts: string | null;
		};
		db.close();
		expect(columns).toContain("fired_marker_ts");
		expect(row).toEqual({ label: "코드 지도", fired_marker_ts: null });
	});
});

describe("newer schema refusal", () => {
	test("Store refuses, names both versions and the restore remedy, and leaves the file untouched", () => {
		const newer = newerLedger();
		const before = readFileSync(path);
		expect(() => open()).toThrow(NewerSchemaError);
		try {
			open();
		} catch (error) {
			const message = (error as Error).message;
			expect((error as NewerSchemaError).code).toBe("newer_schema");
			expect(message).toContain(String(newer));
			expect(message).toContain(String(SCHEMA_VERSION));
			expect(message).toContain("jabbu-pocket restore");
		}
		expect(readFileSync(path).equals(before)).toBe(true);
		expect(userVersion(path)).toBe(newer);
	});

	test("the standalone ledgers refuse a write open but open read-only", () => {
		const newer = newerLedger();
		expect(() => openTaskLedger(path, "Asia/Seoul", clock)).toThrow(NewerSchemaError);
		expect(() => openMonitorLedger(path, clock)).toThrow(NewerSchemaError);
		openTaskLedger(path, "Asia/Seoul", clock, { readonly: true }).close();
		expect(userVersion(path)).toBe(newer);
	});

	test("a ledger made on a bare file is not altered by the refused open", () => {
		const bare = new Database(path, { create: true });
		bare.run("PRAGMA user_version = 99");
		bare.close();
		expect(() => open()).toThrow(NewerSchemaError);
		const db = new Database(path, { readonly: true });
		const tables = db.query("SELECT name FROM sqlite_master").all();
		db.close();
		expect(tables).toEqual([]);
	});

	test("gc refuses a write connection but a dry run still counts", () => {
		const newer = newerLedger();
		mkdirSync(join(home, "sessions"), { recursive: true });
		const opts = { homeDir: home, retentionDays: 30, now: clock.now() };
		expect(() => gcSessions(opts)).toThrow(NewerSchemaError);
		expect(() => gcSessions({ ...opts, dryRun: true })).not.toThrow();
		expect(userVersion(path)).toBe(newer);
	});

	test("restore refuses a copy written by newer code and keeps the live ledger", async () => {
		open().close();
		const backup = join(home, "newer-copy.db");
		const db = new Database(path);
		db.run(`VACUUM INTO '${backup}'`);
		db.close();
		setVersion(backup, SCHEMA_VERSION + 1);
		const live = readFileSync(path);
		const error = await runRestore({
			homeDir: home,
			source: backup,
			yes: true,
			probeDaemon: () => Promise.reject(new Error("ENOENT")),
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(RestoreError);
		expect((error as RestoreError).code).toBe("newer_schema");
		expect(readFileSync(path).equals(live)).toBe(true);
	});
});
