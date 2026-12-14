import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import { isTaskOrigin, taskOriginKey } from "../src/core/origin-prefixes";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { headlessResumeArgs, noteAgyTaskLimit, taskDriver, taskMailboxPort } from "../src/daemon/daemon-task-resume";
import { callDaemon } from "../src/daemon/ipc";
import { buildDispatchTool } from "../src/dispatch/tool";
import { createLogger } from "../src/log";
import { AGY_LAST_ANSWER_FILE } from "../src/omp/agy-print-answer";
import { AgyPrintDriver } from "../src/omp/agy-print-driver";
import type { OmpFinal } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { RpcOmpDriver } from "../src/omp/rpc-driver";
import { clearFreeze, writeFreeze } from "../src/ops/freeze";
import { CONTINUE_PROMPT } from "../src/ops/recovery-restart-cut";
import { redact } from "../src/redact";
import { buildWorkerFloorsPrompt } from "../src/safety/prompt";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import { TASK_SCHEMA } from "../src/tasks/ledger-schema";
import { headlessRuntime, runtimeFor } from "../src/tasks/runtime";
import { agySecretsDirs, agySettings } from "../src/tasks/worker-tier";
import { discordBinding, makeHome, OWNER, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { killSpawned, spawnDaemon } from "./helpers/daemon-process";
import { testDaemon } from "./helpers/disk";
import { git, makeRepo } from "./helpers/git-fixtures";
import { fakeMailbox, type LocalTask, localTask } from "./helpers/local-task";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("task-headless-daemon", () => {
	/** The owner's DM origin and the thread (starter message) the [TASK] cards land in. */
	const DM = `discord/dm/${OWNER_DM}`;
	const THREAD = `${OWNER_DM}:400000000000000001`;
	const SPEC = {
		title: "로그 회전",
		risk: "L1",
		goal: "로그 회전을 넣는다",
		scope: ["src/log.ts"],
		exclusions: ["배포"],
		acceptance: ["회전 테스트가 통과한다"],
		background: "배경",
	};
	const signal = new AbortController().signal;

	/** A fake worker child that wakes the rig's waiters on every prompt, steer and final. */
	class NotifyingDriver extends FakeOmpDriver {
		constructor(
			private readonly checks: ReadonlySet<() => void>,
			options: ConstructorParameters<typeof FakeOmpDriver>[0],
		) {
			super(options);
			this.onFinal(() => this.#wake());
		}
		/** How many times the daemon stopped this child (`stopWhenIdle` ends a closed task's worker). */
		stops = 0;
		override async stop(): Promise<void> {
			this.stops += 1;
			await super.stop();
			this.#wake();
		}
		override async abort(): Promise<void> {
			await super.abort();
			this.#wake();
		}
		#wake(): void {
			for (const check of [...this.checks]) check();
		}
		override prompt(...args: Parameters<FakeOmpDriver["prompt"]>): ReturnType<FakeOmpDriver["prompt"]> {
			const opRef = super.prompt(...args);
			void opRef.then(() => this.#wake());
			return opRef;
		}
		override async steer(text: string): Promise<void> {
			await super.steer(text);
			this.#wake();
		}
	}

	interface Rig {
		daemon: Daemon;
		/** Every argv the daemon handed to its herdr runner (the runner throws: any entry is a violation). */
		herdrCalls: string[][];
		/** The latest fake omp child per origin key. */
		drivers: Map<string, NotifyingDriver>;
		/** Moves the daemon's clock (sweeper ages, pending-retry ages) forward without waiting. */
		advance(ms: number): void;
		/** How many drivers the factory built per origin key. */
		built: Map<string, number>;
		lines: string[];
		transport: WaitingDiscordTransport;
		repo: string;
		/** Registers a local [TASK] through the daemon's own `jabbu_dispatch` tool. */
		register(task?: string): Promise<TaskRow>;
		/** One `jabbu_dispatch` call of the owner's DM session; resolves with the tool's reply text. */
		dispatch(args: Record<string, unknown>): Promise<string>;
		/** Resolves once `done()` holds, re-checked at every daemon log line and fake-driver call (bounded, no polling). */
		until(done: () => boolean, timeoutMs?: number): Promise<void>;
	}

	describe("headless [TASK] workers in a daemon without herdr", () => {
		let home: TestHome;
		const repos: string[] = [];
		const daemons: Daemon[] = [];
		const held: FakeOmpDriver[] = [];
		const sessions = new FakeSessionStore();

		beforeEach(() => {
			home = makeHome("jabbu-task-headless-");
		});
		afterEach(async () => {
			for (const driver of held.splice(0)) driver.release(); // a held turn would keep `stop()` waiting
			for (const daemon of daemons.splice(0)) await daemon.stop();
			for (const repo of repos.splice(0)) {
				for (const sibling of [repo, `${repo}-t-`]) rmSync(sibling, { recursive: true, force: true });
			}
			home.remove();
		});

		/** A daemon on `home` with no herdr config; `respond` is what a fake worker turn answers. */
		async function boot(
			options: { respond?: (prompt: string) => string; hold?: boolean; config?: Partial<TestHome["config"]> } = {},
		): Promise<Rig> {
			const lines: string[] = [];
			const herdrCalls: string[][] = [];
			const drivers = new Map<string, NotifyingDriver>();
			const built = new Map<string, number>();
			const transport = new WaitingDiscordTransport();
			const checks = new Set<() => void>();
			let skew = 0;
			const clock = { now: () => Date.now() + skew };
			const daemon = testDaemon({
				herdrRun: async (cmd) => {
					herdrCalls.push(cmd);
					throw new Error(`herdr must not run: ${cmd.join(" ")}`);
				},
				config: { ...home.config, ...options.config },
				channels: [discordBinding(transport)],
				clock,
				log: createLogger({
					sink: (line) => {
						lines.push(line);
						for (const check of [...checks]) check();
					},
					clock,
					redact,
				}),
				bootId: "boot-task-headless",
				// The [TASK] start gate (memory·disk) never depends on this machine: CI runners refuse on their own numbers.
				taskSweepMs: 0,
				gateSweepMs: 0,
				pendingRetryMs: 1,
				stopDrainMs: 250, // a held fake turn must not outwait `stop()` (the restart tests stop a daemon mid-turn)
				sweepMs: 3_600_000, // sweeps are driven by the test
				driverFactory: (origin, sessionDir) => {
					const driver = new NotifyingDriver(checks, {
						sessionDir,
						store: sessions,
						...(options.respond === undefined ? {} : { respond: options.respond }),
						...(options.hold === true ? { holdTurns: true } : {}),
					});
					drivers.set(origin, driver);
					held.push(driver);
					built.set(origin, (built.get(origin) ?? 0) + 1);
					return driver;
				},
			});
			daemons.push(daemon);
			await daemon.start();
			const repo = makeRepo(repos);
			// The daemon's own git commits the task docs in the worktree with the host's config; a CI runner has no identity,
			// so the repository carries one (worktrees share it).
			git(repo, "config", "user.name", "jabbu fixture");
			git(repo, "config", "user.email", "fixture@jabbu.invalid");
			const rig: Rig = {
				daemon,
				herdrCalls,
				drivers,
				advance: (ms) => {
					skew += ms;
				},
				built,
				lines,
				transport,
				repo,
				until(done, timeoutMs = 10_000) {
					const { promise, resolve, reject } = Promise.withResolvers<void>();
					const check = () => {
						if (!done()) return;
						clearTimeout(timer);
						checks.delete(check);
						resolve();
					};
					const timer = setTimeout(() => {
						checks.delete(check);
						reject(new Error(`timed out; log so far:\n${lines.join("\n")}`));
					}, timeoutMs);
					checks.add(check);
					check();
					return promise;
				},
				async register(task = "회전을 구현해") {
					const store = daemon.store;
					store.ensureOrigin(DM, join(home.dir, "sessions", "dm"));
					store.recordInbound({ originKey: DM, platformMessageId: "dm:1", textRef: "요청", threadRef: THREAD });
					const reply = await rig.dispatch({ taskSpec: { ...SPEC, repo }, task });
					const row = store.tasks.list().at(-1);
					if (row === undefined) throw new Error(`no task registered: ${reply}`);
					return row;
				},
				dispatch(args) {
					const tool = daemon.hostToolsFor(DM).find((t) => t.name === "jabbu_dispatch");
					if (tool === undefined) throw new Error("no jabbu_dispatch tool");
					return tool.execute(args, { signal });
				},
			};
			return rig;
		}

		test("AC-1: a daemon without herdr registers a local taskSpec as a headless row on jabbu/task/<agent> and sends the start prompt once — herdr runs zero times", async () => {
			const rig = await boot({ hold: true });
			const row = await rig.register();
			expect(row.runtime).toBe("headless");
			const origin = taskOriginKey(row.agent);
			expect(origin).toBe(`jabbu/task/${row.agent}`);
			expect(isTaskOrigin(origin)).toBe(true);
			expect(rig.daemon.store.getOrigin(origin)).toBeDefined();
			// The start prompt is one inbound row of the task origin, and the worker child got it as its only turn.
			await rig.until(() => rig.drivers.get(origin)?.calls.some((c) => c.startsWith("prompt:")) === true);
			const inbound = rig.daemon.store.listInbound({}).filter((r) => r.originKey === origin);
			expect(inbound).toHaveLength(1);
			expect(inbound[0]?.platformMessageId).toStartWith(`task:${row.agent}:start:`);
			expect(inbound[0]?.threadRef).toBe(`task:${row.taskId}`);
			expect(rig.drivers.get(origin)?.calls.filter((c) => c.startsWith("prompt:"))).toHaveLength(1);
			expect(rig.drivers.get(origin)?.calls.find((c) => c.startsWith("prompt:"))).toContain(
				`너는 ${row.taskId} 담당이다`,
			);
			expect(rig.herdrCalls).toEqual([]);
			// The worker runs in the task's own worktree, not the bot workspace.
			expect(rig.daemon.cwdFor(origin)).toBe(row.worktree);
			expect(existsSync(row.worktree)).toBe(true);
		});

		test("AC-3: a task origin has no jabbu host tools and no dialog answerer — its child can neither dispatch nor ask the owner", async () => {
			const rig = await boot({ hold: true });
			const row = await rig.register();
			const origin = taskOriginKey(row.agent);
			expect(rig.daemon.hostToolsFor(DM).map((t) => t.name)).toContain("jabbu_dispatch"); // the owner's own session has them
			expect(rig.daemon.hostToolsFor(origin)).toEqual([]);
			expect(rig.daemon.answerDialogsFor(origin)).toBeUndefined();
			expect(rig.daemon.cwdFor(origin)).toBe(row.worktree);
		});

		/** The prompts and steers the worker child of `origin` received, in order. */
		const received = (rig: Rig, origin: string): string[] =>
			(rig.drivers.get(origin)?.calls ?? []).filter((c) => c.startsWith("prompt:") || c.startsWith("steer:"));
		const inboundOf = (rig: Rig, origin: string) =>
			rig.daemon.store.listInbound({}).filter((r) => r.originKey === origin);
		/** Resolves once the start turn of a non-held worker has ended (its answer row closed, nothing left running). */
		const startTurnEnded = (rig: Rig, origin: string) =>
			rig.until(
				() =>
					rig.lines.some((l) => l.includes("event=task_turn_output_dropped")) &&
					inboundOf(rig, origin).every((r) => r.state === "answered"),
			);
		const sweepLines = (rig: Rig, event: string) => rig.lines.filter((l) => l.includes(`event=${event} `));
		interface Started {
			rig: Rig;
			row: TaskRow;
			/** The task origin of the row's worker child. */
			origin: string;
		}
		/** A registered task on a held daemon whose worker child is still in its start turn. */
		async function midStartTurn(): Promise<Started> {
			const rig = await boot({ hold: true });
			const row = await rig.register();
			const origin = taskOriginKey(row.agent);
			await rig.until(() => received(rig, origin).length === 1);
			return { rig, row, origin };
		}
		/** A registered task whose worker answered `answer` to its start turn and is idle again. */
		async function afterStartTurn(answer: string): Promise<Started> {
			const rig = await boot({ respond: () => answer });
			const row = await rig.register();
			const origin = taskOriginKey(row.agent);
			await startTurnEnded(rig, origin);
			return { rig, row, origin };
		}

		test("AC-2 sweeper status: a worker in a turn is working — the 30-minute reminder is deferred and nothing reaches the child", async () => {
			const { rig, row, origin } = await midStartTurn();
			rig.advance(31 * 60_000);
			await rig.daemon.sweepTasks();
			expect(sweepLines(rig, "task_remind_deferred")).toHaveLength(1);
			expect(sweepLines(rig, "task_remind_deferred")[0]).toContain(`task=${row.taskId}`);
			expect(sweepLines(rig, "task_remind_deferred")[0]).toContain("agentStatus=working");
			expect(received(rig, origin)).toHaveLength(1); // the start prompt only: a working child is not interrupted
			expect(inboundOf(rig, origin)).toHaveLength(1);
			expect(rig.herdrCalls).toEqual([]);
		});

		test("AC-2 sweeper status: an idle worker gets the 30-minute reminder as a follow-up row on the same origin", async () => {
			const { rig, row, origin } = await afterStartTurn("단계를 진행했습니다");
			rig.advance(31 * 60_000);
			await rig.daemon.sweepTasks();
			await rig.until(() => received(rig, origin).length === 2);
			expect(received(rig, origin)[1]).toContain("PROGRESS.md");
			const rows = inboundOf(rig, origin);
			expect(rows).toHaveLength(2);
			expect(rows[1]?.platformMessageId).toStartWith(`task:${row.agent}:followup:`);
			expect(rows[1]?.threadRef).toBe(`task:${row.taskId}`);
			expect(rig.built.get(origin)).toBe(1); // the same child, not a new one
			expect(sweepLines(rig, "task_remind_deferred")).toEqual([]);
			expect(rig.herdrCalls).toEqual([]);
		});

		test("AC-2 sweeper status: an origin that is gone is LOST — one notice, no reminder to any child", async () => {
			const { rig, row, origin } = await afterStartTurn("끝");
			const db = new Database(join(home.dir, "jabbu.db"));
			try {
				db.run("DELETE FROM inbound WHERE origin_key = ?", [origin]);
				db.run("DELETE FROM origins WHERE origin_key = ?", [origin]);
			} finally {
				db.close();
			}
			rig.advance(31 * 60_000);
			await rig.daemon.sweepTasks();
			await rig.transport.waitForPosts((text) => text.includes("에이전트 없음"));
			expect(received(rig, origin)).toHaveLength(1);
			expect(rig.daemon.store.tasks.require(row.taskId).status).toBe("working"); // LOST is a notice, not a transition
			expect(rig.herdrCalls).toEqual([]);
		});

		test("AC-2 sweeper status: PROGRESS.md status blocked moves the headless task to blocked", async () => {
			const { rig, row } = await afterStartTurn("막혔습니다");
			const progress = join(row.docsDir, "PROGRESS.md");
			const text = readFileSync(progress, "utf8");
			expect(text).toContain("status: working");
			// `needs_owner: yes` skips the one retry prompt a plain block gets first: the block is the owner's to decide.
			writeFileSync(
				progress,
				text
					.replace("status: working", "status: blocked")
					.replace(/blocked_reason:.*/, "blocked_reason: 승인 필요")
					.replace(/needs_owner:.*/, "needs_owner: yes"),
			);
			await rig.daemon.sweepTasks();
			expect(rig.daemon.store.tasks.require(row.taskId).status).toBe("blocked");
			expect(rig.herdrCalls).toEqual([]);
		});

		test("AC-2 follow-up: taskSpec:{id} resumes the task as one more row on the same origin and the same child", async () => {
			const { rig, row, origin } = await afterStartTurn("받았습니다");
			const reply = await rig.dispatch({ taskSpec: { id: row.taskId }, task: "AC-2부터 이어서 해" });
			expect(reply).toContain("재개 프롬프트를 보냈습니다");
			await rig.until(() => received(rig, origin).length === 2);
			expect(received(rig, origin)[1]).toContain("AC-2부터 이어서 해");
			const rows = inboundOf(rig, origin);
			expect(rows.map((r) => r.platformMessageId.split(":")[2])).toEqual(["start", "followup"]);
			expect(rows[1]?.originKey).toBe(origin);
			expect(rig.built.get(origin)).toBe(1);
			expect(rig.herdrCalls).toEqual([]);
		});

		test("AC-2 follow-up and progress: {mode:'worker', name, task} steers the child; {mode:'worker', name} returns the session's last answer and the ▸ T-… summary line", async () => {
			const { rig, row, origin } = await midStartTurn();
			// A turn is running: the follow-up becomes a steer of that turn, on the same origin.
			const sent = await rig.dispatch({ mode: "worker", name: row.agent, task: "테스트도 추가해" });
			expect(sent).toContain(`진행 확인: jabbu_dispatch {mode:"worker", name:"${row.agent}"}`);
			await rig.until(() => received(rig, origin).length === 2);
			expect(received(rig, origin)[1]).toBe("steer:테스트도 추가해");
			expect(inboundOf(rig, origin).map((r) => r.platformMessageId.split(":")[2])).toEqual(["start", "followup"]);
			// The progress read: the origin's session file (what omp writes) and the judged PROGRESS.md line.
			const dir = rig.daemon.store.getOrigin(origin)?.sessionDir ?? "";
			mkdirSync(dir, { recursive: true });
			const answer = `회전 로직을 ${"x".repeat(5)} 구현했습니다`;
			writeFileSync(
				join(dir, "s1.jsonl"),
				`${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: answer }] } })}\n`,
			);
			const read = await rig.dispatch({ mode: "worker", name: row.agent });
			expect(read).toStartWith(`▸ ${row.agent} 최근 출력:\n${answer}`);
			expect(read).toMatch(new RegExp(`\\n▸ ${row.taskId} AC \\d+/\\d+ `));
			expect(read).toContain(" · working · ");
			expect(rig.herdrCalls).toEqual([]);
		});

		test("AC-2 owner stop: pause aborts the child's turn and holds queued rows; resume releases them", async () => {
			const { rig, row, origin } = await midStartTurn();
			const driver = rig.drivers.get(origin);
			const paused = await rig.daemon.controlTask(row.taskId, "pause");
			expect(paused.ok).toBe(true);
			expect(driver?.calls).toContain("abort");
			expect(rig.daemon.store.tasks.isPaused(rig.daemon.store.tasks.require(row.taskId))).toBe(true);
			expect(sweepLines(rig, "task_interrupt")[0]).toContain("confirmed=true");
			// A row that arrives for the paused task waits: not even the pending-retry sweep starts it.
			rig.daemon.store.recordInbound({
				originKey: origin,
				platformMessageId: `task:${row.agent}:followup:held`,
				textRef: "멈춘 사이 온 후속",
				threadRef: `task:${row.taskId}`,
			});
			// Past `PENDING_ALERT_AFTER` sweeps: a retry of the held row would count as a failed one and alert the owner.
			for (let sweep = 0; sweep < 6; sweep++) {
				rig.advance(60_000);
				await rig.daemon.sweep();
			}
			expect(rig.lines.filter((l) => l.includes("event=pending_dispatch_notified"))).toEqual([]);
			expect(rig.transport.posts((text) => text.includes(origin))).toEqual([]);
			expect(rig.daemon.store.getInbound(`task:${row.agent}:followup:held`)?.state).toBe("pending");
			expect(received(rig, origin)).toHaveLength(1);
			const resumed = await rig.daemon.controlTask(row.taskId, "resume");
			expect(resumed.ok).toBe(true);
			await rig.until(() => received(rig, origin).some((c) => c.includes("멈춘 사이 온 후속")));
			expect(rig.daemon.store.getInbound(`task:${row.agent}:followup:held`)?.state).not.toBe("pending");
			expect(rig.daemon.store.tasks.isPaused(rig.daemon.store.tasks.require(row.taskId))).toBe(false);
			expect(rig.herdrCalls).toEqual([]);
		});

		test("AC-2 close: `tasks close` (IPC tasks_sync) stops an idle worker once, herdr never runs", async () => {
			const { rig, row, origin } = await afterStartTurn("끝");
			const driver = rig.drivers.get(origin);
			expect(driver?.stops).toBe(0);
			rig.daemon.store.tasks.transition(row.taskId, "done", "human", "close");
			expect(await callDaemon(rig.daemon.socketPath, { op: "tasks_sync", id: row.taskId })).toMatchObject({ ok: true });
			await rig.until(() => (driver?.stops ?? 0) >= 1);
			expect(driver?.stops).toBe(1);
			expect(rig.herdrCalls).toEqual([]);
		});

		test("AC-2 close: closing a worker that is mid-turn does not cut the turn; the child stops when the turn ends", async () => {
			const { rig, row, origin } = await midStartTurn();
			const driver = rig.drivers.get(origin);
			rig.daemon.store.tasks.transition(row.taskId, "cancelled", "human", "close");
			expect(await callDaemon(rig.daemon.socketPath, { op: "tasks_sync", id: row.taskId })).toMatchObject({ ok: true });
			expect(driver?.stops).toBe(0);
			expect(driver?.calls).not.toContain("abort");
			driver?.release();
			await rig.until(() => (driver?.stops ?? 0) >= 1);
			expect(driver?.stops).toBe(1);
			expect(rig.herdrCalls).toEqual([]);
		});

		/** The user turns the fake session of `sessionDir` recorded, in order (what the worker's omp saw). */
		const userTurns = (sessionDir: string): string[] =>
			(sessions.sessions.get(sessionDir)?.entries ?? [])
				.filter((e) => e.message?.role === "user")
				.map((e) => JSON.stringify(e.message?.content));

		/**
		 * The planned restart of a daemon whose worker is mid-turn: drain, record the cut turns (restart-cut.json), stop.
		 * `before` runs while the turn still runs (a test closes the task there).
		 */
		async function cutAndStop(rig: Rig, before?: () => void): Promise<void> {
			await rig.until(() => rig.daemon.store.listInbound({ state: "dispatched" }).length > 0); // the turn is recorded
			before?.();
			rig.daemon.setDraining(true);
			expect(await rig.daemon.drainCut("20261125-000000")).toMatchObject({ ok: true, opRefs: 1 });
			// The cut stays queryable for its stamp until the restart (r45 F1); any other stamp sees nothing.
			expect(
				await callDaemon(rig.daemon.socketPath, { op: "drain_cut_status", applyStamp: "20261125-000000" }),
			).toMatchObject({ ok: true, cut: { applyStamp: "20261125-000000", opRefs: 1 } });
			expect(
				await callDaemon(rig.daemon.socketPath, { op: "drain_cut_status", applyStamp: "20261125-999999" }),
			).toEqual({
				ok: true,
				cut: null,
			});
			await rig.daemon.stop();
		}

		test("AC-4: a worker cut mid-turn by a planned restart resumes in the same session file, with one cut- row and the continue prompt once", async () => {
			const { rig: first, row, origin } = await midStartTurn();
			const sessionDir = first.daemon.store.getOrigin(origin)?.sessionDir ?? "";
			const sessionId = sessions.sessions.get(sessionDir)?.sessionId;
			expect(sessionId).toBeDefined();
			const started = inboundOf(first, origin)[0];
			await cutAndStop(first);

			const second = await boot({ respond: () => "이어서 했습니다" });
			await second.until(() => second.lines.some((l) => l.includes("event=recovery_continued")));
			await second.until(() => second.lines.some((l) => l.includes("event=task_turn_output_dropped")));
			const cut = inboundOf(second, origin).filter((r) => r.platformMessageId.startsWith("cut-"));
			expect(cut.map((r) => r.platformMessageId)).toEqual([`cut-${started?.platformMessageId}`]);
			expect(cut[0]?.textRef).toStartWith(CONTINUE_PROMPT);
			expect(cut[0]?.threadRef).toBe(`task:${row.taskId}`);
			// The new process's child opened the same session (same dir, same session id) and got the prompt once.
			expect(second.drivers.get(origin)?.calls).toContain("openSession");
			expect(sessions.sessions.get(sessionDir)?.sessionId).toBe(sessionId);
			const resumePrompts = received(second, origin).filter((c) => c.startsWith(`prompt:${CONTINUE_PROMPT}`));
			expect(resumePrompts).toHaveLength(1);
			expect(received(second, origin)).toHaveLength(1);
			expect(userTurns(sessionDir)).toHaveLength(2); // the start prompt and the resume prompt: one session
			expect(second.lines.filter((l) => l.includes("event=recovery_continued"))).toHaveLength(1);
			expect(second.herdrCalls).toEqual([]);
		});

		for (const closed of ["done", "cancelled"] as const) {
			test(`AC-4: a ${closed} task's cut turn is not resumed — no cut- row, no child, no notice`, async () => {
				const { rig: first, row, origin } = await midStartTurn();
				await cutAndStop(first, () => first.daemon.store.tasks.transition(row.taskId, closed, "human", "close"));

				const second = await boot({ respond: () => "이어서" });
				await second.until(() => second.lines.some((l) => l.includes("event=recovery_interrupted")));
				expect(second.lines.filter((l) => l.includes("event=recovery_continued"))).toEqual([]);
				expect(inboundOf(second, origin).filter((r) => r.platformMessageId.startsWith("cut-"))).toEqual([]);
				expect(inboundOf(second, origin)[0]?.state).toBe("failed_notified");
				// Recovery's own reader child may exist, but no turn starts and no prompt goes to any child.
				expect(second.lines.filter((l) => l.includes(`event=turn_start origin=${origin} `))).toEqual([]);
				expect(received(second, origin)).toEqual([]);
				expect(second.daemon.store.listDeliveries({ originKey: origin })).toEqual([]);
				expect(second.herdrCalls).toEqual([]);
			});
		}

		test("AC-4: a frozen bot holds the resume prompt; the first sweep after the unfreeze sends it once", async () => {
			const { rig: first, row, origin } = await midStartTurn();
			await cutAndStop(first);

			const realNow = Date.now;
			let probeNow = realNow();
			Date.now = () => probeNow; // the freeze probe captures Date.now at construction: a fake crosses its cache window
			try {
				writeFreeze(home.dir, { reason: "hold", by: "cli", now: probeNow });
				const second = await boot({ respond: () => "이어서 했습니다" });
				await second.until(() => second.lines.some((l) => l.includes("event=recovery_continued")));
				second.advance(60_000);
				await second.daemon.sweep();
				// Pause and resume run on the origin's serial chain, behind every dispatch attempt made so far (the boot's, the
				// sweep's): once they settle, a row that was not held would have started its turn. The resume's own drain is held too.
				expect((await second.daemon.controlTask(row.taskId, "pause")).ok).toBe(true);
				expect((await second.daemon.controlTask(row.taskId, "resume")).ok).toBe(true);
				const cut = inboundOf(second, origin).filter((r) => r.platformMessageId.startsWith("cut-"));
				expect(cut).toHaveLength(1);
				expect(cut[0]?.state).toBe("pending");
				expect(received(second, origin)).toEqual([]);
				expect(second.lines.filter((l) => l.includes(`event=turn_start origin=${origin} `))).toEqual([]);

				clearFreeze(home.dir);
				probeNow += 3_000;
				second.advance(3_000);
				await second.daemon.sweep();
				await second.until(() => received(second, origin).length === 1);
				expect(received(second, origin)[0]).toStartWith(`prompt:${CONTINUE_PROMPT}`);
				await second.until(() => inboundOf(second, origin).every((r) => r.state !== "pending"));
				expect(received(second, origin)).toHaveLength(1);
			} finally {
				Date.now = realNow;
			}
		});

		test("AC-4: the answer of a task turn leaves no delivery row — the text is dropped with one log line", async () => {
			const { rig, origin } = await afterStartTurn("구현 결과를 길게 설명하는 답");
			expect(inboundOf(rig, origin)[0]?.state).toBe("answered");
			expect(rig.daemon.store.listDeliveries({ originKey: origin })).toEqual([]);
			expect(rig.lines.filter((l) => l.includes("event=task_turn_output_dropped"))).toHaveLength(1);
			expect(rig.transport.posts((text) => text.includes("구현 결과"))).toEqual([]);
		});

		test("AC-4: a failed task turn leaves no delivery row and no failure notice in any chat", async () => {
			const { rig, origin } = await midStartTurn();
			rig.drivers.get(origin)?.crash(1);
			await rig.until(() => rig.lines.some((l) => l.includes("event=turn_failed")));
			expect(inboundOf(rig, origin)[0]?.state).toBe("failed_notified");
			expect(rig.daemon.store.listDeliveries({ originKey: origin })).toEqual([]);
			expect(rig.transport.posts((text) => text.includes("[turn failed]"))).toEqual([]);
			expect(rig.herdrCalls).toEqual([]);
		});
	});
});

describe("task-headless-runtime", () => {
	const tempDir = useTempDirs();

	const signal = new AbortController().signal;
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	describe("tasks.runtime column (AC-5)", () => {
		test("a ledger from before the column opens with every row read as herdr; a new row can be headless", () => {
			const db = new Database(":memory:", { strict: true });
			// The tasks table exactly as the code before `runtime` created it.
			db.run(TASK_SCHEMA.replace(",\n\truntime TEXT NOT NULL DEFAULT 'herdr'", ""));
			expect((db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name)).not.toContain(
				"runtime",
			);
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at) VALUES ('T-20261001-01', 't', 'L1', 'o', 'c:1', NULL, '/r', '/r-t', 'task/T-20261001-01',
				't-20261001-01', 'working', '[]', 1, 1)`,
			);
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => 5 } });
			expect(ledger.require("T-20261001-01").runtime).toBe("herdr");
			const fresh = ledger.register({
				title: "n",
				risk: "L1",
				originKey: "o",
				threadRef: "c:1",
				host: null,
				repo: "/r",
				acceptance: [],
				runtime: "headless",
			});
			expect(ledger.require(fresh.taskId).runtime).toBe("headless");
		});
	});

	describe("jabbu_dispatch tool contract (AC-7)", () => {
		const build = (tasks?: LocalTask["tasks"]) =>
			buildDispatchTool({
				originKey: "discord/dm/200000000000000001",
				ompExecutable: "omp",
				homeDir: "/h",
				workspaceDir: "/h/workspace",
				log: { info() {}, warn() {} },
				run: async () => {
					throw new Error("nothing may run");
				},
				...(tasks === undefined ? {} : { tasks }),
			});

		test("the mode enum is simple|worker, and a headless port alone (no herdr) opens the worker parameters", () => {
			const tool = build(localTask("headless", fakeMailbox().port).tasks);
			const properties = (tool.parameters as { properties: Record<string, { enum?: string[] }> }).properties;
			expect(properties.mode?.enum).toEqual(["simple", "worker"]);
			expect(Object.keys(properties)).toEqual(expect.arrayContaining(["name", "host", "cwd", "taskSpec"]));
		});

		test("a local worker start without taskSpec is an error; the old mode name is not accepted; a host still needs herdr", async () => {
			const { row, tasks } = localTask("headless", fakeMailbox().port);
			const tool = build(tasks);
			await expect(tool.execute({ mode: "worker", name: "x", task: "y" }, { signal })).rejects.toThrow(
				"등록된 로컬 작업이 아닙니다",
			);
			await expect(
				tool.execute({ mode: "worker", name: row.agent.replace("01", "09"), task: "y" }, { signal }),
			).rejects.toThrow("taskSpec으로 등록");
			await expect(tool.execute({ mode: "herdr", name: row.agent }, { signal })).rejects.toThrow("simple 또는 worker");
			await expect(tool.execute({ host: "wsl", name: "x", task: "y" }, { signal })).rejects.toThrow(
				"herdr가 꺼져 있어",
			);
		});

		test("with neither herdr nor a headless port the tool is simple-only", () => {
			const tool = build();
			expect(Object.keys((tool.parameters as { properties: object }).properties)).toEqual(["task"]);
		});
	});

	describe("headlessRuntime (AC-2)", () => {
		const { row } = localTask("headless");
		const origin = taskOriginKey(row.agent);

		test("TASK origins are told apart from lane origins by the prefix", () => {
			expect(origin).toBe("jabbu/task/t-20261112-01");
			expect(isTaskOrigin(origin)).toBe(true);
			expect(isTaskOrigin("jabbu/work/x")).toBe(false);
		});

		test("status: no origin is gone, a turn in progress is working, otherwise idle with the session file", async () => {
			const mailbox = fakeMailbox();
			const runtime = headlessRuntime(mailbox.port);
			expect(await runtime.status(row)).toEqual({ ok: true, status: "gone" });
			expect(await runtime.exists(row)).toEqual({ ok: true, exists: false });
			mailbox.origins.add(origin);
			expect(await runtime.status(row)).toEqual({ ok: true, status: "idle" });
			mailbox.busy.add(origin);
			mailbox.files.set(origin, "/s/a.jsonl");
			expect(await runtime.status(row)).toEqual({ ok: true, status: "working", sessionPath: "/s/a.jsonl" });
			expect(await runtime.exists(row)).toEqual({ ok: true, exists: true });
		});

		test("start opens the origin and routes the prompt; prompt routes a follow-up; neither waits for the turn", async () => {
			const mailbox = fakeMailbox();
			const runtime = headlessRuntime(mailbox.port);
			expect(await runtime.start(row, "시작해")).toEqual({ ok: true, paneId: "" });
			expect(await runtime.prompt(row, "재촉")).toEqual({ ok: true });
			expect(mailbox.calls.ensured).toEqual([[origin, `/sessions/${origin}`]]);
			expect(mailbox.calls.routed.map((r) => [r.originKey, r.text, r.ownerVerified, r.threadRef])).toEqual([
				[origin, "시작해", true, `task:${row.taskId}`],
				[origin, "재촉", true, `task:${row.taskId}`],
			]);
			expect(new Set(mailbox.calls.routed.map((r) => r.platformMessageId)).size).toBe(2);
		});

		test("r42 F8: a failed route makes prompt() report failure (not delivery); start still reports at once", async () => {
			const mailbox = fakeMailbox();
			mailbox.calls.failRoute = new Error("mailbox closed");
			const warned: string[] = [];
			const runtime = headlessRuntime(mailbox.port, (event) => warned.push(event));
			expect(await runtime.prompt(row, "재촉")).toEqual({ ok: false, error: "Error: mailbox closed" });
			expect(warned).toEqual(["task_send_failed"]);
			// `start` stays fire-and-forget: it reports at once and only logs the failed send.
			expect(await runtime.start(row, "시작해")).toEqual({ ok: true, paneId: "" });
			for (let tick = 0; tick < 3; tick++) await Promise.resolve(); // let the rejected route reach its catch
			expect(warned).toEqual(["task_send_failed", "task_send_failed"]);
		});

		test("read: the last assistant answer of the session file, redacted; no file or session reads as empty", async () => {
			const mailbox = fakeMailbox();
			const runtime = headlessRuntime(mailbox.port);
			expect(await runtime.read(row)).toEqual({ ok: true, output: "" });
			mailbox.files.set(origin, join(tmpdir(), "jabbu-no-such-session.jsonl"));
			expect(await runtime.read(row)).toEqual({ ok: true, output: "" });
			const dir = tempDir("jabbu-headless-");
			dirs.push(dir);
			const file = join(dir, "s.jsonl");
			const token = ["xox", "b-TEST-0-fakefake"].join("");
			const line = (role: string, text: string) =>
				JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } });
			writeFileSync(
				file,
				`${[line("assistant", "첫 답"), line("user", "다음"), line("assistant", `끝 답 ${token}`)].join("\n")}\n`,
			);
			mailbox.files.set(origin, file);
			const read = await runtime.read(row);
			expect(read.ok).toBe(true);
			expect(read.output).toContain("끝 답");
			expect(read.output).not.toContain("첫 답");
			expect(read.output).not.toContain(token);
		});

		test("AC-6: an agy row reads the print driver's last answer from the session dir, with no driver alive", async () => {
			const dir = tempDir("jabbu-headless-agy-");
			dirs.push(dir);
			const token = ["xox", "b-TEST-0-fakefake"].join("");
			writeFileSync(join(dir, AGY_LAST_ANSWER_FILE), `PROGRESS S2 끝 ${token}`);
			// The daemon's real port: the store's origin row only, no router (an idle-stopped origin has no driver).
			const origins = new Map([[origin, { sessionDir: dir }]]);
			const ctx = { store: { getOrigin: (key: string) => origins.get(key) } } as unknown as DaemonContext;
			const port = taskMailboxPort(ctx);
			const agyRow = { ...row, workerModel: "agy:gemini-4-hydrogen-high" };
			const read = await headlessRuntime(port).read(agyRow);
			expect(read.ok).toBe(true);
			expect(read.output).toContain("PROGRESS S2 끝");
			expect(read.output).not.toContain(token);
			origins.set(origin, { sessionDir: join(dir, "empty") });
			expect(await headlessRuntime(port).read(agyRow)).toEqual({ ok: true, output: "" });
		});

		test("interrupt pauses the turn and says whether it stopped; close lets the child end without cutting the turn", async () => {
			const mailbox = fakeMailbox();
			const runtime = headlessRuntime(mailbox.port);
			mailbox.busy.add(origin);
			const stopped = await runtime.interrupt(row);
			expect(stopped).toMatchObject({ confirmed: true, status: "idle" });
			expect(mailbox.calls.paused).toEqual([origin]);
			mailbox.calls.pauseBusy = true;
			expect(await runtime.interrupt(row)).toMatchObject({ confirmed: false, status: "working" });
			expect(await runtime.close(row)).toEqual({ ok: true });
			expect(mailbox.calls.stopped).toEqual([origin]);
		});

		test("runtimeFor picks by the row: headless needs the port, herdr rows never touch it", () => {
			const mailbox = fakeMailbox();
			const options = { herdr: () => ({}) };
			expect(() => runtimeFor(row, options)).toThrow("Mailbox 포트가 없습니다");
			const headless = runtimeFor(row, { ...options, headless: mailbox.port });
			expect(headless).toBeDefined();
			const herdrRow = { ...row, runtime: "herdr" as const };
			expect(runtimeFor(herdrRow, options)).toBeDefined();
		});

		test("AC-7: a herdr agy row's status, follow-up and close go to herdr even with the headless port", async () => {
			const mailbox = fakeMailbox();
			const calls: string[] = [];
			const run = async (cmd: string[]) => {
				calls.push(cmd.slice(1, 3).join(" "));
				return {
					code: 0,
					stdout: JSON.stringify({ result: { agents: [{ name: row.agent, status: "idle" }] } }),
					timedOut: false,
				};
			};
			const agyRow = { ...row, runtime: "herdr" as const, workerModel: "agy:gemini-4-hydrogen-high" };
			const runtime = runtimeFor(agyRow, { herdr: () => ({ run }), headless: mailbox.port });
			await runtime.status(agyRow);
			await runtime.prompt(agyRow, "다음");
			await runtime.close(agyRow);
			expect(calls.some((call) => call.startsWith("agent"))).toBe(true);
			expect(calls.length).toBeGreaterThanOrEqual(3);
			expect(mailbox.calls.routed).toEqual([]);
			expect(mailbox.calls.stopped).toEqual([]);
			expect(mailbox.calls.ensured).toEqual([]);
		});
	});
});

describe("task-headless-spawn", () => {
	/**
	 * AC-3 on the real process: a bot whose `agent` is "agy" still runs a [TASK] worker origin's turn through the omp
	 * `--mode rpc` child. The fake omp executable records its argv, env and cwd; the fake agy records any call that is
	 * not a version probe. The task row and its pending start row are seeded before the daemon starts, so the daemon's
	 * own boot dispatch builds the child through `run.ts` `driverFactory`.
	 */
	const WORKER_MODEL = "zai/glm-5.4-flash";

	let home: TestHome | undefined;

	afterEach(() => {
		killSpawned();
		home?.remove();
		home = undefined;
	});

	/** `#!/bin/sh` script answering the version probe like the real CLI and appending `record` for anything else. */
	const probeScript = (versionLine: string, record: string): string =>
		`#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${versionLine}"; exit 0; fi\n${record}\nexit 0\n`;

	describe("a [TASK] worker origin of a daemon whose bot agent is agy", () => {
		test("AC-3: its child is omp --mode rpc (no rpc-ui dialogs) in the task worktree with the worker model, the floors prompt and OMP_WIKI_NOTE_DISABLE=1; agy never runs", async () => {
			home = makeHome("jabbu-task-spawn-");
			const rec = join(home.dir, "rec");
			mkdirSync(rec);
			writeFileSync(
				home.config.ompExecutable,
				probeScript(
					"omp/0.0.0-stub",
					`printf '%s\\0' "$@" > "${rec}/omp-argv"\npwd -P > "${rec}/omp-cwd"\nenv > "${rec}/omp-env"`,
				),
				{ mode: 0o755 },
			);
			const agy = join(home.dir, "fake-agy");
			writeFileSync(agy, probeScript("agy 0.0.0-stub", `echo "$@" >> "${rec}/agy-calls"`), { mode: 0o755 });
			const configText = JSON.parse(readFileSync(home.config.configPath, "utf8")) as Record<string, unknown>;
			writeFileSync(
				home.config.configPath,
				JSON.stringify({
					...configText,
					agent: "agy",
					agyExecutable: agy,
					channels: {
						discord: {
							ownerUserId: OWNER,
							botTokenFile: "secrets/discord-bot-token",
							applicationId: "600000000000000000",
						},
					},
				}),
				{ mode: 0o600 },
			);

			// The ledger a previous run left: one headless task on the worker model and its start row waiting on the task origin.
			const store = openBotStore(join(home.dir, "jabbu.db"), { now: Date.now }, "Asia/Seoul");
			const row = store.tasks.register({
				title: "헤드리스 워커",
				risk: "L1",
				originKey: `discord/dm/${OWNER_DM}`,
				threadRef: `${OWNER_DM}:400000000000000001`,
				host: null,
				repo: join(home.dir, "repo"),
				acceptance: [{ id: "AC-1", text: "하나" }],
				worker: { tier: "low", tierReason: "test", model: WORKER_MODEL },
				runtime: "headless",
			});
			const origin = taskOriginKey(row.agent);
			store.ensureOrigin(origin, join(home.dir, "sessions", "task-origin"));
			store.recordInbound({
				originKey: origin,
				platformMessageId: `task:${row.agent}:start:seed`,
				textRef: "시작",
				threadRef: `task:${row.taskId}`,
			});
			store.close();

			const daemon = spawnDaemon(home.dir, join(home.dir, "transport.jsonl"));
			await daemon.waitLog(/event=daemon_ready/);
			// The fake child exits without a ready frame: the boot dispatch fails once its argv is on disk.
			await daemon.waitLog(new RegExp(`event=dispatch_failed origin=${origin} .*omp exited \\(code 0\\) before ready`));

			const argv = readFileSync(join(rec, "omp-argv"), "utf8").split("\0").slice(0, -1);
			expect(argv[argv.indexOf("--mode") + 1]).toBe("rpc");
			expect(argv).not.toContain("rpc-ui");
			expect(argv[argv.indexOf("--model") + 1]).toBe(WORKER_MODEL);
			expect(argv[argv.indexOf("--append-system-prompt") + 1]).toContain("# jabbu 워커 안내");
			expect(argv[argv.indexOf("--session-dir") + 1]).toStartWith(join(home.dir, "sessions"));
			expect(readFileSync(join(rec, "omp-cwd"), "utf8").trim()).toBe(realpathSync(row.worktree));
			expect(readFileSync(join(rec, "omp-env"), "utf8").split("\n")).toContain("OMP_WIKI_NOTE_DISABLE=1");
			expect(existsSync(join(rec, "agy-calls"))).toBe(false);
		});
	});
});

describe("task-agy-headless", () => {
	const dirs: string[] = [];
	afterAll(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	/** A daemon context with only what `taskDriver` and `noteAgyTaskLimit` read: config, ledger, log, sweeper. */
	function context(options: { runtime: TaskRow["runtime"]; workerModel?: string }) {
		const home = mkdtempSync(join(tmpdir(), "jabbu-task-agy-"));
		dirs.push(home);
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => Date.parse("2026-11-26T00:00:00Z") },
		});
		const row = ledger.register({
			title: "agy 시범",
			risk: "L0",
			originKey: "discord/dm/200000000000000001",
			threadRef: "c:1",
			host: null,
			repo: join(home, "repo"),
			acceptance: [],
			runtime: options.runtime,
			...(options.workerModel === undefined
				? {}
				: { worker: { tier: "low" as const, tierReason: "기본값", model: options.workerModel } }),
		});
		mkdirSync(row.worktree, { recursive: true });
		const executable = join(home, "agy");
		writeFileSync(
			executable,
			`#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-agy-print-child.ts")}" "$@"\n`,
		);
		chmodSync(executable, 0o755);
		const blocked: Array<{ row: TaskRow; line: string }> = [];
		const warnings: string[] = [];
		const ctx = {
			options: { config: { homeDir: home, agyExecutable: executable, ompExecutable: "omp" } },
			store: { tasks: ledger },
			log: { debug() {}, info() {}, warn: (event: string) => warnings.push(event), error() {} },
			// Never settles: `noteAgyTaskLimit` must return without waiting for it.
			taskSweeper: {
				blockOnAgyLimit: (target: TaskRow, line: string) => {
					blocked.push({ row: target, line });
					return new Promise<void>(() => {});
				},
			},
		} as unknown as DaemonContext;
		return { home, ledger, row, ctx, blocked, warnings, origin: taskOriginKey(row.agent) };
	}

	test("AC-4: an agy [TASK] origin gets the print driver with the row's model, floors and OMP_WIKI_NOTE_DISABLE=1", async () => {
		const { home, row, ctx, origin } = context({ runtime: "headless", workerModel: "agy:gemini-4-hydrogen-high" });
		const log = join(home, "fake.log");
		writeFileSync(log, "");
		const sessionDir = join(home, "sessions", "t");
		const env = { env: { FAKE_AGY_LOG: log }, baseEnv: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" } };
		const driver = taskDriver(ctx, origin, sessionDir, env);
		expect(driver).toBeInstanceOf(AgyPrintDriver);
		await driver.start();
		const final = Promise.withResolvers<OmpFinal>();
		driver.onFinal((value) => final.resolve(value));
		await driver.prompt("시작");
		expect(await final.promise).toMatchObject({ status: "completed" });
		expect((await driver.state()).model).toBe("agy/gemini-4-hydrogen-high");
		await driver.stop();
		const entries = readFileSync(log, "utf8")
			.split("\n")
			.filter((line) => line !== "")
			.map(
				(line) => JSON.parse(line) as { kind: string; argv?: string[]; env?: Record<string, string>; line?: string },
			);
		const argv = entries.find((entry) => entry.kind === "argv")?.argv ?? [];
		const secrets = join(home, "secrets");
		expect(argv[argv.indexOf("--model") + 1]).toBe("gemini-4-hydrogen-high");
		expect(argv[argv.indexOf("--settings") + 1]).toBe(agySettings([row.worktree], agySecretsDirs(secrets)));
		expect(argv[argv.indexOf("--log-file") + 1]).toStartWith(
			join(home, ".gemini", "antigravity-cli", "log", "cli-task-"),
		);
		expect(entries.find((entry) => entry.kind === "env")?.env?.OMP_WIKI_NOTE_DISABLE).toBe("1");
		const first = JSON.parse(entries.find((entry) => entry.kind === "in")?.line ?? "{}");
		expect(first.message.content).toBe(`${buildWorkerFloorsPrompt(secrets, row)}\n\n시작`);
	});

	test("AC-4: a non-agy [TASK] origin keeps the omp RPC driver", () => {
		const { ctx, origin } = context({ runtime: "headless" });
		expect(taskDriver(ctx, origin, "/nowhere", { env: {} })).toBeInstanceOf(RpcOmpDriver);
	});

	test("AC-5: a headless agy 429 turn end blocks once through the sweeper without waiting; other ends do nothing", () => {
		const limit = "agy rate limited (429): RESOURCE_EXHAUSTED (code 429): Individual quota reached.";
		const agy = context({ runtime: "headless", workerModel: "agy:gemini-4-hydrogen-high" });
		expect(
			noteAgyTaskLimit(agy.ctx, { originKey: agy.origin, error: limit, text: "", openDialogs: 0 }),
		).toBeUndefined();
		expect(agy.blocked.map((call) => [call.row.taskId, call.line])).toEqual([[agy.row.taskId, limit]]);
		noteAgyTaskLimit(agy.ctx, { originKey: agy.origin, error: "model exploded", text: "", openDialogs: 0 });
		noteAgyTaskLimit(agy.ctx, { originKey: agy.origin, text: "done", openDialogs: 0 });
		const herdr = context({ runtime: "herdr", workerModel: "agy:gemini-4-hydrogen-high" });
		noteAgyTaskLimit(herdr.ctx, { originKey: herdr.origin, error: limit, text: "", openDialogs: 0 });
		const omp = context({ runtime: "headless" });
		noteAgyTaskLimit(omp.ctx, { originKey: omp.origin, error: limit, text: "", openDialogs: 0 });
		expect(agy.blocked).toHaveLength(1);
		expect(herdr.blocked).toEqual([]);
		expect(omp.blocked).toEqual([]);

		const done = context({ runtime: "headless", workerModel: "agy:gemini-4-hydrogen-high" });
		done.ledger.transition(done.row.taskId, "review", "bot", "outcome");
		done.ledger.transition(done.row.taskId, "done", "human", "merged");
		noteAgyTaskLimit(done.ctx, { originKey: done.origin, error: limit, text: "", openDialogs: 0 });
		expect(done.blocked).toEqual([]);
	});

	describe("headlessResumeArgs (r66 F6)", () => {
		test("floors and the owner's --append-system-prompt ride one flag", () => {
			expect(headlessResumeArgs(["--append-system-prompt", "OWNER RULES"], null, "FLOORS")).toEqual([
				"--append-system-prompt",
				"OWNER RULES\n\nFLOORS",
			]);
		});

		test("without an owner flag the floors get their own single flag, after --model", () => {
			expect(headlessResumeArgs(["--thinking", "low"], "model-x", "FLOORS")).toEqual([
				"--thinking",
				"low",
				"--model",
				"model-x",
				"--append-system-prompt",
				"FLOORS",
			]);
		});

		test("no owner args at all: exactly one --append-system-prompt flag", () => {
			const args = headlessResumeArgs(undefined, null, "FLOORS");
			expect(args).toEqual(["--append-system-prompt", "FLOORS"]);
			expect(args.filter((arg) => arg === "--append-system-prompt")).toHaveLength(1);
		});

		test("an owner --append-system-prompt= form is joined in place, still one flag", () => {
			const args = headlessResumeArgs(["--append-system-prompt=OWNER RULES"], null, "FLOORS");
			expect(
				args.filter((arg) => arg === "--append-system-prompt" || arg.startsWith("--append-system-prompt=")),
			).toHaveLength(1);
			expect(args).toContain("--append-system-prompt=OWNER RULES\n\nFLOORS");
		});
	});
});
