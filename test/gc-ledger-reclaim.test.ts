import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import { gcLedger } from "../src/turn/gc-ledger";
import { reclaimLedgerSpace } from "../src/turn/gc-ledger-reclaim";

const NOW = Date.UTC(2026, 11, 15);
const DAY_MS = 24 * 60 * 60 * 1000;
/** The maintenance statements `reclaimLedgerSpace` may run; a dry run or an empty pass must run none of them. */
const MAINTENANCE = /^\s*PRAGMA\s+(?:incremental_vacuum|analysis_limit|optimize|wal_checkpoint)\b/i;
const FULL_VACUUM = /^\s*VACUUM\b/i;
const STATEMENTS = [
	"PRAGMA incremental_vacuum(200)",
	"PRAGMA analysis_limit = 400",
	"PRAGMA optimize",
	"PRAGMA wal_checkpoint(PASSIVE)",
];

const dirs: string[] = [];
function ledgerPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-gc-reclaim-"));
	dirs.push(dir);
	return join(dir, "jabbu.db");
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Creates the shipped schema; `autoVacuum` 2 mimics a ledger created with incremental auto-vacuum. */
function seedLedger(path: string, autoVacuum?: 2): void {
	if (autoVacuum === 2) {
		const raw = new Database(path, { create: true, strict: true });
		raw.run("PRAGMA auto_vacuum = 2");
		raw.close();
	}
	const store = openBotStore(path, { now: () => NOW }, "Asia/Seoul");
	store.close();
}

function addFinishedInbound(path: string, rows: number, ageDays: number): void {
	const db = new Database(path, { strict: true });
	try {
		db.query(
			"INSERT OR IGNORE INTO origins (origin_key, epoch, session_dir, updated_at) VALUES ('discord/ch/1/t/1', 1, 'x', ?)",
		).run(NOW);
		const insert = db.query(
			"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, op_ref, thread_ref) VALUES (?, 'discord/ch/1/t/1', 1, 'x', 'answered', ?, ?, '1:1')",
		);
		for (let i = 0; i < rows; i += 1) insert.run(`m-${i}`, NOW - ageDays * DAY_MS, `op-${i}`);
	} finally {
		db.close();
	}
}

/** Records every SQL string the module sends through `db.run`/`db.query` (transaction internals excluded). */
function recordCalls(db: Database): string[] {
	const calls: string[] = [];
	const run = db.run.bind(db);
	const query = db.query.bind(db);
	db.run = ((sql: string, ...params: never[]) => {
		calls.push(sql);
		return run(sql, ...params);
	}) as unknown as Database["run"];
	db.query = ((sql: string) => {
		calls.push(sql);
		return query(sql);
	}) as unknown as Database["query"];
	return calls;
}

describe("gc ledger space reclaim", () => {
	test("an incremental ledger hands free pages back after a large delete", () => {
		const path = ledgerPath();
		seedLedger(path, 2);
		const db = new Database(path, { strict: true });
		try {
			const mode = db.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number };
			expect(mode.auto_vacuum).toBe(2);
			db.run("CREATE TABLE filler (id INTEGER PRIMARY KEY, body TEXT)");
			const insert = db.query("INSERT INTO filler (body) VALUES (?)");
			db.transaction(() => {
				for (let i = 0; i < 3000; i += 1) insert.run("x".repeat(600));
			})();
			db.run("DELETE FROM filler");
			const before = db.query("PRAGMA freelist_count").get() as { freelist_count: number };
			expect(before.freelist_count).toBeGreaterThan(200);
			const calls = recordCalls(db);
			reclaimLedgerSpace(db);
			const after = db.query("PRAGMA freelist_count").get() as { freelist_count: number };
			expect(after.freelist_count).toBeLessThan(before.freelist_count);
			const positions = STATEMENTS.map((sql) => calls.indexOf(sql));
			expect(positions[0]).toBeGreaterThanOrEqual(0);
			expect(positions).toEqual([...positions].sort((a, b) => a - b));
			expect(calls.filter((sql) => FULL_VACUUM.test(sql))).toEqual([]);
		} finally {
			db.close();
		}
	});

	test("an incremental ledger with no free pages skips incremental_vacuum", () => {
		const path = ledgerPath();
		seedLedger(path, 2);
		const db = new Database(path, { strict: true });
		try {
			const calls = recordCalls(db);
			reclaimLedgerSpace(db);
			expect(calls.filter((sql) => /incremental_vacuum/i.test(sql))).toEqual([]);
			expect(calls).toContain("PRAGMA optimize");
			expect(calls).toContain("PRAGMA wal_checkpoint(PASSIVE)");
		} finally {
			db.close();
		}
	});

	test("the shipped NONE auto-vacuum WAL ledger skips incremental_vacuum and still maintains", () => {
		const path = ledgerPath();
		seedLedger(path);
		const db = new Database(path, { strict: true });
		try {
			const journal = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
			expect(journal.journal_mode).toBe("wal");
			const mode = db.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number };
			expect(mode.auto_vacuum).toBe(0);
			const calls = recordCalls(db);
			expect(() => reclaimLedgerSpace(db)).not.toThrow();
			expect(calls.filter((sql) => /incremental_vacuum/i.test(sql))).toEqual([]);
			expect(calls).toContain("PRAGMA analysis_limit = 400");
			expect(calls).toContain("PRAGMA optimize");
			expect(calls).toContain("PRAGMA wal_checkpoint(PASSIVE)");
		} finally {
			db.close();
		}
	});

	test("an in-memory ledger completes without throwing", () => {
		const db = new Database(":memory:", { strict: true });
		try {
			expect(() => reclaimLedgerSpace(db)).not.toThrow();
			expect(() => reclaimLedgerSpace(db)).not.toThrow();
		} finally {
			db.close();
		}
	});

	test("a rollback-journal (DELETE) ledger completes without throwing", () => {
		const path = ledgerPath();
		const db = new Database(path, { create: true, strict: true });
		try {
			db.run("PRAGMA journal_mode = DELETE");
			db.run("CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)");
			db.run("INSERT INTO t (body) VALUES ('x')");
			db.run("DELETE FROM t");
			const journal = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
			expect(journal.journal_mode).toBe("delete");
			expect(() => reclaimLedgerSpace(db)).not.toThrow();
		} finally {
			db.close();
		}
	});

	test("a read-only handle completes without throwing", () => {
		const path = ledgerPath();
		seedLedger(path);
		addFinishedInbound(path, 2, 1);
		const db = new Database(path, { readonly: true, strict: true });
		try {
			expect(() => reclaimLedgerSpace(db)).not.toThrow();
		} finally {
			db.close();
		}
	});

	test("a dry run counts rows and runs no maintenance pragma", () => {
		const path = ledgerPath();
		seedLedger(path);
		addFinishedInbound(path, 3, 91);
		const db = new Database(path, { strict: true });
		try {
			const calls = recordCalls(db);
			const removed = gcLedger(db, { now: NOW, dryRun: true });
			expect(removed.inbound).toBe(3);
			expect(calls.filter((sql) => MAINTENANCE.test(sql))).toEqual([]);
		} finally {
			db.close();
		}
	});

	test("a pass that deletes nothing runs no maintenance pragma", () => {
		const path = ledgerPath();
		seedLedger(path);
		addFinishedInbound(path, 1, 1);
		const db = new Database(path, { strict: true });
		try {
			const calls = recordCalls(db);
			const removed = gcLedger(db, { now: NOW });
			expect(Object.values(removed).every((count) => count === 0)).toBe(true);
			expect(calls.filter((sql) => MAINTENANCE.test(sql))).toEqual([]);
		} finally {
			db.close();
		}
	});

	test("a pass that deletes rows runs optimize and the passive checkpoint", () => {
		const path = ledgerPath();
		seedLedger(path);
		addFinishedInbound(path, 3, 91);
		const db = new Database(path, { strict: true });
		try {
			const calls = recordCalls(db);
			const removed = gcLedger(db, { now: NOW });
			expect(removed.inbound).toBe(3);
			expect(calls).toContain("PRAGMA analysis_limit = 400");
			expect(calls).toContain("PRAGMA optimize");
			expect(calls).toContain("PRAGMA wal_checkpoint(PASSIVE)");
			expect(calls.filter((sql) => /incremental_vacuum/i.test(sql))).toEqual([]);
			expect(calls.filter((sql) => FULL_VACUUM.test(sql))).toEqual([]);
		} finally {
			db.close();
		}
	});
});
