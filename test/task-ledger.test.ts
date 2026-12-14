import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tasksCommand } from "../src/cli/tasks";
import type { Daemon } from "../src/daemon/daemon";
import { SWEEP_HERDR_TIMEOUT_MS } from "../src/daemon/daemon-task-resume";
import { DiscordChannel } from "../src/discord/channel";
import { HERDR_INTERRUPT_WAIT_MS, type HerdrAgentStatusResult, herdrInterruptAgent } from "../src/dispatch/omp";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { redact } from "../src/redact";
import type { TaskJudgement } from "../src/tasks/checker";
import { acceptanceItems, docsDirOf, renderOutcome, renderProgress, renderSpec } from "../src/tasks/docs";
import { evaluateTask, type TaskEvaluation } from "../src/tasks/evaluate";
import { createTaskHostOps } from "../src/tasks/host";
import {
	openTaskLedger,
	readTaskSql,
	TASK_STATUSES,
	TaskLedger,
	type TaskRow,
	type TaskSql,
	TaskTransitionError,
} from "../src/tasks/ledger";
import { migrateTaskSchema, TASK_SCHEMA, type TaskLandRecord } from "../src/tasks/ledger-schema";
import { REMOTE_READ_PROGRAM, REMOTE_WRITE_PROGRAM } from "../src/tasks/remote-file-io";
import { STALE_NOTICE_MS, type TaskSweepDeps, TaskSweeper } from "../src/tasks/sweeper";
import { localIso } from "../src/time";
import {
	BOT,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { killSpawned, runMain } from "./helpers/daemon-process";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";
import { makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";
import { unquoteRemote } from "./helpers/ssh-words";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("task-ledger", () => {
	const tempDir = useTempDirs();

	const base = {
		title: "로그 정리",
		risk: "L2" as const,
		originKey: "discord/ch/111111111111111111",
		threadRef: "111111111111111111:700000000000000001",
		host: null,
		repo: "/r/repo",
		acceptance: acceptanceItems(["하나", "둘"]),
	};

	function ledgerAt(now: { ms: number }): TaskLedger {
		return new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => now.ms },
		});
	}

	describe("TaskLedger", () => {
		test("AC-1/AC-2: idStart sets the day's first number; an existing larger maximum wins; none keeps -01", () => {
			const now = { ms: Date.parse("2026-10-26T01:00:00Z") };
			const ledger = ledgerAt(now);
			expect([101, 101].map((idStart) => ledger.register({ ...base, idStart }).taskId)).toEqual([
				"T-20261026-101",
				"T-20261026-102",
			]);
			expect(ledger.register({ ...base, idStart: 50 }).taskId).toBe("T-20261026-103");
			expect(ledger.register({ ...base, idStart: 5 }).taskId).toBe("T-20261026-104");
			now.ms = Date.parse("2026-10-26T15:00:00Z");
			expect(ledger.register(base).taskId).toBe("T-20261027-01");
			expect(ledger.register({ ...base, idStart: undefined }).taskId).toBe("T-20261027-02");
		});

		test("ids count per KST day and derive worktree, branch and agent", () => {
			const now = { ms: Date.parse("2026-10-26T01:00:00Z") };
			const ledger = ledgerAt(now);
			const first = ledger.register(base);
			const second = ledger.register({ ...base, host: "wsl" });
			expect([first.taskId, second.taskId]).toEqual(["T-20261026-01", "T-20261026-02"]);
			expect(first).toMatchObject({
				status: "working",
				worktree: "/r/repo-t-20261026-01",
				branch: "task/T-20261026-01",
				agent: "t-20261026-01",
				host: null,
			});
			expect(second.host).toBe("wsl");
			now.ms = Date.parse("2026-10-26T15:00:00Z"); // 00:00 KST of the next day
			expect(ledger.register(base).taskId).toBe("T-20261027-01");
			expect(ledger.getByAgent("t-20261026-02", "wsl")?.taskId).toBe("T-20261026-02");
			expect(ledger.getByAgent("t-20261026-02", null)).toBeUndefined();
			expect(ledger.isTaskRoot("111111111111111111:700000000000000001")).toBe(true);
			expect(ledger.isTaskRoot("111111111111111111:700000000000000009")).toBe(false);
		});

		test("bot paths can never reach done or cancelled; a human close can, from any open state, once", () => {
			const ledger = ledgerAt({ ms: 1_000 });
			const row = ledger.register(base);
			for (const target of ["done", "cancelled"] as const) {
				expect(() => ledger.transition(row.taskId, target, "bot")).toThrow(TaskTransitionError);
			}
			expect(ledger.transition(row.taskId, "review", "bot").status).toBe("review");
			expect(() => ledger.transition(row.taskId, "blocked", "bot")).toThrow(TaskTransitionError);
			expect(ledger.transition(row.taskId, "working", "bot").status).toBe("working");
			expect(ledger.transition(row.taskId, "blocked", "bot").status).toBe("blocked");
			expect(() => ledger.transition(row.taskId, "review", "bot")).toThrow(TaskTransitionError);
			expect(() => ledger.transition(row.taskId, "review", "human")).toThrow(TaskTransitionError);

			const closed = ledger.transition(row.taskId, "done", "human");
			expect(closed).toMatchObject({ status: "done", closedAt: 1_000 });
			expect(() => ledger.transition(row.taskId, "working", "bot")).toThrow(TaskTransitionError);
			expect(() => ledger.transition(row.taskId, "cancelled", "human")).toThrow(TaskTransitionError);
			expect(ledger.listActive()).toEqual([]);
		});

		test("recordNotice is true once per key; discard only drops a working row", () => {
			const ledger = ledgerAt({ ms: 5 });
			const row = ledger.register(base);
			expect(ledger.recordNotice(row.taskId, "reached:a")).toBe(true);
			expect(ledger.recordNotice(row.taskId, "reached:a")).toBe(false);
			expect(ledger.recordNotice(row.taskId, "reached:b")).toBe(true);
			expect(ledger.require(row.taskId).notices).toEqual({ "reached:a": 5, "reached:b": 5 });
			ledger.setProgressAt(row.taskId, 77);
			ledger.markReminded(row.taskId, 88);
			expect(ledger.require(row.taskId)).toMatchObject({ progressAt: 77, remindedAt: 88 });
			const other = ledger.register(base);
			ledger.transition(other.taskId, "review", "bot");
			ledger.discard(other.taskId);
			expect(ledger.get(other.taskId)).toBeDefined();
			ledger.discard(row.taskId);
			expect(ledger.get(row.taskId)).toBeUndefined();
		});

		test("recordNotice prunes timestamped notice families: newest 10 per family, dedup keys stay (r38 F5)", () => {
			const t0 = Date.parse("2026-10-26T01:00:00Z");
			const now = { ms: t0 };
			const ledger = ledgerAt(now);
			const row = ledger.register(base);
			for (let i = 0; i < 12; i++) {
				now.ms = t0 + i * 60_000;
				expect(ledger.recordNotice(row.taskId, `resume:${now.ms}`)).toBe(true);
			}
			const notices = ledger.require(row.taskId).notices;
			const resumes = Object.keys(notices).filter((key) => key.startsWith("resume:"));
			expect(resumes).toHaveLength(10);
			expect(resumes).toContain(`resume:${t0 + 11 * 60_000}`);
			expect(resumes).not.toContain(`resume:${t0}`);
			expect(ledger.recordNotice(row.taskId, "land:blocked:abc:0123456789ab")).toBe(true);
			expect(ledger.require(row.taskId).notices["land:blocked:abc:0123456789ab"]).toBe(t0 + 11 * 60_000);
		});

		test("recordNotice drops timestamped keys older than 90 days even under the cap (r38 F5; state marks exempt r49 F2)", () => {
			const t0 = Date.parse("2026-10-26T01:00:00Z");
			const now = { ms: t0 };
			const ledger = ledgerAt(now);
			const row = ledger.register(base);
			expect(ledger.recordNotice(row.taskId, `blockretry:${now.ms}`)).toBe(true);
			expect(ledger.recordNotice(row.taskId, `resume:${now.ms}`)).toBe(true);
			now.ms = t0 + 100 * 24 * 60 * 60 * 1000;
			expect(ledger.recordNotice(row.taskId, `blockretry:${now.ms}`)).toBe(true);
			expect(ledger.recordNotice(row.taskId, `resume:${now.ms}`)).toBe(true);
			// The event mark aged out; the state mark (nudgeBase/isPaused read its latest) did not.
			expect(Object.keys(ledger.require(row.taskId).notices).sort()).toEqual(
				[`blockretry:${now.ms}`, `resume:${t0}`, `resume:${now.ms}`].sort(),
			);
		});

		test("pause marks are pruned like other timestamped families; the latest pause still reads (r38 F5)", () => {
			const now = { ms: Date.parse("2026-10-26T01:00:00Z") };
			const ledger = ledgerAt(now);
			const row = ledger.register(base);
			for (let i = 0; i < 12; i++) {
				now.ms += 60_000;
				ledger.pauseTask(row.taskId);
				now.ms += 60_000;
				ledger.unpauseTask(row.taskId);
			}
			const notices = ledger.require(row.taskId).notices;
			expect(Object.keys(notices).filter((key) => key.startsWith("pause:"))).toHaveLength(10);
			expect(Object.keys(notices).filter((key) => key.startsWith("unpause:"))).toHaveLength(10);
			expect(ledger.isPaused(ledger.require(row.taskId))).toBe(false);
		});

		test("history: registration line, one line per real move, none for no-ops or refused moves", () => {
			const now = { ms: 10 };
			const ledger = ledgerAt(now);
			const row = ledger.register(base);
			const lines = () => ledger.history(row.taskId).map((h) => [h.fromStatus, h.toStatus, h.actor, h.reason, h.at]);
			expect(lines()).toEqual([[null, "working", "bot", "registered", 10]]);
			now.ms = 20;
			ledger.transition(row.taskId, "working", "bot"); // same state: no-op
			expect(() => ledger.transition(row.taskId, "done", "bot")).toThrow(TaskTransitionError);
			ledger.transition(row.taskId, "review", "bot", "outcome reached AC 2/2");
			now.ms = 30;
			ledger.transition(row.taskId, "done", "human", "close --as done");
			expect(() => ledger.transition(row.taskId, "working", "bot")).toThrow(TaskTransitionError); // closed
			expect(lines()).toEqual([
				[null, "working", "bot", "registered", 10],
				["working", "review", "bot", "outcome reached AC 2/2", 20],
				["review", "done", "human", "close --as done", 30],
			]);
			const ids = ledger.history(row.taskId).map((h) => h.transitionId);
			expect(ids).toEqual([...ids].sort((a, b) => a - b));
			expect(ledger.history("T-19990101-01")).toEqual([]);
		});

		test("a failed history insert rolls the status change back", () => {
			const db = new Database(":memory:", { strict: true });
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => 1 } });
			const row = ledger.register(base);
			db.run(
				"CREATE TRIGGER fail_history BEFORE INSERT ON task_transitions BEGIN SELECT RAISE(ABORT, 'injected'); END",
			);
			expect(() => ledger.transition(row.taskId, "review", "bot")).toThrow("injected");
			expect(ledger.require(row.taskId).status).toBe("working");
			expect(ledger.history(row.taskId)).toHaveLength(1);
		});

		test("discard drops the history lines too, with foreign keys on", () => {
			const db = new Database(":memory:", { strict: true });
			db.run("PRAGMA foreign_keys = ON");
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => 1 } });
			const row = ledger.register(base);
			ledger.discard(row.taskId);
			expect(ledger.get(row.taskId)).toBeUndefined();
			expect(db.query("SELECT COUNT(*) AS n FROM task_transitions").get()).toEqual({ n: 0 });
		});

		test("tier_confidence round-trips and unreadable stored values read null", () => {
			const ledger = ledgerAt({ ms: Date.parse("2026-11-19T00:00:00Z") });
			const worker = { tier: "middle" as const, tierReason: "r", model: null };
			const withConf = ledger.register({ ...base, worker: { ...worker, tierConfidence: 0.88 } });
			expect(withConf.tierConfidence).toBe(0.88);
			expect(ledger.register({ ...base, worker }).tierConfidence).toBeNull();
			expect(ledger.register(base).tierConfidence).toBeNull();
		});

		test("migration adds the tier_confidence column to a database without it, leaving task rows alone", () => {
			const db = new Database(":memory:", { strict: true });
			db.run(TASK_SCHEMA);
			db.run("ALTER TABLE tasks DROP COLUMN tier_confidence");
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at) VALUES ('T-20261001-01', 't', 'L2', 'o', '111111111111111111:700000000000000001', NULL, '/r', '/r-t', 'b', 'a', 'review', '[]', 5, 6)`,
			);
			const columns = () => (db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name);
			expect(columns()).not.toContain("tier_confidence");
			const before = db.query("SELECT * FROM tasks").all();
			migrateTaskSchema(db);
			expect(columns()).toContain("tier_confidence");
			expect(db.query("SELECT * FROM tasks").all()).toEqual(
				before.map((row) => ({ ...(row as object), tier_confidence: null, docs_dir: "/r-t/docs/tasks/T-20261001-01" })),
			);
		});

		test("docs_dir: migration fills old rows with <worktree>/docs/tasks/<id>, leaves base_sha NULL, and is idempotent", () => {
			const db = new Database(":memory:", { strict: true });
			db.run(TASK_SCHEMA);
			db.run("ALTER TABLE tasks DROP COLUMN base_sha");
			db.run("ALTER TABLE tasks DROP COLUMN docs_dir");
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at) VALUES ('T-20261001-01', 't', 'L2', 'o', '111111111111111111:700000000000000001', NULL, '/r', '/r-t', 'b', 'a', 'review', '[]', 5, 6)`,
			);
			migrateTaskSchema(db);
			const once = db.query("SELECT base_sha, docs_dir FROM tasks").all();
			expect(once).toEqual([{ base_sha: null, docs_dir: "/r-t/docs/tasks/T-20261001-01" }]);
			migrateTaskSchema(db);
			expect(db.query("SELECT base_sha, docs_dir FROM tasks").all()).toEqual(once);
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => 7 } });
			const row = ledger.require("T-20261001-01");
			expect([row.baseSha, row.docsDir]).toEqual([null, "/r-t/docs/tasks/T-20261001-01"]);
		});

		test("docs_dir: register puts the documents under recordsRoot when given, else the worktree; setBaseSha stores the base", () => {
			const db = new Database(":memory:", { strict: true });
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => Date.UTC(2026, 10, 24) } });
			const base = {
				title: "t",
				risk: "L2" as const,
				originKey: "o",
				threadRef: "111111111111111111:700000000000000001",
				host: null,
				repo: "/r",
				acceptance: [],
			};
			const plain = ledger.register(base);
			expect(plain.docsDir).toBe(`${plain.worktree}/docs/tasks/${plain.taskId}`);
			expect(plain.baseSha).toBeNull();
			const recorded = ledger.register({ ...base, recordsRoot: "/records" });
			expect(recorded.docsDir).toBe(`/records/docs/tasks/${recorded.taskId}`);
			ledger.setBaseSha(recorded.taskId, "a".repeat(40));
			expect(ledger.require(recorded.taskId).baseSha).toBe("a".repeat(40));
		});

		test("AC-1: migration adds check_json to a database without it; existing rows read checks: null", () => {
			const db = new Database(":memory:", { strict: true });
			db.run(TASK_SCHEMA);
			db.run("ALTER TABLE tasks DROP COLUMN check_json");
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at) VALUES ('T-20261001-01', 't', 'L2', 'o', '111111111111111111:700000000000000001', NULL, '/r', '/r-t', 'b', 'a', 'review', '[]', 5, 6)`,
			);
			const columns = () => (db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name);
			expect(columns()).not.toContain("check_json");
			migrateTaskSchema(db);
			expect(columns()).toContain("check_json");
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => 7 } });
			expect(ledger.require("T-20261001-01").checks).toBeNull();
		});

		test("check_json round-trips; AC-3/AC-8: any malformed part reads as no results", () => {
			const db = new Database(":memory:", { strict: true });
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => 7 } });
			const { taskId } = ledger.register(base);
			const good = { head: "a".repeat(40), results: [{ signal: "s", ok: false, detail: "exit 1" }] };
			ledger.recordChecks(taskId, good);
			expect(ledger.require(taskId).checks).toEqual(good);

			const read = (raw: string) => {
				db.query("UPDATE tasks SET check_json = ? WHERE task_id = ?").run(raw, taskId);
				return ledger.require(taskId).checks;
			};
			const item = { signal: "s", ok: true, detail: "d" };
			expect(read(JSON.stringify({ results: [item] }))).toBeNull();
			expect(read(JSON.stringify({ head: "", results: [item] }))).toBeNull();
			expect(read(JSON.stringify({ head: "h", results: [{ ...item, ok: "yes" }] }))).toBeNull();
			expect(read(JSON.stringify({ head: "h", results: [{ ...item, inconclusive: true }] }))).toBeNull();
			expect(read(JSON.stringify({ head: "h", results: [item, { signal: "t", ok: true }] }))).toBeNull();
			expect(read(JSON.stringify({ head: "h", results: "x" }))).toBeNull();
			expect(read("[1]")).toBeNull();
			expect(read("{not json")).toBeNull();
			expect(read(JSON.stringify({ head: "h", results: [item] }))).toEqual({ head: "h", results: [item] });

			ledger.recordChecks(taskId, null);
			expect(ledger.require(taskId).checks).toBeNull();
		});

		test("migration adds the history table to a database that predates it, leaving task rows alone", () => {
			const db = new Database(":memory:", { strict: true });
			db.run(TASK_SCHEMA.slice(0, TASK_SCHEMA.indexOf("CREATE TABLE IF NOT EXISTS task_transitions")));
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at) VALUES ('T-20261001-01', 't', 'L2', 'o', '111111111111111111:700000000000000001', NULL, '/r', '/r-t', 'b', 'a', 'review', '[]', 5, 6)`,
			);
			const before = db.query("SELECT * FROM tasks").all();
			migrateTaskSchema(db);
			expect(db.query("SELECT * FROM tasks").all()).toEqual(
				before.map((row) => ({ ...(row as object), docs_dir: "/r-t/docs/tasks/T-20261001-01" })),
			);
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => 7 } });
			expect(ledger.history("T-20261001-01")).toEqual([]);
			ledger.transition("T-20261001-01", "working", "bot", "resume dispatch");
			expect(ledger.history("T-20261001-01").map((h) => [h.fromStatus, h.toStatus])).toEqual([["review", "working"]]);
		});

		test("AC-5: core-land closes review → done only; other moves and other non-human done are refused", () => {
			const ledger = ledgerAt({ ms: Date.parse("2026-11-16T00:00:00Z") });
			const working = ledger.register(base);
			expect(() => ledger.transition(working.taskId, "done", "core-land")).toThrow(TaskTransitionError);
			expect(() => ledger.transition(working.taskId, "review", "core-land")).toThrow(TaskTransitionError);
			ledger.transition(working.taskId, "review", "bot");
			expect(() => ledger.transition(working.taskId, "cancelled", "core-land")).toThrow(TaskTransitionError);
			expect(() => ledger.transition(working.taskId, "working", "core-land")).toThrow(TaskTransitionError);
			expect(() => ledger.transition(working.taskId, "done", "bot")).toThrow(TaskTransitionError);
			expect(ledger.require(working.taskId).status).toBe("review");
			const done = ledger.transition(working.taskId, "done", "core-land", "core land");
			expect(done.status).toBe("done");
			expect(done.closedAt).not.toBeNull();
			expect(ledger.history(working.taskId).at(-1)).toMatchObject({
				fromStatus: "review",
				toStatus: "done",
				actor: "core-land",
			});
			expect(() => ledger.transition(working.taskId, "cancelled", "human")).toThrow(TaskTransitionError);
		});

		test("AC-5: a ledger with the old actor CHECK keeps its history rows and takes core-land after migration", () => {
			const db = new Database(":memory:", { strict: true });
			db.run("PRAGMA foreign_keys = ON");
			db.run(TASK_SCHEMA.replace("'bot','human','core-land'", "'bot','human'"));
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at) VALUES ('T-20261001-01', 't', 'L2', 'o', '111111111111111111:700000000000000001', NULL, '/r', '/r-t', 'b', 'a', 'review', '[]', 5, 6)`,
			);
			db.run(
				`INSERT INTO task_transitions (task_id, from_status, to_status, actor, reason, at) VALUES
				('T-20261001-01', NULL, 'working', 'bot', 'registered', 5), ('T-20261001-01', 'working', 'review', 'bot', 'reached', 6)`,
			);
			expect(() =>
				db.run(
					"INSERT INTO task_transitions (task_id, from_status, to_status, actor, reason, at) VALUES ('T-20261001-01', 'review', 'done', 'core-land', 'x', 7)",
				),
			).toThrow();
			const before = db.query("SELECT * FROM task_transitions ORDER BY transition_id").all();
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => 8 } });
			expect(db.query("SELECT * FROM task_transitions ORDER BY transition_id").all()).toEqual(before);
			ledger.transition("T-20261001-01", "done", "core-land", "core land");
			expect(ledger.history("T-20261001-01").map((h) => [h.transitionId, h.toStatus, h.actor])).toEqual([
				[1, "working", "bot"],
				[2, "review", "bot"],
				[3, "done", "core-land"],
			]);
			// Idempotent: the migrated table is left as it is.
			migrateTaskSchema(db);
			expect(ledger.history("T-20261001-01")).toHaveLength(3);
			expect(db.query("SELECT name FROM sqlite_master WHERE name = 'task_transitions_task'").get()).toEqual({
				name: "task_transitions_task",
			});
		});

		test("r27 F2: a pre-core-land ledger with an orphan transition row still migrates with foreign keys on", () => {
			const db = new Database(":memory:", { strict: true });
			db.run("PRAGMA foreign_keys = ON");
			db.run(TASK_SCHEMA.replace("'bot','human','core-land'", "'bot','human'"));
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at) VALUES ('T-20261001-01', 't', 'L2', 'o', '111111111111111111:700000000000000001', NULL, '/r', '/r-t', 'b', 'a', 'review', '[]', 5, 6)`,
			);
			db.run(
				`INSERT INTO task_transitions (task_id, from_status, to_status, actor, reason, at) VALUES
				('T-20261001-01', NULL, 'working', 'bot', 'registered', 5),
				('T-20261001-01', 'working', 'review', 'bot', 'reached', 6)`,
			);
			// An orphan row: the task is gone (manual SQL repair, a pre-FK backup) while its history line survives.
			db.run("PRAGMA foreign_keys = OFF");
			db.run("DELETE FROM tasks WHERE task_id = 'T-20261001-01'");
			db.run("PRAGMA foreign_keys = ON");
			// The rebuild runs under FK enforcement (Store sets it before migrate): without the fix this throws
			// `FOREIGN KEY constraint failed` and the daemon cannot start.
			expect(() => migrateTaskSchema(db)).not.toThrow();
			expect(db.query("SELECT COUNT(*) AS n FROM task_transitions").get()).toEqual({ n: 2 });
			expect(
				db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_transitions'").get() as {
					sql: string;
				},
			).toMatchObject({ sql: expect.stringContaining("'core-land'") });
		});

		test("worker tier: register keeps model, tier and reason; a row without one reads three nulls", () => {
			const ledger = ledgerAt({ ms: Date.parse("2026-11-15T00:00:00Z") });
			const tiered = ledger.register({
				...base,
				worker: { tier: "middle", tierReason: "일반 구현", model: "anthropic/claude-sonnet-5-5" },
			});
			expect(ledger.require(tiered.taskId)).toMatchObject({
				workerModel: "anthropic/claude-sonnet-5-5",
				tier: "middle",
				tierReason: "일반 구현",
			});
			const plain = ledger.register(base);
			expect(ledger.require(plain.taskId)).toMatchObject({ workerModel: null, tier: null, tierReason: null });
		});

		test("migration adds the worker tier columns to a tasks table that predates them; old rows read null", () => {
			const db = new Database(":memory:", { strict: true });
			db.run(PRE_TIER_TASKS);
			db.run(OLD_ROW);
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => 7 } });
			const columns = (db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name);
			expect(columns).toEqual(expect.arrayContaining(["worker_model", "tier", "tier_reason"]));
			expect(ledger.require("T-20261001-01")).toMatchObject({ workerModel: null, tier: null, tierReason: null });
			// Idempotent: a second migration over the migrated table adds nothing.
			migrateTaskSchema(db);
			expect((db.query("PRAGMA table_info(tasks)").all() as unknown[]).length).toBe(columns.length);
		});

		describe("land_json (the task's own PR landing)", () => {
			const record: TaskLandRecord = {
				mode: "pr",
				state: "held",
				requestedBy: "owner",
				sha: "a".repeat(40),
				baseBranch: "main",
				reason: "CI가 1시간 안에 초록이 되지 않았습니다.",
				prLand: { branch: "task/T-20261001-01", number: 7, url: "https://x/pull/7", step: "pr-created", pushedAt: 5 },
			};
			let dir: string;
			beforeEach(() => {
				dir = tempDir("jabbu-task-land-");
			});
			test("a database without land_json gains the column, a second open is a no-op, old rows read land null", () => {
				const path = join(dir, "old.db");
				const old = new Database(path, { create: true, strict: true });
				old.run(TASK_SCHEMA);
				old.run("ALTER TABLE tasks DROP COLUMN land_json");
				old.run(
					`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
					acceptance_json, created_at, updated_at) VALUES ('T-20261001-01', 't', 'L2', 'o', '1:2', NULL, '/r', '/r-t', 'b', 'a', 'review', '[]', 5, 6)`,
				);
				old.close();
				const columnsOf = (ledgerPath: string): string[] => {
					const db = new Database(ledgerPath, { readonly: true });
					const names = (db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name);
					db.close();
					return names;
				};
				expect(columnsOf(path)).not.toContain("land_json");
				openTaskLedger(path, "Asia/Seoul").close();
				expect(columnsOf(path)).toContain("land_json");
				const again = openTaskLedger(path, "Asia/Seoul");
				expect(again.require("T-20261001-01").land).toBeNull();
				again.close();
			});

			test("setLand survives a close and reopen as deep-equal, setLand(null) clears it, a damaged value reads null", () => {
				const path = join(dir, "ledger.db");
				const first = openTaskLedger(path, "Asia/Seoul");
				const { taskId } = first.register(base);
				expect(first.require(taskId).land).toBeNull();
				first.setLand(taskId, record);
				first.close();
				const second = openTaskLedger(path, "Asia/Seoul");
				expect(second.require(taskId).land).toEqual(record);
				second.setLand(taskId, null);
				expect(second.require(taskId).land).toBeNull();
				second.close();
				const raw = new Database(path, { strict: true });
				raw.run("UPDATE tasks SET land_json = '{broken'");
				raw.close();
				const third = openTaskLedger(path, "Asia/Seoul");
				expect(third.require(taskId).land).toBeNull();
				third.close();
			});

			test("the status set is unchanged", () => {
				expect([...TASK_STATUSES]).toEqual(["working", "blocked", "review", "done", "cancelled"]);
				expect(TASK_SCHEMA).toContain("CHECK (status IN ('working','blocked','review','done','cancelled'))");
			});
		});
	});

	/** The `tasks` table as it was before the worker tier columns. */
	const PRE_TIER_TASKS = `CREATE TABLE tasks (
	task_id TEXT PRIMARY KEY, title TEXT NOT NULL, risk TEXT NOT NULL, origin_key TEXT NOT NULL, thread_ref TEXT NOT NULL,
	host TEXT, repo TEXT NOT NULL, worktree TEXT NOT NULL, branch TEXT NOT NULL, agent TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('working','blocked','review','done','cancelled')),
	acceptance_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, progress_at INTEGER,
	reminded_at INTEGER, notices_json TEXT NOT NULL DEFAULT '{}', closed_at INTEGER
)`;
	const OLD_ROW = `INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
	acceptance_json, created_at, updated_at) VALUES ('T-20261001-01', 't', 'L2', 'o', '111111111111111111:700000000000000001', NULL, '/r', '/r-t', 'b', 'a', 'review', '[]', 5, 6)`;

	describe("host ops (fake runner)", () => {
		function recorder(respond: (cmd: string[]) => { code: number | null; stdout?: string; timedOut?: boolean }) {
			const commands: string[][] = [];
			const run: ProcessRunner = async (raw) => {
				// Every ssh word is single-quoted for the remote shell; the commands are kept as that shell reads them.
				const cmd = raw.map(unquoteRemote);
				commands.push(cmd);
				const result = respond(cmd);
				return { code: result.code, stdout: result.stdout ?? "", timedOut: result.timedOut ?? false };
			};
			return { commands, run };
		}
		const BASE = "b".repeat(40);
		const commitInput = { worktree: "/r/wt", branch: "task/T-20261026-01", baseSha: BASE, hash: "abc1234" };

		test("remote: the commit check runs each git step over ssh; an unreachable host or failing git throws", async () => {
			const FULL = `abc1234${"0".repeat(33)}`;
			const answers = (over: Record<string, { code: number | null; stdout?: string; timedOut?: boolean }> = {}) =>
				recorder((cmd) => {
					const step = cmd[10] ?? "";
					const stdout: Record<string, string> = { "rev-parse": `${FULL}\n` };
					const fallback = stdout[step];
					return over[step] ?? { code: 0, stdout: fallback };
				});
			const { commands, run } = answers();
			expect(await createTaskHostOps({ sshTarget: "wsl", run }).commitOnTaskBranch(commitInput)).toBe("ok");
			const ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "wsl", "git", "-C", "/r/wt"];
			expect(commands).toEqual([
				[...ssh, "cat-file", "-e", "abc1234^{commit}", "2>&1"],
				[...ssh, "rev-parse", "abc1234^{commit}", "2>&1"],
				[...ssh, "merge-base", "--is-ancestor", BASE, FULL, "2>&1"],
				[...ssh, "merge-base", "--is-ancestor", FULL, "task/T-20261026-01", "2>&1"],
			]);

			const check = (over: Parameters<typeof answers>[0]) =>
				createTaskHostOps({ sshTarget: "wsl", run: answers(over).run }).commitOnTaskBranch(commitInput);
			for (const step of ["cat-file", "rev-parse", "merge-base"]) {
				await expect(check({ [step]: { code: 255, stdout: "ssh: no route" } })).rejects.toThrow("host unreachable");
				await expect(check({ [step]: { code: null, timedOut: true } })).rejects.toThrow("host unreachable");
			}
			await expect(check({ "merge-base": { code: 128, stdout: "fatal: bad object" } })).rejects.toThrow(
				"git merge-base failed",
			);
			await expect(check({ "rev-parse": { code: 128, stdout: "fatal: bad revision" } })).rejects.toThrow(
				"git rev-parse failed",
			);
			expect(await check({ "cat-file": { code: 1 } })).toBe("missing");
			expect(await check({ "merge-base": { code: 1 } })).toBe("not_on_branch");
			expect(await check({ "rev-parse": { code: 0, stdout: `${BASE}\n` } })).toBe("not_on_branch");
		});

		test("remote: an ssh that cannot connect reports ssh's own stderr as the unreachable reason", async () => {
			const stderr = "ssh: connect to host x port 22: Connection refused";
			const run: ProcessRunner = async () => ({ code: 255, stdout: "", stderr: `${stderr}\n`, timedOut: false });
			const ops = createTaskHostOps({ sshTarget: "x", run });
			expect(await ops.pathExists("/r/wt")).toEqual({ ok: false, error: `host unreachable: ${stderr}` });
			expect(await ops.readFile("/r/wt/spec.md")).toEqual({ ok: false, error: `host unreachable: ${stderr}` });
		});

		test("remote: ssh command lines for worktree add, existence, write and read", async () => {
			const { commands, run } = recorder((cmd) => ({
				code: 0,
				stdout: cmd.includes("rev-parse") ? `${BASE}\n` : "ok",
			}));
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			await ops.createWorktree({ repo: "/r/repo", worktree: "/r/repo-t-20261026-01", branch: "task/T-20261026-01" });
			await ops.pathExists("/r/repo-t-20261026-01");
			await ops.writeFile("/r/repo-t-20261026-01/docs/tasks/T/spec.md", "안녕");
			await ops.readFile("/r/x/spec.md");
			await ops.removeWorktree({ repo: "/r/repo", worktree: "/r/wt", branch: "task/T-20261026-01" });
			const ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "wsl"];
			expect(commands[0]?.slice(7)).toEqual([
				"git",
				"-C",
				"/r/repo",
				"rev-parse",
				"--verify",
				"--quiet",
				"HEAD^{commit}",
				"2>&1",
			]);
			expect(commands[1]).toEqual([
				...ssh,
				"git",
				"-C",
				"/r/repo",
				"worktree",
				"add",
				"--no-track",
				"-b",
				"task/T-20261026-01",
				"/r/repo-t-20261026-01",
				BASE,
				"2>&1",
			]);
			expect(commands[2]).toEqual([...ssh, "test", "-e", "/r/repo-t-20261026-01"]);
			expect(commands[3]).toEqual([
				...ssh,
				"python3",
				"-c",
				REMOTE_WRITE_PROGRAM,
				"/r/repo-t-20261026-01/docs/tasks/T/spec.md",
				Buffer.from("안녕").toString("base64"),
			]);
			expect(commands[4]).toEqual([...ssh, "python3", "-c", REMOTE_READ_PROGRAM, "/r/x/spec.md"]);
			expect(commands[5]?.slice(7)).toEqual(["chmod", "-R", "u+w", "--", "/r/wt", "2>&1"]);
			expect(commands[6]?.slice(7, 12)).toEqual(["git", "-C", "/r/repo", "worktree", "remove"]);
			expect(commands[7]?.slice(7)).toEqual(["git", "-C", "/r/repo", "branch", "-D", "task/T-20261026-01", "2>&1"]);
		});

		test("remote: the docs commit message reaches the remote shell as one word", async () => {
			const { commands, run } = recorder((cmd) => ({
				code: 0,
				stdout: cmd.includes("rev-parse") ? "abc1234def\n" : "",
			}));
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.commitDocs({ worktree: "/r/wt", taskId: "T-20261026-01" })).toEqual({
				ok: true,
				value: "abc1234def",
			});
			expect(commands.map((cmd) => cmd.slice(7))).toEqual([
				["git", "-C", "/r/wt", "add", "--", "docs/tasks/T-20261026-01", "2>&1"],
				[
					"git",
					"-C",
					"/r/wt",
					"commit",
					"-q",
					"-m",
					"docs(task): T-20261026-01 4문서",
					"--",
					"docs/tasks/T-20261026-01",
					"2>&1",
				],
				["git", "-C", "/r/wt", "rev-parse", "HEAD", "2>&1"],
			]);
			const refused = createTaskHostOps({
				sshTarget: "wsl",
				run: recorder(() => ({ code: 1, stdout: "nothing to commit" })).run,
			});
			expect(await refused.commitDocs({ worktree: "/r/wt", taskId: "T-20261026-01" })).toEqual({
				ok: false,
				error: "git add failed: nothing to commit",
			});
		});

		test("remote: unreachable hosts are failures, not 'missing' or 'no such commit'", async () => {
			const down = createTaskHostOps({
				sshTarget: "wsl",
				run: recorder(() => ({ code: 255, stdout: "ssh: no route" })).run,
			});
			expect((await down.readFile("/r/a")).ok).toBe(false);
			expect((await down.pathExists("/r/a")).ok).toBe(false);
			await expect(down.commitOnTaskBranch(commitInput)).rejects.toThrow("unreachable");
			const timedOut = createTaskHostOps({
				sshTarget: "wsl",
				run: recorder(() => ({ code: null, timedOut: true })).run,
			});
			expect((await timedOut.readFile("/r/a")).ok).toBe(false);
			// The python read answers MISSING for a gone file, so the read is missing (not unreadable).
			const missing = createTaskHostOps({
				sshTarget: "wsl",
				run: recorder((cmd) => (cmd.includes("python3") ? { code: 0, stdout: "MISSING\n" } : { code: 1 })).run,
			});
			expect(await missing.readFile("/r/a")).toEqual({ ok: true, value: undefined });
			expect(await missing.commitOnTaskBranch(commitInput)).toBe("missing");
		});

		test("paths and branches that are not shell-inert are refused before any command runs", async () => {
			const { commands, run } = recorder(() => ({ code: 0 }));
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			await expect(ops.readFile("/r/a; rm -rf /")).rejects.toThrow("unsafe path");
			await expect(ops.createWorktree({ repo: "/r", worktree: "/r-w", branch: "x;y" })).rejects.toThrow(
				"unsafe branch",
			);
			expect(await ops.commitOnTaskBranch({ ...commitInput, hash: "HEAD; id" })).toBe("missing");
			await expect(ops.commitOnTaskBranch({ ...commitInput, branch: "main; id" })).rejects.toThrow("unsafe branch");
			await expect(ops.commitOnTaskBranch({ ...commitInput, baseSha: "HEAD; id" })).rejects.toThrow("unsafe base sha");
			await expect(
				ops.branchDiff({ worktree: "/r/wt", branch: "task/T-20261026-01", baseSha: "main..x" }),
			).rejects.toThrow("unsafe base sha");
			expect(commands).toEqual([]);
		});

		describe("local, real temp git repo", () => {
			let dir: string;
			beforeEach(() => {
				dir = tempDir("jabbu-task-host-");
			});
			test("worktree add, docs write/read, docs commit, rollback", async () => {
				const repo = join(dir, "repo");
				mkdirSync(repo);
				const git = (...args: string[]) => {
					const result = Bun.spawnSync(["git", "-C", repo, ...args], {
						env: {
							...process.env,
							GIT_AUTHOR_NAME: "t",
							GIT_AUTHOR_EMAIL: "t@t",
							GIT_COMMITTER_NAME: "t",
							GIT_COMMITTER_EMAIL: "t@t",
						},
					});
					if (result.exitCode !== 0) throw new Error(result.stderr.toString());
					return result.stdout.toString().trim();
				};
				git("init", "-q");
				writeFileSync(join(repo, "a.txt"), "a");
				git("add", "a.txt");
				git("commit", "-q", "-m", "init");
				const head = git("rev-parse", "HEAD");
				const ops = createTaskHostOps({});
				const worktree = `${repo}-t-20261026-01`;
				const input = { repo, worktree, branch: "task/T-20261026-01" };
				expect(await ops.pathExists(worktree)).toEqual({ ok: true, value: false });
				expect(await ops.createWorktree(input)).toEqual({ ok: true, value: null });
				expect(await ops.pathExists(worktree)).toEqual({ ok: true, value: true });
				const again = await ops.createWorktree(input);
				expect(again.ok).toBe(false);

				const spec = join(worktree, "docs/tasks/T-20261026-01/spec.md");
				expect(await ops.writeFile(spec, "x")).toEqual({ ok: true, value: null });
				expect((await ops.writeFile(spec, "y")).ok).toBe(false);
				expect(await ops.readFile(spec)).toEqual({ ok: true, value: "x" });
				expect(await ops.readFile(join(worktree, "nope.md"))).toEqual({ ok: true, value: undefined });

				// The docs become the task branch's first commit; ops strips GIT_* env, so identity comes from repo config.
				git("config", "user.name", "t");
				git("config", "user.email", "t@t");
				const committed = await ops.commitDocs({ worktree, taskId: "T-20261026-01" });
				expect(committed.ok).toBe(true);
				const wt = (...args: string[]) =>
					Bun.spawnSync(["git", "-C", worktree, ...args])
						.stdout.toString()
						.trim();
				expect(committed.ok && committed.value).toBe(wt("rev-parse", "HEAD"));
				expect(wt("log", "-1", "--format=%s")).toBe("docs(task): T-20261026-01 4문서");
				expect(wt("rev-list", "--count", "task/T-20261026-01", `^${head}`)).toBe("1");
				expect(wt("status", "--porcelain")).toBe("");
				await expect(ops.commitDocs({ worktree, taskId: "T-1; id" })).rejects.toThrow("unsafe task id");

				await ops.removeWorktree(input);
				expect(await ops.pathExists(worktree)).toEqual({ ok: true, value: false });
				expect(git("branch", "--list", "task/T-20261026-01")).toBe("");
			});

			test("commit evidence counts only commits on the task branch after its base sha (the docs commit is one of them)", async () => {
				const repo = join(dir, "repo");
				mkdirSync(repo);
				const at =
					(cwd: string) =>
					(...args: string[]): string => {
						const result = Bun.spawnSync(["git", "-C", cwd, ...args]);
						if (result.exitCode !== 0) throw new Error(result.stderr.toString());
						return result.stdout.toString().trim();
					};
				const git = at(repo);
				git("init", "-q", "-b", "main");
				git("config", "user.name", "t");
				git("config", "user.email", "t@t");
				writeFileSync(join(repo, "a.txt"), "a");
				git("add", "a.txt");
				git("commit", "-q", "-m", "init");
				const onMain = git("rev-parse", "HEAD");
				const ops = createTaskHostOps({});
				const taskId = "T-20261026-01";
				const branch = `task/${taskId}`;
				const worktree = `${repo}-t-20261026-01`;
				expect(await ops.createWorktree({ repo, worktree, branch })).toEqual({ ok: true, value: null });
				expect(await ops.writeFile(join(worktree, `docs/tasks/${taskId}/spec.md`), "x")).toEqual({
					ok: true,
					value: null,
				});
				const docs = await ops.commitDocs({ worktree, taskId });
				const docsHash = docs.ok ? docs.value : "";
				const wt = at(worktree);
				writeFileSync(join(worktree, "b.txt"), "b");
				wt("add", "b.txt");
				wt("commit", "-q", "-m", "feat");
				const onTask = wt("rev-parse", "HEAD");
				git("checkout", "-q", "-b", "other", "main");
				writeFileSync(join(repo, "c.txt"), "c");
				git("add", "c.txt");
				git("commit", "-q", "-m", "elsewhere");
				const onOther = git("rev-parse", "HEAD");
				git("branch", "task/T-20261026-02", "main");

				const check = (hash: string, id = taskId) =>
					ops.commitOnTaskBranch({ worktree, branch: `task/${id}`, baseSha: onMain, hash });
				expect(await check(onTask)).toBe("ok");
				expect(await check(onTask.slice(0, 10))).toBe("ok");
				expect(await check(onMain)).toBe("not_on_branch");
				expect(await check(docsHash)).toBe("ok");
				expect(await check(onOther)).toBe("not_on_branch");
				expect(await check("deadbeefdeadbeef")).toBe("missing");
				expect(await check("HEAD; id")).toBe("missing");
				expect(await check(onTask, "T-20261026-02")).toBe("not_on_branch");
				const diff = await ops.branchDiff({ worktree, branch, baseSha: onMain });
				expect(diff.ok && diff.value).toContain("+++ b/b.txt");
			});
		});
	});

	describe("evaluateTask", () => {
		test("reads the three docs through the host; an unreadable host is a failed evaluation", async () => {
			const row = new TaskLedger(new Database(":memory:", { strict: true }), {
				timezone: "Asia/Seoul",
				clock: { now: () => 1 },
			}).register(base);
			const dir = docsDirOf(row);
			const meta = {
				taskId: row.taskId,
				hostLabel: "local",
				repo: row.repo,
				worktree: row.worktree,
				branch: row.branch,
				agent: row.agent,
				threadLink: "x",
				registeredAt: 1,
				timezone: "Asia/Seoul",
			};
			const files: Record<string, string> = {
				[`${dir}/spec.md`]: renderSpec(
					meta,
					{ title: "t", risk: "L2", goal: "g", scope: [], exclusions: [], acceptance: [], repo: row.repo },
					row.acceptance,
				),
				[`${dir}/PROGRESS.md`]: renderProgress(row.taskId, 1, "Asia/Seoul"),
				[`${dir}/outcome.md`]: renderOutcome(row.taskId),
			};
			const ops = createTaskHostOps({
				sshTarget: "h",
				run: async (cmd) => {
					if (!cmd.includes("python3")) return { code: 0, stdout: "", timedOut: false };
					const text = files[unquoteRemote(cmd.at(-1) ?? "")];
					return text === undefined
						? { code: 0, stdout: "MISSING\n", timedOut: false }
						: { code: 0, stdout: `OK ${Buffer.from(text, "utf8").toString("base64")}\n`, timedOut: false };
				},
			});
			const result = await evaluateTask(row, ops);
			expect(result.ok && result.judgement).toMatchObject({ reached: false, acChecked: 0, acTotal: 2, stepsTotal: 1 });
			const down = createTaskHostOps({
				sshTarget: "h",
				run: async () => ({ code: 255, stdout: "no route", timedOut: false }),
			});
			expect(await evaluateTask(row, down)).toMatchObject({ ok: false });
		});
	});

	describe("jabbu-pocket tasks (CLI)", () => {
		let home: TestHome;
		beforeEach(() => {
			home = makeHome("jabbu-tasks-cli-");
		});
		afterEach(() => {
			killSpawned();
			home.remove();
		});

		test("list / show / close round trip; close is the only way to done", async () => {
			const ledger = openTaskLedger(join(home.dir, "jabbu.db"), "Asia/Seoul");
			const row = ledger.register({ ...base, repo: join(home.dir, "repo") });
			ledger.close();

			const list = await runMain(home.dir, ["tasks", "list", "--json"]);
			expect(list.code).toBe(0);
			expect((JSON.parse(list.stdout) as { tasks: Array<{ taskId: string }> }).tasks.map((t) => t.taskId)).toEqual([
				row.taskId,
			]);
			expect((await runMain(home.dir, ["tasks", "list"])).stdout).toContain(`${row.taskId}  working`);

			// Local worktree docs do not exist: show reports a judgement with problems, never "reached".
			const show = await runMain(home.dir, ["tasks", "show", row.taskId]);
			expect(show.code).toBe(0);
			const shown = JSON.parse(show.stdout) as {
				judgement: { reached: boolean; problems: string[] };
				summary: string;
				history: Array<{ fromStatus: string | null; toStatus: string; actor: string; reason: string | null }>;
			};
			expect(shown.judgement.reached).toBe(false);
			expect(shown.summary).toContain("AC 0/2");
			expect(shown.history).toMatchObject([
				{ fromStatus: null, toStatus: "working", actor: "bot", reason: "registered" },
			]);

			expect((await runMain(home.dir, ["tasks", "close", row.taskId])).code).toBe(2);
			expect((await runMain(home.dir, ["tasks", "close", "T-19990101-01", "--as", "done"])).code).toBe(1);
			const closed = await runMain(home.dir, ["tasks", "close", row.taskId, "--as", "cancelled"]);
			expect(closed.code).toBe(0);
			expect(JSON.parse(closed.stdout)).toMatchObject({ closed: row.taskId, status: "cancelled" });
			expect(closed.stderr).toContain("daemon not reachable");
			const again = await runMain(home.dir, ["tasks", "close", row.taskId, "--as", "done"]);
			expect(again.code).toBe(1);
			expect(again.stderr).toContain("이미 cancelled");
			const history = JSON.parse((await runMain(home.dir, ["tasks", "show", row.taskId])).stdout).history as Array<{
				transitionId: number;
				fromStatus: string | null;
				toStatus: string;
				actor: string;
				reason: string | null;
			}>;
			expect(history.map((h) => [h.fromStatus, h.toStatus, h.actor, h.reason])).toEqual([
				[null, "working", "bot", "registered"],
				["working", "cancelled", "human", "close --as cancelled"],
			]);
			expect(history[0]?.transitionId).toBeLessThan(history[1]?.transitionId ?? 0);
		}, 30_000); // a dozen CLI child processes: slow on a 2-core machine

		test("AC-11: read-only tasks list over a pre-tier ledger succeeds and shows the three tier values as null", async () => {
			const db = new Database(join(home.dir, "jabbu.db"), { create: true, strict: true });
			db.run(PRE_TIER_TASKS);
			db.run(OLD_ROW);
			db.close();
			const list = await runMain(home.dir, ["tasks", "list", "--json"]);
			expect(list.code).toBe(0);
			expect((JSON.parse(list.stdout) as { tasks: unknown[] }).tasks).toEqual([
				expect.objectContaining({ taskId: "T-20261001-01", workerModel: null, tier: null, tierReason: null }),
			]);
			// A read never migrates: the ledger file still has the old columns only.
			const after = new Database(join(home.dir, "jabbu.db"), { readonly: true });
			const columns = (after.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name);
			after.close();
			expect(columns).not.toContain("tier");
		});
	});
});

describe("task-ledger-parse", () => {
	let db: Database;
	let ledger: TaskLedger;

	beforeEach(() => {
		db = new Database(":memory:", { strict: true });
		ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => Date.parse("2026-11-04T00:00:00Z") } });
		const insert = (id: string, acceptance: string, notices: string) =>
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at, notices_json)
			 VALUES (?, 't', 'L1', 'discord/dm/200000000000000001', ?, NULL, '/r', '/w', 'b', ?, 'working', ?, 1, 1, ?)`,
				[id, `200000000000000001:70000000000000${id.slice(-2)}00`, id.toLowerCase(), acceptance, notices],
			);
		insert("T-20261104-01", JSON.stringify([{ id: "AC-1", text: "one" }]), JSON.stringify({ remind: 5 }));
		insert("T-20261104-02", "{not json", "{}");
		insert("T-20261104-03", "[]", "{not json");
		insert("T-20261104-04", '{"id":"AC-1"}', "[1]");
	});

	afterEach(() => db.close());

	test("rows with broken acceptance_json or notices_json read as [] and {} instead of throwing", () => {
		expect(ledger.list().map((row) => [row.taskId, row.acceptance, row.notices])).toEqual([
			["T-20261104-01", [{ id: "AC-1", text: "one" }], { remind: 5 }],
			["T-20261104-02", [], {}],
			["T-20261104-03", [], {}],
			["T-20261104-04", [], {}],
		]);
		expect(ledger.listActive()).toHaveLength(4);
		expect(ledger.get("T-20261104-02")?.acceptance).toEqual([]);
		expect(ledger.getByAgent("t-20261104-03", null)?.notices).toEqual({});
	});

	test("gate_json, land_json and check_json damage is named in broken; an inconclusive check result is not damage (r21 F5)", () => {
		const insertJson = (id: string, gate: string | null, check: string | null, land: string | null) =>
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at, notices_json, gate_json, check_json, land_json)
			 VALUES (?, 't', 'L1', 'discord/dm/200000000000000001', ?, NULL, '/r', '/w', 'b', ?, 'working', '[]', 1, 1, '{}', ?, ?, ?)`,
				[id, `200000000000000001:70000000000000${id.slice(-2)}00`, id.toLowerCase(), gate, check, land],
			);
		insertJson("T-20261104-05", "{not json", null, null);
		insertJson("T-20261104-06", null, null, "{not json");
		insertJson("T-20261104-07", null, "{not json", null);
		insertJson(
			"T-20261104-08",
			null,
			JSON.stringify({ head: "abc", results: [{ signal: "s", ok: true, detail: "d", inconclusive: true }] }),
			null,
		);
		insertJson(
			"T-20261104-09",
			null,
			JSON.stringify({ head: "abc", results: [{ signal: "s", ok: true, detail: "d" }] }),
			null,
		);
		insertJson("T-20261104-10", "{}", null, "{}");
		const raw = (id: string) => db.query("SELECT * FROM tasks WHERE task_id = ?").get(id) as TaskSql;
		expect(readTaskSql(raw("T-20261104-05")).broken).toEqual(["gate_json"]);
		expect(readTaskSql(raw("T-20261104-05")).row.gate).toBeNull();
		expect(readTaskSql(raw("T-20261104-06")).broken).toEqual(["land_json"]);
		expect(readTaskSql(raw("T-20261104-06")).row.land).toBeNull();
		expect(readTaskSql(raw("T-20261104-07")).broken).toEqual(["check_json"]);
		expect(readTaskSql(raw("T-20261104-07")).row.checks).toBeNull();
		expect(readTaskSql(raw("T-20261104-08")).broken).toEqual([]);
		expect(readTaskSql(raw("T-20261104-08")).row.checks).toBeNull();
		expect(readTaskSql(raw("T-20261104-09")).broken).toEqual([]);
		expect(readTaskSql(raw("T-20261104-09")).row.checks).toEqual({
			head: "abc",
			results: [{ signal: "s", ok: true, detail: "d" }],
		});
		expect(readTaskSql(raw("T-20261104-10")).broken).toEqual([]);
		expect(readTaskSql(raw("T-20261104-10")).row.gate).toEqual({});
		expect(readTaskSql(raw("T-20261104-10")).row.land).toEqual(expect.any(Object));
	});

	test("a damaged row warns once per ledger lifetime, naming the task and the columns (r21 F5)", () => {
		const db2 = new Database(":memory:", { strict: true });
		try {
			const warns: { event: string; fields?: Record<string, unknown> }[] = [];
			const logged = new TaskLedger(db2, {
				timezone: "Asia/Seoul",
				clock: { now: () => Date.parse("2026-11-04T00:00:00Z") },
				log: { warn: (event, fields) => warns.push({ event, fields }) },
			});
			db2.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at, notices_json, gate_json, land_json)
			 VALUES ('T-20261104-11', 't', 'L1', 'discord/dm/200000000000000001', '200000000000000001:7000000000000011',
			 NULL, '/r', '/w', 'b', 't-20261104-11', 'working', '[]', 1, 1, '{}', '{not json', '{not json')`,
			);
			logged.get("T-20261104-11");
			logged.get("T-20261104-11");
			logged.list();
			expect(warns).toEqual([
				{
					event: "task_row_broken",
					fields: { task: "T-20261104-11", columns: ["gate_json", "land_json"] },
				},
			]);
		} finally {
			db2.close();
		}
	});
});

describe("task-seq", () => {
	const base = {
		title: "번호",
		risk: "L2" as const,
		originKey: "discord/ch/111111111111111111",
		threadRef: "111111111111111111:700000000000000001",
		host: null,
		repo: "/r/repo",
		acceptance: acceptanceItems(["하나"]),
	};

	describe("TaskLedger day sequence past 99", () => {
		test("101 tasks on one KST day all register, numbered -99, -100, -101; the next day starts at -01", () => {
			const now = { ms: Date.parse("2026-11-04T01:00:00Z") };
			const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
				timezone: "Asia/Seoul",
				clock: { now: () => now.ms },
			});
			const ids = Array.from({ length: 101 }, () => ledger.register(base).taskId);
			expect(ids.slice(-3)).toEqual(["T-20261104-99", "T-20261104-100", "T-20261104-101"]);
			now.ms = Date.parse("2026-11-04T15:00:00Z"); // 00:00 KST of the next day
			expect(ledger.register(base).taskId).toBe("T-20261105-01");
		});

		test("list and listActive order by day, then the numeric tail", () => {
			const now = { ms: Date.parse("2026-11-04T01:00:00Z") };
			const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
				timezone: "Asia/Seoul",
				clock: { now: () => now.ms },
			});
			for (let i = 0; i < 101; i++) ledger.register(base);
			now.ms = Date.parse("2026-11-04T15:00:00Z");
			ledger.register(base);
			const expected = [...Array.from({ length: 101 }, (_, i) => i + 1), 1];
			for (const rows of [ledger.list(), ledger.listActive()]) {
				expect(rows.map((row) => Number(row.taskId.split("-")[2]))).toEqual(expected);
			}
			expect(ledger.list().at(-1)?.taskId).toBe("T-20261105-01");
		});
	});
});

describe("task-pause", () => {
	// herdr TASK pause: the pause lives in the ledger's notices as `pause:<ms>` /
	// `unpause:<ms>` marks, the sweep holds every prompt and the stale notice of a paused task (judging goes on), the
	// worker gets an Esc and only a re-read herdr state reports it stopped.

	const T0 = Date.parse("2026-11-10T06:00:00Z");
	const MIN = 60_000;

	function judgement(over: Partial<TaskJudgement> = {}): TaskJudgement {
		return {
			reached: false,
			acChecked: 0,
			acTotal: 2,
			stepsDone: 0,
			stepsTotal: 1,
			status: "working",
			updatedAt: localIso(T0, "Asia/Seoul"),
			updatedAtMs: T0,
			specChanged: false,
			specKey: "spec1",
			blocked: false,
			needsOwner: false,
			blockedReason: "",
			decision: { question: "", recommend: "", impact: "", fallbackOk: false },
			current: "S1",
			restated: "",
			evidence: {},
			summary: [],
			checks: [],
			integrityWarnings: [],
			reachKey: "k1",
			acceptance: [],
			steps: [],
			problems: [],
			...over,
		};
	}

	const PASSED = [{ id: "AC-2", signal: 'command ["bun","test"]', ok: true, detail: "exit 0" }];
	const reached = (): TaskJudgement =>
		judgement({
			reached: true,
			acChecked: 2,
			evidence: { "AC-1": ["commit abc1234 feat"], "AC-2": ["test bun test → 5 pass"] },
			summary: ["로그 회전", "bun test 5 pass"],
			checks: PASSED,
		});

	interface Rig {
		sweeper: TaskSweeper;
		ledger: TaskLedger;
		transport: FakeDiscordTransport;
		clock: { ms: number };
		row: TaskRow;
		next: { value: TaskEvaluation };
		reminders: string[];
		agent: { value: HerdrAgentStatusResult };
		autoLands: { count: number };
		infos: string[];
	}

	function rig(over: Partial<TaskSweepDeps> = {}): Rig {
		const clock = { ms: T0 };
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => clock.ms },
		});
		const row = ledger.register({
			title: "로그 회전",
			risk: "L2",
			originKey: "discord/ch/111111111111111111/t/222222222222222222",
			threadRef: "111111111111111111:222222222222222222",
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나", "둘"]),
		});
		const transport = new FakeDiscordTransport();
		const next: { value: TaskEvaluation } = { value: { ok: true, judgement: judgement() } };
		const reminders: string[] = [];
		const agent: { value: HerdrAgentStatusResult } = { value: { ok: true, status: "idle" } };
		const autoLands = { count: 0 };
		const infos: string[] = [];
		const deps: TaskSweepDeps = {
			ledger,
			evaluate: async () => next.value,
			remind: async (_row, text) => {
				reminders.push(text);
				return { ok: true };
			},
			agentStatus: async () => agent.value,
			readAgent: async () => ({ ok: true, output: "" }),
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			now: () => clock.ms,
			log: { info: (event) => infos.push(event), warn() {} },
			...over,
		};
		return {
			sweeper: new TaskSweeper(deps),
			ledger,
			transport,
			clock,
			row,
			next,
			reminders,
			agent,
			autoLands,
			infos,
		};
	}

	const posts = (r: Rig) => r.transport.calls.filter((c) => c.method === "createMessage");
	const postText = (post: FakeDiscordCall | undefined): string => JSON.stringify(post ?? null);

	describe("ledger pause marks", () => {
		test("pause/unpause write notice marks; the larger mark wins, also within one millisecond", () => {
			const r = rig();
			const id = r.row.taskId;
			expect(r.ledger.isPaused(r.ledger.require(id))).toBe(false);
			r.ledger.pauseTask(id);
			expect(r.ledger.isPaused(r.ledger.require(id))).toBe(true);
			expect(Object.keys(r.ledger.require(id).notices).some((key) => key.startsWith("pause:"))).toBe(true);
			r.ledger.unpauseTask(id);
			expect(r.ledger.isPaused(r.ledger.require(id))).toBe(false);
			// Same clock millisecond: a pause right after an unpause still pauses.
			r.ledger.pauseTask(id);
			expect(r.ledger.isPaused(r.ledger.require(id))).toBe(true);
			// Status, history and the other columns are untouched.
			expect(r.ledger.require(id).status).toBe("working");
			expect(r.ledger.history(id)).toHaveLength(1);
		});

		test("only working or blocked tasks pause; getByThread lists a thread's tasks", () => {
			const r = rig();
			r.ledger.transition(r.row.taskId, "review", "bot");
			expect(() => r.ledger.pauseTask(r.row.taskId)).toThrow();
			const other = r.ledger.register({
				title: "둘째",
				risk: "L1",
				originKey: "discord/ch/111111111111111111/t/222222222222222222",
				threadRef: "111111111111111111:222222222222222222",
				host: null,
				repo: "/r/repo",
				acceptance: acceptanceItems(["x"]),
			});
			r.ledger.transition(other.taskId, "blocked", "bot");
			r.ledger.pauseTask(other.taskId);
			expect(r.ledger.isPaused(r.ledger.require(other.taskId))).toBe(true);
			expect(r.ledger.getByThread("111111111111111111:222222222222222222").map((row) => row.taskId)).toEqual([
				r.row.taskId,
				other.taskId,
			]);
			expect(r.ledger.getByThread("111111111111111111:222222222222222229")).toEqual([]);
		});
	});

	describe("the sweep holds a paused task (AC-1)", () => {
		test("30-minute reminder and 2-hour stale notice: none while paused; after unpause the same sweep sends them", async () => {
			const r = rig();
			r.ledger.pauseTask(r.row.taskId);
			r.clock.ms = T0 + STALE_NOTICE_MS + 5 * MIN;
			await r.sweeper.sweep();
			await r.sweeper.sweep();
			expect(r.reminders).toEqual([]);
			expect(posts(r)).toHaveLength(0);
			expect(r.infos.filter((event) => event === "task_remind_paused")).toHaveLength(1);
			// Judging went on.
			expect(r.ledger.require(r.row.taskId).progressAt).toBe(T0);

			r.ledger.unpauseTask(r.row.taskId);
			await r.sweeper.sweep();
			expect(r.reminders).toHaveLength(1);
			expect(r.reminders[0]).toContain("PROGRESS.md가");
			expect(posts(r).filter((post) => postText(post).includes("갱신"))).toHaveLength(1);
		});

		test("unmet-condition nudge: none while paused; after unpause it goes out", async () => {
			const r = rig();
			r.next.value = { ok: true, judgement: judgement({ problems: ["AC-1: outcome.md에 절이 없습니다"] }) };
			r.ledger.pauseTask(r.row.taskId);
			await r.sweeper.sweep();
			expect(r.reminders).toEqual([]);
			r.ledger.unpauseTask(r.row.taskId);
			await r.sweeper.sweep();
			expect(r.reminders).toHaveLength(1);
			expect(r.reminders[0]).toContain("AC-1: outcome.md에 절이 없습니다");
		});

		test("a reach while paused: no auto-merge, the 머지 card names `멈춤 중`; unpaused the same reach auto-merges", async () => {
			const policyDeps = (r: { autoLands: { count: number } }): Partial<TaskSweepDeps> => ({
				autoLandPolicy: () => ({ repos: ["/r/repo"], maxRisk: "L2" }),
				repoMatches: async () => true,
				autoLand: async () => {
					r.autoLands.count += 1;
					return { state: "handoff", reason: "재판정 문제" };
				},
			});
			const autoLands = { count: 0 };
			const paused = rig(policyDeps({ autoLands }));
			paused.next.value = { ok: true, judgement: reached() };
			paused.ledger.pauseTask(paused.row.taskId);
			await paused.sweeper.sweep();
			expect(autoLands.count).toBe(0);
			expect(posts(paused)).toHaveLength(1);
			expect(postText(posts(paused)[0])).toContain("멈춤 중");
			expect(postText(posts(paused)[0])).toContain("jabbu:task:merge:");
			expect(paused.reminders).toEqual([]);

			// Paused while this very sweep judged it (the checks can take minutes): still held.
			const pauseDuringJudging: { ledger?: TaskLedger } = {};
			const late = rig({
				...policyDeps({ autoLands }),
				evaluate: async (row) => {
					pauseDuringJudging.ledger?.pauseTask(row.taskId);
					return { ok: true, judgement: reached() };
				},
			});
			pauseDuringJudging.ledger = late.ledger;
			await late.sweeper.sweep();
			expect(autoLands.count).toBe(0);
			expect(postText(posts(late)[0])).toContain("멈춤 중");

			const free = rig(policyDeps({ autoLands }));
			free.next.value = { ok: true, judgement: reached() };
			await free.sweeper.sweep();
			expect(autoLands.count).toBe(1);
			expect(postText(posts(free)[0])).not.toContain("멈춤 중");
		});
	});

	describe("the file-overlap prompt skips a paused task", () => {
		test("both tasks hear of the overlap in their threads; only the unpaused agent is prompted", async () => {
			const prompted: string[] = [];
			const r = rig({
				changedPaths: async () => ["src/a.ts"],
				remind: async (row) => {
					prompted.push(row.taskId);
					return { ok: true };
				},
			});
			const other = r.ledger.register({
				title: "둘째",
				risk: "L2",
				originKey: "discord/ch/111111111111111111/t/222222222222222223",
				threadRef: "111111111111111111:222222222222222223",
				host: null,
				repo: "/r/repo",
				acceptance: acceptanceItems(["x"]),
			});
			r.ledger.pauseTask(r.row.taskId);
			await r.sweeper.sweep();
			expect(prompted).toEqual([other.taskId]);
			expect(posts(r).filter((post) => postText(post).includes("파일 겹침"))).toHaveLength(2);
		});
	});

	describe("WORKING-WHILE-PAUSED (AC-4)", () => {
		test("a paused task whose agent is herdr-working: one warning per pause, never a prompt", async () => {
			const r = rig();
			r.agent.value = { ok: true, status: "working" };
			r.ledger.pauseTask(r.row.taskId);
			const warnings = () => posts(r).filter((post) => postText(post).includes("멈춘 TASK"));
			// The pause's own Esc may still be waiting for the agent: no warning yet.
			r.clock.ms += HERDR_INTERRUPT_WAIT_MS;
			await r.sweeper.sweep();
			expect(warnings()).toHaveLength(0);
			r.clock.ms += 1;
			await r.sweeper.sweep();
			await r.sweeper.sweep();
			expect(warnings()).toHaveLength(1);
			expect(r.reminders).toEqual([]);
			// A new pause is a new warning.
			r.ledger.unpauseTask(r.row.taskId);
			r.clock.ms += MIN;
			r.ledger.pauseTask(r.row.taskId);
			r.clock.ms += MIN;
			await r.sweeper.sweep();
			expect(warnings()).toHaveLength(2);
			// Idle again: nothing more.
			r.agent.value = { ok: true, status: "idle" };
			await r.sweeper.sweep();
			expect(warnings()).toHaveLength(2);
		});

		test("an unpaused working agent gets no warning", async () => {
			const r = rig();
			r.agent.value = { ok: true, status: "working" };
			await r.sweeper.sweep();
			expect(posts(r).filter((post) => postText(post).includes("멈춘 TASK"))).toHaveLength(0);
		});
	});

	describe("herdrInterruptAgent (AC-3)", () => {
		const WAIT = [
			"agent",
			"wait",
			"t-1",
			"--until",
			"idle",
			"--until",
			"done",
			"--until",
			"blocked",
			"--timeout",
			"15000",
		];

		function fakeHerdr(answer: { list?: RunProcessResult; wait?: RunProcessResult; sendKeys?: RunProcessResult }) {
			const calls: string[][] = [];
			const run: ProcessRunner = async (cmd) => {
				calls.push(cmd);
				const verb = cmd.includes("'send-keys'") || cmd.includes("send-keys") ? "send-keys" : undefined;
				if (verb !== undefined) return answer.sendKeys ?? { code: 0, stdout: "", timedOut: false };
				if (cmd.includes("wait") || cmd.includes("'wait'"))
					return answer.wait ?? { code: 0, stdout: "", timedOut: false };
				return answer.list ?? { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false };
			};
			return { calls, run };
		}
		const listing = (status: string): RunProcessResult => ({
			code: 0,
			stdout: JSON.stringify({ result: { agents: [{ name: "t-1", pane_id: "p1", agent_status: status }] } }),
			timedOut: false,
		});

		test.each(["idle", "done", "blocked"])("re-read %s: send-keys esc → wait → list, confirmed", async (status) => {
			const h = fakeHerdr({ list: listing(status) });
			const result = await herdrInterruptAgent("t-1", { run: h.run, herdrBin: "herdr" });
			expect(h.calls).toEqual([
				["herdr", "agent", "send-keys", "t-1", "esc"],
				["herdr", ...WAIT],
				["herdr", "agent", "list"],
			]);
			expect(result.confirmed).toBe(true);
			expect<string | undefined>(result.status).toBe(status);
			expect(result.text).toContain("멈춤을 확인했습니다");
			expect(result.text).not.toContain("확인하지 못했습니다");
		});

		test.each([
			["working", listing("working")],
			["unknown", listing("unknown")],
			["gone", { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false }],
			["read failure", { code: 1, stdout: "", stderr: "boom", timedOut: false }],
			["unparsable list", { code: 0, stdout: "not json", timedOut: false }],
		] as Array<[string, RunProcessResult]>)("re-read %s: not confirmed", async (_name, list) => {
			const h = fakeHerdr({ list, wait: { code: 1, stdout: "", stderr: "timeout", timedOut: false } });
			const result = await herdrInterruptAgent("t-1", { run: h.run, herdrBin: "herdr" });
			expect(h.calls).toEqual([
				["herdr", "agent", "send-keys", "t-1", "esc"],
				["herdr", ...WAIT],
				["herdr", "agent", "list"],
			]);
			expect(result.confirmed).toBe(false);
			expect(result.text).toContain("확인하지 못했습니다");
			expect(result.text).not.toContain("멈춤을 확인했습니다");
		});

		test("a refused send-keys is not confirmed and never prompts", async () => {
			const h = fakeHerdr({ sendKeys: { code: 1, stdout: "", stderr: "no such agent", timedOut: false } });
			const result = await herdrInterruptAgent("t-1", { run: h.run, herdrBin: "herdr" });
			expect(result.confirmed).toBe(false);
			expect(result.text).toContain("확인하지 못했습니다");
			expect(h.calls.some((cmd) => cmd.some((arg) => arg.includes("prompt")))).toBe(false);
		});

		test("never `agent prompt`, in any case", async () => {
			for (const status of ["idle", "working", "gone"]) {
				const h = fakeHerdr({ list: listing(status) });
				await herdrInterruptAgent("t-1", { run: h.run, herdrBin: "herdr" });
				expect(h.calls.some((cmd) => cmd.some((arg) => arg.includes("prompt")))).toBe(false);
			}
		});

		test("a remote host runs the same three calls as ssh arguments after `--`", async () => {
			const h = fakeHerdr({ list: listing("idle") });
			const result = await herdrInterruptAgent("t-1", { run: h.run, sshTarget: "wsl-ssh" });
			const ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "wsl-ssh"];
			const quoted = (args: string[]) => args.map((arg) => `'${arg}'`);
			expect(h.calls).toEqual([
				[...ssh, ...quoted(["herdr", "agent", "send-keys", "t-1", "esc"])],
				[...ssh, ...quoted(["herdr", ...WAIT])],
				[...ssh, ...quoted(["herdr", "agent", "list"])],
			]);
			expect(result.confirmed).toBe(true);
		});
	});

	// Task threads on a Discord server: the channel, two task threads, and the ids of the owner's messages.
	const CH = "111111111111111111";
	const T1 = "222222222222222201";
	const T2 = "222222222222222202";
	/** A thread with no task, where the owner asks for a lane. */
	const T3 = "222222222222222203";
	const M0 = "333333333333333300";
	const M1 = "333333333333333301";
	const M2 = "333333333333333302";

	describe("pause from the task thread and the CLI (AC-2)", () => {
		let home: TestHome;
		let daemon: Daemon;
		let transport: WaitingDiscordTransport;
		let drivers: Map<string, FakeOmpDriver>;
		let herdrCalls: string[][];
		let herdrTimeouts: Array<number | undefined>;
		let agentStatus: Map<string, string>;
		let repos: string[];

		beforeEach(async () => {
			home = makeHome("jabbu-task-pause-");
			transport = new WaitingDiscordTransport();
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			for (const thread of [T1, T2, T3]) transport.setChannel({ id: thread, type: 11, parentId: CH, guildId: GUILD });
			drivers = new Map();
			herdrCalls = [];
			herdrTimeouts = [];
			agentStatus = new Map();
			repos = [];
			const sessions = new FakeSessionStore();
			daemon = testDaemon({
				config: { ...home.config, herdr: {} },
				herdrRun: async (cmd, opts) => {
					herdrCalls.push(cmd);
					herdrTimeouts.push(opts?.timeoutMs);
					if (cmd[1] === "agent" && cmd[2] === "list") {
						const agents = [...agentStatus].map(([name, agent_status]) => ({
							name,
							pane_id: `p-${name}`,
							agent_status,
						}));
						return { code: 0, stdout: JSON.stringify({ result: { agents } }), timedOut: false };
					}
					return { code: 0, stdout: "", timedOut: false };
				},
				channels: [discordBinding(transport)],
				log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact }),
				stopDrainMs: 10,
				driverFactory: (origin, sessionDir) => {
					const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
					drivers.set(origin, driver);
					return driver;
				},
			});
			await daemon.start();
		});

		afterEach(async () => {
			await daemon.stop();
			home.remove();
			for (const repo of repos) removeRepoAndWorktrees(repo);
		});

		const seed = (thread: string, title = "로그 회전"): TaskRow => {
			const row = daemon.store.tasks.register({
				title,
				risk: "L2",
				originKey: `discord/ch/${CH}/t/${thread}`,
				threadRef: `${CH}:${thread}`,
				host: null,
				repo: "/r/repo",
				acceptance: acceptanceItems(["하나"]),
			});
			agentStatus.set(row.agent, "idle");
			return row;
		};
		/** The owner's message in a task thread, addressed to the bot by mention (the mention is stripped from the text). */
		const ownerMessage = (content: string, id: string, thread: string) =>
			transport.emitMessage({
				id,
				channel_id: thread,
				guild_id: GUILD,
				author: { id: OWNER },
				content: `<@${BOT}> ${content}`,
				type: 0,
			});
		const paused = (id: string) => daemon.store.tasks.isPaused(daemon.store.tasks.require(id));
		const sentKeys = () => herdrCalls.filter((cmd) => cmd.includes("send-keys"));
		const prompted = () => herdrCalls.filter((cmd) => cmd.includes("prompt"));

		test("`멈춰` in a thread with one active task pauses only it, sends one Esc, never reaches omp; `계속` resumes it", async () => {
			const mine = seed(T1);
			const other = seed(T2, "다른 일");
			// A running lane elsewhere is left alone.
			const repo = makeRepo(repos);
			await ownerMessage(`작업: side-lane @${repo}`, M0, T3);
			// Its thread T3 had no lane yet: the lane borrows it.
			await transport.waitForPosts((text: string) => text.includes("이 스레드에서 레인 `side-lane`을 시작했습니다"));

			await ownerMessage("멈춰", M1, T1);
			await transport.waitForPosts((text: string) => text.includes("멈췄습니다") && text.includes(mine.taskId));
			expect(paused(mine.taskId)).toBe(true);
			expect(paused(other.taskId)).toBe(false);
			const row = daemon.store.getInbound(`${CH}:${M1}`);
			expect(row?.state).toBe("answered");
			expect(row?.opRef).toStartWith("task:");
			expect(drivers.get(`discord/ch/${CH}/t/${T1}`)).toBeUndefined();
			expect(sentKeys()).toEqual([["herdr", "agent", "send-keys", mine.agent, "esc"]]);
			expect(prompted()).toEqual([]);
			const answer = transport.posts((text: string) => text.includes(mine.taskId) && text.includes("멈췄습니다"))[0];
			expect(answer?.content).toContain("멈춤을 확인했습니다");
			expect(daemon.store.getLane("side-lane")?.status).toBe("working");
			expect(drivers.get("jabbu/work/side-lane")?.calls.includes("abort")).toBe(false);

			await ownerMessage("계속", M2, T1);
			await transport.waitForPosts((text: string) => text.includes("재개했습니다") && text.includes(mine.taskId));
			expect(paused(mine.taskId)).toBe(false);
			expect(daemon.store.getInbound(`${CH}:${M2}`)?.opRef).toStartWith("task:");
			expect(prompted()).toEqual([]);
		});

		test("a thread with two active tasks pauses nothing and answers both ids", async () => {
			const a = seed(T1);
			const b = seed(T1, "둘째");
			await ownerMessage("멈춰", M1, T1);
			await transport.waitForPosts((text: string) => text.includes(a.taskId) && text.includes(b.taskId));
			expect(paused(a.taskId)).toBe(false);
			expect(paused(b.taskId)).toBe(false);
			expect(sentKeys()).toEqual([]);
			expect(daemon.store.getInbound(`${CH}:${M1}`)?.opRef).toStartWith("task:");
		});

		test("a worker still herdr-working after the Esc: the sweep hold stands, the answer does not claim it stopped", async () => {
			const mine = seed(T1);
			agentStatus.set(mine.agent, "working");
			const answer = await daemon.controlTask(mine.taskId, "pause");
			expect(answer.ok).toBe(true);
			expect(paused(mine.taskId)).toBe(true);
			expect(answer.text).toContain("확인하지 못했습니다(herdr 상태: working)");
			expect(answer.text).not.toContain("⏸");
			expect(prompted()).toEqual([]);
			// The pause's Esc/wait/re-read all carry the lifecycle bound, not herdrRun's 120 s default.
			expect(sentKeys()).toHaveLength(1);
			expect(herdrTimeouts.length).toBeGreaterThan(0);
			expect(herdrTimeouts.every((timeoutMs) => timeoutMs === SWEEP_HERDR_TIMEOUT_MS)).toBe(true);
		});

		test("`jabbu-pocket tasks pause|resume <id>` does the same through the daemon", async () => {
			const mine = seed(T1);
			const other = seed(T2, "다른 일");
			expect(await tasksCommand(["pause", mine.taskId], home.dir)).toBe(0);
			expect(paused(mine.taskId)).toBe(true);
			expect(paused(other.taskId)).toBe(false);
			expect(sentKeys()).toEqual([["herdr", "agent", "send-keys", mine.agent, "esc"]]);
			expect(await tasksCommand(["resume", mine.taskId], home.dir)).toBe(0);
			expect(paused(mine.taskId)).toBe(false);
			expect(prompted()).toEqual([]);
			// A task in review is not paused.
			daemon.store.tasks.transition(other.taskId, "review", "bot");
			expect(await tasksCommand(["pause", other.taskId], home.dir)).toBe(1);
			expect(paused(other.taskId)).toBe(false);
		});
	});
});
