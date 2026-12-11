import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { herdrOptionsOf, taskRuntimeOf } from "../src/daemon/daemon-task-resume";
import { START_HERDR_TIMEOUT_MS } from "../src/dispatch/omp";
import { checkOmpRuntimeSync } from "../src/omp/runtime-check";
import { freezePath, writeFreeze } from "../src/ops/freeze";
import { gcSessions } from "../src/ops/gc";
import { runRestore } from "../src/ops/restore";
import { jabbuCli, PINNED_OWNER_DOCS_FILE, pinPrefix } from "../src/safety/prompt";
import { countIncident, incidentSignature } from "../src/store/incidents";
import { gcLedger } from "../src/turn/gc-ledger";
import { makeHome } from "./helpers/bot-home";
import { runCliCaptured } from "./helpers/cli-captured";

const isRoot = process.getuid?.() === 0;
let tempRoot: string;

beforeEach(() => {
	tempRoot = mkdtempSync(join(tmpdir(), "jabbu-qa-ac-cli-"));
});

afterEach(() => {
	rmSync(tempRoot, { recursive: true, force: true });
});

describe("qa-ac config·cli·ops·prompt 수정", () => {
	test("#1/#27: dispatchHosts는 빈 이름과 프로토타입 키를 거부하고 소비자는 own key만 읽는다", () => {
		const home = makeHome("jabbu-qa-ac-cfg-");
		try {
			const cfgPath = join(home.dir, "config.json");
			const base = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
			for (const badName of ["", "   ", "__proto__", "constructor", "prototype"]) {
				const next = { ...base, dispatchHosts: JSON.parse(`{"${badName}":{"ssh":"box1"}}`) };
				writeFileSync(cfgPath, JSON.stringify(next));
				expect(() => loadConfig(home.dir)).toThrow(/config_invalid/);
			}
			writeFileSync(cfgPath, JSON.stringify(base));
			const opt = herdrOptionsOf(
				{ options: { config: { ...loadConfig(home.dir), dispatchHosts: {} } } } as unknown as Parameters<
					typeof herdrOptionsOf
				>[0],
				{
					taskId: "T-1",
					host: "constructor",
					agent: "t-1",
					runtime: "herdr",
				} as unknown as Parameters<typeof herdrOptionsOf>[1],
			);
			expect(opt.sshTarget).toBeUndefined();
		} finally {
			rmSync(home.dir, { recursive: true, force: true });
		}
	});

	test("taskRuntimeOf: a removed dispatch host is an error, not a local-herdr fallback", () => {
		const row = (host: string | null) =>
			({ taskId: "T-1", host, agent: "t-1", runtime: "herdr" }) as unknown as Parameters<typeof taskRuntimeOf>[1];
		const ctx = (hosts: Record<string, { ssh: string }>) =>
			({ options: { config: { dispatchHosts: hosts } } }) as unknown as Parameters<typeof taskRuntimeOf>[0];
		expect(() => taskRuntimeOf(ctx({}), row("gone-host"))).toThrow("알 수 없는 호스트: gone-host");
		expect(() => taskRuntimeOf(ctx({}), row(null))).not.toThrow();
		expect(() => taskRuntimeOf(ctx({ box1: { ssh: "box1" } }), row("box1"))).not.toThrow();
	});

	test("taskRuntimeOf passes an explicit herdr timeout through to the runner", async () => {
		const timeouts: Array<number | undefined> = [];
		const run = async (_cmd: string[], opts: { timeoutMs?: number }) => {
			timeouts.push(opts.timeoutMs);
			return { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false };
		};
		const ctx = {
			options: { config: { workspaceDir: "/tmp", dispatchHosts: {} }, herdrRun: run },
		} as unknown as Parameters<typeof taskRuntimeOf>[0];
		const row = { taskId: "T-1", host: null, agent: "t-1", runtime: "herdr" } as unknown as Parameters<
			typeof taskRuntimeOf
		>[1];
		await expect(taskRuntimeOf(ctx, row, 20_000).status(row)).resolves.toEqual({ ok: true, status: "gone" });
		expect(timeouts).toEqual([20_000]);
		await taskRuntimeOf(ctx, row).status(row);
		expect(timeouts).toEqual([20_000, START_HERDR_TIMEOUT_MS]); // no explicit timeout: the start-path bound, not herdrRun's 120 s default
	});

	test("#2: sessionRetentionDays 정수 옵션에 상한(100_000)을 적용한다", () => {
		const home = makeHome("jabbu-qa-ac-int-");
		try {
			const cfgPath = join(home.dir, "config.json");
			const base = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
			writeFileSync(cfgPath, JSON.stringify({ ...base, sessionRetentionDays: 100_000 }));
			expect(loadConfig(home.dir).sessionRetentionDays).toBe(100_000);
			for (const bad of [1e308, 2 ** 53, 100_001]) {
				writeFileSync(cfgPath, JSON.stringify({ ...base, sessionRetentionDays: bad }));
				expect(() => loadConfig(home.dir)).toThrow(/config_invalid/);
			}
		} finally {
			rmSync(home.dir, { recursive: true, force: true });
		}
	});

	test("#3: jabbuCli가 JABBU_HOME의 ~와 ~/ 접두사를 homedir로 확장한다", () => {
		const tilde = jabbuCli({ JABBU_HOME: "~" });
		const sub = jabbuCli({ JABBU_HOME: "~/my-jabbu" });
		expect(tilde).toContain(`JABBU_HOME=${homedir()} `);
		expect(sub).toContain(`JABBU_HOME=${join(homedir(), "my-jabbu")} `);
	});

	test("#4: TMPDIR이 없어도 checkOmpRuntimeSync가 예외 대신 OmpRuntimeProblem을 돌려준다", () => {
		const exe = join(tempRoot, "fake-omp");
		writeFileSync(exe, "#!/bin/sh\necho 'omp/1.0.0'\n");
		chmodSync(exe, 0o755);
		const prev = process.env.TMPDIR;
		process.env.TMPDIR = join(tempRoot, "missing-tmp-dir");
		try {
			const prob = checkOmpRuntimeSync(exe, {}, 1000);
			expect(prob).toBeDefined();
			expect(prob?.code).toBe("omp_executable_missing");
			expect(prob?.detail).toContain("ENOENT");
		} finally {
			if (prev === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = prev;
		}
	});

	test("#5: unfreeze는 알 수 없는 옵션과 위치 인자를 exit 2로 거부하고 동결을 유지한다", async () => {
		const home = makeHome("jabbu-qa-ac-unfreeze-");
		try {
			writeFreeze(home.dir, { by: "cli", now: Date.now(), reason: "test" });
			const r1 = await runCliCaptured(["unfreeze", "--dry-run"], { JABBU_HOME: home.dir });
			expect(r1.code).toBe(2);
			expect(existsSync(freezePath(home.dir))).toBe(true);

			const r2 = await runCliCaptured(["unfreeze", "extra"], { JABBU_HOME: home.dir });
			expect(r2.code).toBe(2);
			expect(existsSync(freezePath(home.dir))).toBe(true);

			const r3 = await runCliCaptured(["unfreeze"], { JABBU_HOME: home.dir });
			expect(r3.code).toBe(0);
			expect(existsSync(freezePath(home.dir))).toBe(false);
		} finally {
			rmSync(home.dir, { recursive: true, force: true });
		}
	});

	test("#6: restore가 대상 DB 옆 핫 -journal 파일을 pre-restore로 함께 옮긴다", async () => {
		const home = makeHome("jabbu-qa-ac-restore-");
		try {
			const dbPath = join(home.dir, "jabbu.db");
			const backupPath = join(home.dir, "backup.db");
			const live = openBotStore(dbPath, { now: () => 1_000 }, "Asia/Seoul");
			live.ensureOrigin("A-BACKUP", join(home.dir, "sessions", "A", "e1"));
			live.close();

			const bDb = new Database(dbPath, { strict: true });
			bDb.run("PRAGMA journal_mode = DELETE");
			bDb.close();
			copyFileSync(dbPath, backupPath);

			// Create a genuine hot rollback journal on target by capturing mid-transaction db + -journal.
			const staging = join(tempRoot, "staging.db");
			copyFileSync(backupPath, staging);
			const txDb = new Database(staging, { strict: true });
			txDb.run("PRAGMA journal_mode = DELETE");
			txDb.run("PRAGMA cache_size = 1");
			txDb.run("BEGIN IMMEDIATE");
			txDb.run("UPDATE origins SET origin_key = 'B-UNCOMMITTED' WHERE origin_key = 'A-BACKUP'");
			copyFileSync(staging, dbPath);
			copyFileSync(`${staging}-journal`, `${dbPath}-journal`);
			txDb.run("ROLLBACK");
			txDb.close();

			const result = await runRestore({
				homeDir: home.dir,
				source: backupPath,
				yes: true,
				probeDaemon: async () => {
					throw new Error("no daemon");
				},
			});
			expect(result.applied).toBe(true);
			expect(existsSync(`${dbPath}-journal`)).toBe(false);
			expect(existsSync(join(result.plan.preRestoreDir, "jabbu.db-journal"))).toBe(true);

			const reopened = new Database(dbPath, { readonly: true, strict: true });
			const row = reopened.query("SELECT origin_key FROM origins WHERE origin_key = 'A-BACKUP'").get();
			reopened.close();
			expect(row).not.toBeNull();
		} finally {
			rmSync(home.dir, { recursive: true, force: true });
		}
	});

	test("r27 F1: gcLedger on a ledger never migrated (inbound without thread_ref, approvals present) does not throw", () => {
		const NOW = 200 * 24 * 60 * 60 * 1000;
		const OLD = 1000;
		const db = new Database(":memory:", { strict: true });
		try {
			// A pre-`thread_ref` backup shape: `Store.migrate()` never ran, so `inbound` has no `thread_ref`
			// column even though the `approvals` table exists.
			db.run(
				"CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY AUTOINCREMENT, platform_message_id TEXT, origin_key TEXT NOT NULL, epoch INTEGER NOT NULL, text_ref TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL)",
			);
			db.run(
				"CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL, session_dir TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			);
			db.run(
				"CREATE TABLE approvals (approval_id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL, origin_thread_ref TEXT)",
			);
			db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES ('o1', 1, '/s/o1', 1)");
			db.query(
				"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at) VALUES ('m-old', 'o1', 1, 'hi', 'answered', ?)",
			).run(OLD);
			db.run("INSERT INTO approvals (status, origin_thread_ref) VALUES ('pending', 'unrelated-thread')");
			const dry = gcLedger(db, { now: NOW, dryRun: true });
			expect(dry.inbound).toBe(1);
			const removed = gcLedger(db, { now: NOW });
			expect(removed.inbound).toBe(1);
			expect(db.query("SELECT COUNT(*) AS n FROM inbound").get()).toEqual({ n: 0 });
		} finally {
			db.close();
		}
	});

	test("r45 F5: gcLedger prunes resolved incident rows past retention and keeps alerted ones suppressing", () => {
		const NOW = 200 * 24 * 60 * 60 * 1000;
		const OLD = 1000;
		const RECENT = NOW - 60 * 60 * 1000;
		const REPEAT_MS = 24 * 60 * 60 * 1000;
		const db = new Database(":memory:", { strict: true });
		try {
			// gcLedger counts `inbound` unconditionally (a core table); the other tables are hasTable-guarded.
			db.run(
				"CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY AUTOINCREMENT, platform_message_id TEXT, origin_key TEXT NOT NULL, epoch INTEGER NOT NULL, text_ref TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL)",
			);
			db.run(
				"CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL, session_dir TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			);
			db.run(
				"CREATE TABLE alert_incidents (incident_id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, signature TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'alerted' CHECK (status IN ('alerted','resolved')), count INTEGER NOT NULL DEFAULT 1, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, alerted_at INTEGER NOT NULL, UNIQUE (scope, signature))",
			);
			db.run(
				"CREATE TABLE monitor_incidents (incident_id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id TEXT NOT NULL, signature TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'alerted' CHECK (status IN ('alerted','resolved')), count INTEGER NOT NULL DEFAULT 1, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, alerted_at INTEGER NOT NULL, UNIQUE (monitor_id, signature))",
			);
			const seedAlert = (scope: string, sign: string, status: string, at: number) =>
				db
					.query(
						"INSERT INTO alert_incidents (scope, signature, status, count, first_at, last_at, alerted_at) VALUES (?, ?, ?, 1, ?, ?, ?)",
					)
					.run(scope, incidentSignature(scope, sign), status, at, at, at);
			const seedMonitor = (id: string, sign: string, status: string, at: number) =>
				db
					.query(
						"INSERT INTO monitor_incidents (monitor_id, signature, status, count, first_at, last_at, alerted_at) VALUES (?, ?, ?, 1, ?, ?, ?)",
					)
					.run(id, incidentSignature(id, sign), status, at, at, at);
			seedAlert("gate:cost_cap", "open", "resolved", OLD); // pruned: resolved long ago
			seedAlert("gate:backup_age", "open", "alerted", RECENT); // kept: standing, re-alerted recently
			seedAlert("gate:frozen", "stuck", "resolved", RECENT); // kept: resolved too recently
			seedMonitor("m1", "boom", "resolved", OLD); // pruned
			seedMonitor("m2", "boom", "alerted", RECENT); // kept
			const dry = gcLedger(db, { now: NOW, dryRun: true });
			expect(dry.alertIncidents).toBe(1);
			expect(dry.monitorIncidents).toBe(1);
			const removed = gcLedger(db, { now: NOW });
			expect(removed.alertIncidents).toBe(1);
			expect(removed.monitorIncidents).toBe(1);
			expect(db.query("SELECT COUNT(*) AS n FROM alert_incidents").get()).toEqual({ n: 2 });
			expect(db.query("SELECT COUNT(*) AS n FROM monitor_incidents").get()).toEqual({ n: 1 });
			// The standing row still suppresses a repeat within 24h; the pruned one alerts fresh again.
			expect(countIncident(db, "alert_incidents", "gate:backup_age", "open", NOW, REPEAT_MS)).toMatchObject({
				notify: false,
				count: 2,
			});
			expect(countIncident(db, "alert_incidents", "gate:cost_cap", "open", NOW, REPEAT_MS)).toMatchObject({
				notify: true,
				count: 1,
			});
			expect(countIncident(db, "monitor_incidents", "m2", "boom", NOW, REPEAT_MS)).toMatchObject({ notify: false });
		} finally {
			db.close();
		}
	});

	test.skipIf(isRoot)(
		"#8: gc에서 세션 디렉터리 삭제가 EACCES로 실패하면 origins 행을 롤백하고 gcLedger는 계속 돈다",
		() => {
			const home = makeHome("jabbu-qa-ac-gc-eacces-");
			const NOW = 200 * 24 * 60 * 60 * 1000;
			const OLD = 1000;
			const oldDate = new Date(OLD);
			const originKey = "discord/ch/100000000000000001/t/200000000000000002";
			const sessionsDir = join(home.dir, "sessions");
			const epochDir = sessionDirFor(sessionsDir, originKey, 1);
			const originDir = dirname(epochDir);
			try {
				mkdirSync(epochDir, { recursive: true });
				const sessFile = join(epochDir, "s.jsonl");
				writeFileSync(sessFile, "{}\n");
				utimesSync(sessFile, oldDate, oldDate);
				utimesSync(epochDir, oldDate, oldDate);
				utimesSync(originDir, oldDate, oldDate);

				const dbPath = join(home.dir, "jabbu.db");
				const store = openBotStore(dbPath, { now: () => OLD }, "Asia/Seoul");
				store.ensureOrigin(originKey, epochDir);
				store.close();

				const dbSeed = new Database(dbPath, { strict: true });
				dbSeed
					.query(
						"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at) VALUES ('m-old', ?, 1, 'hi', 'answered', ?)",
					)
					.run(originKey, OLD);
				dbSeed.close();

				chmodSync(originDir, 0o500);
				chmodSync(sessionsDir, 0o500);
				const result = gcSessions({ homeDir: home.dir, retentionDays: 30, now: NOW });
				chmodSync(sessionsDir, 0o700);
				chmodSync(originDir, 0o700);

				expect(result.threadOriginsRemoved).toEqual([]);
				expect(result.retained).toContain(originDir);
				expect(result.ledgerRemoved.inbound).toBe(1);

				const dbCheck = new Database(dbPath, { readonly: true, strict: true });
				const row = dbCheck.query("SELECT origin_key FROM origins WHERE origin_key = ?").get(originKey);
				dbCheck.close();
				expect(row).not.toBeNull();
			} finally {
				chmodSync(sessionsDir, 0o700);
				if (existsSync(originDir)) chmodSync(originDir, 0o700);
				rmSync(home.dir, { recursive: true, force: true });
			}
		},
	);

	test("#18: 다른 세션 디렉터리로 복사한 pinned sidecar는 MAC 검증에서 거부된다", () => {
		const dirA = join(tempRoot, "sess-a");
		const dirB = join(tempRoot, "sess-b");
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });
		const key = Buffer.alloc(32, 11);
		const freshA = { floors: "FLOORS-A\n", owner: "OWNER-A\n" };
		const freshB = { floors: "FLOORS-B\n", owner: "OWNER-B\n" };
		const reports: unknown[] = [];

		expect(pinPrefix(dirA, freshA, true, (e) => reports.push(e), key).pin).toBe("none");
		copyFileSync(join(dirA, PINNED_OWNER_DOCS_FILE), join(dirB, PINNED_OWNER_DOCS_FILE));
		const res = pinPrefix(dirB, freshB, true, (e) => reports.push(e), key);
		expect(res).toEqual({ ...freshB, pin: "none" });
		expect(reports.length).toBe(1);
	});

	test("gcLedger prunes old board_posts, clamps surviving board_reads, and keeps open/recent reads", () => {
		const NOW = 200 * 24 * 60 * 60 * 1000;
		const OLD = NOW - 91 * 24 * 60 * 60 * 1000;
		const RECENT = NOW - 89 * 24 * 60 * 60 * 1000;
		const home = makeHome("jabbu-qa-ac-board-gc-");
		try {
			const dbPath = join(home.dir, "jabbu.db");
			const store = openBotStore(dbPath, { now: () => OLD }, "Asia/Seoul");
			store.ensureOrigin("discord/dm/alive", join(home.dir, "s-alive"));
			store.ensureOrigin("jabbu/work/open-lane", join(home.dir, "s-open"));
			store.insertLane({
				name: "open-lane",
				title: "open",
				threadRef: "1:open",
				originKey: "jabbu/work/open-lane",
				cwd: "/tmp/repo",
				sessionDir: join(home.dir, "s-open"),
				meta: { startedAt: OLD, lastProgressAt: OLD, steerSeq: 0 },
			});
			store.insertLane({
				name: "old-closed",
				title: "old",
				threadRef: "1:old",
				originKey: "jabbu/work/old-closed",
				cwd: "/tmp/repo",
				sessionDir: join(home.dir, "s-old"),
				meta: { startedAt: OLD, lastProgressAt: OLD, steerSeq: 0 },
			});
			store.transitionLane("old-closed", "done-claimed", { event: "claim" });
			store.transitionLane("old-closed", "closed", { event: "closed" });
			store.insertLane({
				name: "recent-closed",
				title: "recent",
				threadRef: "1:recent",
				originKey: "jabbu/work/recent-closed",
				cwd: "/tmp/repo",
				sessionDir: join(home.dir, "s-recent"),
				meta: { startedAt: OLD, lastProgressAt: OLD, steerSeq: 0 },
			});
			store.transitionLane("recent-closed", "done-claimed", { event: "claim" });
			store.transitionLane("recent-closed", "closed", { event: "closed" });
			store.close();

			const db = new Database(dbPath, { strict: true });
			try {
				db.query("UPDATE lanes SET updated_at = ? WHERE name = 'old-closed'").run(OLD);
				db.query("UPDATE lanes SET updated_at = ? WHERE name = 'recent-closed'").run(RECENT);
				db.query(
					"INSERT INTO board_posts (id, channel, author_origin, author_label, text, created_at) VALUES (1, 'general', 'a', 'a', 'p1', ?), (2, 'general', 'a', 'a', 'p2', ?)",
				).run(OLD, RECENT);
				db.query(
					"INSERT INTO board_reads (origin_key, channel, last_read, last_noticed) VALUES ('discord/dm/alive', 'general', 2, 2), ('discord/ch/1/t/orphan', 'general', 2, 2), ('jabbu/work/open-lane', 'general', 2, 0), ('jabbu/work/old-closed', 'general', 2, 0), ('jabbu/work/recent-closed', 'general', 2, 0)",
				).run();
				expect(gcLedger(db, { now: NOW, dryRun: true })).toMatchObject({ boardPosts: 1, boardReads: 2 });
				expect(gcLedger(db, { now: NOW })).toMatchObject({ boardPosts: 1, boardReads: 2 });
				expect(db.query("SELECT id FROM board_posts").all()).toEqual([{ id: 2 }]);
				expect(
					db.query("SELECT origin_key, last_read, last_noticed FROM board_reads ORDER BY origin_key").all() as Array<{
						origin_key: string;
						last_read: number;
						last_noticed: number;
					}>,
				).toEqual([
					{ origin_key: "discord/dm/alive", last_read: 2, last_noticed: 2 },
					{ origin_key: "jabbu/work/open-lane", last_read: 2, last_noticed: 0 },
					{ origin_key: "jabbu/work/recent-closed", last_read: 2, last_noticed: 0 },
				]);
				// When all posts age out, cursors clamp to 0 so a reused id=1 stays unread.
				expect(gcLedger(db, { now: RECENT + 91 * 24 * 60 * 60 * 1000 })).toMatchObject({ boardPosts: 1 });
				expect(db.query("SELECT COUNT(*) AS n FROM board_posts").get()).toEqual({ n: 0 });
				expect(
					db.query("SELECT last_read, last_noticed FROM board_reads WHERE origin_key = 'discord/dm/alive'").get(),
				).toEqual({
					last_read: 0,
					last_noticed: 0,
				});
				db.query(
					"INSERT INTO board_posts (id, channel, author_origin, author_label, text, created_at) VALUES (1, 'general', 'a', 'a', 'reused', ?)",
				).run(NOW);
				expect(
					db
						.query(
							"SELECT id FROM board_posts WHERE channel = 'general' AND id > (SELECT last_read FROM board_reads WHERE origin_key = 'discord/dm/alive' AND channel = 'general')",
						)
						.all(),
				).toEqual([{ id: 1 }]);
			} finally {
				db.close();
			}

			// Old post deletion keeps newer posts & preserves cursor up to surviving MAX(id), and missing tables return 0.
			const legacy = new Database(":memory:", { strict: true });
			legacy.run(
				"CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY AUTOINCREMENT, platform_message_id TEXT, origin_key TEXT NOT NULL, epoch INTEGER NOT NULL, text_ref TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL)",
			);
			legacy.run(
				"CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL, session_dir TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			);
			expect(gcLedger(legacy, { now: NOW })).toMatchObject({ boardPosts: 0, boardReads: 0 });
			legacy.close();
		} finally {
			rmSync(home.dir, { recursive: true, force: true });
		}
	});

	test("gcSessions dry-run and run match on expiring thread origins with board_reads", () => {
		const NOW = 200 * 24 * 60 * 60 * 1000;
		const OLD = 1000;
		const home = makeHome("jabbu-qa-ac-board-sessions-");
		const originKey = "discord/ch/100000000000000001/t/200000000000000009";
		try {
			const dbPath = join(home.dir, "jabbu.db");
			const store = openBotStore(dbPath, { now: () => OLD }, "Asia/Seoul");
			store.ensureOrigin(originKey, sessionDirFor(join(home.dir, "sessions"), originKey, 1));
			store.laneBoard.markRead(originKey, "general", 5);
			store.close();

			const dry = gcSessions({ homeDir: home.dir, retentionDays: 30, now: NOW, dryRun: true });
			expect(dry.threadOriginsRemoved).toEqual([originKey]);
			expect(dry.ledgerRemoved.boardReads).toBe(1);

			const real = gcSessions({ homeDir: home.dir, retentionDays: 30, now: NOW });
			expect(real.threadOriginsRemoved).toEqual([originKey]);
			expect(real.ledgerRemoved.boardReads).toBe(1);
		} finally {
			rmSync(home.dir, { recursive: true, force: true });
		}
	});
});
