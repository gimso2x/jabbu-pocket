import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { countsTowardDeadLetter } from "../src/channel/backfill";
import { DeliveryPump } from "../src/channel/pump";
import type { DeliveryItem, DeliverySource } from "../src/channel/types";
import { createLogger } from "../src/log";
import { collectGates } from "../src/ops/gates";
import { readStatusFromDb } from "../src/ops/status";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { classifyStorageError, formatLedgerErrorDetail, isTransientStorageError } from "../src/store/sqlite-error";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

describe("sqlite-error", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop() as string, { recursive: true, force: true });
		}
	});

	const makeTempDir = (prefix: string): string => trackedTempDir(tempDirs, prefix);

	describe("classifyStorageError", () => {
		test("classifies all 6 buckets from structured codes", () => {
			const cases = [
				["SQLITE_CORRUPT", "corrupt"],
				["SQLITE_NOTADB", "corrupt"],
				["SQLITE_BUSY", "locked"],
				["SQLITE_LOCKED", "locked"],
				["SQLITE_FULL", "disk_full"],
				["ENOSPC", "disk_full"],
				["SQLITE_READONLY", "readonly"],
				["EROFS", "readonly"],
				["EACCES", "readonly"],
				["EPERM", "readonly"],
				["SQLITE_IOERR", "io"],
				["ENOENT", "unknown"],
			] as const;
			for (const [code, expected] of cases) {
				const err = Object.assign(new Error("boom"), { code });
				expect(classifyStorageError(err)).toBe(expected);
			}
		});

		test("classifies extended SQLite string codes", () => {
			expect(classifyStorageError(Object.assign(new Error("x"), { code: "SQLITE_BUSY_SNAPSHOT" }))).toBe("locked");
			expect(classifyStorageError(Object.assign(new Error("x"), { code: "SQLITE_LOCKED_SHAREDCACHE" }))).toBe("locked");
			expect(classifyStorageError(Object.assign(new Error("x"), { code: "SQLITE_CORRUPT_VTAB" }))).toBe("corrupt");
			expect(classifyStorageError(Object.assign(new Error("x"), { code: "SQLITE_READONLY_DIRECTORY" }))).toBe(
				"readonly",
			);
			expect(classifyStorageError(Object.assign(new Error("x"), { code: "SQLITE_IOERR_WRITE" }))).toBe("io");
		});

		test("classifies real bun:sqlite SQLiteError instances for corrupt and readonly databases", () => {
			const dir = makeTempDir("jabbu-sqlite-err-");
			const corruptPath = join(dir, "corrupt.db");
			writeFileSync(corruptPath, "not a sqlite database at all");
			let corruptErr: unknown;
			const corruptDb = new Database(corruptPath, { readonly: true, strict: true });
			try {
				corruptDb.query("SELECT 1").get();
			} catch (error) {
				corruptErr = error;
			} finally {
				corruptDb.close();
			}
			expect(classifyStorageError(corruptErr)).toBe("corrupt");
			expect(isTransientStorageError(corruptErr)).toBe(false);

			const validPath = join(dir, "valid.db");
			const initDb = new Database(validPath, { create: true, strict: true });
			initDb.run("CREATE TABLE t (x INTEGER)");
			initDb.close();

			let readonlyErr: unknown;
			const roDb = new Database(validPath, { readonly: true, strict: true });
			try {
				roDb.run("INSERT INTO t (x) VALUES (1)");
			} catch (error) {
				readonlyErr = error;
			} finally {
				roDb.close();
			}
			expect(classifyStorageError(readonlyErr)).toBe("readonly");
			expect(isTransientStorageError(readonlyErr)).toBe(false);
		});

		test("uses extended numeric errno only on SQLiteError and avoids POSIX errno collisions", () => {
			const makeSqliteErrno = (errno: number) =>
				Object.assign(new Error("sqlite failure"), { name: "SQLiteError", errno });
			expect(classifyStorageError(makeSqliteErrno(267))).toBe("corrupt"); // SQLITE_CORRUPT_VTAB (11 | (1<<8))
			expect(classifyStorageError(makeSqliteErrno(517))).toBe("locked"); // SQLITE_BUSY_SNAPSHOT (5 | (2<<8))
			expect(classifyStorageError(makeSqliteErrno(1032))).toBe("readonly"); // SQLITE_READONLY_DBMOVED (8 | (4<<8))
			expect(classifyStorageError(makeSqliteErrno(266))).toBe("io"); // SQLITE_IOERR_READ (10 | (1<<8))

			// POSIX EAGAIN has errno=11, matching SQLITE_CORRUPT's primary number; non-SQLiteError must ignore `.errno`.
			const posixEagain = Object.assign(new Error("try again"), { code: "EAGAIN", errno: 11 });
			expect(classifyStorageError(posixEagain)).toBe("unknown");
		});

		test("enforces corrupt-before-disk_full precedence, provenance-before-prose, and cause walking", () => {
			// "database disk image is malformed" contains "disk"; must classify as corrupt, never disk_full.
			expect(classifyStorageError(new Error("database disk image is malformed"))).toBe("corrupt");

			// Known SQLite non-storage error carrying misleading user text must fail closed as unknown.
			expect(
				classifyStorageError({
					name: "SQLiteError",
					code: "SQLITE_CONSTRAINT_UNIQUE",
					message: "UNIQUE constraint failed: database is locked",
				}),
			).toBe("unknown");

			// SQLite emits malformed database schema under SQLITE_ERROR (code 1); strict corruption phrases still surface.
			expect(
				classifyStorageError({
					name: "SQLiteError",
					code: "SQLITE_ERROR",
					message: "malformed database schema (t)",
				}),
			).toBe("corrupt");

			// Walks wrapped `.cause` up to 2 hops when outer error is undecided.
			const wrapped = new Error("write failed", {
				cause: Object.assign(new Error("locked"), { code: "SQLITE_BUSY" }),
			});
			expect(classifyStorageError(wrapped)).toBe("locked");

			// Handles nullish values and plain string messages cleanly.
			expect(classifyStorageError(null)).toBe("unknown");
			expect(classifyStorageError(undefined)).toBe("unknown");
			expect(classifyStorageError("SQLITE_IOERR_READ: short read")).toBe("io");
			expect(classifyStorageError("write failed: no space left on device")).toBe("disk_full");
		});

		test("isTransientStorageError distinguishes transient vs non-transient categories", () => {
			expect(isTransientStorageError(Object.assign(new Error("x"), { code: "SQLITE_BUSY" }))).toBe(true);
			expect(isTransientStorageError(Object.assign(new Error("x"), { code: "SQLITE_FULL" }))).toBe(true);
			expect(isTransientStorageError(Object.assign(new Error("x"), { code: "SQLITE_IOERR" }))).toBe(true);
			expect(isTransientStorageError(Object.assign(new Error("x"), { code: "SQLITE_CORRUPT" }))).toBe(false);
			expect(isTransientStorageError(Object.assign(new Error("x"), { code: "SQLITE_READONLY" }))).toBe(false);
			expect(isTransientStorageError(new Error("some unrelated error"))).toBe(false);
		});

		test("formatLedgerErrorDetail emits single-line kind and truncated error", () => {
			const multiline = Object.assign(new Error(`line one\n\tline two\n${"x".repeat(200)}`), {
				code: "SQLITE_NOTADB",
			});
			const detail = formatLedgerErrorDetail(multiline);
			expect(detail.startsWith("kind=corrupt error=line one line two ")).toBe(true);
			expect(detail).not.toContain("\n");
			expect(detail.slice("kind=corrupt error=".length).length).toBe(120);
		});
	});

	describe("storage error integration", () => {
		test("countsTowardDeadLetter spares extended lock and disk-full codes but counts corruption", () => {
			expect(
				countsTowardDeadLetter(Object.assign(new Error("snap"), { code: "SQLITE_BUSY_SNAPSHOT" }), undefined),
			).toBe(false);
			expect(countsTowardDeadLetter(Object.assign(new Error("full"), { code: "ENOSPC" }), undefined)).toBe(false);
			expect(countsTowardDeadLetter(Object.assign(new Error("bad"), { code: "SQLITE_CORRUPT" }), undefined)).toBe(true);
		});

		test("DeliveryPump logs classified kind on delivery_ledger_failed without colliding with Error.cause", async () => {
			const now = 1_800_000_000_000;
			const clock = { now: () => now };
			const items: DeliveryItem[] = [
				{
					deliveryId: 1,
					originKey: "discord/dm/200000000000000001",
					threadRef: "200000000000000001:700000000000000001",
					body: "one",
					redelivered: false,
				},
				{
					deliveryId: 2,
					originKey: "discord/dm/200000000000000001",
					threadRef: "200000000000000001:700000000000000001",
					body: "two",
					redelivered: false,
				},
			];
			const lines: string[] = [];
			const source: DeliverySource = {
				claimDue: () => items,
				confirm: (id) => {
					if (id === 1) {
						throw new Error("disk full on write", {
							cause: Object.assign(new Error("enospc inner"), { code: "ENOSPC" }),
						});
					}
					throw new Error("ledger locked", {
						cause: Object.assign(new Error("busy inner"), { code: "SQLITE_BUSY" }),
					});
				},
				fail: () => true,
				defer: () => false,
			};
			const pump = new DeliveryPump({
				source,
				sender: {
					isBlocked: () => false,
					blockedUntil: () => now,
					blockedReason: () => "blocked",
					send: async () => ({ kind: "sent", parts: 1 }),
					afterSent: async () => undefined,
					afterUndelivered: async () => undefined,
				},
				clock,
				log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			});
			await pump.pump();
			const ledgerLogs = lines.filter((line) => line.includes("event=delivery_ledger_failed"));
			expect(ledgerLogs).toHaveLength(2);
			expect(ledgerLogs[0]).toContain("kind=disk_full");
			expect(ledgerLogs[0]).toContain('cause="enospc inner"');
			expect(ledgerLogs[1]).toContain("kind=locked");
			expect(ledgerLogs[1]).toContain('cause="busy inner"');
		});

		test("collectGates and readStatusFromDb report kind=corrupt in ledger_unreadable detail", () => {
			const home = makeTempDir("jabbu-corrupt-gate-");
			const dbPath = join(home, "jabbu.db");
			writeFileSync(dbPath, "not a sqlite database at all");

			const gates = collectGates({
				homeDir: home,
				now: Date.now(),
				hostLoad: IDLE_HOST_LOAD,
				statfs: ROOMY_STATFS,
			});
			const unreadable = gates.find((gate) => gate.name === "ledger_unreadable");
			expect(unreadable?.state).toBe("open");
			expect(unreadable?.detail).toStartWith("kind=corrupt error=");

			const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS);
			const statusGate = report.openGates.find((gate) => gate.name === "ledger_unreadable");
			expect(statusGate?.detail).toStartWith("kind=corrupt error=");
		});
	});
});

describe("r36-cli-f1", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-r36-f1-");
		// A corrupt ledger: garbage bytes where jabbu.db should be.
		writeFileSync(join(home.dir, "jabbu.db"), "garbage-not-a-database-bytes");
	});
	afterEach(() => home.remove());

	describe("r36 F1: monitors on a corrupt jabbu.db", () => {
		test("monitors list names the file instead of a raw SQLiteError", async () => {
			const run = await runMain(home.dir, ["monitors", "list"]);
			expect(run.code, run.stderr).toBe(1);
			expect(run.stderr).toBe("monitors list: jabbu.db cannot be opened: file is not a database\n");
			expect(run.stderr).not.toContain("SQLiteError");
		});

		test("monitors show names the file instead of a raw SQLiteError", async () => {
			const run = await runMain(home.dir, ["monitors", "show", "foo"]);
			expect(run.code, run.stderr).toBe(1);
			expect(run.stderr).toBe("monitors show: jabbu.db cannot be opened: file is not a database\n");
			expect(run.stderr).not.toContain("SQLiteError");
		});

		test("monitors export names the file instead of a raw SQLiteError", async () => {
			const run = await runMain(home.dir, ["monitors", "export", "--dir", join(home.dir, "out")]);
			expect(run.code, run.stderr).toBe(1);
			expect(run.stderr).toBe("monitors export: jabbu.db cannot be opened: file is not a database\n");
			expect(run.stderr).not.toContain("SQLiteError");
		});
	});
});

describe("r36-cli-f2", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-r36-f2-");
		// A corrupt ledger: garbage bytes where jabbu.db should be.
		writeFileSync(join(home.dir, "jabbu.db"), "garbage-not-a-database-bytes");
	});
	afterEach(() => home.remove());

	describe("r36 F2: deliveries on a corrupt jabbu.db", () => {
		test("deliveries list names the failure instead of a raw SQLiteError", async () => {
			const run = await runMain(home.dir, ["deliveries", "list"]);
			expect(run.code, run.stderr).toBe(1);
			expect(run.stderr).toBe("deliveries list: file is not a database\n");
			expect(run.stderr).not.toContain("SQLiteError");
		});

		test("deliveries ack names the failure instead of a raw SQLiteError", async () => {
			const run = await runMain(home.dir, ["deliveries", "ack", "1"]);
			expect(run.code, run.stderr).toBe(1);
			expect(run.stderr).toBe("deliveries ack: file is not a database\n");
			expect(run.stderr).not.toContain("SQLiteError");
		});
	});
});
