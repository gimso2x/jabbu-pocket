import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tasksCommand } from "../src/cli/tasks";
import { tasksLand } from "../src/cli/tasks-land";
import { openBotStore } from "../src/core/origin";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { type LandEntryHost, landReviewed } from "../src/daemon/daemon-task-land-entry";
import { callDaemon, startIpcServer } from "../src/daemon/ipc";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { dispatchEnv } from "../src/dispatch/omp";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { readStatusFromDb } from "../src/ops/status";
import { redact } from "../src/redact";
import type { TaskJudgement } from "../src/tasks/checker";
import { acceptanceItems, docsDirOf } from "../src/tasks/docs";
import type { TaskEvaluation } from "../src/tasks/evaluate";
import { landTask, type TaskLandDeps } from "../src/tasks/land";
import { openTaskLedger, TaskLedger, type TaskRow } from "../src/tasks/ledger";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { discordBinding, GUILD, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { runCliCapture } from "./helpers/daemon-process";
import { ROOMY_STATFS, testDaemon } from "./helpers/disk";

describe("cli-tasks-land", () => {
	const CHANNEL = "111111111111111111";
	const THREAD = "222222222222222222";
	const clock = { now: () => Date.now() };

	const git = (dir: string, ...args: string[]): string =>
		execFileSync("git", ["-C", dir, ...args], { env: dispatchEnv(process.env), encoding: "utf8" }).trim();

	const passed = (over: Partial<TaskJudgement> = {}): TaskEvaluation => ({
		ok: true,
		judgement: { problems: [], integrityWarnings: [], ...over } as Partial<TaskJudgement> as TaskJudgement,
	});

	let root: string;
	let repo: string;
	let home: TestHome;
	let daemon: Daemon;
	let transport: WaitingDiscordTransport;
	let judge: () => Promise<TaskEvaluation>;
	/** Modes the core landing was asked with, one entry per call. */
	let landModes: Array<TaskLandDeps["mode"]>;
	/** Set by a test to hold every core landing until it resolves. */
	let landGate: Promise<void> | undefined;
	/** Resolves when the first core landing of a test has started. */
	let landEntered: PromiseWithResolvers<void>;
	const stops: Array<() => void> = [];

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "jabbu-cli-land-"));
		repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo], { env: dispatchEnv(process.env) });
		git(repo, "config", "user.name", "t");
		git(repo, "config", "user.email", "t@example.test");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "readme\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "init");
		judge = async () => passed();
		landModes = [];
		landGate = undefined;
		landEntered = Promise.withResolvers<void>();
		home = makeHome("jabbu-cli-land-home-");
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [new DiscordBinding(new DiscordChannel(transport, { ownerUserId: OWNER }), { peerPartWaitMs: 0 })],
			log: createLogger({ sink: () => {}, clock, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			taskLand: async (row, deps) => {
				landModes.push(deps.mode);
				landEntered.resolve();
				await landGate;
				return landTask(row, { ...deps, judge: () => judge() });
			},
		});
		await daemon.start();
	});

	afterEach(async () => {
		for (const stop of stops.splice(0)) stop();
		await daemon.stop();
		home.remove();
		rmSync(root, { recursive: true, force: true });
	});

	/** A task in `status`: for `review` a reached local task (worktree branch with one feature commit and its evidence). */
	function seed(status: TaskRow["status"], threadRef = `${CHANNEL}:${THREAD}`): TaskRow {
		const tasks = daemon.store.tasks;
		const registered = tasks.register({
			title: "로그 회전",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
			threadRef,
			host: null,
			repo,
			acceptance: acceptanceItems(["하나"]),
		});
		const { worktree, branch, taskId } = registered;
		git(repo, "worktree", "add", "-q", "-b", branch, worktree, "main");
		tasks.setBaseSha(taskId, git(worktree, "rev-parse", "HEAD"));
		writeFileSync(join(worktree, "a.txt"), "task a\n");
		git(worktree, "add", "a.txt");
		git(worktree, "commit", "-q", "-m", "feat: a");
		const feat = git(worktree, "rev-parse", "HEAD");
		const docs = docsDirOf(registered);
		mkdirSync(docs, { recursive: true });
		writeFileSync(join(docs, "outcome.md"), `## AC-1\n- commit: ${feat.slice(0, 9)} feat: a\n`);
		writeFileSync(join(docs, "PROGRESS.md"), `- [x] S1 | 증거: commit ${feat.slice(0, 7)}\n`);
		git(worktree, "add", "docs");
		git(worktree, "commit", "-q", "-m", "docs: evidence");
		if (status !== "working") tasks.transition(taskId, status, status === "done" ? "human" : "bot");
		return tasks.require(taskId);
	}

	/** `jabbu-pocket tasks <args>` against the test home, its streams captured. */
	async function runTasks(args: string[], landTimeoutMs?: number) {
		const out: string[] = [];
		const err: string[] = [];
		const write = { out: process.stdout.write, err: process.stderr.write };
		process.stdout.write = ((chunk: string) => out.push(String(chunk)) > 0) as typeof process.stdout.write;
		process.stderr.write = ((chunk: string) => err.push(String(chunk)) > 0) as typeof process.stderr.write;
		try {
			const code = await tasksCommand(args, home.dir, landTimeoutMs === undefined ? {} : { landTimeoutMs });
			return { code, stdout: out.join(""), stderr: err.join("") };
		} finally {
			process.stdout.write = write.out;
			process.stderr.write = write.err;
		}
	}

	const mergeInbounds = () => daemon.store.listInbound().filter((row) => row.textRef.trim() === "머지해");
	const threadCards = () => transport.posts().filter((call) => call.channelId === THREAD);

	describe("tasks land (CLI → daemon)", () => {
		test("AC-1: a review task is landed once through the button's landing function (mode=button), the result JSON comes out and the task is done", async () => {
			const row = seed("review");
			const result = await runTasks(["land", row.taskId]);
			expect(result.code).toBe(0);
			expect(landModes).toEqual(["button"]);
			const answer = JSON.parse(result.stdout) as {
				ok: boolean;
				task: string;
				result: { state: string; sha: string };
				posted: boolean;
			};
			expect(answer).toMatchObject({ ok: true, task: row.taskId, result: { state: "landed" }, posted: true });
			expect(git(repo, "rev-parse", "main")).toBe(answer.result.sha);
			expect(daemon.store.tasks.require(row.taskId).status).toBe("done");
			expect(mergeInbounds()).toHaveLength(0);
		});

		test.each(["working", "blocked", "done"] as const)(
			"AC-2: a %s task is refused with exit code 2 and never reaches the landing",
			async (status) => {
				const row = seed(status);
				const result = await runTasks(["land", row.taskId]);
				expect(result.code).toBe(2);
				expect(result.stderr).toContain(status);
				expect(landModes).toEqual([]);
			},
		);

		test("AC-2: the daemon refuses a task that is not in review itself (a stale CLI view)", async () => {
			const row = seed("working");
			const answer = await callDaemon(daemon.socketPath, { op: "tasks_land", id: row.taskId }, 10_000);
			expect(answer).toMatchObject({ ok: false, error: "wrong_status", status: "working" });
			expect(await callDaemon(daemon.socketPath, { op: "tasks_land", id: "T-none" }, 10_000)).toMatchObject({
				ok: false,
				error: "not_found",
			});
			expect(landModes).toEqual([]);
		});

		test("AC-2: a task already being landed is refused as in_flight with exit code 2; the first landing still finishes", async () => {
			const row = seed("review");
			const release = Promise.withResolvers<void>();
			landGate = release.promise;
			const first = runTasks(["land", row.taskId]);
			// The first landing holds the lock once its core landing runs.
			await landEntered.promise;
			const second = await runTasks(["land", row.taskId]);
			expect(second.code).toBe(2);
			expect(second.stdout).toContain('"error":"in_flight"');
			release.resolve();
			expect((await first).code).toBe(0);
			expect(landModes).toEqual(["button"]);
		});

		test("AC-3: an integrity warning blocks the landing with the button's reason (same mode, handed back, task still in review)", async () => {
			const row = seed("review");
			judge = async () =>
				passed({ integrityWarnings: ["무결성 guard_deletion_without_adversarial_regression: test/x.test.ts"] });
			const result = await runTasks(["land", row.taskId]);
			const answer = JSON.parse(result.stdout) as { result: { state: string; reason: string } };
			expect(answer.result.state).toBe("handoff");
			expect(answer.result.reason).toContain("무결성 경고: 무결성 guard_deletion_without_adversarial_regression");
			expect(landModes).toEqual(["button"]);
			expect(daemon.store.tasks.require(row.taskId).status).toBe("review");
			expect(git(repo, "rev-parse", "main")).toBe(git(repo, "rev-parse", "HEAD"));
			// The CLI puts the handoff into the thread like the button, with its own marker.
			expect(transport.posts((text) => text === "🔘 머지 (tasks land)")).toHaveLength(1);
			expect(mergeInbounds()).toHaveLength(1);
		});

		test("AC-5: a landed result is posted to the task thread as a card that names the request", async () => {
			const row = seed("review");
			const result = await runTasks(["land", row.taskId]);
			expect(result.code).toBe(0);
			const cards = threadCards().filter((call) => JSON.stringify(call).includes("tasks land 요청"));
			expect(cards).toHaveLength(1);
			expect(JSON.stringify(cards[0])).toContain("코어 반영 완료");
		});

		test("AC-5: a daemon draining for a restart refuses, and the landing never starts", async () => {
			const row = seed("review");
			daemon.setDraining(true);
			const result = await runTasks(["land", row.taskId]);
			expect(result.code).toBe(2);
			expect(result.stdout).toContain('"error":"draining"');
			expect(landModes).toEqual([]);
			expect(daemon.store.tasks.require(row.taskId).status).toBe("review");
		});

		test("AC-5: no daemon and no answer in time are told apart", async () => {
			const row = seed("review");
			await daemon.stop();
			const none = await runTasks(["land", row.taskId]);
			expect(none.code).toBe(1);
			expect(none.stderr).toContain("데몬이 떠 있지 않음");
			expect(none.stderr).not.toContain("응답 지연");
			const hung = startIpcServer(join(home.dir, "jabbu.sock"), () => new Promise<never>(() => {}));
			stops.push(() => hung.stop());
			const late = await runTasks(["land", row.taskId], 100);
			expect(late.code).toBe(1);
			expect(late.stderr).toContain("응답 지연");
			expect(late.stderr).toContain(`tasks show ${row.taskId}`);
			expect(late.stderr).not.toContain("데몬이 떠 있지 않음");
		});
	});

	describe("landReviewed re-reads the task after the gate stopped", () => {
		/** A host whose gate abort runs `onAbort`; the core landing counts its calls. */
		function fakeHost(row: TaskRow, onAbort: (set: (patch: Partial<TaskRow>) => void, drain: () => void) => void) {
			let current: TaskRow = row;
			let ready = true;
			let lands = 0;
			const host: LandEntryHost = {
				ctx: {
					log: { info() {}, warn() {} },
					store: { tasks: { get: () => current } },
					taskGates: {
						abort: async () =>
							onAbort(
								(patch) => (current = { ...current, ...patch }),
								() => (ready = false),
							),
					},
				} as unknown as DaemonContext,
				taskLanding: new Set(),
				landReady: () => ready,
				coreLand: async () => {
					lands += 1;
					return { state: "blocked", reason: "x" };
				},
				releaseAfterTurn: () => {},
			};
			return { host, lands: () => lands, lock: host.taskLanding };
		}

		test("a task whose status changed during the abort is refused with its new status; the lock stays free", async () => {
			const row = seed("review");
			const fake = fakeHost(row, (set) => set({ status: "done" }));
			const out = await landReviewed(fake.host, row.taskId, { logKind: "cli_land", marker: "m" });
			expect(out).toMatchObject({ kind: "refused", reason: "wrong_status", row: { status: "done" } });
			expect(fake.lands()).toBe(0);
			expect(fake.lock.size).toBe(0);
		});

		test("a drain that began during the abort refuses too", async () => {
			const row = seed("review");
			const fake = fakeHost(row, (_set, drain) => drain());
			const out = await landReviewed(fake.host, row.taskId, { logKind: "cli_land", marker: "m" });
			expect(out).toMatchObject({ kind: "refused", reason: "draining" });
			expect(fake.lands()).toBe(0);
			expect(fake.lock.size).toBe(0);
		});

		test("an untouched task lands once and frees the lock", async () => {
			const row = seed("review");
			const fake = fakeHost(row, () => {});
			const out = await landReviewed(fake.host, row.taskId, { logKind: "cli_land", marker: "m" });
			expect(out).toMatchObject({ kind: "landed", result: { state: "blocked" } });
			expect(fake.lands()).toBe(1);
			expect(fake.lock.size).toBe(0);
		});
	});

	describe("tasks land exit code for merged-not-pushed (r36 F6)", () => {
		test("a merged-but-not-pushed answer exits 1 with a stderr line naming the push failure", async () => {
			const dir = mkdtempSync(join(tmpdir(), "jabbu-cli-land-f6-"));
			try {
				const server = startIpcServer(join(dir, "jabbu.sock"), async () => ({
					ok: true,
					result: { state: "merged-not-pushed", reason: "push refused by origin" },
				}));
				stops.push(() => server.stop());
				const out: string[] = [];
				const err: string[] = [];
				const write = { out: process.stdout.write, err: process.stderr.write };
				process.stdout.write = ((chunk: string) => out.push(String(chunk)) > 0) as typeof process.stdout.write;
				process.stderr.write = ((chunk: string) => err.push(String(chunk)) > 0) as typeof process.stderr.write;
				try {
					const row = { taskId: "T-20261113-01", status: "review" } as unknown as TaskRow;
					expect(await tasksLand(row, dir, 5_000)).toBe(1);
				} finally {
					process.stdout.write = write.out;
					process.stderr.write = write.err;
				}
				expect(out.join("")).toContain('"state":"merged-not-pushed"');
				expect(err.join("")).toBe("tasks land: merged but not pushed: push refused by origin\n");
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});
});

describe("cli-qa-j", () => {
	let home: TestHome;
	const stops: Array<() => void> = [];

	beforeEach(() => {
		home = makeHome("jabbu-cli-qa-j-");
	});

	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
		home.remove();
	});

	/** A socket that reads the request and closes without answering: the daemon "took it but gave no answer". */
	function silentDaemon(): void {
		const server = Bun.listen({
			unix: join(home.dir, "jabbu.sock"),
			socket: {
				data(socket) {
					socket.end();
				},
			},
		});
		stops.push(() => server.stop(true));
	}

	function registerTask(dbPath: string): string {
		const ledger = openTaskLedger(dbPath, "Asia/Seoul");
		const row = ledger.register({
			title: "t",
			risk: "L2",
			originKey: "discord/dm/200000000000000001/t/700000000000000001",
			threadRef: "200000000000000001:700000000000000001",
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["a"]),
		});
		ledger.close();
		return row.taskId;
	}

	describe("inject and tasks against a silent daemon (qa-j n24, n59)", () => {
		test("inject says the request may have been delivered, not that the daemon is unreachable", async () => {
			silentDaemon();
			const result = await runCliCapture(home.dir, [
				"inject",
				"--origin",
				"discord/dm/200000000000000001",
				"--as-owner",
				"--text",
				"hi",
			]);
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("no daemon answer");
			expect(result.stderr).not.toContain("not reachable");
		});

		test("tasks close, pause and resume do not report an unanswered request as unreachable", async () => {
			const id = registerTask(join(home.dir, "jabbu.db"));
			silentDaemon();
			const close = await runCliCapture(home.dir, ["tasks", "close", id, "--as", "cancelled"]);
			expect(close.code).toBe(0);
			expect(close.stderr).toContain("no daemon answer");
			expect(close.stderr).not.toContain("not reachable");
			expect(close.stderr).toContain("stop unconfirmed");
			const ledger = openTaskLedger(join(home.dir, "jabbu.db"), "Asia/Seoul");
			const second = ledger.register({
				title: "t2",
				risk: "L2",
				originKey: "discord/dm/200000000000000001/t/700000000000000002",
				threadRef: "200000000000000001:700000000000000002",
				host: null,
				repo: "/r/repo",
				acceptance: acceptanceItems(["a"]),
			});
			ledger.close();
			for (const sub of ["pause", "resume"]) {
				const result = await runCliCapture(home.dir, ["tasks", sub, second.taskId]);
				expect(result.code).toBe(1);
				expect(result.stderr).toContain("no daemon answer");
				expect(result.stderr).not.toContain("not reachable");
			}
			const check = openTaskLedger(join(home.dir, "jabbu.db"), "Asia/Seoul");
			expect(check.isPaused(check.get(second.taskId) as never)).toBe(false);
			check.close();
		});

		// round 16 (dispatch F7): closing with no daemon left the agent running and said nothing about it.
		test("tasks close with no daemon warns the worker was not stopped", async () => {
			const id = registerTask(join(home.dir, "jabbu.db"));
			const close = await runCliCapture(home.dir, ["tasks", "close", id, "--as", "cancelled"]);
			expect(close.code).toBe(0);
			expect(close.stderr).toContain("daemon not reachable");
			expect(close.stderr).toContain("worker not stopped");
			// round 44 F6: the final records commit (and wiki note) also waits on the daemon, for 24 h only.
			expect(close.stderr).toContain("최종 기록 커밋");
			expect(close.stderr).toContain("24시간");
		});
	});

	describe("tasks CLI (qa-j n58, n122)", () => {
		test("tasks list and show read a ledger that cannot be written", async () => {
			const dbPath = join(home.dir, "jabbu.db");
			// A plain (non-WAL) file: the old write-mode open had to switch it to WAL and failed on a read-only one.
			const db = new Database(dbPath, { create: true, strict: true });
			db.close();
			const id = registerPlainLedgerTask(dbPath);
			chmodSync(dbPath, 0o444);
			const list = await runCliCapture(home.dir, ["tasks", "list", "--json"]);
			expect(list.code, list.stderr).toBe(0);
			expect(JSON.parse(list.stdout).tasks).toHaveLength(1);
			const show = await runCliCapture(home.dir, ["tasks", "show", id]);
			expect(show.stderr).not.toContain("SQLiteError");
		});

		test("tasks list on a ledger without a tasks table is empty and creates nothing", async () => {
			const dbPath = join(home.dir, "jabbu.db");
			new Database(dbPath, { create: true, strict: true }).close();
			const list = await runCliCapture(home.dir, ["tasks", "list"]);
			expect(list.code, list.stderr).toBe(0);
			expect(list.stdout).toBe("no tasks\n");
		});

		test("resume without a daemon on a TASK that was never paused says so and does not claim a resume", async () => {
			const id = registerTask(join(home.dir, "jabbu.db"));
			const result = await runCliCapture(home.dir, ["tasks", "resume", id]);
			expect(result.code).toBe(0);
			const out = JSON.parse(result.stdout) as { ok: boolean; resumed: boolean; paused: boolean; note: string };
			expect(out.resumed).toBe(false);
			expect(out.paused).toBe(false);
			expect(out.note).toContain("멈춘 상태가 아닙니다");
		});
	});

	/** One task in a plain (journal_mode=delete) ledger file. */
	function registerPlainLedgerTask(dbPath: string): string {
		const db = new Database(dbPath, { strict: true });
		const ledger = new TaskLedger(db, { clock: { now: () => Date.now() }, timezone: "Asia/Seoul" });
		const row = ledger.register({
			title: "t",
			risk: "L2",
			originKey: "discord/dm/200000000000000001/t/700000000000000001",
			threadRef: "200000000000000001:700000000000000001",
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["a"]),
		});
		ledger.close();
		return row.taskId;
	}

	describe("status (qa-j n15, n16)", () => {
		test("a monitor row that does not parse does not blank the counts or open ledger_unreadable", () => {
			const dbPath = join(home.dir, "jabbu.db");
			const store = openBotStore(dbPath, { now: () => Date.now() }, "Asia/Seoul");
			store.close();
			const db = new Database(dbPath, { strict: true });
			db.run(
				`INSERT INTO monitors (id, name, trigger_json, instruction, cursor_at, created_at, updated_at)
			 VALUES ('m1', 'bad', 'not json', 'x', 0, 0, 0)`,
			);
			db.close();
			const report = readStatusFromDb(dbPath, "v", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS);
			expect(report.openGates.map((gate) => gate.name)).not.toContain("ledger_unreadable");
			expect(report.monitors.count).toBe(1);
			expect(report.monitors.next).toBeNull();
		});

		test("a daemon reply that is not a status report falls back to the database report", async () => {
			const dbPath = join(home.dir, "jabbu.db");
			openBotStore(dbPath, { now: () => Date.now() }, "Asia/Seoul").close();
			const server = startIpcServer(join(home.dir, "jabbu.sock"), async () => ({ ok: true, status: {} }));
			stops.push(() => server.stop());
			const result = await runCliCapture(home.dir, ["status", "--json"]);
			expect(result.code, result.stderr).toBe(0);
			const report = JSON.parse(result.stdout) as { daemonRunning: boolean; origins: unknown[] };
			expect(report.daemonRunning).toBe(false);
			expect(Array.isArray(report.origins)).toBe(true);
		});
	});

	describe("inject origin ids (qa-j n26)", () => {
		let daemon: Daemon;
		let ownerHome: TestHome;
		beforeEach(async () => {
			ownerHome = makeHome("jabbu-inject-ids-");
			const sessions = new FakeSessionStore();
			daemon = testDaemon({
				config: ownerHome.config,
				channels: [discordBinding(new WaitingDiscordTransport())],
				clock: { now: () => Date.now() },
				log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact: (text) => text }),
				sweepMs: 3_600_000,
				gateSweepMs: 0,
				taskSweepMs: 0,
				driverFactory: () => new FakeOmpDriver({ sessionDir: join(ownerHome.dir, "s"), store: sessions }),
			});
			await daemon.start();
		});
		afterEach(async () => {
			await daemon.stop();
			ownerHome.remove();
		});

		test("an origin whose id is not a snowflake, or whose platform is removed, is refused", async () => {
			for (const origin of ["discord/dm/U0123456789", "discord/ch/D0123456789", "slack/dm/D0123456789"]) {
				await expect(daemon.inject({ origin, asOwner: true, text: "hi" })).rejects.toThrow(
					"inject origin must be discord/dm/<id> or discord/ch/<id>",
				);
			}
			const ok = await daemon.inject({ origin: "discord/dm/200000000000000001", asOwner: true, text: "hi" });
			expect(ok.nonce).not.toBe("");
		});
	});
});
