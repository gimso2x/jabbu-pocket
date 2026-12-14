import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { taskOriginKey } from "../src/core/origin-prefixes";
import { callDaemon } from "../src/daemon/ipc";
import { renderItemDetail, renderTaskDetail } from "../src/dashboard/detail";
import { renderDashboardPage, SCRIPT } from "../src/dashboard/html";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { startDashboardServer } from "../src/dashboard/server";
import {
	buildSnapshot,
	type DashboardSnapshot,
	type FlowChainInfo,
	type SnapshotDeps,
	type TaskInfo,
	type TurnInfo,
	taskDurationSamples,
} from "../src/dashboard/snapshot";
import { createSnapshotCache, SNAPSHOT_TTL_MS } from "../src/dashboard/snapshot-cache";
import { EVAL_MEMO_BACKSTOP_MS, TaskEvalMemo } from "../src/dashboard/task-eval-memo";
import { renderTaskWork } from "../src/dashboard/task-work-client";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { SWEEP_HEARTBEAT_FILE } from "../src/ops/heartbeat";
import { OFFSITE_STAMP_FILE } from "../src/ops/offsite";
import type { StatusReport } from "../src/ops/status";
import { openStore } from "../src/store/db";
import { acceptanceItems, docsDirOf, renderProgress, renderSpec } from "../src/tasks/docs";
import type { TaskHostOps } from "../src/tasks/host";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { emptySnapshot, stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { FakeClock } from "./helpers/fake-clock";
import { writeStampAt } from "./helpers/gates-ledger";
import { emptyStatus } from "./helpers/status-report";
import { useTempDirs } from "./helpers/tracked-temp-dir";
import { within } from "./helpers/within";

describe("dashboard", () => {
	const NOW = Date.parse("2026-11-04T00:00:00Z");
	const INBOUND_BODY = "INBOUND-BODY-must-not-leak";
	const DELIVERY_BODY = "DELIVERY-BODY-must-not-leak";
	const REPLY_TEXT = "REPLY-TEXT-must-not-leak";
	const XSS_TITLE = "<script>alert(1)</script>";
	const WORKTREE = "/srv/work/repo-t-20261104-01";

	let home: TestHome;
	let dbPath: string;
	let clock: FakeClock;

	/** A bot database with one row of everything the page shows, written through raw SQL after the schema exists. */
	function seedDatabase(): void {
		openStore({ timezone: "Asia/Seoul", path: dbPath, clock: { now: () => NOW }, redact: (text) => text }).close();
		const db = new Database(dbPath, { strict: true });
		const hour = 3_600_000;
		db.run(
			"INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES ('discord/dm/200000000000000001', 1, '/s', ?)",
			[NOW],
		);
		db.run(
			`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, thread_ref, last_event_at)
		 VALUES ('m1', 'discord/dm/200000000000000001', 1, ?, 'dispatched', ?, ?, '200000000000000001:700000000000000001', ?), ('m2', 'discord/dm/200000000000000001', 1, ?, 'pending', ?, NULL, NULL, NULL),
		        ('m3', 'discord/dm/200000000000000001', 1, ?, 'answered', ?, ?, NULL, NULL)`,
			// Every turn of the board's threads shows an 80-char masked request line; the rest of its body stays out.
			[
				`first request ${"가".repeat(80)} ${INBOUND_BODY}`,
				NOW - hour,
				NOW - hour,
				NOW - 60_000,
				"second request",
				NOW - 1_000,
				`answered request ${"나".repeat(80)} ${INBOUND_BODY}`,
				NOW - 2 * hour,
				NOW,
			],
		);
		db.run(
			`INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at)
		 VALUES ('discord/dm/200000000000000001', 'op1', 0, '200000000000000001:700000000000000001', ?, 'inflight', ?, ?)`,
			[DELIVERY_BODY, NOW, NOW],
		);
		db.run(
			`INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key, reply_text)
		 VALUES ('ap1', '300000000000000001', '700000000000000001', 'push to main', 'pending', ?, ?, 'discord/dm/200000000000000001', ?)`,
			[NOW - 1_000, NOW + hour, REPLY_TEXT],
		);
		db.run(
			`INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, created_at, updated_at)
		 VALUES ('lane-a', 'open lane', '300000000000000001:700000000000000002', 'lane/a', '/srv/a', '/s/a', 'working', ?, ?),
		        ('lane-b', 'closed lane', '300000000000000001:700000000000000003', 'lane/b', '/srv/b', '/s/b', 'closed', ?, ?)`,
			[NOW, NOW, NOW, NOW],
		);
		db.run(
			`INSERT INTO monitors (id, name, trigger_json, instruction, cursor_at, created_at, updated_at)
		 VALUES ('mon1', 'nightly', ?, '야간 점검을 한다. SECRET-INSTRUCTION', ?, ?, ?)`,
			[JSON.stringify({ kind: "at", at: "2026-11-05T00:00:00.000Z" }), NOW, NOW, NOW],
		);
		db.run(
			`INSERT INTO monitor_events (monitor_id, slot_at, stage, payload, answer, created_at, updated_at)
		 VALUES ('mon1', ?, 'delivered', 'SECRET-PAYLOAD', 'SECRET-ANSWER', ?, ?)`,
			[NOW - hour, NOW - hour, NOW - hour],
		);
		db.run(
			`INSERT INTO monitor_incidents (monitor_id, signature, status, first_at, last_at, alerted_at)
		 VALUES ('mon1', 'sig', 'alerted', ?, ?, ?)`,
			[NOW, NOW, NOW],
		);
		db.run(
			`INSERT INTO alert_incidents (scope, signature, status, count, first_at, last_at, alerted_at)
		 VALUES ('daemon', 'turn_failed', 'alerted', 3, ?, ?, ?)`,
			[NOW - hour, NOW, NOW],
		);
		const acceptance = JSON.stringify([
			{ id: "AC-1", text: "first" },
			{ id: "AC-2", text: "second xoxb-TEST-0" },
		]);
		const task = (id: string, title: string, status: string, host: string | null, closedAt: number | null) =>
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at, closed_at)
			 VALUES (?, ?, 'L2', 'discord/dm/200000000000000001', ?, ?, '/srv/work/repo', ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					id,
					title,
					`300000000000000001:${id}`,
					host,
					id === "T-20261104-01" ? WORKTREE : `/srv/work/repo-${id.toLowerCase()}`,
					`task/${id}`,
					id.toLowerCase(),
					status,
					acceptance,
					NOW - hour,
					NOW - hour,
					closedAt,
				],
			);
		task("T-20261104-01", XSS_TITLE, "working", null, null);
		task("T-20261104-02", "gone worker", "blocked", null, null);
		task("T-20261104-03", "remote worker", "working", "remote", null);
		task("T-20261103-01", "closed yesterday", "done", null, NOW - 24 * hour);
		task("T-20261020-01", "closed long ago", "done", null, NOW - 15 * 24 * hour);
		db.close();
	}

	const SPEC = `---
task: T-20261104-01
---
# 수락기준
- [x] AC-1: first
- [ ] AC-2: second xoxb-TEST-0
`;
	const PROGRESS = `---
task: T-20261104-01
status: working
updated: 2026-11-04T08:30:00+09:00
current: S2
---
# 단계
- [x] S1: one | 완료 조건: x | 증거: commit abcdef1
- [ ] S2: two xoxb-TEST-0 | 완료 조건: y | 증거:
`;
	const OUTCOME = `# T-20261104-01 Outcome 증거
## 요약
## AC-1
- commit: abcdef1 feat: first
`;

	/** Task docs of T-20261104-01 only; every other task reads as missing files. */
	const fakeHostOps = (): TaskHostOps => ({
		readBytes: async () => ({ ok: true, value: undefined }),
		async readFile(path) {
			const docs: Record<string, string> = {
				[`${WORKTREE}/docs/tasks/T-20261104-01/spec.md`]: SPEC,
				[`${WORKTREE}/docs/tasks/T-20261104-01/PROGRESS.md`]: PROGRESS,
				[`${WORKTREE}/docs/tasks/T-20261104-01/outcome.md`]: OUTCOME,
			};
			return { ok: true, value: docs[path] };
		},
		readPlan: async () => ({ ok: true, value: undefined }),
		removeRecords: async () => undefined,
		commitOnTaskBranch: async () => "ok",
		pathExists: async () => ({ ok: true, value: true }),
		createWorktree: async () => ({ ok: false, error: "read-only" }),
		removeWorktree: async () => undefined,
		writeFile: async () => ({ ok: false, error: "read-only" }),
		commitDocs: async () => ({ ok: false, error: "read-only" }),
		runCheck: async () => {
			throw new Error("the dashboard never runs checks");
		},
		headOf: async () => {
			throw new Error("the dashboard never runs checks");
		},
		branchDiff: async () => {
			throw new Error("the dashboard never reads the branch diff");
		},
	});

	interface FakeRunner {
		run: ProcessRunner;
		calls: string[][];
		/** `agent list` calls only. */
		herdrCalls(): number;
		/** The `stdoutCap` of each `agent list` call. */
		herdrCaps(): Array<number | undefined>;
	}

	/** herdr answers for the local host; the remote host answers too unless `remoteFails`; git answers a short hash. */
	function fakeRunner(options: { remoteFails?: boolean } = {}): FakeRunner {
		const calls: string[][] = [];
		const caps: Array<number | undefined> = [];
		const ok = (stdout: string): RunProcessResult => ({ code: 0, stdout, timedOut: false });
		const isAgentList = (cmd: string[]): boolean =>
			(cmd.includes("agent") || cmd.some((word) => word.includes("'agent'"))) &&
			(cmd.includes("list") || cmd.some((word) => word.includes("'list'")));
		const run: ProcessRunner = async (cmd, opts) => {
			calls.push(cmd);
			if (isAgentList(cmd)) caps.push(opts?.stdoutCap);
			if (cmd[0] === "git") return ok("abc1234\n");
			if (cmd[0] === "ssh") {
				if (options.remoteFails) return { code: 255, stdout: "", stderr: "ssh: connect refused", timedOut: false };
				return ok(
					JSON.stringify({ result: { agents: [{ name: "t-20261104-03", agent_status: "idle", pane_id: "r9" }] } }),
				);
			}
			return ok(
				JSON.stringify({
					result: {
						agents: [
							{
								name: "t-20261104-01",
								agent: "omp",
								agent_status: "working",
								cwd: WORKTREE,
								pane_id: "p7",
								terminal_title: "token xoxb-TEST-0 here",
							},
							{ name: "other", agent: "omp", agent_status: "idle", cwd: "/srv", pane_id: "p8", terminal_title: "" },
						],
					},
				}),
			);
		};
		return {
			run,
			calls,
			herdrCalls: () => calls.filter((cmd) => cmd.includes("agent") || cmd.some((w) => w.includes("'agent'"))).length,
			herdrCaps: () => [...caps],
		};
	}

	const STATUS: StatusReport = emptyStatus({
		ompVersion: "omp 9.9.9",
		origins: [
			{ originKey: "discord/dm/200000000000000001", epoch: 1, ompPid: 42, busy: true },
			{ originKey: "discord/ch/300000000000000001", epoch: 1, ompPid: null, busy: false },
		],
		ledger: { pending: 0, inflight: 1, confirmed: 5, ambiguous: 0, expired: 0 },
		inbound: { pending: 1, dispatched: 1, answered: 1, failed_notified: 0, discarded: 0, uncertain: 0 },
		monitors: { count: 1, next: null },
	});

	function deps(overrides: Partial<SnapshotDeps> = {}): SnapshotDeps & { ipcCalls: number } {
		const result = {
			ipcCalls: 0,
			homeDir: home.dir,
			repoDir: "/srv/jabbu",
			timezone: "Asia/Seoul",
			config: {
				ompExecutable: home.config.ompExecutable,
				herdr: {},
				dispatchHosts: { remote: { ssh: "remote-alias" } },
				herdrBoard: { url: "https://board.example.test/task/", api: "http://127.0.0.1:9" },
			},
			now: clock.now,
			async callDaemon() {
				result.ipcCalls += 1;
				return { ok: true, status: STATUS };
			},
			run: fakeRunner().run,
			ompVersion: async () => "omp-stub 0.0.0",
			hostOps: () => fakeHostOps(),
			fetch: (async () =>
				Response.json({
					machines: [
						{ id: "local-1", kind: "local" },
						{ id: "m-remote", name: "remote" },
					],
				})) as unknown as typeof fetch,
			...overrides,
		};
		return result;
	}

	const taskOf = (snapshot: DashboardSnapshot, id: string): TaskInfo => {
		if (!snapshot.tasks.ok) throw new Error(`tasks section failed: ${snapshot.tasks.error}`);
		const task = snapshot.tasks.items.find((item) => item.taskId === id);
		if (task === undefined) throw new Error(`no ${id}`);
		return task;
	};

	beforeEach(() => {
		home = makeHome("jabbu-dash-");
		dbPath = join(home.dir, "jabbu.db");
		clock = new FakeClock(NOW);
		seedDatabase();
	});
	afterEach(() => home.remove());

	describe("dashboard snapshot", () => {
		test("AC-3: no daemon socket → running false, daemon/tasks/turns filled from the database", async () => {
			const snapshot = await buildSnapshot(
				deps({ callDaemon: (path, request, timeoutMs) => callDaemon(path, request, timeoutMs) }),
			);
			if (!snapshot.daemon.ok) throw new Error(snapshot.daemon.error);
			expect(snapshot.daemon.running).toBe(false);
			expect(snapshot.daemon.ompVersion).toBe("omp-stub 0.0.0");
			expect(snapshot.daemon.ledger.inflight).toBe(1);
			expect(snapshot.daemon.inbound).toMatchObject({ pending: 1, dispatched: 1, answered: 1 });
			expect(snapshot.daemon.commit).toBe("abc1234");
			if (!snapshot.turns.ok) throw new Error(snapshot.turns.error);
			expect(snapshot.turns.items.map((turn) => [turn.state, turn.ageMs, turn.silentMs])).toEqual([
				["dispatched", 3_600_000, 60_000],
				["pending", 1_000, null],
			]);
			if (!snapshot.tasks.ok) throw new Error(snapshot.tasks.error);
			expect(snapshot.tasks.items.map((task) => task.taskId)).toEqual([
				"T-20261104-01",
				"T-20261104-02",
				"T-20261104-03",
				"T-20261103-01",
			]);
		});

		test.each([
			["slack", "slack/dm/D1", "D1:2.000", "slack/ch/C1/t/1.000", "C1:1.000", "C1"],
			[
				"teams",
				"teams/dm/t0123456789abcdef",
				"t0123456789abcdef:a2",
				"teams/ch/t0123456789abcdef/t/a1",
				"t0123456789abcdef:a1",
				"t0123456789abcdef",
			],
		])(
			"AC-3: leftover %s/ rows (a removed channel) in inbound, deliveries, origins and approvals do not break the snapshot and show as plain text",
			async (name, dm, dmThread, thread, threadRef, channel) => {
				const db = new Database(dbPath, { strict: true });
				for (const origin of [dm, thread]) {
					db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, '/s', ?)", [
						origin,
						NOW,
					]);
				}
				for (const [origin, ref, state] of [
					[dm, dmThread, "pending"],
					[thread, threadRef, "dispatched"],
				] as const) {
					db.run(
						`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, thread_ref)
				 VALUES (?, ?, 1, ?, ?, ?, ?)`,
						[ref, origin, `old ${name} ${origin}`, state, NOW - 500, ref],
					);
					db.run(
						`INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at)
				 VALUES (?, ?, 0, ?, 'old answer', 'confirmed', ?, ?)`,
						[origin, `${name}-op-${ref}`, ref, NOW, NOW],
					);
				}
				db.run(
					`INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key)
			 VALUES (?, ?, '1.000', 'old approval', 'pending', ?, ?, ?)`,
					[`ap-${name}`, channel, NOW - 1_000, NOW + 3_600_000, thread],
				);
				db.close();

				const snapshot = await buildSnapshot(deps());
				for (const section of [snapshot.daemon, snapshot.turns, snapshot.tasks, snapshot.approvals]) {
					expect(section.ok).toBe(true);
				}
				const turns = turnsOf(snapshot);
				const removedTurns = [...turns.values()].filter((turn) => turn.originKey.startsWith(`${name}/`));
				expect(removedTurns.map((turn) => turn.originKey).sort()).toEqual([dm, thread].sort());
				expect(removedTurns.map((turn) => turn.preview).sort()).toEqual(
					[`old ${name} ${dm}`, `old ${name} ${thread}`].sort(),
				);
				const html = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
				expect(html).toContain(`old ${name} ${dm}`);
				expect(html).not.toContain(`href="${name}://`);
			},
		);

		test("AC-4: inflight deliveries and dispatched inbound keep their state after a snapshot", async () => {
			const states = () => {
				const db = new Database(dbPath, { readonly: true });
				try {
					return {
						deliveries: db.query("SELECT delivery_id, state, redelivered FROM deliveries ORDER BY 1").all(),
						inbound: db.query("SELECT inbound_id, state FROM inbound ORDER BY 1").all(),
					};
				} finally {
					db.close();
				}
			};
			const before = states();
			expect(before.deliveries).toEqual([{ delivery_id: 1, state: "inflight", redelivered: 0 }]);
			await buildSnapshot(deps({ callDaemon: async () => Promise.reject(new Error("no daemon")) }));
			expect(states()).toEqual(before);
		});

		test("AC-5: open task rows carry AC n/m, PROGRESS status·updated, herdr state, gone and card links", async () => {
			const snapshot = await buildSnapshot(deps());
			const first = taskOf(snapshot, "T-20261104-01");
			expect(first).toMatchObject({
				acChecked: 1,
				acTotal: 2,
				stepsDone: 1,
				stepsTotal: 2,
				progress: { status: "working", updated: "2026-11-04T08:30:00+09:00", current: "S2" },
				herdr: { ok: true, status: "working" },
				link: "https://board.example.test/task/?card=p7",
			});
			// Not in the fake list → gone; the board root is linked when the pane is unknown.
			expect(taskOf(snapshot, "T-20261104-02")).toMatchObject({
				herdr: { ok: true, status: "gone" },
				link: "https://board.example.test/task/",
			});
			expect(taskOf(snapshot, "T-20261104-03")).toMatchObject({
				herdr: { ok: true, status: "idle" },
				link: "https://board.example.test/task/?card=m-remote:r9",
			});
			const closed = taskOf(snapshot, "T-20261103-01");
			expect(closed.open).toBe(false);
			expect(closed.herdr).toBeUndefined();

			const noBoard = await buildSnapshot(deps({ config: { ompExecutable: home.config.ompExecutable, herdr: {} } }));
			expect(taskOf(noBoard, "T-20261104-01").link).toBeUndefined();
		});

		test("open tasks list their acceptance items and PROGRESS steps, redacted; existing fields unchanged", async () => {
			const snapshot = await buildSnapshot(deps());
			const first = taskOf(snapshot, "T-20261104-01");
			expect(first.acceptance).toEqual([
				{ id: "AC-1", text: "first", checked: true },
				{ id: "AC-2", text: "second [REDACTED]", checked: false },
			]);
			expect(first.steps).toEqual([
				{ id: "S1", text: "one", done: true },
				{ id: "S2", text: "two [REDACTED]", done: false },
			]);
			expect(first).toMatchObject({ acChecked: 1, acTotal: 2, stepsDone: 1, stepsTotal: 2 });
			// No documents to judge (missing files) and closed tasks carry no lists.
			expect(taskOf(snapshot, "T-20261104-03").steps).toEqual([]);
			const closed = taskOf(snapshot, "T-20261103-01");
			expect([closed.acceptance, closed.steps]).toEqual([undefined, undefined]);
		});

		// qa-l low B #81: a herdr state lookup that throws costs that row its state, never the whole tasks section.
		test("a throwing herdr lookup degrades the rows' herdr state; the tasks section stays ok", async () => {
			const healthy = fakeRunner().run;
			const run: ProcessRunner = (cmd, opts) => {
				if (cmd[0] === "herdr") throw new Error("herdr exploded");
				return healthy(cmd, opts);
			};
			const snapshot = await buildSnapshot(deps({ run }));
			expect(snapshot.tasks.ok).toBe(true);
			expect(taskOf(snapshot, "T-20261104-01").herdr).toMatchObject({ ok: false });
			expect(taskOf(snapshot, "T-20261104-03").herdr).toEqual({ ok: true, status: "idle" });
		});

		test("AC-6: a failing herdr host is only that host's ok:false; tasks and daemon stay ok", async () => {
			const snapshot = await buildSnapshot(deps({ run: fakeRunner({ remoteFails: true }).run }));
			if (!snapshot.herdr.ok) throw new Error(snapshot.herdr.error);
			const hosts = Object.fromEntries(snapshot.herdr.hosts.map((host) => [host.host, host]));
			expect(hosts.local?.ok).toBe(true);
			expect(hosts.remote).toMatchObject({ ok: false });
			expect(snapshot.tasks.ok).toBe(true);
			expect(snapshot.daemon.ok).toBe(true);
			expect(taskOf(snapshot, "T-20261104-03").herdr?.ok).toBe(false);
			if (hosts.local?.ok !== true) throw new Error("local host failed");
			expect(hosts.local.agents.find((agent) => agent.name === "t-20261104-01")).toMatchObject({
				taskId: "T-20261104-01",
				paneId: "p7",
				terminalTitle: "token [REDACTED] here",
			});
		});

		test("a herdr pane never takes the id of a closed TASK that reused its agent name", async () => {
			const db = new Database(dbPath, { strict: true });
			// The closed row keeps the agent's oldest rowid: without the open-only
			// filter the pane below would read its id.
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at, closed_at)
			 VALUES ('T-20261103-02', 'closed reuse', 'L2', 'discord/dm/200000000000000001', '300000000000000001:T-20261103-02',
			 NULL, '/srv/work/repo', '/srv/work/repo-t-20261103-02', 'task/t-20261103-02', 't-20261104-01', 'done',
			 '[]', ?, ?, ?)`,
				[NOW - 2 * 3_600_000, NOW - 2 * 3_600_000, NOW - 24 * 3_600_000],
			);
			db.run("DELETE FROM tasks WHERE task_id = 'T-20261104-01'");
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at, closed_at)
			 VALUES ('T-20261104-01', 'xoxb-TEST-0 title', 'L2', 'discord/dm/200000000000000001', '300000000000000001:T-20261104-01',
			 NULL, '/srv/work/repo', ?, 'task/t-20261104-01', 't-20261104-01', 'working',
			 '[]', ?, ?, NULL)`,
				[WORKTREE, NOW - 3_600_000, NOW - 3_600_000],
			);
			db.close();

			const snapshot = await buildSnapshot(deps());
			if (!snapshot.herdr.ok) throw new Error(snapshot.herdr.error);
			const hosts = Object.fromEntries(snapshot.herdr.hosts.map((host) => [host.host, host]));
			if (hosts.local?.ok !== true) throw new Error("local host failed");
			expect(hosts.local.agents.find((agent) => agent.name === "t-20261104-01")).toMatchObject({
				taskId: "T-20261104-01",
			});
		});

		test("AC-7: message bodies past the request line, approval replies, monitor payloads and instruction tails never reach the JSON", async () => {
			const json = JSON.stringify(await buildSnapshot(deps()));
			for (const secret of [
				INBOUND_BODY,
				DELIVERY_BODY,
				REPLY_TEXT,
				"SECRET-PAYLOAD",
				"SECRET-ANSWER",
				"SECRET-INSTRUCTION",
			]) {
				expect(json).not.toContain(secret);
			}
			const snapshot = JSON.parse(json) as DashboardSnapshot;
			expect(snapshot.approvals.ok && snapshot.approvals.items[0]?.summary).toBe("push to main");
			// Of the instruction only its first sentence: the rest is read through api/monitor/detail.
			expect(snapshot.monitors.ok && snapshot.monitors.items[0]).toEqual({
				id: "mon1",
				name: "nightly",
				kind: "at",
				schedule: "한 번 · 11-05 09:00",
				cron: null,
				summary: "야간 점검을 한다.",
				destination: "오너 DM",
				copyTo: null,
				model: null,
				thinking: null,
				deliver: "turn",
				overlap: "queue",
				files: [],
				nextFireAt: "2026-11-05T09:00:00+09:00",
				lastStage: "delivered",
				lastAt: "2026-11-04T08:00:00+09:00",
				openIncidents: 1,
				recent: [{ stage: "delivered", manual: false, at: "2026-11-04T08:00:00+09:00" }],
				lastRun: {
					stage: "delivered",
					at: "2026-11-04T08:00:00+09:00",
					slotAt: "2026-11-04T08:00:00+09:00",
					durationMs: 0,
					attempts: 0,
					manual: false,
				},
				scheduledRun: true,
				originKey: "monitor/mon1",
				running: false,
				failStreak: 0,
				stats: { days: 30, delivered: 1, quiet: 0, failed: 0, skipped: 0, medianMs: 0 },
			});
			expect(snapshot.lanes.ok && snapshot.lanes.items.map((lane) => lane.name)).toEqual(["lane-a"]);
			expect(snapshot.alerts.ok && snapshot.alerts.items).toEqual([
				{
					scope: "daemon",
					signature: "turn_failed",
					count: 3,
					lastAt: "2026-11-04T09:00:00+09:00",
					incidentId: 1,
					firstAt: "2026-11-04T08:00:00+09:00",
					status: "alerted",
				},
			]);
		});

		test("AC-9: within 10 s one IPC and one herdr list per host; after 10 s they are asked again", async () => {
			const runner = fakeRunner();
			const d = deps({ run: runner.run, config: { ompExecutable: home.config.ompExecutable, herdr: {} } });
			const snapshot = createSnapshotCache(() => buildSnapshot(d), clock.now);
			const [a, b] = await Promise.all([snapshot(), snapshot()]);
			expect(a).toBe(b);
			expect(d.ipcCalls).toBe(1);
			expect(runner.herdrCalls()).toBe(1);
			clock.t += 9_999;
			await snapshot();
			expect(d.ipcCalls).toBe(1);
			expect(runner.herdrCalls()).toBe(1);
			clock.t += 1;
			await snapshot();
			expect(d.ipcCalls).toBe(2);
			expect(runner.herdrCalls()).toBe(2);
		});

		test("the dashboard's agent list is collected with the 1 MB cap", async () => {
			const runner = fakeRunner();
			const d = deps({ run: runner.run, config: { ompExecutable: home.config.ompExecutable, herdr: {} } });
			await buildSnapshot(d);
			expect(runner.herdrCaps()).toEqual([1_000_000]); // must match HERDR_LIST_STDOUT_CAP in dispatch/omp.ts
		});
	});

	const LONG_TAIL = "TAIL-MUST-NOT-SHOW";
	const MASKED_BODY = "첫 줄\n둘째 줄   xoxb-TEST-0 sk-TESTKEY123 [첨부: /home/x/media/inbound/a.png (image/png)] 끝";

	/** Open turns of every kind next to the seeded ones (ids 4..12, in this order). */
	function seedTurns(): void {
		const db = new Database(dbPath, { strict: true });
		for (const origin of ["discord/ch/300000000000000009", "monitor/mon1", "discord/dm/200000000000000002"]) {
			db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, '/s', ?)", [origin, NOW]);
		}
		const add = (id: string, origin: string, text: string, state: string, thread: string | null) =>
			db.run(
				`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, thread_ref)
			 VALUES (?, ?, 1, ?, ?, ?, ?)`,
				[id, origin, text, state, NOW - 500, thread],
			);
		add(
			"slash:300000000000000009:aa",
			"discord/ch/300000000000000009",
			"/new-jabbu",
			"pending",
			"300000000000000009:-",
		); // 4
		add(
			"300000000000000009:700000000000000002",
			"discord/ch/300000000000000009",
			"/new-jabbu",
			"pending",
			"300000000000000009:700000000000000002",
		); // 5
		add("monitor:mon1:1", "monitor/mon1", "SECRET-MONITOR-PROMPT", "dispatched", null); // 6
		add(
			"300000000000000009:700000000000000003",
			"discord/ch/300000000000000009",
			"  [자동 후속] apply 결과 ok. 영수증을 읽고 보고",
			"pending",
			"300000000000000009:700000000000000003",
		); // 7
		add(
			"300000000000000009:700000000000000004",
			"discord/ch/300000000000000009",
			"/followup-jabbu 이어서  해 줘",
			"pending",
			"300000000000000009:700000000000000004",
		); // 8
		add(
			"200000000000000002:700000000000000005",
			"discord/dm/200000000000000002",
			MASKED_BODY,
			"pending",
			"200000000000000002:-",
		); // 9
		add(
			"200000000000000002:700000000000000006",
			"discord/dm/200000000000000002",
			`${"A".repeat(100)}${LONG_TAIL}`,
			"pending",
			"200000000000000002:700000000000000006",
		); // 10
		db.close();
	}

	const turnsOf = (snapshot: DashboardSnapshot): Map<number, TurnInfo> => {
		if (!snapshot.turns.ok) throw new Error(`turns section failed: ${snapshot.turns.error}`);
		return new Map(snapshot.turns.items.map((turn) => [turn.inboundId, turn]));
	};
	const withStatus = (status: Partial<StatusReport>): Partial<SnapshotDeps> => ({
		callDaemon: async () => ({ ok: true, status: { ...STATUS, ...status } }),
	});
	const DRAIN = { drain: { turns: 2, hostTools: 0, approvals: 0 } };
	const FROZEN = { frozen: { since: "2026-11-04T00:00:00.000Z", reason: "maintenance", by: "cli" } };

	describe("dashboard turn context", () => {
		beforeEach(seedTurns);

		test("AC-1: every turn row carries kind·preview·waitReason·blocksRestart·topLevel next to the old fields", async () => {
			const snapshot = await buildSnapshot(deps());
			if (!snapshot.turns.ok) throw new Error(snapshot.turns.error);
			expect(snapshot.turns.items).toHaveLength(9);
			for (const turn of snapshot.turns.items) {
				for (const key of [
					"inboundId",
					"originKey",
					"threadRef",
					"state",
					"createdAt",
					"ageMs",
					"silentMs",
					"stalled",
					"kind",
					"preview",
					"waitReason",
					"blocksRestart",
					"topLevel",
				]) {
					expect(Object.hasOwn(turn, key)).toBe(true);
				}
			}
			expect(turnsOf(snapshot).get(1)).toMatchObject({
				inboundId: 1,
				originKey: "discord/dm/200000000000000001",
				threadRef: "200000000000000001:700000000000000001",
				state: "dispatched",
				createdAt: "2026-11-04T08:00:00+09:00",
				ageMs: 3_600_000,
				silentMs: 60_000,
			});
		});

		test("AC-2: slash and /command rows are commands, monitor rows have no preview, [자동 후속] is auto", async () => {
			const turns = turnsOf(await buildSnapshot(deps()));
			const pick = (id: number) => [turns.get(id)?.kind, turns.get(id)?.preview];
			expect(pick(4)).toEqual(["command", "/new-jabbu"]);
			expect(pick(5)).toEqual(["command", "/new-jabbu"]);
			expect(pick(6)).toEqual(["monitor", null]);
			expect(turns.get(7)?.kind).toBe("auto");
			expect(turns.get(7)?.preview).toBe("[자동 후속] apply 결과 ok. 영수증을 읽고 보고");
			expect(pick(8)).toEqual(["command", "/followup-jabbu 이어서 해 줘"]);
			expect(pick(2)).toEqual(["message", "second request"]);
			expect(turns.get(9)?.kind).toBe("message");
			expect([turns.get(4)?.slash, turns.get(5)?.slash]).toEqual([true, false]);
			expect([turns.get(4)?.topLevel, turns.get(5)?.topLevel, turns.get(9)?.topLevel, turns.get(6)?.topLevel]).toEqual([
				true,
				false,
				true,
				false,
			]);
		});

		test("AC-3: the preview is masked, one line, attachments folded, 80 chars at most", async () => {
			const snapshot = await buildSnapshot(deps());
			const turns = turnsOf(snapshot);
			expect(turns.get(9)?.preview).toBe("첫 줄 둘째 줄 [REDACTED] [REDACTED] [첨부] 끝");
			const long = turns.get(10)?.preview ?? "";
			expect([...long]).toHaveLength(80);
			expect(long).toBe(`${"A".repeat(79)}…`);
			expect([...(turns.get(1)?.preview ?? "")]).toHaveLength(80);
			const html = [
				renderDashboardMain(snapshot, undefined, NOW, { view: "turns" }),
				renderItemDetail(snapshot, "turns", "9"),
			].join("");
			const json = JSON.stringify(snapshot);
			for (const leak of ["xoxb-TEST-0", "sk-TESTKEY123", LONG_TAIL, "/home/x/media", "SECRET-MONITOR-PROMPT"]) {
				expect(json).not.toContain(leak);
				expect(html).not.toContain(leak);
			}
			expect(html).toContain("첫 줄 둘째 줄 [REDACTED] [REDACTED] [첨부] 끝");
		});

		test("AC-4: waitReason follows drain > freeze > followup > behind > queued; drain marks the running turns", async () => {
			const reasons = (turns: Map<number, TurnInfo>) =>
				[...turns.values()].map((turn) => [turn.inboundId, turn.waitReason, turn.blocksRestart]);
			expect(reasons(turnsOf(await buildSnapshot(deps())))).toEqual([
				[1, null, false],
				[2, "behind", false],
				[4, "queued", false],
				[5, "queued", false],
				[6, null, false],
				[7, "queued", false],
				[8, "followup", false],
				[9, "queued", false],
				[10, "queued", false],
			]);
			const frozen = turnsOf(await buildSnapshot(deps(withStatus(FROZEN))));
			expect([...frozen.values()].filter((t) => t.state === "pending").every((t) => t.waitReason === "frozen")).toBe(
				true,
			);
			expect(reasons(turnsOf(await buildSnapshot(deps(withStatus({ ...DRAIN, ...FROZEN })))))).toEqual([
				[1, null, true],
				[2, "restart", false],
				[4, "restart", false],
				[5, "restart", false],
				[6, null, true],
				[7, "restart", false],
				[8, "restart", false],
				[9, "restart", false],
				[10, "restart", false],
			]);
		});

		test("AC-4: a drain known only from the sweep heartbeat counts too", async () => {
			writeFileSync(join(home.dir, SWEEP_HEARTBEAT_FILE), `ts=${new Date(NOW).toISOString()} loop_ms=1 draining=1\n`);
			const turns = turnsOf(await buildSnapshot(deps()));
			expect([turns.get(2)?.waitReason, turns.get(1)?.blocksRestart]).toEqual(["restart", true]);
		});

		test("a sweep heartbeat stamped far in the future reads as no heartbeat", async () => {
			writeFileSync(
				join(home.dir, SWEEP_HEARTBEAT_FILE),
				`ts=${new Date(NOW + 2 * 60 * 60_000).toISOString()} loop_ms=1\n`,
			);
			const snapshot = await buildSnapshot(deps());
			expect(snapshot.daemon.ok).toBe(true);
			if (snapshot.daemon.ok) expect(snapshot.daemon.heartbeat).toBeUndefined();
			expect(renderDashboardMain(snapshot, undefined, NOW, { view: "system" })).toContain(
				"하트비트 기록이 아직 없어요",
			);
		});

		test("a sweep heartbeat a few minutes in the future still counts", async () => {
			writeFileSync(join(home.dir, SWEEP_HEARTBEAT_FILE), `ts=${new Date(NOW + 5 * 60_000).toISOString()} loop_ms=1\n`);
			const snapshot = await buildSnapshot(deps());
			expect(snapshot.daemon.ok).toBe(true);
			if (snapshot.daemon.ok) expect(snapshot.daemon.heartbeat).toBeDefined();
		});

		test("a backup stamp far in the future reads as no backup, and the card agrees with the gate (r52 F2)", async () => {
			writeStampAt(home.dir, new Date(NOW + 2 * 60 * 60_000));
			const snapshot = await buildSnapshot(deps());
			expect(snapshot.backup.ok).toBe(true);
			if (snapshot.backup.ok) expect(snapshot.backup.local).toBeUndefined();
			const gates = snapshot.gates.ok ? snapshot.gates.items : [];
			expect(gates.find((gate) => gate.name === "backup_age")).toMatchObject({
				state: "open",
				detail: "ts_in_future",
			});
			const html = renderDashboardMain(snapshot, undefined, NOW, { view: "system" });
			expect(html).toContain('class="sys-card is-bad" data-card="backup"');
			expect(html).toContain(">기록 없음<");
		});

		test("a backup stamp a few minutes in the future still counts (r52 F2)", async () => {
			writeStampAt(home.dir, new Date(NOW + 5 * 60_000));
			const snapshot = await buildSnapshot(deps());
			expect(snapshot.backup.ok).toBe(true);
			if (snapshot.backup.ok) {
				expect(snapshot.backup.local).toBeDefined();
				expect(snapshot.backup.local?.ageMs).toBe(-5 * 60_000);
			}
		});

		test("an offsite stamp far in the future reads as no offsite stamp (r52 F2)", async () => {
			mkdirSync(join(home.dir, "backups"), { recursive: true });
			writeFileSync(
				join(home.dir, "backups", OFFSITE_STAMP_FILE),
				`ts=${new Date(NOW + 2 * 60 * 60_000).toISOString()}\n`,
			);
			const withOffsite = deps();
			withOffsite.config = { ...withOffsite.config, offsite: { ssh: "remote-alias", remoteDir: "/srv/backups" } };
			const snapshot = await buildSnapshot(withOffsite);
			expect(snapshot.backup.ok).toBe(true);
			if (snapshot.backup.ok) expect(snapshot.backup.offsite).toBeUndefined();
			const gates = snapshot.gates.ok ? snapshot.gates.items : [];
			expect(gates.find((gate) => gate.name === "offsite_age")).toMatchObject({
				state: "open",
				detail: "ts_in_future",
			});
		});

		test("AC-5: a failed daemon section still serves 200 and judges turns without drain or freeze", async () => {
			const failing = deps({
				callDaemon: async () => Promise.reject(new Error("no daemon")),
				ompVersion: async () => Promise.reject(new Error("omp missing")),
			});
			const server = startDashboardServer({ port: 0, hostname: "127.0.0.1", snapshot: () => buildSnapshot(failing) });
			try {
				const response = await fetch(`http://127.0.0.1:${server.port}/api/snapshot`);
				expect(response.status).toBe(200);
				const body = (await response.json()) as DashboardSnapshot;
				expect(body.daemon.ok).toBe(false);
				expect(body.turns.ok).toBe(true);
				const turns = turnsOf(body);
				expect([
					turns.get(1)?.blocksRestart,
					turns.get(2)?.waitReason,
					turns.get(8)?.waitReason,
					turns.get(9)?.waitReason,
				]).toEqual([false, "behind", "followup", "queued"]);
			} finally {
				server.stop(true);
			}
		});

		test("AC-6: thread cards show the first request as title, kind·place, the last turn's wait reason, and the drain line only while draining", async () => {
			const draining = await buildSnapshot(deps(withStatus(DRAIN)));
			const html = renderDashboardMain(draining, undefined, NOW, { view: "turns" });
			expect(html).toContain('<p class="card-title">/new-jabbu</p>');
			expect(html).toContain('<p class="card-title">첫 줄 둘째 줄 [REDACTED] [REDACTED] [첨부] 끝</p>');
			expect(html).toContain('<p class="card-title">nightly</p>');
			for (const label of [
				"대화",
				"명령",
				"모니터",
				"재시작 대기",
				"재시작이 기다리는 턴",
				"Discord 300000000000000009 채널 메인",
				"DM",
			]) {
				expect(html).toContain(`>${label}<`);
			}
			expect(html).toContain("진행 중인 턴 2개가 끝나면 재시작해요 (가장 오래된 턴 경과 1시간 0분)");
			expect(html).toContain("그동안 들어온 요청은 재시작 후 처리돼요.");
			const detail = renderItemDetail(draining, "turns", "4");
			for (const fact of ["명령", "재시작 대기", "/new-jabbu", "/followup-jabbu 이어서 해 줘"])
				expect(detail).toContain(fact);

			const calm = await buildSnapshot(deps());
			const plain = renderDashboardMain(calm, undefined, NOW, { view: "turns" });
			expect(plain).not.toContain("재시작 준비 중");
			expect(plain).not.toContain("재시작이 기다리는 턴");
			for (const label of ["앞 턴 대기", "전달 대기", "팔로업 대기"]) expect(plain).toContain(`>${label}<`);
			const frozen = renderDashboardMain(await buildSnapshot(deps(withStatus(FROZEN))), undefined, NOW, {
				view: "turns",
			});
			expect(frozen).toContain(">동결 중<");

			// The shipped client renderer draws the same turn view.
			const script = SCRIPT;
			const clientRender = new Function("document", "setInterval", `${script}\nreturn renderDashboardMain;`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as typeof renderDashboardMain;
			expect(clientRender(draining, undefined, NOW, { view: "turns" })).toBe(html);
		});
	});

	describe("dashboard server", () => {
		let stop: (() => void) | undefined;
		afterEach(() => stop?.());

		async function serve(snapshot: () => Promise<DashboardSnapshot>, allowedHosts?: string[]): Promise<string> {
			const server = startDashboardServer({
				port: 0,
				hostname: "127.0.0.1",
				...(allowedHosts === undefined ? {} : { allowedHosts }),
				snapshot,
			});
			stop = () => server.stop(true);
			return `http://127.0.0.1:${server.port}`;
		}

		test("AC-2: other methods are 405, unknown paths 404; HEAD and prefixed paths are served", async () => {
			const base = await serve(() => buildSnapshot(deps()));
			const post = await fetch(`${base}/api/snapshot`, { method: "POST" });
			expect(post.status).toBe(405);
			expect(post.headers.get("allow")).toBe("GET, HEAD");
			expect((await fetch(`${base}/nope`)).status).toBe(404);
			expect((await fetch(`${base}/api/snapshot`, { method: "HEAD" })).status).toBe(200);
			expect(await (await fetch(`${base}/jabbu/healthz`)).text()).toBe("ok");
			const prefixed = await fetch(`${base}/jabbu/`);
			expect(prefixed.headers.get("content-type")).toContain("text/html");
		});

		// `fetch` cannot set `Host`; Bun.connect sends the raw request line and headers we want.
		async function raw(
			base: string,
			path: string,
			headers: Record<string, string>,
		): Promise<{ status: number; text: string }> {
			const port = Number(new URL(base).port);
			const head = Object.entries(headers)
				.map(([k, v]) => `${k}: ${v}\r\n`)
				.join("");
			let text = "";
			const done = Promise.withResolvers<void>();
			const socket = await Bun.connect({
				hostname: "127.0.0.1",
				port,
				socket: {
					open(s) {
						s.write(`GET ${path} HTTP/1.1\r\n${head}Connection: close\r\n\r\n`);
					},
					data(_s, chunk) {
						text += chunk.toString();
					},
					close() {
						done.resolve();
					},
				},
			});
			await done.promise;
			socket.end();
			return { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1]), text };
		}

		test("Host check: loopback names pass, any other Host is 421 (DNS rebinding)", async () => {
			const base = await serve(() => buildSnapshot(deps()));
			for (const host of ["127.0.0.1", "localhost", "[::1]", `127.0.0.1:${new URL(base).port}`, "LOCALHOST:7331"]) {
				expect((await raw(base, "/api/snapshot", { Host: host })).status).toBe(200);
			}
			for (const host of [
				"evil.example",
				`evil.example:${new URL(base).port}`,
				"127.0.0.1.evil.example",
				"localhost.evil.example",
				"[::1",
				"",
			]) {
				const answer = await raw(base, "/api/snapshot", { Host: host });
				expect(answer.status).toBe(421);
				expect(answer.text).not.toContain("tasks");
			}
			expect((await raw(base, "/healthz", { Host: "evil.example" })).status).toBe(421);
		});

		test("Host check: allowedHosts adds a tunnel's public name, case-insensitively, and nothing else", async () => {
			const base = await serve(() => buildSnapshot(deps()), ["Jabbu.Example.com"]);
			expect((await raw(base, "/api/snapshot", { Host: "jabbu.example.com" })).status).toBe(200);
			expect((await raw(base, "/api/snapshot", { Host: "JABBU.example.com:443" })).status).toBe(200);
			expect((await raw(base, "/api/snapshot", { Host: "other.example.com" })).status).toBe(421);
			expect((await raw(base, "/api/snapshot", { Host: "jabbu.example.com.evil.example" })).status).toBe(421);
		});

		test("Sec-Fetch-Site: a cross-site script request is 403, a cross-site link click and same-origin reads pass", async () => {
			const base = await serve(() => buildSnapshot(deps()));
			const host = "127.0.0.1";
			expect(
				(await raw(base, "/api/snapshot", { Host: host, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "cors" }))
					.status,
			).toBe(403);
			expect((await raw(base, "/api/snapshot", { Host: host, "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
			expect(
				(await raw(base, "/", { Host: host, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" })).status,
			).toBe(200);
			expect(
				(await raw(base, "/api/snapshot", { Host: host, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors" }))
					.status,
			).toBe(200);
		});

		test("AC-6: /api/snapshot is 200 while one herdr host fails", async () => {
			const base = await serve(() => buildSnapshot(deps({ run: fakeRunner({ remoteFails: true }).run })));
			const response = await fetch(`${base}/api/snapshot`);
			expect(response.status).toBe(200);
			const body = (await response.json()) as DashboardSnapshot;
			expect(body.herdr.ok && body.herdr.hosts.map((host) => [host.host, host.ok])).toEqual([
				["local", true],
				["remote", false],
			]);
			expect([body.tasks.ok, body.daemon.ok]).toEqual([true, true]);
		});

		test("AC-7: a <script> task title is escaped in the page; the client renderer draws the same markup", async () => {
			const snapshot = await buildSnapshot(deps());
			const base = await serve(async () => snapshot);
			const html = await (await fetch(`${base}/`)).text();
			expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
			expect(html).not.toContain(XSS_TITLE);
			expect(SCRIPT).toContain('fetch("api/snapshot?view="');
			expect(html).toBe(renderDashboardPage(snapshot));
			// The shipped inline script must parse as served and its renderer must draw what the server drew.
			const script = SCRIPT;
			const fakeDocument = { getElementById: () => ({}) };
			const clientRender = new Function("document", "setInterval", `${script}\nreturn renderDashboardMain;`)(
				fakeDocument,
				() => 0,
			) as typeof renderDashboardMain;
			expect(clientRender(snapshot)).toBe(renderDashboardMain(snapshot));
		});

		test("page is / and a one-segment prefix only; api·healthz-prefixed or deeper slash paths are 404", async () => {
			const base = await serve(() => buildSnapshot(deps()));
			for (const path of ["/", "/task/"]) {
				const response = await fetch(`${base}${path}`);
				expect([path, response.status, response.headers.get("content-type")]).toEqual([
					path,
					200,
					"text/html; charset=utf-8",
				]);
			}
			for (const path of ["/api/", "/api/board/", "/healthz/", "/a/b/"]) {
				const response = await fetch(`${base}${path}`);
				expect([path, response.status]).toEqual([path, 404]);
			}
			const snapshot = await fetch(`${base}/task/api/snapshot`);
			expect([snapshot.status, snapshot.headers.get("content-type")]).toEqual([200, "application/json; charset=utf-8"]);
			expect(await (await fetch(`${base}/task/healthz`)).text()).toBe("ok");
		});
	});

	const MINUTE = 60_000;

	/** Two dispatched turns past the starvation limit (one on a live approval) and one 9 minutes quiet. */
	function seedStalls(): { silentEvent: number; quiet: number; approved: number } {
		const db = new Database(dbPath, { strict: true });
		for (const origin of [
			"discord/ch/300000000000000007",
			"discord/ch/300000000000000008",
			"discord/ch/300000000000000006",
		]) {
			db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, '/s', ?)", [origin, NOW]);
		}
		const add = (id: string, origin: string, dispatchedAt: number, lastEventAt: number | null): number =>
			Number(
				db.run(
					`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, thread_ref, last_event_at)
				 VALUES (?, ?, 1, 'work', 'dispatched', ?, ?, ?, ?)`,
					[
						id,
						origin,
						dispatchedAt - MINUTE,
						dispatchedAt,
						`${origin.slice(origin.lastIndexOf("/") + 1)}:${id}`,
						lastEventAt,
					],
				).lastInsertRowid,
			);
		const ids = {
			silentEvent: add("700000000000000007", "discord/ch/300000000000000007", NOW - 11 * MINUTE, null),
			quiet: add("700000000000000008", "discord/ch/300000000000000008", NOW - 20 * MINUTE, NOW - 9 * MINUTE),
			approved: add("700000000000000006", "discord/ch/300000000000000006", NOW - 11 * MINUTE, null),
		};
		db.run(
			`INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key)
		 VALUES ('ap6', '300000000000000006', '700000000000000061', 'deploy', 'pending', ?, ?, 'discord/ch/300000000000000006')`,
			[NOW - MINUTE, NOW + 60 * MINUTE],
		);
		db.close();
		return ids;
	}

	describe("dashboard review fixes", () => {
		test("a build past buildTimeoutMs rejects; a later call while it still runs shares it, and pending clears only after it settles (r48 W-F4)", async () => {
			const good = await buildSnapshot(deps());
			let builds = 0;
			let resolveFirst: (snapshot: DashboardSnapshot) => void = () => undefined;
			const firstBuild = new Promise<DashboardSnapshot>((resolve) => {
				resolveFirst = resolve;
			});
			const cache = createSnapshotCache(
				() => {
					builds += 1;
					return builds === 1 ? firstBuild : Promise.resolve(good);
				},
				clock.now,
				SNAPSHOT_TTL_MS,
				50,
			);
			const outcome = (promise: Promise<DashboardSnapshot>) =>
				promise.then(
					() => "resolved",
					(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
				);
			expect(await within(outcome(cache()), 2_000, "the hung build")).toStartWith("rejected:");
			expect(await within(outcome(cache()), 2_000, "the shared build")).toStartWith("rejected:");
			expect(builds).toBe(1);
			resolveFirst(good);
			expect(await within(cache(), 2_000, "the settled build")).toBe(good);
			expect(builds).toBe(1);
		});

		test("a failed build is remembered for the TTL: reads inside it get the same rejection, and only after it may one rebuild start (r67 F6)", async () => {
			const good = await buildSnapshot(deps());
			let builds = 0;
			const cache = createSnapshotCache(
				() => {
					builds += 1;
					if (builds === 1) return Promise.reject(new Error("boom"));
					return Promise.resolve(good);
				},
				clock.now,
				SNAPSHOT_TTL_MS,
				50,
			);
			await expect(within(cache(), 2_000, "the failed build")).rejects.toThrow("boom");
			// Inside the TTL the failure is remembered, not rebuilt: the same rejection, no new build.
			await expect(within(cache(), 2_000, "the remembered failure")).rejects.toThrow("boom");
			expect(builds).toBe(1);
			// After the TTL one rebuild is allowed, and a success clears the remembered failure.
			clock.advance(SNAPSHOT_TTL_MS + 1);
			expect(await within(cache(), 2_000, "the retry build")).toBe(good);
			expect(builds).toBe(2);
		});

		test("a broken acceptance_json or notices_json row keeps the tasks section ok, with defaults and an error", async () => {
			const db = new Database(dbPath, { strict: true });
			db.run("DELETE FROM tasks WHERE task_id IN ('T-20261104-03', 'T-20261020-01')");
			db.run("UPDATE tasks SET acceptance_json = '{not json' WHERE task_id = 'T-20261104-02'");
			db.close();
			const snapshot = await buildSnapshot(deps());
			if (!snapshot.tasks.ok) throw new Error(`tasks section failed: ${snapshot.tasks.error}`);
			expect(snapshot.tasks.items.map((task) => task.taskId).sort()).toEqual([
				"T-20261103-01",
				"T-20261104-01",
				"T-20261104-02",
			]);
			const broken = taskOf(snapshot, "T-20261104-02");
			expect(broken.acTotal).toBe(0);
			expect(broken.acceptance ?? []).toEqual([]);
			expect(broken.error).toContain("acceptance_json");
			expect(taskOf(snapshot, "T-20261104-01")).toMatchObject({ acTotal: 2, acChecked: 1 });
			expect(taskOf(snapshot, "T-20261104-01").error).toBeUndefined();
			expect(taskOf(snapshot, "T-20261103-01").error).toBeUndefined();

			const again = new Database(dbPath, { strict: true });
			again.run(
				"UPDATE tasks SET acceptance_json = (SELECT acceptance_json FROM tasks WHERE task_id = 'T-20261104-01'), notices_json = '{not json' WHERE task_id = 'T-20261104-02'",
			);
			again.run("UPDATE tasks SET notices_json = '[1]' WHERE task_id = 'T-20261103-01'");
			again.close();
			const later = await buildSnapshot(deps());
			if (!later.tasks.ok) throw new Error(`tasks section failed: ${later.tasks.error}`);
			expect(later.tasks.items).toHaveLength(3);
			expect(taskOf(later, "T-20261104-02").acTotal).toBe(2);
			expect(taskOf(later, "T-20261104-02").error).toContain("notices_json");
			expect(taskOf(later, "T-20261103-01").error).toContain("notices_json");
		});

		test("one /api/machines fetch per snapshot serves every open TASK's card link", async () => {
			let fetches = 0;
			const base = fakeRunner();
			const run: ProcessRunner = async (cmd, opts) => {
				const result = await base.run(cmd, opts);
				if (cmd.join(" ") !== "herdr agent list") return result;
				const parsed = JSON.parse(result.stdout) as { result: { agents: unknown[] } };
				parsed.result.agents.push({ name: "t-20261104-02", agent: "omp", agent_status: "idle", pane_id: "p9" });
				return { ...result, stdout: JSON.stringify(parsed) };
			};
			const snapshot = await buildSnapshot(
				deps({
					run,
					fetch: (async () => {
						fetches += 1;
						return Response.json({
							machines: [
								{ id: "local-1", kind: "local" },
								{ id: "m-remote", name: "remote" },
							],
						});
					}) as unknown as typeof fetch,
				}),
			);
			expect(["T-20261104-01", "T-20261104-02", "T-20261104-03"].map((id) => [id, taskOf(snapshot, id).link])).toEqual([
				["T-20261104-01", "https://board.example.test/task/?card=p7"],
				["T-20261104-02", "https://board.example.test/task/?card=p9"],
				["T-20261104-03", "https://board.example.test/task/?card=m-remote:r9"],
			]);
			expect(fetches).toBe(1);
		});

		test("stalled follows inbound_starved: COALESCE(last_event_at, dispatched_at) past 10 min, not on a live approval", async () => {
			const ids = seedStalls();
			const turns = turnsOf(await buildSnapshot(deps()));
			expect(turns.get(ids.silentEvent)).toMatchObject({ stalled: true, silentMs: 11 * MINUTE });
			expect(turns.get(ids.quiet)).toMatchObject({ stalled: false, silentMs: 9 * MINUTE });
			expect(turns.get(ids.approved)).toMatchObject({ stalled: false, silentMs: 11 * MINUTE });
			// A pending turn has no silence yet.
			expect([...turns.values()].filter((turn) => turn.state === "pending").map((turn) => turn.silentMs)).toEqual([
				null,
			]);

			const db = new Database(dbPath, { strict: true });
			db.run(
				`INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key)
			 VALUES ('ap7', '300000000000000007', '700000000000000071', 'push', 'pending', ?, ?, 'discord/ch/300000000000000007')`,
				[NOW - MINUTE, NOW + 60 * MINUTE],
			);
			db.close();
			expect(turnsOf(await buildSnapshot(deps())).get(ids.silentEvent)?.stalled).toBe(false);

			const expire = new Database(dbPath, { strict: true });
			expire.run("UPDATE approvals SET expires_at = ? WHERE approval_id = 'ap7'", [NOW - 1]);
			expire.close();
			expect(turnsOf(await buildSnapshot(deps())).get(ids.silentEvent)?.stalled).toBe(true);
		});

		test("only the stalled thread gets 정체; the page script has copy failure, refresh→sync and the modal Tab trap", async () => {
			seedStalls();
			const snapshot = await buildSnapshot(deps());
			const html = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
			const stalledCards = html
				.split('<article class="card')
				.slice(1)
				.filter((card) => card.includes(">정체<"))
				.map((card) => /data-row="([^"]+)"/.exec(card)?.[1]);
			expect(stalledCards).toEqual(["discord/ch/300000000000000007"]);

			const source = await Bun.file(join(import.meta.dir, "..", "src", "dashboard", "html.ts")).text();
			expect(source).not.toContain("STALL_MS");

			const script = SCRIPT;
			const copy = /const copyText = async[\s\S]*?\n\t};/.exec(script)?.[0] ?? "";
			expect(copy).toContain("복사 실패");
			const refresh = /async function refresh\(\) \{([\s\S]*?)\} catch/.exec(script)?.[1] ?? "";
			expect(refresh).toMatch(/drawDetail\(\);\s*sync\(\);/);
			expect(script).not.toContain("trapTab");
			// The shipped script still parses and its renderer draws what the server drew.
			const clientRender = new Function("document", "setInterval", `${script}\nreturn renderDashboardMain;`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as typeof renderDashboardMain;
			expect(clientRender(snapshot, undefined, NOW, { view: "turns" })).toBe(html);
		});
	});

	describe("TASK duration samples", () => {
		const MIN = 60_000;
		const DAY = 86_400_000;
		const move = (db: Database, id: string, from: string, to: string, at: number): void => {
			db.run(
				"INSERT INTO task_transitions (task_id, from_status, to_status, actor, reason, at) VALUES (?, ?, ?, 'bot', '', ?)",
				[id, from, to, at],
			);
		};

		test("AC-4: registration to the first working → review move of the last 30 days, newest first", () => {
			const db = new Database(dbPath, { strict: true });
			// Registered NOW − 1 h: 01 went to review twice (the first counts), 03 once.
			move(db, "T-20261104-01", "working", "review", NOW - 30 * MIN);
			move(db, "T-20261104-01", "review", "working", NOW - 25 * MIN);
			move(db, "T-20261104-01", "working", "review", NOW - 10 * MIN);
			move(db, "T-20261104-03", "working", "review", NOW - 20 * MIN);
			// No working → review move: blocked, and review entered from blocked.
			move(db, "T-20261104-02", "working", "blocked", NOW - 5 * MIN);
			move(db, "T-20261103-01", "blocked", "review", NOW - 15 * MIN);
			// Its review move is 31 days old.
			db.run("UPDATE tasks SET created_at = ? WHERE task_id = 'T-20261020-01'", [NOW - 40 * DAY]);
			move(db, "T-20261020-01", "working", "review", NOW - 31 * DAY);
			db.close();
			const ro = new Database(dbPath, { readonly: true, strict: true });
			try {
				expect(taskDurationSamples(ro, NOW)).toEqual([40 * MIN, 30 * MIN]);
			} finally {
				ro.close();
			}
		});

		test("AC-4: at most 200 samples, the newest ones", () => {
			const db = new Database(dbPath, { strict: true });
			// One transaction: 410 autocommitted writes take far longer than the 15 s test limit on a slow (WSL2) disk.
			db.transaction(() => {
				for (let i = 0; i < 205; i++) {
					const id = `T-2026110${String(i).padStart(3, "0")}`;
					db.run(
						`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, repo, worktree, branch, agent, status,
					acceptance_json, created_at, updated_at)
					 VALUES (?, 't', 'L1', 'discord/dm/200000000000000001', ?, '/r', ?, ?, ?, 'review', '[]', ?, ?)`,
						[id, `300000000000000001:${id}`, `/r/${id}`, `task/${id}`, id.toLowerCase(), NOW - DAY, NOW - DAY],
					);
					move(db, id, "working", "review", NOW - DAY + (i + 1) * MIN);
				}
			})();
			db.close();
			const ro = new Database(dbPath, { readonly: true, strict: true });
			try {
				const samples = taskDurationSamples(ro, NOW);
				expect(samples.length).toBe(200);
				expect(samples[0]).toBe(205 * MIN);
				expect(samples[199]).toBe(6 * MIN);
			} finally {
				ro.close();
			}
		});
	});
});

describe("dashboard-task-paused", () => {
	const tempDir = useTempDirs();

	const NOW = Date.parse("2026-11-26T00:00:00Z");
	const TASK_ID = "T-20261126-01";

	const task = (extra: Partial<TaskInfo> = {}): TaskInfo => ({
		taskId: TASK_ID,
		title: "멈춤 표시",
		risk: "L1",
		status: "working",
		host: "local",
		agent: "t-20261126-01",
		runtime: "headless",
		branch: `task/${TASK_ID}`,
		open: true,
		updatedAt: "2026-11-26T09:00:00+09:00",
		acTotal: 1,
		...extra,
	});

	describe("a paused TASK shows it in the detail panel", () => {
		test("the status badge stays 진행 중; a separate 멈춤 중 badge appears only while paused", () => {
			const paused = renderTaskDetail(TASK_ID, task({ pausedAt: NOW }));
			expect(paused).toContain('<span class="badge is-info">진행 중</span><span class="badge is-warning" title=');
			expect(paused).toContain(">멈춤 중</span>");
			const running = renderTaskDetail(TASK_ID, task());
			expect(running).toContain("진행 중");
			expect(running).not.toContain("멈춤 중");
		});
	});

	describe("snapshot pausedAt follows the ledger's pause and unpause marks", () => {
		let home: string;
		beforeEach(() => {
			home = tempDir("jabbu-task-paused-");
		});
		test("unset, then set after a pause, unset again after a resume; status is never changed", async () => {
			let now = NOW;
			const store = openStore({
				timezone: "Asia/Seoul",
				path: join(home, "jabbu.db"),
				clock: { now: () => now },
				redact: (text) => text,
			});
			const row = store.tasks.register({
				title: "멈춤",
				risk: "L1",
				originKey: "discord/ch/300000000000000001/t/100000000000000001",
				threadRef: "300000000000000001:100000000000000001",
				host: null,
				repo: "/r/repo",
				acceptance: [],
				runtime: "headless",
			});
			const deps: SnapshotDeps = stubSnapshotDeps({
				homeDir: home,
				now: () => now,
			});
			const read = async () => {
				const snapshot = await buildSnapshot(deps);
				if (!snapshot.tasks.ok) throw new Error("tasks section missing");
				const found = snapshot.tasks.items.find((t) => t.taskId === row.taskId);
				if (found === undefined) throw new Error("task missing");
				return found;
			};
			expect((await read()).pausedAt).toBeUndefined();
			now += 60_000;
			store.tasks.pauseTask(row.taskId);
			now += 60 * 60_000;
			const paused = await read();
			expect(paused.pausedAt).toBe(NOW + 60_000);
			expect(paused.status).toBe("working");
			store.tasks.unpauseTask(row.taskId);
			const resumed = await read();
			expect(resumed.pausedAt).toBeUndefined();
			expect(resumed.status).toBe("working");
			store.close();
		});
	});
});

describe("dashboard-task-work", () => {
	const tempDir = useTempDirs();

	const NOW = Date.parse("2026-11-26T00:00:00Z");
	const TASK_ID = "T-20261126-01";
	const AGENT = "t-20261126-01";

	const task = (extra: Partial<TaskInfo> = {}): TaskInfo => ({
		taskId: TASK_ID,
		title: "작업 내역",
		risk: "L3",
		status: "working",
		host: "local",
		agent: AGENT,
		runtime: "headless",
		branch: `task/${TASK_ID}`,
		open: true,
		updatedAt: "2026-11-26T09:00:00+09:00",
		acTotal: 8,
		herdr: { ok: true, status: "working" },
		...extra,
	});

	/** The panel's read addresses for `agent`'s session origin. */
	const addresses = (agent: string) => {
		const origin = encodeURIComponent(taskOriginKey(agent));
		return {
			conversation: `data-conversation="api/thread/conversation?origin=${origin}"`,
			live: `data-live="api/thread/live/events?origin=${origin}"`,
		};
	};

	const flowChain = (): FlowChainInfo => ({
		threadRef: "300000000000000001:100000000000000001",
		originKey: "",
		place: null,
		title: "요청",
		requestedAt: null,
		updatedAt: "2026-11-26T09:00:00+09:00",
		done: 0,
		total: 1,
		here: null,
		now: "진행 중",
		discordHref: "",
		tasks: [
			{
				taskId: TASK_ID,
				title: "작업 내역",
				status: "working",
				risk: "L3",
				host: "local",
				branch: `task/${TASK_ID}`,
				createdAt: "2026-11-26T08:00:00+09:00",
				acTotal: 8,
				stage: { label: "작업", msg: "", tone: "run" },
			},
		],
	});

	const snapshotWith = (info: TaskInfo) =>
		emptySnapshot({
			generatedAt: "2026-11-26T09:00:00+09:00",
			turns: { ok: true, items: [], threads: [] },
			tasks: { ok: true, items: [info] },
			flows: { ok: true, items: [flowChain()] },
		});

	describe("AC-1: 작업 내역 panel", () => {
		test("a headless TASK's detail carries the panel on its own origin's conversation and live addresses", () => {
			const html = renderTaskDetail(TASK_ID, task());
			const { conversation, live } = addresses(AGENT);
			expect(html).toContain(`aria-label="작업 내역" data-task-work="${TASK_ID}"`);
			expect(html).toContain(conversation);
			expect(html).toContain(live);
			expect(html).toContain('data-running="1"');
			expect(html).not.toContain("<form");
		});

		test("the flow view's item uses the same panel; a herdr TASK has none in either place", () => {
			const headless = task();
			expect(renderItemDetail(snapshotWith(headless), "flow", TASK_ID)).toContain(renderTaskWork(headless));
			const herdr = task({ runtime: "herdr" });
			expect(renderTaskWork(herdr)).toBe("");
			expect(renderTaskDetail(TASK_ID, herdr)).not.toContain("data-task-work");
			expect(renderItemDetail(snapshotWith(herdr), "flow", TASK_ID)).not.toContain("data-task-work");
		});

		test("a closed headless TASK keeps its conversation; an idle one opens no live stream", () => {
			const closed = renderTaskWork(task({ status: "done", open: false, herdr: { ok: true, status: "idle" } }));
			expect(closed).toContain(addresses(AGENT).conversation);
			expect(closed).toContain('data-running=""');
		});

		test("the page ships the panel (server render = client render) and its script compiles", () => {
			const page = renderDashboardPage(snapshotWith(task()), { task: TASK_ID });
			expect(page).toContain(renderTaskWork(task()));
			const client = new Function("document", "setInterval", `${SCRIPT}\nreturn { renderTaskWork, renderTaskDetail };`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as { renderTaskWork: typeof renderTaskWork };
			expect(client.renderTaskWork(task())).toBe(renderTaskWork(task()));
		});
	});

	describe("AC-1: snapshot", () => {
		let home: string;
		beforeEach(() => {
			home = tempDir("jabbu-task-work-");
		});
		test("TaskInfo.runtime is the row's runtime, and turns.threads carries no jabbu/task/ origin", async () => {
			const store = openStore({
				timezone: "Asia/Seoul",
				path: join(home, "jabbu.db"),
				clock: { now: () => NOW },
				redact: (text) => text,
			});
			const chat = "discord/ch/300000000000000001/t/100000000000000001";
			const registered = (title: string, runtime: "herdr" | "headless") =>
				store.tasks.register({
					title,
					risk: "L1",
					originKey: chat,
					threadRef: "300000000000000001:100000000000000001",
					host: null,
					repo: "/r/repo",
					acceptance: [],
					runtime,
				});
			const headless = registered("헤드리스", "headless");
			const herdr = registered("herdr", "herdr");
			for (const [origin, id] of [
				[chat, "m1"],
				[taskOriginKey(headless.agent), `task:${headless.agent}:start:1`],
			] as const) {
				store.ensureOrigin(origin, join(home, "sessions", encodeURIComponent(origin)));
				store.recordInbound({ originKey: origin, platformMessageId: id, textRef: "요청", threadRef: "ch:1" });
			}
			store.close();
			const deps: SnapshotDeps = stubSnapshotDeps({
				homeDir: home,
				now: () => NOW,
			});
			const snapshot = await buildSnapshot(deps);
			if (!snapshot.tasks.ok || !snapshot.turns.ok) throw new Error("sections missing");
			const runtimeOf = (id: string) => snapshot.tasks.ok && snapshot.tasks.items.find((t) => t.taskId === id)?.runtime;
			expect(runtimeOf(headless.taskId)).toBe("headless");
			expect(runtimeOf(herdr.taskId)).toBe("herdr");
			const origins = snapshot.turns.threads.map((thread) => thread.originKey);
			expect(origins).toContain(chat);
			expect(origins.filter((origin) => origin.includes("jabbu/task/"))).toEqual([]);
		});
	});
});

describe("dashboard-task-eval-memo", () => {
	const T0 = Date.parse("2026-11-04T01:00:00Z");
	const BASE_SHA = "c".repeat(40);

	interface MemoRig {
		row: TaskRow;
		files: Record<string, string>;
		stamps: Record<string, { size: number; mtimeMs: number }>;
		reads: { count: number };
		stats: { count: number };
		ops: TaskHostOps;
		clock: { ms: number };
		memo: TaskEvalMemo;
	}

	/** A registered task whose three documents are complete, on a fake host that counts reads and stats. */
	function memoRig(over: { statFiles?: boolean; failStat?: boolean } = {}): MemoRig {
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => T0 },
		});
		const registered = ledger.register({
			title: "memo",
			risk: "L2",
			originKey: "discord/ch/111111111111111111/t/222222222222222222",
			threadRef: "111111111111111111:222222222222222222",
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["done"]),
		});
		ledger.setBaseSha(registered.taskId, BASE_SHA);
		const row = ledger.require(registered.taskId);
		const dir = docsDirOf(row);
		const meta = {
			taskId: row.taskId,
			hostLabel: "local",
			repo: row.repo,
			worktree: row.worktree,
			branch: row.branch,
			agent: row.agent,
			threadLink: "x",
			registeredAt: T0,
			timezone: "Asia/Seoul",
		};
		const spec = renderSpec(
			meta,
			{ title: "t", risk: "L2", goal: "g", scope: [], exclusions: [], acceptance: [], repo: row.repo },
			row.acceptance,
		).replaceAll("- [ ] AC-", "- [x] AC-");
		const outcome = [
			`# ${row.taskId} Outcome 증거`,
			"## 요약",
			"바뀌었습니다.",
			`## ${row.acceptance[0]?.id}`,
			"- test: bun test → 5 pass 0 fail",
			"",
		].join("\n");
		const files: Record<string, string> = {
			[`${dir}/spec.md`]: spec,
			[`${dir}/PROGRESS.md`]: renderProgress(row.taskId, T0, "Asia/Seoul"),
			[`${dir}/outcome.md`]: outcome,
		};
		const stamps: MemoRig["stamps"] = {};
		for (const [path, content] of Object.entries(files)) stamps[path] = { size: content.length, mtimeMs: T0 };
		const reads = { count: 0 };
		const stats = { count: 0 };
		const unused = () => {
			throw new Error("not used");
		};
		const ops: TaskHostOps = {
			pathExists: unused,
			createWorktree: unused,
			removeWorktree: unused,
			writeFile: unused,
			commitDocs: unused,
			commitOnTaskBranch: async () => "missing",
			branchDiff: unused,
			readPlan: unused,
			removeRecords: unused,
			readFile: async (path) => {
				reads.count += 1;
				return { ok: true, value: files[path] };
			},
			readBytes: unused,
			runCheck: unused,
			headOf: unused,
			...(over.statFiles === false
				? {}
				: {
						statFiles: async (paths) => {
							stats.count += 1;
							if (over.failStat === true) return { ok: false, error: "host down" };
							return { ok: true, value: paths.map((path) => stamps[path]) };
						},
					}),
		};
		return { row, files, stamps, reads, stats, ops, clock: { ms: T0 }, memo: new TaskEvalMemo() };
	}

	describe("r55 opt F4: dashboard task evaluation memo", () => {
		test("an unchanged task is served from the memo (one read, a stat per call)", async () => {
			const rig = memoRig();
			const first = await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
			expect(first.ok).toBe(true);
			expect(rig.reads.count).toBe(3);
			expect(rig.stats.count).toBe(1);
			const second = await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
			expect(second).toBe(first);
			expect(rig.reads.count).toBe(3);
			expect(rig.stats.count).toBe(2);
		});

		test("a changed file re-reads and the judgement follows the new content", async () => {
			const rig = memoRig();
			const first = await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
			expect(first.ok && first.judgement.current).toBe("S1");
			const dir = docsDirOf(rig.row);
			const progress = `${dir}/PROGRESS.md`;
			rig.files[progress] = (rig.files[progress] ?? "").replace("current: S1", "current: S2");
			rig.stamps[progress] = { size: (rig.files[progress] ?? "").length, mtimeMs: T0 + 1000 };
			const second = await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
			expect(second).not.toBe(first);
			expect(second.ok && second.judgement.current).toBe("S2");
			expect(rig.reads.count).toBe(6);
		});

		test("a reader without statFiles reads every time", async () => {
			const rig = memoRig({ statFiles: false });
			await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
			await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
			expect(rig.reads.count).toBe(6);
			expect(rig.stats.count).toBe(0);
		});

		test("a failed stat reads every time", async () => {
			const rig = memoRig({ failStat: true });
			await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
			await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
			expect(rig.reads.count).toBe(6);
			expect(rig.stats.count).toBe(2);
		});

		test("a failed evaluation is not stored", async () => {
			const rig = memoRig();
			const dir = docsDirOf(rig.row);
			const outcome = `${dir}/outcome.md`;
			const failing: TaskHostOps = {
				...rig.ops,
				readFile: async (path) => {
					rig.reads.count += 1;
					return path === outcome ? { ok: false, error: "host down" } : { ok: true, value: rig.files[path] };
				},
			};
			const failed = await rig.memo.evaluate(rig.row, failing, () => rig.clock.ms);
			expect(failed.ok).toBe(false);
			expect(rig.reads.count).toBe(3);
			const fixed = await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
			expect(fixed.ok).toBe(true);
			expect(rig.reads.count).toBe(6);
		});

		test("the backstop re-reads an unchanged task", async () => {
			const rig = memoRig();
			await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
			rig.clock.ms += EVAL_MEMO_BACKSTOP_MS + 1;
			await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
			expect(rig.reads.count).toBe(6);
			expect(rig.stats.count).toBe(2);
		});
	});
});
