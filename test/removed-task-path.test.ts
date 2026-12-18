import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectBrief } from "../src/brief/collect";
import { renderBrief } from "../src/brief/render";
import { ConfigError, type JabbuConfig, loadConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { type DaemonIpcHost, handleIpc } from "../src/daemon/daemon-ipc";
import { buildSnapshot } from "../src/dashboard/snapshot";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import {
	isRemovedTaskButton,
	isRemovedTaskIpcOp,
	LOCAL_WORKER_REMOVED,
	TASK_REMOVED_EXIT,
	TASK_REMOVED_NOTICE,
} from "../src/dispatch/removed-args";
import { buildDispatchTool, type DispatchToolDeps } from "../src/dispatch/tool";
import { createLogger } from "../src/log";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { retainedTaskRows } from "../src/store/retained-task-rows";
import { SCHEMA_VERSION } from "../src/store/schema-version";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { runCliCapture } from "./helpers/daemon-process";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git, makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";

const signal = new AbortController().signal;

/** The four tables of the removed TASK feature (DDL as of base e1d0b2da `src/tasks/ledger-schema.ts` + `queue-schema.ts`). */
const OLD_TASK_TABLES = ["tasks", "task_transitions", "task_queue", "task_queue_state"] as const;
const OLD_TASK_DDL = `
CREATE TABLE tasks (
	task_id TEXT PRIMARY KEY, title TEXT NOT NULL, risk TEXT NOT NULL, origin_key TEXT NOT NULL, thread_ref TEXT NOT NULL,
	host TEXT, repo TEXT NOT NULL, worktree TEXT NOT NULL, branch TEXT NOT NULL, agent TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('working','blocked','review','done','cancelled')),
	acceptance_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, progress_at INTEGER,
	reminded_at INTEGER, notices_json TEXT NOT NULL DEFAULT '{}', closed_at INTEGER, worker_model TEXT, tier TEXT,
	tier_reason TEXT, tier_confidence TEXT, gate_json TEXT, check_json TEXT, base_sha TEXT, docs_dir TEXT, land_json TEXT,
	runtime TEXT NOT NULL DEFAULT 'herdr'
);
CREATE INDEX tasks_thread ON tasks(thread_ref);
CREATE INDEX tasks_status ON tasks(status);
CREATE TABLE task_transitions (
	transition_id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(task_id), from_status TEXT,
	to_status TEXT NOT NULL, actor TEXT NOT NULL CHECK (actor IN ('bot','human','core-land')), reason TEXT, at INTEGER NOT NULL
);
CREATE TABLE task_queue (
	queue_id TEXT PRIMARY KEY, campaign_id TEXT, dedupe_key TEXT, title TEXT NOT NULL, risk TEXT NOT NULL,
	priority INTEGER NOT NULL DEFAULT 50, repo TEXT NOT NULL, origin_key TEXT NOT NULL, thread_ref TEXT NOT NULL,
	spec_json TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','retro','monitor')),
	status TEXT NOT NULL CHECK (status IN ('queued','needs_approval','dispatching','dispatched','failed','cancelled')),
	attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, last_error TEXT, task_id TEXT,
	claimed_at INTEGER, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
	next_try_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE task_queue_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at INTEGER NOT NULL);
`;

/** An old database of an install that ran TASKs: unfinished rows in `tasks` and the backlog, at the schema of before. */
function seedOldTaskDb(dbPath: string): void {
	const db = new Database(dbPath);
	try {
		db.run(OLD_TASK_DDL);
		const task = db.query(
			"INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, repo, worktree, branch, agent, status, acceptance_json, created_at, updated_at) VALUES (?, ?, 'L1', 'discord/ch/1', '1:1', '/r', '/r/w', 'task/x', 'a', ?, '[]', 1000, 2000)",
		);
		task.run("T-20261201-001", "old working", "working");
		task.run("T-20261201-002", "old done", "done");
		db.run(
			"INSERT INTO task_transitions (task_id, from_status, to_status, actor, at) VALUES ('T-20261201-001', NULL, 'working', 'bot', 1000)",
		);
		db.run(
			"INSERT INTO task_queue (queue_id, title, risk, repo, origin_key, thread_ref, spec_json, status, expires_at, created_at, updated_at) VALUES ('Q-1', 'old queued', 'L1', '/r', 'discord/ch/1', '1:1', '{}', 'queued', 9000, 1000, 1000)",
		);
		db.run("INSERT INTO task_queue_state (key, value, updated_at) VALUES ('breaker', 3, 1000)");
		db.run("PRAGMA user_version = 23");
	} finally {
		db.close();
	}
}

/** Every old-table row as JSON, ordered: what "kept as it was" is compared on. */
function oldTaskRows(dbPath: string): Record<string, unknown[]> {
	const db = new Database(dbPath, { readonly: true });
	try {
		return Object.fromEntries(
			OLD_TASK_TABLES.map((table) => [table, db.query(`SELECT * FROM ${table} ORDER BY 1`).all()]),
		);
	} finally {
		db.close();
	}
}

function tableNames(dbPath: string): string[] {
	const db = new Database(dbPath, { readonly: true });
	try {
		return (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
			(row) => row.name,
		);
	} finally {
		db.close();
	}
}

function approvalCount(dbPath: string): number {
	const db = new Database(dbPath, { readonly: true });
	try {
		return (db.query("SELECT COUNT(*) AS n FROM approvals").get() as { n: number }).n;
	} finally {
		db.close();
	}
}

function userVersion(dbPath: string): number {
	const db = new Database(dbPath, { readonly: true });
	try {
		return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
	} finally {
		db.close();
	}
}

describe("removed TASK path: old dispatch arguments", () => {
	let repos: string[];
	let calls: string[];
	let repo: string;

	beforeEach(() => {
		repos = [];
		calls = [];
		repo = makeRepo(repos);
	});
	afterEach(() => {
		for (const dir of repos) removeRepoAndWorktrees(dir);
	});

	/** `jabbu_dispatch` whose every side-effect dependency (process runner, prompt record, approval card) records a call. */
	function tool() {
		const deps: DispatchToolDeps = {
			originKey: "discord/dm/200000000000000001",
			ompExecutable: "omp",
			homeDir: "/h",
			workspaceDir: repo,
			dispatchHosts: () => ({ wsl: { ssh: "wsl-ssh" } }),
			run: async (cmd) => {
				calls.push(`run ${cmd.join(" ")}`);
				return { code: 0, stdout: "{}", timedOut: false };
			},
			recordPrompt: () => calls.push("recordPrompt"),
			approve: async () => {
				calls.push("approve");
				return "approved" as never;
			},
			log: { info: (event) => calls.push(`info ${event}`), warn: (event) => calls.push(`warn ${event}`) },
		};
		return buildDispatchTool(deps);
	}

	const gitState = () => ({ branches: git(repo, "branch", "--list"), worktrees: git(repo, "worktree", "list") });

	for (const [key, value] of [
		["taskSpec", { title: "t" }],
		["enqueueOnFull", true],
		["force", true],
	] as const) {
		test(`${key} alone is refused with the removal notice and nothing runs (executeDispatch removedDispatchArg)`, async () => {
			const before = gitState();
			const attempt = tool().execute({ task: "do it", [key]: value }, { signal });
			await expect(attempt).rejects.toThrow(TASK_REMOVED_NOTICE);
			await expect(attempt).rejects.toThrow(`${key} 인자는 없어졌습니다`);
			expect(calls).toEqual([]); // no omp/ssh/git process, no prompt record, no approval card, no log
			expect(gitState()).toEqual(before); // no branch, no worktree
		});
	}

	test("an unknown argument is refused by name and nothing runs", async () => {
		const before = gitState();
		await expect(tool().execute({ task: "do it", foo: 1 }, { signal })).rejects.toThrow("알 수 없는 인자입니다: foo");
		expect(calls).toEqual([]);
		expect(gitState()).toEqual(before);
	});

	test("mode=worker without a host ends in LOCAL_WORKER_REMOVED and runs nothing", async () => {
		const before = gitState();
		for (const params of [
			{ mode: "worker", name: "w1", task: "do it" },
			{ mode: "worker", name: "w1" },
			{ mode: "worker", task: "do it" },
		]) {
			const attempt = tool().execute(params, { signal });
			await expect(attempt).rejects.toThrow(LOCAL_WORKER_REMOVED);
			await expect(attempt).rejects.toThrow(TASK_REMOVED_NOTICE);
		}
		expect(calls).toEqual([]);
		expect(gitState()).toEqual(before);
	});
});

describe("removed TASK path: buttons, IPC, CLI", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;

	beforeEach(() => {
		home = makeHome("jabbu-removed-task-");
		daemon = undefined;
	});
	afterEach(async () => {
		await daemon?.stop();
		home.remove();
	});

	const GUILD = "900000000000000000";
	const CH = "111111111111111111";
	const BUTTON = "jabbu:task:land:T-20261201-001";

	/** A Discord snowflake of now: an interaction id older than 14 min makes the adapter reply in the channel, not ephemerally. */
	const freshSnowflake = (): string => String(BigInt(Date.now() - 1_420_070_400_000) << 22n);

	function interaction(customId: string, userId: string) {
		return {
			id: freshSnowflake(),
			application_id: "600000000000000000",
			type: 3,
			token: "token-1",
			channel_id: CH,
			guild_id: GUILD,
			member: { user: { id: userId } },
			data: { custom_id: customId, component_type: 2 },
			message: { id: "710000000000000009", channel_id: CH },
		};
	}

	async function bootDaemon(lines: string[]) {
		const transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		const sessions = new FakeSessionStore();
		const booted = testDaemon({
			config: home.config,
			channels: [new DiscordBinding(new DiscordChannel(transport, { ownerUserId: OWNER }))],
			log: createLogger({ sink: (line) => lines.push(line), clock: { now: () => Date.now() }, redact }),
			stopDrainMs: 10,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		daemon = booted;
		await booted.start();
		return { transport, booted };
	}

	test("a click on an old TASK card button answers the notice ephemerally and writes nothing (daemon-sink onAction, isRemovedTaskButton)", async () => {
		expect(isRemovedTaskButton(BUTTON)).toBe(true);
		const dbPath = join(home.dir, "jabbu.db");
		seedOldTaskDb(dbPath);
		const before = oldTaskRows(dbPath);
		const lines: string[] = [];
		const { transport, booted } = await bootDaemon(lines);
		const callsBefore = transport.calls.length;
		const approvalsBefore = approvalCount(dbPath);

		await transport.emitInteraction(interaction(BUTTON, OWNER));

		const fresh = transport.calls.slice(callsBefore);
		const followups = fresh.filter((call) => call.method === "followupInteraction");
		expect(followups).toMatchObject([{ content: TASK_REMOVED_NOTICE, flags: 64 }]);
		// Nothing else was posted or edited: no card, no status, no approval.
		expect(fresh.filter((call) => call.method === "createMessage" || call.method === "editMessage")).toEqual([]);
		expect(approvalCount(dbPath)).toBe(approvalsBefore);
		expect(lines.some((line) => line.includes("event=task_button_removed"))).toBe(true);
		await booted.stop();
		daemon = undefined;
		expect(oldTaskRows(dbPath)).toEqual(before); // the old rows were not touched
	});

	test("an old TASK button pressed by a stranger is denied by the adapter before the sink: no notice, no task log", async () => {
		const lines: string[] = [];
		const { transport } = await bootDaemon(lines);
		const callsBefore = transport.calls.length;
		await transport.emitInteraction(interaction(BUTTON, "999999999999999999"));
		const fresh = transport.calls.slice(callsBefore);
		expect(fresh.filter((call) => call.method === "followupInteraction")).toEqual([]);
		expect(fresh).toMatchObject([{ method: "respondInteraction", response: { data: { flags: 64 } } }]);
		expect(lines.some((line) => line.includes("task_button_removed"))).toBe(false);
	});

	test("a tasks_* IPC op is answered { ok:false, error: notice } before any context is read (handleIpc, isRemovedTaskIpcOp)", async () => {
		// An empty context and host: any handler that reached for the store, router or lanes would throw.
		const untouched = new Proxy(
			{},
			{
				get() {
					throw new Error("touched");
				},
			},
		);
		for (const op of ["tasks_pause", "tasks_land", "tasks_check", "tasks_list", "tasks_"]) {
			expect(isRemovedTaskIpcOp(op)).toBe(true);
			expect(await handleIpc(untouched as DaemonContext, untouched as DaemonIpcHost, { op, id: "T-1" })).toEqual({
				ok: false,
				error: TASK_REMOVED_NOTICE,
			});
		}
		// A neighbour that is not a task op still reaches its own handler.
		expect(isRemovedTaskIpcOp("task_x")).toBe(false);
		expect(isRemovedTaskIpcOp("status")).toBe(false);
	});

	test("`jabbu-pocket tasks list` writes the notice on stderr, nothing on stdout, exit TASK_REMOVED_EXIT (runCli case tasks)", async () => {
		expect(TASK_REMOVED_EXIT).toBe(2);
		const result = await runCliCapture(home.dir, ["tasks", "list"]);
		expect(result).toEqual({ code: TASK_REMOVED_EXIT, stdout: "", stderr: `${TASK_REMOVED_NOTICE}\n` });
		// Any tasks subcommand, and no database is created by asking.
		const land = await runCliCapture(home.dir, ["tasks", "land", "T-20261201-001"]);
		expect(land.code).toBe(TASK_REMOVED_EXIT);
		expect(land.stderr).toBe(`${TASK_REMOVED_NOTICE}\n`);
		expect(() => readFileSync(join(home.dir, "jabbu.db"))).toThrow();
	});
});

describe("removed TASK path: old and new databases", () => {
	let home: TestHome;
	let repos: string[];
	let daemon: Daemon | undefined;
	let lines: string[];
	const CHANNEL_ORIGIN = "discord/ch/111111111111111111";
	const GUILD = "900000000000000000";
	const CH = "111111111111111111";

	beforeEach(() => {
		home = makeHome("jabbu-removed-db-");
		repos = [];
		lines = [];
		daemon = undefined;
	});
	afterEach(async () => {
		await daemon?.stop();
		home.remove();
		for (const dir of repos) removeRepoAndWorktrees(dir);
	});

	/** Boots a daemon on the home (its `jabbu.db` is opened and migrated here), starts one lane and waits for its first answer. */
	async function bootAndRunLane(): Promise<Daemon> {
		const transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		const sessions = new FakeSessionStore();
		const booted = testDaemon({
			config: home.config,
			channels: [new DiscordBinding(new DiscordChannel(transport, { ownerUserId: OWNER }))],
			log: createLogger({ sink: (line) => lines.push(line), clock: { now: () => Date.now() }, redact }),
			stopDrainMs: 10,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		daemon = booted;
		await booted.start();
		const start = booted.hostToolsFor(CHANNEL_ORIGIN).find((candidate) => candidate.name === "jabbu_work_start");
		if (start === undefined) throw new Error("jabbu_work_start missing");
		await start.execute({ title: "removal-check", cwd: makeRepo(repos) }, { signal });
		await transport.waitForPosts((text) => text.includes("ECHO 작업:"));
		expect(booted.store.getLane("removal-check")?.status).toBe("working");
		return booted;
	}

	/** The dashboard snapshot and the morning brief over the home's database, as their CLIs read it. */
	async function readBoards(): Promise<void> {
		const now = Date.now();
		const snapshot = await buildSnapshot(
			stubSnapshotDeps({ homeDir: home.dir, now: () => now, config: home.config as JabbuConfig }),
		);
		expect(snapshot.lanes.ok).toBe(true);
		const brief = collectBrief({
			homeDir: home.dir,
			now,
			sinceMs: 24 * 3_600_000,
			gateDeps: { statfs: ROOMY_STATFS, hostLoad: IDLE_HOST_LOAD },
		});
		expect(typeof renderBrief(brief, "UTC")).toBe("string");
	}

	test("an old database with unfinished TASK rows: lane flow, dashboard and brief work; rows, tables kept; one warning; user_version at SCHEMA_VERSION", async () => {
		const dbPath = join(home.dir, "jabbu.db");
		seedOldTaskDb(dbPath);
		const before = oldTaskRows(dbPath);
		expect(retainedTaskRows(dbPath)).toEqual({ tasks: 1, queued: 1 }); // 'done' is not unfinished
		expect(userVersion(dbPath)).toBe(23);

		const booted = await bootAndRunLane();
		await readBoards();
		await booted.stop();
		daemon = undefined;

		// The daemon boot (daemon.ts recovery step) said so once, with the counts, and nothing else about tasks.
		const warns = lines.filter((line) => line.includes("event=task_rows_retained"));
		expect(warns).toHaveLength(1);
		expect(warns[0]).toContain("level=warn");
		expect(warns[0]).toContain("tasks=1");
		expect(warns[0]).toContain("queued=1");
		expect(lines.some((line) => line.includes("no such table"))).toBe(false);

		expect(tableNames(dbPath)).toEqual(expect.arrayContaining([...OLD_TASK_TABLES]));
		expect(oldTaskRows(dbPath)).toEqual(before); // same rows, same content
		// The removal itself changes no schema: the old ledger just moves up to today's version like any other.
		expect(userVersion(dbPath)).toBe(SCHEMA_VERSION);
		expect(retainedTaskRows(dbPath)).toEqual({ tasks: 1, queued: 1 });
	});

	test("an old database whose only TASK rows are finished: no retained warning", async () => {
		const dbPath = join(home.dir, "jabbu.db");
		seedOldTaskDb(dbPath);
		const db = new Database(dbPath);
		db.run("UPDATE tasks SET status = 'done' WHERE status = 'working'");
		db.run("UPDATE task_queue SET status = 'dispatched'");
		db.close();
		expect(retainedTaskRows(dbPath)).toEqual({ tasks: 0, queued: 0 });

		await bootAndRunLane();
		expect(lines.some((line) => line.includes("task_rows_retained"))).toBe(false);
	});

	test("a new database: lane flow, dashboard and brief raise no `no such table`, create no TASK table, retainedTaskRows is undefined", async () => {
		const dbPath = join(home.dir, "jabbu.db");
		const booted = await bootAndRunLane();
		await readBoards();
		await booted.stop();
		daemon = undefined;

		expect(tableNames(dbPath)).toEqual(expect.arrayContaining(["lanes"]));
		for (const table of OLD_TASK_TABLES) expect(tableNames(dbPath)).not.toContain(table);
		expect(retainedTaskRows(dbPath)).toBeUndefined();
		expect(userVersion(dbPath)).toBe(SCHEMA_VERSION);
		expect(lines.some((line) => line.includes("no such table") || line.includes("task_rows_retained"))).toBe(false);
	});
});

describe("removed TASK path: removed config keys", () => {
	let home: TestHome;
	let tmp: string;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-removed-config-");
		tmp = mkdtempSync(join(tmpdir(), "jabbu-removed-config-x-"));
		repos = [];
	});
	afterEach(() => {
		home.remove();
		rmSync(tmp, { recursive: true, force: true });
		for (const dir of repos) removeRepoAndWorktrees(dir);
	});

	/** Rewrites the home's config.json with `extra` merged over the minimal one. */
	function load(extra: Record<string, unknown>, bootChecks = true): JabbuConfig {
		const path = join(home.dir, "config.json");
		const base = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		writeFileSync(path, JSON.stringify({ ...base, ...extra }), { mode: 0o600 });
		return loadConfig(home.dir, { checkTokens: false, bootChecks });
	}

	function refusal(extra: Record<string, unknown>): ConfigError {
		try {
			load(extra);
		} catch (error) {
			if (error instanceof ConfigError) return error;
			throw error;
		}
		throw new Error("config loaded");
	}

	const HOST = { ssh: "wsl-ssh" };
	const cases: Array<[string, string, Record<string, unknown>]> = [
		["workerAgy", "workerAgy", { workerAgy: { enabled: true } }],
		["workerOmpArgs", "workerOmpArgs", { workerOmpArgs: ["--x"] }],
		[
			"dispatchHosts.<h>.recordsDir",
			"dispatchHosts.wsl.recordsDir",
			{ dispatchHosts: { wsl: { ...HOST, recordsDir: "/r/rec" } } },
		],
		[
			"dispatchHosts.<h>.branchRules",
			"dispatchHosts.wsl.branchRules",
			{ dispatchHosts: { wsl: { ...HOST, branchRules: [{ pattern: "task/*" }] } } },
		],
	];

	for (const [label, field, extra] of cases) {
		test(`${label} is refused, naming the key and telling to delete it`, () => {
			const error = refusal(extra);
			expect(error.code).toBe("config_invalid");
			expect(error.message).toContain(`field=${field}`);
			expect(error.message).toContain("제거된 TASK 워커 설정: 키를 지운다");
		});
	}

	test("recordsRepo, taskAutoLand (repos, maxRisk, review, qa), dispatchPool and dispatchHosts without the removed keys still load", () => {
		const repo = makeRepo(repos);
		const overlay = join(tmp, "qa-overlay.yml");
		writeFileSync(overlay, "{}\n");
		const config = load(
			{
				recordsRepo: "/srv/records-private",
				taskAutoLand: {
					repos: [repo],
					maxRisk: "L1",
					review: { model: "glm/glm-5.4:low" },
					qa: { overlay, model: "glm/glm-5.4:low", minRisk: "L1" },
				},
				dispatchPool: { defaultAuto: true },
				dispatchHosts: { wsl: { ...HOST, workDir: "/work" } },
			},
			false,
		);
		expect(config.recordsRepo).toBe("/srv/records-private");
		expect(config.taskAutoLand?.repos).toEqual([repo]);
		expect(config.taskAutoLand?.maxRisk).toBe("L1");
		expect(config.taskAutoLand?.review?.model).toBe("glm/glm-5.4:low");
		expect(config.taskAutoLand?.qa?.overlay).toBe(overlay);
		expect(config.dispatchPool).toBeDefined();
		expect(config.dispatchHosts?.wsl?.workDir).toBe("/work");
		expect(config.dispatchHosts?.wsl).not.toHaveProperty("recordsDir");
		expect(config.dispatchHosts?.wsl).not.toHaveProperty("branchRules");
	});
});
