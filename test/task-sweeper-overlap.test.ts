import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import type { HerdrAgentStatusResult } from "../src/dispatch/omp";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import type { LastAnswer } from "../src/omp/session-tail";
import { acceptanceItems } from "../src/tasks/docs";
import type { TaskEvaluation } from "../src/tasks/evaluate";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import { CHANGED_PATHS_BACKSTOP_MS, cachedChangedPaths, taskChangedPaths } from "../src/tasks/progress-evidence";
import { batchAgentStatuses } from "../src/tasks/runtime";
import { STALE_REMIND_MS, TASK_SWEEP_MS, type TaskSweepDeps, TaskSweeper } from "../src/tasks/sweeper";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { git, makeRepo } from "./helpers/git-fixtures";
import { judgement, MIN, noop, postsOf, registerTask, T0, T1, T2, T3, textOf } from "./helpers/task-sweeper-harness";

describe("TaskSweeper: file overlap between active tasks of one repository", () => {
	interface OverlapRig {
		sweeper: TaskSweeper;
		ledger: TaskLedger;
		transport: FakeDiscordTransport;
		clock: { ms: number };
		a: TaskRow;
		b: TaskRow;
		/** Paths each task's `changedPaths` answers (by task id). */
		paths: Map<string, string[]>;
		/** Task ids `changedPaths` was asked for, in order. */
		asked: string[];
		/** `<taskId>: <text>` of every prompt that reached an agent. */
		reminders: string[];
		/** herdr status per task id (idle when unset). */
		agents: Map<string, HerdrAgentStatusResult>;
		/** How often the per-task `agentStatus` was asked (a shared batch leaves it at 0). */
		statusCalls: { count: number };
		/** The last answer each task's session reader gives (none when unset). */
		answers: Map<string, LastAnswer>;
		remindOk: { value: boolean };
		next: { value: TaskEvaluation };
		logs: string[];
	}

	function overlapRig(
		over: { agentStatuses?: (rows: readonly TaskRow[]) => Promise<ReadonlyMap<string, HerdrAgentStatusResult>> } = {},
	): OverlapRig {
		const clock = { ms: T0 };
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => clock.ms },
		});
		const register = (thread: string) =>
			registerTask(ledger, thread, { title: `작업 ${thread}`, acceptance: acceptanceItems(["하나"]) });
		const a = register(T1);
		const b = register(T2);
		const transport = new FakeDiscordTransport();
		const paths = new Map<string, string[]>();
		const asked: string[] = [];
		const reminders: string[] = [];
		const agents = new Map<string, HerdrAgentStatusResult>();
		const statusCalls = { count: 0 };
		const answers = new Map<string, LastAnswer>();
		const remindOk = { value: true };
		const next: { value: TaskEvaluation } = { value: { ok: true, judgement: judgement() } };
		const logs: string[] = [];
		const sweeper = new TaskSweeper({
			ledger,
			evaluate: async () => next.value,
			remind: async (row, text) => {
				if (!remindOk.value) return { ok: false, error: "no agent" };
				reminders.push(`${row.taskId}: ${text}`);
				return { ok: true };
			},
			agentStatus: async (row) => {
				statusCalls.count += 1;
				return agents.get(row.taskId) ?? { ok: true, status: "idle" };
			},
			agentStatuses: over.agentStatuses,
			readAgent: async () => ({ ok: true, output: "" }),
			lastAnswer: async (row) => answers.get(row.taskId),
			changedPaths: async (row) => {
				asked.push(row.taskId);
				return paths.get(row.taskId);
			},
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			now: () => clock.ms,
			log: { info: (event) => logs.push(event), warn: (event) => logs.push(event) },
		});
		return {
			sweeper,
			ledger,
			transport,
			clock,
			a,
			b,
			paths,
			asked,
			reminders,
			agents,
			statusCalls,
			answers,
			remindOk,
			next,
			logs,
		};
	}

	const threadPosts = (r: OverlapRig) =>
		postsOf(r.transport).map((post) => ({ thread: post.messageReference?.messageId, text: textOf(post) }));
	/** An overlap rig whose two tasks both change `src/daemon/daemon.ts`. */
	const sharedRig = (): OverlapRig => {
		const r = overlapRig();
		r.paths.set(r.a.taskId, ["src/daemon/daemon.ts"]);
		r.paths.set(r.b.taskId, ["src/daemon/daemon.ts"]);
		return r;
	};

	test("AC-4: a shared src file tells both threads and both idle agents once; the next sweep sends nothing", async () => {
		const r = overlapRig();
		r.paths.set(r.a.taskId, ["src/daemon/daemon.ts", "README.md"]);
		r.paths.set(r.b.taskId, ["src/tasks/sweeper.ts", "src/daemon/daemon.ts"]);
		await r.sweeper.sweep();
		const posts = threadPosts(r);
		expect(posts.map((p) => p.thread).sort()).toEqual([T1, T2]);
		for (const post of posts) {
			expect(post.text).toBe(
				`⚠️ 파일 겹침: ${r.a.taskId}와 ${r.b.taskId}가 src/daemon/daemon.ts를 함께 고칩니다. 먼저 끝나는 쪽을 랜딩한 뒤 다른 쪽을 rebase하세요.`,
			);
		}
		expect(r.reminders.sort()).toEqual(
			[
				`${r.a.taskId}: 다른 TASK ${r.b.taskId}가 같은 파일(src/daemon/daemon.ts)을 고치고 있습니다. 그 파일 변경은 범위 안에서 최소로 하고, 겹치는 함수·절을 PROGRESS.md 메모에 적으세요.`,
				`${r.b.taskId}: 다른 TASK ${r.a.taskId}가 같은 파일(src/daemon/daemon.ts)을 고치고 있습니다. 그 파일 변경은 범위 안에서 최소로 하고, 겹치는 함수·절을 PROGRESS.md 메모에 적으세요.`,
			].sort(),
		);
		await r.sweeper.sweep();
		expect(threadPosts(r)).toHaveLength(2);
		expect(r.reminders).toHaveLength(2);
	});

	test("r55 opt F2: one shared agent list answers both tasks; the per-task fetch is not asked", async () => {
		const shared = new Map<string, HerdrAgentStatusResult>();
		const r = overlapRig({ agentStatuses: async () => shared });
		shared.set(r.a.taskId, { ok: true, status: "idle" });
		shared.set(r.b.taskId, { ok: true, status: "idle" });
		await r.sweeper.sweep();
		expect(r.statusCalls.count).toBe(0);
		await r.sweeper.sweep();
		expect(r.statusCalls.count).toBe(0);
	});

	test("r55 opt F2: a failed batch falls back to the per-task fetch; a missing task falls back too", async () => {
		const failing = overlapRig({
			agentStatuses: async () => {
				throw new Error("herdr down");
			},
		});
		await failing.sweeper.sweep();
		expect(failing.statusCalls.count).toBe(2);
		const shared = new Map<string, HerdrAgentStatusResult>();
		const partial = overlapRig({ agentStatuses: async () => shared });
		shared.set(partial.a.taskId, { ok: true, status: "idle" });
		await partial.sweeper.sweep();
		expect(partial.statusCalls.count).toBe(1);
	});

	test("AC-4: a failed overlap post is retried on the next sweep, not lost with the notice", async () => {
		const r = sharedRig();
		r.transport.failNext.createMessage = [new Error("discord down"), new Error("discord down")];
		// The fake records the call it then fails, so attempts (not posts) are counted.
		const attempts = () => threadPosts(r).filter((p) => p.text.startsWith("⚠️ 파일 겹침")).length;
		await r.sweeper.sweep();
		expect(attempts()).toBe(2);
		const noticed = (row: TaskRow) =>
			Object.keys(r.ledger.require(row.taskId).notices).some((key) => key.startsWith("overlap:"));
		expect(noticed(r.a)).toBe(false);
		expect(noticed(r.b)).toBe(false);
		await r.sweeper.sweep();
		expect(attempts()).toBe(4);
		expect(noticed(r.a)).toBe(true);
		expect(noticed(r.b)).toBe(true);
	});

	test("AC-4: more than five shared paths are cut to five plus a count", async () => {
		const r = overlapRig();
		const shared = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"];
		r.paths.set(r.a.taskId, shared);
		r.paths.set(r.b.taskId, [...shared].reverse());
		await r.sweeper.sweep();
		expect(threadPosts(r)[0]?.text).toContain("a.ts, b.ts, c.ts, d.ts, e.ts 외 2개를 함께 고칩니다");
	});

	test("AC-4: an intersection of docs/tasks/** only, or none, sends nothing", async () => {
		const r = overlapRig();
		r.paths.set(r.a.taskId, ["docs/tasks/T-1/PROGRESS.md", "src/a.ts"]);
		r.paths.set(r.b.taskId, ["docs/tasks/T-1/PROGRESS.md", "src/b.ts"]);
		await r.sweeper.sweep();
		r.paths.set(r.b.taskId, []);
		await r.sweeper.sweep();
		expect(threadPosts(r)).toHaveLength(0);
		expect(r.reminders).toHaveLength(0);
	});

	test("AC-4: a remote task is never asked for its changed paths", async () => {
		const r = overlapRig();
		const remote = registerTask(r.ledger, T3, {
			title: "원격",
			host: "remote1",
			acceptance: acceptanceItems(["하나"]),
		});
		r.paths.set(remote.taskId, ["src/daemon/daemon.ts"]);
		r.paths.set(r.a.taskId, ["src/daemon/daemon.ts"]);
		await r.sweeper.sweep();
		expect(r.asked).not.toContain(remote.taskId);
		expect(threadPosts(r)).toHaveLength(0);
	});

	test("AC-4b: a working agent is not prompted (key not recorded) while the threads hear it once; it is prompted once idle", async () => {
		const r = sharedRig();
		r.agents.set(r.a.taskId, { ok: true, status: "working" });
		await r.sweeper.sweep();
		expect(threadPosts(r)).toHaveLength(2);
		expect(r.reminders.map((line) => line.split(":")[0])).toEqual([r.b.taskId]);
		expect(Object.keys(r.ledger.require(r.a.taskId).notices).some((key) => key.startsWith("overlapworker:"))).toBe(
			false,
		);
		expect(r.logs).toContain("task_overlap_remind_deferred");
		r.agents.set(r.a.taskId, { ok: true, status: "idle" });
		await r.sweeper.sweep();
		expect(threadPosts(r)).toHaveLength(2);
		expect(r.reminders.map((line) => line.split(":")[0])).toEqual([r.b.taskId, r.a.taskId]);
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(2);
	});

	test("question stop (AC-3): an agent stopped on a question gets no overlap prompt; the other one does", async () => {
		const r = sharedRig();
		r.agents.set(r.a.taskId, { ok: true, status: "idle", sessionPath: "/s/a.jsonl" });
		r.answers.set(r.a.taskId, { text: "A로 할까요?", errored: false, pendingTool: false, userAfter: false });
		await r.sweeper.sweep();
		expect(threadPosts(r).filter((p) => p.text.startsWith("⚠️ 파일 겹침"))).toHaveLength(2);
		expect(r.reminders.map((line) => line.split(":")[0])).toEqual([r.b.taskId]);
		expect(Object.keys(r.ledger.require(r.a.taskId).notices).some((key) => key.startsWith("overlapworker:"))).toBe(
			false,
		);
		expect(r.logs).toContain("task_overlap_remind_deferred");
	});

	test("AC-4b: a failed prompt records nothing and is sent on the next sweep that succeeds", async () => {
		const r = sharedRig();
		r.remindOk.value = false;
		await r.sweeper.sweep();
		expect(threadPosts(r)).toHaveLength(2);
		expect(r.reminders).toHaveLength(0);
		r.remindOk.value = true;
		await r.sweeper.sweep();
		expect(threadPosts(r)).toHaveLength(2);
		expect(r.reminders).toHaveLength(2);
	});

	test("AC-4b: an agent that got the stale reminder in this sweep hears of the overlap on the next one", async () => {
		const r = sharedRig();
		r.clock.ms = T0 + STALE_REMIND_MS;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 }) };
		await r.sweeper.sweep();
		// Both agents got the 30-minute reminder: one prompt per sweep, so the overlap waits.
		expect(r.reminders).toHaveLength(2);
		expect(r.reminders.every((line) => line.includes("PROGRESS.md가"))).toBe(true);
		expect(threadPosts(r).filter((p) => p.text.startsWith("⚠️ 파일 겹침"))).toHaveLength(2);
		r.clock.ms += TASK_SWEEP_MS;
		await r.sweeper.sweep();
		expect(r.reminders.filter((line) => line.includes("다른 TASK"))).toHaveLength(2);
	});

	test("AC-4b: a frozen bot prompts no agent and records nothing", async () => {
		const r = sharedRig();
		const frozen = new TaskSweeper({
			ledger: r.ledger,
			evaluate: async () => r.next.value,
			remind: async (row, text) => {
				r.reminders.push(`${row.taskId}: ${text}`);
				return { ok: true };
			},
			agentStatus: async () => ({ ok: true, status: "idle" }),
			readAgent: async () => ({ ok: true, output: "" }),
			changedPaths: async (row) => r.paths.get(row.taskId),
			frozen: () => ({ since: new Date(T0).toISOString(), reason: "test", by: "cli" }),
			channels: registryOf(new DiscordChannel(r.transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			now: () => r.clock.ms,
			log: noop,
		});
		await frozen.sweep();
		expect(threadPosts(r)).toHaveLength(2);
		expect(r.reminders).toHaveLength(0);
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(2);
	});
});

describe("TaskSweeper: r41 F4+F5+F6 (probe pre-warm · repo-pair memo · judged timestamp)", () => {
	interface SweepRig {
		sweeper: TaskSweeper;
		ledger: TaskLedger;
		clock: { ms: number };
		events: string[];
		/** Registers a task; remote when `host` is set. */
		register(host: string | null, repo?: string): TaskRow;
		repoMatchesCalls: { count: number };
		agentCalls: { count: number };
		/** What agentStatus answers (a function of the call count, so a test can switch mid-run). */
		agentFor: { value: (calls: number) => HerdrAgentStatusResult };
	}

	function sweepRig(over: { evaluate?: TaskSweepDeps["evaluate"] } = {}): SweepRig {
		const clock = { ms: T0 };
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => clock.ms },
		});
		const events: string[] = [];
		const repoMatchesCalls = { count: 0 };
		const agentCalls = { count: 0 };
		const agentFor: SweepRig["agentFor"] = { value: () => ({ ok: true, status: "idle" }) };
		const transport = new FakeDiscordTransport();
		let seq = 0;
		const sweeper = new TaskSweeper({
			ledger,
			evaluate:
				over.evaluate ??
				(async (row) => {
					events.push(`eval:${row.taskId}`);
					return { ok: true, judgement: judgement() };
				}),
			remind: async () => ({ ok: true }),
			agentStatus: async (row) => {
				agentCalls.count += 1;
				events.push(`probe:${row.taskId}`);
				return agentFor.value(agentCalls.count);
			},
			readAgent: async () => ({ ok: true, output: "" }),
			lastAnswer: async () => undefined,
			repoMatches: async () => {
				repoMatchesCalls.count += 1;
				return false;
			},
			changedPaths: async () => [],
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			now: () => clock.ms,
			log: noop,
		});
		return {
			sweeper,
			ledger,
			clock,
			events,
			register(host, repo = "/r/repo") {
				seq += 1;
				const thread = `4000000000000000${10 + seq}`;
				return registerTask(ledger, thread, {
					title: `작업 ${seq}`,
					host,
					repo,
					acceptance: acceptanceItems(["하나"]),
				});
			},
			repoMatchesCalls,
			agentCalls,
			agentFor,
		};
	}

	test("F4: in-gap remote probes are all warmed before the first evaluation of the pass", async () => {
		const r = sweepRig();
		// Working for the five pass-1 probes (via #staleness), idle from pass 2 on so the gap judges at once.
		r.agentFor.value = (calls) => ({ ok: true, status: calls <= 5 ? "working" : "idle" });
		const tasks = [r.register("h1"), r.register("h2"), r.register("h3"), r.register("h4"), r.register("h5")];
		await r.sweeper.sweep(); // pass 1 judges all at T0 (judgedAt = T0)
		expect(r.agentCalls.count).toBe(5);
		r.events.length = 0;
		await r.sweeper.sweep(); // pass 2, same clock: every task is in its slot gap
		const firstEval = r.events.findIndex((e) => e.startsWith("eval:"));
		expect(firstEval).toBe(5);
		expect(r.events.slice(0, 5).every((e) => e.startsWith("probe:"))).toBe(true);
		expect(tasks.map((t) => r.events.filter((e) => e === `eval:${t.taskId}`).length)).toEqual([1, 1, 1, 1, 1]);
	});

	test("F5: the same repo pair is compared once per sweep", async () => {
		const r = sweepRig();
		r.register(null, "/r/x");
		r.register(null, "/r/x");
		r.register(null, "/r/y");
		r.register(null, "/r/y");
		await r.sweeper.sweep();
		// Four cross pairs (X×Y), one comparison: the old code called repoMatches for each.
		expect(r.repoMatchesCalls.count).toBe(1);
	});

	test("F6: a remote task is judged at the time its pass ends, not when the pass started", async () => {
		const gate = Promise.withResolvers<void>();
		const evalStarted = Promise.withResolvers<void>();
		let armBlock = false;
		let blockedOnce = false;
		const r = sweepRig({
			evaluate: async (row) => {
				// Only the local task A blocks, once, in pass 2: its evaluation holds the pass open.
				if (row.host === null && armBlock && !blockedOnce) {
					blockedOnce = true;
					evalStarted.resolve();
					await gate.promise;
				}
				return { ok: true, judgement: judgement() };
			},
		});
		r.agentFor.value = () => ({ ok: true, status: "working" });
		const a = r.register(null);
		r.register("h1");
		await r.sweeper.sweep(); // pass 1 at T0 judges both (judgedAt = T0)
		armBlock = true;
		r.clock.ms = T0 + 6 * MIN;
		const sweep2 = r.sweeper.sweep(); // pass 2: A's evaluation blocks on the gate
		await evalStarted.promise;
		r.clock.ms = T0 + 14 * MIN; // the pass is still running: R is judged at the end of it
		gate.resolve();
		await sweep2;
		r.clock.ms = T0 + 15 * MIN;
		const pass3 = await r.sweeper.sweep();
		// Fixed: R was judged at T0+14min, 1min inside its slot, so it waits. Buggy: judged at the pass
		// start (T0+6min), 9min out, so it is judged again — pass 3 returns both tasks.
		expect(pass3).toHaveLength(1);
		expect(pass3[0]?.taskId).toBe(a.taskId);
	});
});

describe("task-changed-paths-cache", () => {
	const repos: string[] = [];
	afterEach(() => {
		for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const realRun: ProcessRunner = async (cmd, opts) => {
		const run = Bun.spawnSync(cmd, {
			stdout: "pipe",
			stderr: "pipe",
			cwd: opts?.cwd,
			env: { ...process.env, ...(opts?.env ?? {}) },
		});
		return { code: run.exitCode ?? 1, stdout: run.stdout.toString(), timedOut: false };
	};

	/** `git` calls the dep makes, by argv word (a full probe: symbolic-ref, rev-parse, merge-base, diff, status). */
	function countingRun(): { run: ProcessRunner; calls: string[][] } {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd, opts) => {
			calls.push(cmd);
			return realRun(cmd, opts);
		};
		return { run, calls };
	}

	const count = (calls: string[][], word: string): number => calls.filter((cmd) => cmd.includes(word)).length;

	test("r55 opt F3: an unchanged worktree reuses the paths (one rev-parse, no new diff or status)", async () => {
		const dir = makeRepo(repos);
		writeFileSync(join(dir, "a.txt"), "x\n");
		git(dir, "add", "a.txt");
		git(dir, "commit", "-q", "-m", "a");
		const { run, calls } = countingRun();
		const now = { ms: 1_000_000 };
		const changedPaths = cachedChangedPaths(
			run,
			() => undefined,
			() => now.ms,
		);
		const row = { taskId: "T-1", worktree: dir };
		writeFileSync(join(dir, "b.txt"), "y\n");
		expect(await changedPaths(row)).toEqual(["b.txt"]);
		expect(count(calls, "diff")).toBe(1);
		expect(count(calls, "status")).toBe(1);
		await changedPaths(row);
		expect(count(calls, "diff")).toBe(1);
		expect(count(calls, "status")).toBe(1);
		expect(count(calls, "rev-parse")).toBe(3);
	});

	test("r55 opt F3: a new commit and the backstop re-read the paths", async () => {
		const dir = makeRepo(repos);
		writeFileSync(join(dir, "a.txt"), "x\n");
		git(dir, "add", "a.txt");
		git(dir, "commit", "-q", "-m", "a");
		const { run, calls } = countingRun();
		const now = { ms: 1_000_000 };
		const changedPaths = cachedChangedPaths(
			run,
			() => undefined,
			() => now.ms,
		);
		const row = { taskId: "T-1", worktree: dir };
		writeFileSync(join(dir, "b.txt"), "y\n");
		expect(await changedPaths(row)).toEqual(["b.txt"]);
		git(dir, "add", "b.txt");
		git(dir, "commit", "-q", "-m", "b");
		writeFileSync(join(dir, "c.txt"), "z\n");
		expect(await changedPaths(row)).toEqual(["c.txt"]);
		expect(count(calls, "diff")).toBe(2);
		await changedPaths(row);
		expect(count(calls, "diff")).toBe(2);
		now.ms += CHANGED_PATHS_BACKSTOP_MS + 1;
		expect(await changedPaths(row)).toEqual(["c.txt"]);
		expect(count(calls, "diff")).toBe(3);
	});

	test("r55 opt F3: a failed read is not cached (onSkip answers every time)", async () => {
		const { run } = countingRun();
		const skipped: string[] = [];
		const changedPaths = cachedChangedPaths(run, (_row, reason) => {
			skipped.push(reason);
			return undefined;
		});
		const row = { taskId: "T-1", worktree: "/no-such-worktree" };
		expect(await changedPaths(row)).toBeUndefined();
		expect(await changedPaths(row)).toBeUndefined();
		expect(skipped).toHaveLength(2);
	});
});

describe("task-changed-paths-rename", () => {
	const repos: string[] = [];
	afterEach(() => {
		for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const realRun: ProcessRunner = async (cmd, opts) => {
		const run = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", cwd: opts?.cwd });
		return { code: run.exitCode ?? 1, stdout: run.stdout.toString(), timedOut: false };
	};

	const BODY = "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n";

	test("a staged rename lists the new and the old path, once each", async () => {
		const dir = makeRepo(repos);
		writeFileSync(join(dir, "a.txt"), BODY);
		git(dir, "add", "a.txt");
		git(dir, "commit", "-q", "-m", "a");
		git(dir, "mv", "a.txt", "b.txt");
		const changed = await taskChangedPaths(dir, realRun);
		expect(changed).toEqual({ ok: true, paths: ["a.txt", "b.txt"] });
	});

	test("an intent-to-add rename (the rename flag sits in the worktree column) adds no clipped path", async () => {
		const dir = makeRepo(repos);
		writeFileSync(join(dir, "a.txt"), BODY);
		git(dir, "add", "a.txt");
		git(dir, "commit", "-q", "-m", "a");
		renameSync(join(dir, "a.txt"), join(dir, "b.txt"));
		git(dir, "add", "-N", "b.txt");
		expect(git(dir, "status", "--porcelain", "-z").startsWith(" R b.txt\0a.txt\0")).toBe(true);
		const changed = await taskChangedPaths(dir, realRun);
		expect(changed).toEqual({ ok: true, paths: ["a.txt", "b.txt"] });
	});
});

describe("task-batch-agent-status", () => {
	/** A `herdr agent list` fake: one list per host key, with every call recorded. */
	function listRun(lists: Record<string, unknown>): { run: ProcessRunner; calls: string[][] } {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			const list = lists[cmd.join(" ")];
			if (list === undefined) return { code: 1, stdout: "", timedOut: false };
			return { code: 0, stdout: JSON.stringify(list), timedOut: false };
		};
		return { run, calls };
	}

	const row = (over: { taskId: string; agent: string; host?: string | null; runtime?: TaskRow["runtime"] }): TaskRow =>
		({ taskId: over.taskId, agent: over.agent, host: over.host ?? null, runtime: over.runtime ?? "herdr" }) as TaskRow;

	const LIST = {
		result: {
			agents: [
				{ name: "agent-a", agent_status: "working", agent_session: { kind: "path", value: "/s/a.jsonl" } },
				{ name: "agent-b", agent_status: "idle" },
				{ name: "agent-x", agent_status: "weird" },
			],
		},
	};

	test("r55 opt F2: one list fetch per host answers every task on it", async () => {
		const { run, calls } = listRun({ "herdr agent list": LIST });
		const rows = [row({ taskId: "T-1", agent: "agent-a" }), row({ taskId: "T-2", agent: "agent-b" })];
		const statuses = await batchAgentStatuses(rows, () => ({ run }));
		expect(calls).toHaveLength(1);
		expect(statuses.get("T-1")).toEqual({ ok: true, status: "working", sessionPath: "/s/a.jsonl" });
		expect(statuses.get("T-2")).toEqual({ ok: true, status: "idle" });
	});

	test("r55 opt F2: a missing agent is gone, an unreported status is unknown, another host fetches again", async () => {
		const { run, calls } = listRun({ "herdr agent list": LIST });
		const rows = [
			row({ taskId: "T-1", agent: "agent-missing" }),
			row({ taskId: "T-2", agent: "agent-x" }),
			row({ taskId: "T-3", agent: "agent-a", host: "peer" }),
		];
		const statuses = await batchAgentStatuses(rows, () => ({ run }));
		expect(calls).toHaveLength(2);
		expect(statuses.get("T-1")).toEqual({ ok: true, status: "gone" });
		expect(statuses.get("T-2")).toEqual({ ok: true, status: "unknown" });
		expect(statuses.get("T-3")).toEqual({ ok: true, status: "working", sessionPath: "/s/a.jsonl" });
	});

	test("r55 opt F2: a failed list leaves its tasks out (the caller falls back); non-herdr rows are skipped", async () => {
		const { run, calls } = listRun({});
		const rows = [
			row({ taskId: "T-1", agent: "agent-a" }),
			row({ taskId: "T-2", agent: "agent-a", runtime: "headless" }),
		];
		const statuses = await batchAgentStatuses(rows, () => ({ run }));
		expect(calls).toHaveLength(1);
		expect(statuses.size).toBe(0);
	});
});
