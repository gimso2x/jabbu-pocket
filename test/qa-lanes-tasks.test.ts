import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { taskOriginKey } from "../src/core/origin-prefixes";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonQuotaGate } from "../src/daemon/daemon-quota";
import { DiscordChannel } from "../src/discord/channel";
import { secretsCwdProblem } from "../src/dispatch/secrets-cwd";
import { buildDispatchTool, type DispatchToolDeps } from "../src/dispatch/tool";
import { guardCode } from "../src/lanes/guard-code";
import { hiddenChanges } from "../src/lanes/hidden-changes";
import { LaneManager } from "../src/lanes/manager";
import { LaneInputError } from "../src/lanes/manager-constants";
import { buildWorkStartTool } from "../src/lanes/tools";
import { parseLaneTrigger } from "../src/lanes/trigger";
import { laneTriggerRefusal, normalizeLaneTitle } from "../src/lanes/trigger-format";
import { defaultGit } from "../src/lanes/verify";
import { parseLaneAcceptance, resolveLaneRepo } from "../src/lanes/worktree";
import { createLogger } from "../src/log";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { redact } from "../src/redact";
import { installSkill, rollbackSkill, type SkillProposal } from "../src/review/skills";
import type { TaskJudgement } from "../src/tasks/checker";
import { resumeTask, type TaskDispatchDeps } from "../src/tasks/dispatch";
import { acceptanceItems } from "../src/tasks/docs";
import { TaskLedger } from "../src/tasks/ledger";
import { releaseHold } from "../src/tasks/runtime";
import { testRegexBounded } from "../src/tasks/signal-eval";
import {
	checkSignalsOf,
	parseChecks,
	runSignal,
	type SignalIo,
	SignalSyntaxError,
	withoutCheckTail,
} from "../src/tasks/signals";
import { STALE_NOTICE_MS, TaskSweeper, WORKING_SILENT_NOTICE_MS } from "../src/tasks/sweeper";
import { localIso } from "../src/time";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { CHANNEL, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { ROOMY_STATFS } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git, makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { fakeMailbox, LOCAL_TASK_NOW, localTask } from "./helpers/local-task";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();
/** Git repositories made by `makeRepo(repos)`, removed with their lane worktrees after each test. */
const repos: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	for (const repo of repos.splice(0)) removeRepoAndWorktrees(repo);
});

/** A bot home removed after the test (after any cleanup queued once it exists). */
function newHome(prefix: string): TestHome {
	const home = makeHome(prefix);
	cleanups.push(home.remove);
	return home;
}

/** An unfinished judgement of a one-criterion task; `over` sets what a test is about. */
const judgementOf = (over: Partial<TaskJudgement> = {}): TaskJudgement => ({
	reached: false,
	acChecked: 0,
	acTotal: 1,
	stepsDone: 0,
	stepsTotal: 1,
	status: "working",
	updatedAt: "2026-11-27T12:00:00+09:00",
	updatedAtMs: 1_795_000_000_000,
	specChanged: false,
	specKey: "k1",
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
	reachKey: "r1",
	acceptance: [],
	steps: [],
	problems: [],
	...over,
});

describe("qa-ab dispatch·ops·lanes·tasks 수정", () => {
	test("#36: jabbu_dispatch worker follow-up rejects done and cancelled tasks", async () => {
		const signal = new AbortController().signal;
		for (const status of ["done", "cancelled"] as const) {
			const mb = fakeMailbox();
			const { row, ledger, tasks } = localTask("headless", mb.port);
			ledger.transition(row.taskId, status, "human", "close");
			const tool = buildDispatchTool({
				originKey: "discord/dm/200000000000000001",
				ompExecutable: "omp",
				homeDir: "/h",
				workspaceDir: "/h/workspace",
				tasks,
				log: { info() {}, warn() {} },
			});
			await expect(tool.execute({ mode: "worker", name: row.agent, task: "후속 지시" }, { signal })).rejects.toThrow(
				`이미 ${status}로 닫힌 작업입니다`,
			);
			expect(mb.calls.routed).toEqual([]);
		}
	});

	test("#39: guardCode handles deep unclosed templates linearly without stack overflow", () => {
		const nasty = "`${".repeat(10_000);
		const t0 = performance.now();
		const actual = guardCode(nasty);
		expect(performance.now() - t0).toBeLessThan(200);
		expect(actual).toBe(nasty);
		const dollar = "$";
		const interp = (expr: string) => `${dollar}{${expr}}`;
		expect(guardCode(`const a = \`${interp("user.name")}\`; // keep`)).toBe('const a = "";');
		const nested = `const b = \`${interp("fn(`inner`)")}\`;`;
		expect(guardCode(nested)).toBe(nested);
	});

	test("#41: checkSignalsOf and withoutCheckTail stay linear on repeated [check: inputs", () => {
		const repeatedOpen = "[check: ".repeat(10_000);
		const t0 = performance.now();
		expect(() => checkSignalsOf(repeatedOpen)).toThrow(SignalSyntaxError);
		expect(checkSignalsOf(`${repeatedOpen}] tail`)).toEqual([]);
		expect(withoutCheckTail(`${repeatedOpen}] tail`)).toBe(`${repeatedOpen}] tail`);
		expect(checkSignalsOf(`${repeatedOpen}] [foo]`)).toEqual([]);
		expect(withoutCheckTail(`${repeatedOpen}] [foo]`)).toBe(`${repeatedOpen}] [foo]`);
		expect(() => checkSignalsOf(`[check: ${"[".repeat(10_000)}]`)).toThrow(SignalSyntaxError);
		expect(performance.now() - t0).toBeLessThan(200);

		expect(parseChecks('say "hello [check: file a]" [check: file b]')).toEqual([{ kind: "file", path: "b" }]);
		expect(checkSignalsOf('[check: command ["grep","[check:"]]')).toEqual(['command ["grep","[check:"]']);
	});
});

describe("qa-ac-lanes-tasks-ops", () => {
	const proposal = (action: "create" | "patch", name = "demo"): SkillProposal => ({
		action,
		name,
		description: "demo skill",
		content: `# ${action} body\n`,
		evidence: "verified in thread",
		checks: [
			{ situation: "fires", expect: "does X" },
			{ situation: "unrelated", expect: "skips" },
		],
	});

	describe("qa-ac dispatch·lanes·tasks·review·monitors 수정", () => {
		test("#19: 원격 호스트의 done·cancelled TASK에는 후속 지시를 거부하고 조회만 허용한다", async () => {
			const signal = new AbortController().signal;
			for (const status of ["cancelled", "done"] as const) {
				const db = new Database(":memory:", { strict: true });
				const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => LOCAL_TASK_NOW } });
				const row = ledger.register({
					title: "원격 작업",
					risk: "L0",
					originKey: "discord/dm/200000000000000001",
					threadRef: "c:1",
					host: "wsl",
					repo: "/remote/repo",
					acceptance: [],
					runtime: "ssh-omp",
				});
				ledger.transition(row.taskId, status, "human", "close");

				const runs: string[][] = [];
				const tasks = {
					ledger,
					now: () => LOCAL_TASK_NOW,
					timezone: "Asia/Seoul",
					hostOps: () => ({ readFile: async () => ({ ok: false, error: "no docs" }) }),
				} as unknown as NonNullable<DispatchToolDeps["tasks"]>;
				const tool = buildDispatchTool({
					originKey: "discord/dm/200000000000000001",
					ompExecutable: "omp",
					homeDir: "/h",
					workspaceDir: "/h/workspace",
					dispatchHosts: () => ({ wsl: { ssh: "wsl-host", workDir: "/remote" } }),
					tasks,
					run: async (cmd) => {
						runs.push(cmd);
						return { code: 0, stdout: "STATE inactive\nSESS-PATH \nTEXT\nlast screen output", timedOut: false };
					},
					log: { info() {}, warn() {} },
				});

				await expect(tool.execute({ host: "wsl", name: row.agent, task: "계속 진행해" }, { signal })).rejects.toThrow(
					`${row.taskId}는 이미 ${status}로 닫힌 작업입니다`,
				);
				expect(runs).toEqual([]);

				const readOut = await tool.execute({ host: "wsl", name: row.agent }, { signal });
				expect(readOut).toContain("last screen output");
				expect(runs.length).toBeGreaterThan(0);
				db.close();
			}
		});

		test("#20: parseLaneTrigger와 laneTriggerRefusal은 긴 공백·@ 반복 입력에서도 선형 시간(<50ms)이다", () => {
			const nastySpaces = `작업: t${" ".repeat(40_000)}y`;
			const nastyAts = `작업: t${" @".repeat(20_000)}y`;
			const t0 = performance.now();
			expect(parseLaneTrigger(nastySpaces)).toBeUndefined();
			expect(laneTriggerRefusal(nastySpaces)).toBeUndefined();
			expect(parseLaneTrigger(nastyAts)).toBeUndefined();
			expect(laneTriggerRefusal(nastyAts)).toBeUndefined();
			expect(performance.now() - t0).toBeLessThan(50);

			expect(parseLaneTrigger("작업: 제목 @/tmp/repo 브리프\n둘째 줄")).toEqual({
				title: "제목",
				cwd: "/tmp/repo",
				brief: "브리프\n둘째 줄",
			});
			expect(parseLaneTrigger("작업:   @/tmp/repo")).toBeUndefined();
			expect(laneTriggerRefusal("작업: 제목 @~/repo")).toContain("@<절대경로>");
			expect(laneTriggerRefusal("작업: 제목 @./rel")).toContain("@<절대경로>");
			expect(laneTriggerRefusal("작업: 제목 @../rel")).toContain("@<절대경로>");
			expect(laneTriggerRefusal("작업: <@123> user@x.test @types/bun\n@~/later")).toBeUndefined();
		});

		test("#21: 스윕 도중 일시정지가 들어오면 silent45·stale2h 알림을 게시하거나 기록하지 않는다", async () => {
			const T0 = Date.parse("2026-10-26T06:00:00Z");
			const baseJudgement = judgementOf({ updatedAt: localIso(T0, "Asia/Seoul"), updatedAtMs: T0 });

			for (const scenario of ["silent45", "stale2h"] as const) {
				const db = new Database(":memory:", { strict: true });
				let now = T0;
				const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => now } });
				const row = ledger.register({
					title: "잠시 멈춤 테스트",
					risk: "L2",
					originKey: "discord/ch/300000000000000001/t/400000000000000001",
					threadRef: "300000000000000001:400000000000000001",
					host: null,
					repo: "/r/repo",
					acceptance: acceptanceItems(["하나"]),
				});
				const transport = new FakeDiscordTransport();
				let pauseInjected = false;
				const sweeper = new TaskSweeper({
					ledger,
					evaluate: async () => ({ ok: true, judgement: baseJudgement }),
					remind: async () => ({ ok: true }),
					agentStatus: async () => {
						if (scenario === "stale2h" && !pauseInjected) {
							pauseInjected = true;
							ledger.pauseTask(row.taskId);
						}
						return { ok: true, status: "working" };
					},
					readAgent: async () => {
						if (scenario === "silent45" && !pauseInjected) {
							pauseInjected = true;
							ledger.pauseTask(row.taskId);
						}
						return { ok: true, output: "running" };
					},
					lastAnswer: async () => undefined,
					channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
					ownerUserId: OWNER,
					now: () => now,
					log: { info() {}, warn() {} },
				});

				now = T0 + (scenario === "silent45" ? WORKING_SILENT_NOTICE_MS : STALE_NOTICE_MS);
				await sweeper.sweep();
				expect(transport.calls.filter((c) => c.method === "createMessage")).toHaveLength(0);
				expect(Object.keys(ledger.require(row.taskId).notices).some((k) => k.startsWith(`${scenario}:`))).toBe(false);

				now += 1000;
				ledger.unpauseTask(row.taskId);
				await sweeper.sweep();
				expect(transport.calls.filter((c) => c.method === "createMessage")).toHaveLength(1);
				expect(Object.keys(ledger.require(row.taskId).notices).some((k) => k.startsWith(`${scenario}:`))).toBe(true);
				db.close();
			}
		});

		test("#22/#23: rollbackSkill·installSkill은 임시·대상 경로의 심링크·다중 하드링크를 거부하고 밖을 건드리지 않는다", () => {
			const root = tempDir("jabbu-qa-ac-skill-");
			const outside = join(root, "outside.txt");
			writeFileSync(outside, "TOP_SECRET");

			// #23: installSkill refuses symlink/hardlink targets (including dangling SKILL.md symlink) for create & patch.
			const danglingSkill = join(root, "dangling");
			mkdirSync(danglingSkill, { recursive: true });
			symlinkSync(join(root, "not-there.md"), join(danglingSkill, "SKILL.md"));
			expect(() => installSkill(danglingSkill, proposal("create", "dangling"), 1000)).toThrow("install refused");

			const liveSkill = join(root, "live");
			mkdirSync(liveSkill, { recursive: true });
			symlinkSync(outside, join(liveSkill, "SKILL.md"));
			expect(() => installSkill(liveSkill, proposal("patch", "live"), 1000)).toThrow("install refused");
			expect(readFileSync(outside, "utf8")).toBe("TOP_SECRET");

			const hardSkill = join(root, "hard");
			mkdirSync(hardSkill, { recursive: true });
			linkSync(outside, join(hardSkill, "SKILL.md"));
			expect(() => installSkill(hardSkill, proposal("patch", "hard"), 1000)).toThrow("install refused");
			expect(readFileSync(outside, "utf8")).toBe("TOP_SECRET");

			// Normal create -> patch -> rollback ignoring pre-planted *.rollback-tmp symlinks (#22).
			const okSkill = join(root, "demo");
			expect(installSkill(okSkill, proposal("create"), 1000)).toBeUndefined();
			const rev = installSkill(okSkill, proposal("patch"), 2000) as string;
			expect(statSync(join(okSkill, "SKILL.md")).mode & 0o777).toBe(0o600);
			symlinkSync(outside, `${rev}.rollback-tmp`);
			symlinkSync(outside, `${join(okSkill, "SKILL.md")}.rollback-tmp`);
			expect(rollbackSkill(okSkill)).toBe(rev);
			expect(readFileSync(outside, "utf8")).toBe("TOP_SECRET");
			expect(readFileSync(join(okSkill, "SKILL.md"), "utf8")).toContain("# create body");
		});
	});
});

describe("qa-ad-lanes-tasks", () => {
	const FAKE_TOKEN = ["xoxb", "TEST", "1234567890"].join("-");

	const reachedJudgement = () =>
		judgementOf({
			reached: true,
			acChecked: 2,
			acTotal: 2,
			stepsDone: 2,
			stepsTotal: 2,
			specKey: "s1",
			current: "done",
			evidence: { "AC-1": ["commit abcdef1"], "AC-2": ["test ok → pass"] },
			summary: ["완료"],
		});

	describe("qa-ad lanes·tasks·dispatch 수정", () => {
		test("#28/#58: 모델 생략 시 config.model 기본 프로바이더를 쿼터 게이트로 확인한다", async () => {
			const home = newHome("jabbu-qa28-");
			const repo = makeRepo(repos);
			const now = 1_795_500_000_000;
			const resetAt = now + 3_600_000;
			let config: JabbuConfig = {
				...home.config,
				agent: "omp",
				model: "anthropic/claude-opus-5-5",
				quotaGate: { holdPct: 95, pollMinutes: 5 },
			};
			const log = createLogger({ sink: () => undefined, clock: { now: () => now }, redact });
			const ctx = {
				get options() {
					return { config } as unknown as DaemonContext["options"];
				},
				clock: { now: () => now },
				log,
			} as unknown as DaemonContext;
			const runner: ProcessRunner = async () => ({
				code: 0,
				timedOut: false,
				stdout: JSON.stringify({
					reports: [
						{
							provider: "anthropic",
							limits: [
								{
									label: "5h",
									amount: { unit: "percent", usedFraction: 0.97 },
									window: { id: "5h", label: "5h", resetsAt: resetAt },
								},
							],
						},
					],
				}),
			});
			const gate = new DaemonQuotaGate(ctx, runner);
			await gate.pollNow();
			expect(gate.refusalFor(undefined)).toContain("프로바이더 쿼터 보류(anthropic:");

			config = { ...config, model: "zai/glm-5.4" };
			expect(gate.refusalFor(undefined)).toBeUndefined();

			config = { ...config, model: "anthropic/claude-opus-5-5" };
			const clock = { now: () => now };
			const store = openBotStore(join(home.dir, "jabbu.db"), clock, "Asia/Seoul");
			const sessionsRoot = join(home.dir, "sessions");
			const sessions = new FakeSessionStore();
			const transport = new WaitingDiscordTransport();
			const router = new OriginRouter({
				timezone: "Asia/Seoul",
				store,
				clock,
				log,
				sessionsRoot,
				statusProvider: () => "",
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true }),
			});
			const manager = new LaneManager({
				timezone: "Asia/Seoul",
				store,
				channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
				clock,
				log,
				sessionsRoot,
				hostLoad: IDLE_HOST_LOAD,
				statfs: ROOMY_STATFS,
				route: (record) => router.route(record),
				stopWhenIdle: (origin) => router.mailbox(origin).stopWhenIdle(),
				pauseTurn: (origin) => router.mailbox(origin).pauseTurn(),
				resumePending: (origin) => router.mailbox(origin).resumePending(),
				sessionDirFor: (origin) => sessionDirFor(sessionsRoot, origin, 1),
				session: router.sessionOps(),
				quotaRefusal: (model) => gate.refusalFor(model),
			});
			cleanups.push(async () => {
				await router.close();
				store.close();
			});

			const err = await manager
				.start({ title: "기본 모델 보류", cwd: repo, channel: CHANNEL, risk: "L1" })
				.catch((cause: unknown) => cause);
			expect(err).toBeInstanceOf(LaneInputError);
			expect(String((err as Error).message)).toContain("프로바이더 쿼터 보류(anthropic:");
		});

		test("#29: CRLF(\\r\\n) 포함 작업 트리거와 거절 검사가 브리프·상대경로를 올바르게 처리한다", () => {
			const parsed = parseLaneTrigger("작업: 제목 @/tmp/proj\r\n첫 줄\r\n둘째 줄");
			expect(parsed).toEqual({
				title: "제목",
				cwd: "/tmp/proj",
				brief: "첫 줄\n둘째 줄",
			});
			expect(laneTriggerRefusal("작업: 제목 @~/bad\r\n설명")).toContain("형식은 `작업: <제목> @<절대경로>`");
		});

		test("#30: TaskSweeper 동시 check 호출이 직렬화되어 Outcome 카드를 1회만 게시한다", async () => {
			const now = 1_795_500_000_000;
			const db = new Database(":memory:", { strict: true });
			const ledger = new TaskLedger(db, { clock: { now: () => now }, timezone: "Asia/Seoul" });
			cleanups.push(() => db.close());
			const row = ledger.register({
				title: "동시 체크",
				risk: "L2",
				originKey: `discord/ch/${CHANNEL}/t/1001`,
				threadRef: `${CHANNEL}:1001`,
				host: null,
				repo: "/r/repo",
				acceptance: acceptanceItems(["하나", "둘"]),
			});

			const transport = new FakeDiscordTransport();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let evaluateCalls = 0;

			const sweeper = new TaskSweeper({
				ledger,
				evaluate: async () => {
					evaluateCalls += 1;
					entered.resolve();
					await release.promise;
					return { ok: true, judgement: reachedJudgement() };
				},
				remind: async () => ({ ok: true }),
				agentStatus: async () => ({ ok: true, status: "idle" }),
				readAgent: async () => ({ ok: true, output: "" }),
				channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
				ownerUserId: OWNER,
				now: () => now,
				log: { info: () => undefined, warn: () => undefined },
			});

			const first = sweeper.check(row);
			await entered.promise;
			const second = sweeper.check(row);
			release.resolve();
			const [res1, res2] = await Promise.all([first, second]);

			expect(res1.status).toBe("review");
			expect(res2.status).toBe("review");
			expect(evaluateCalls).toBe(1);
			const created = transport.calls.filter((call) => call.method === "createMessage");
			expect(created).toHaveLength(1);
		});

		test("#57: secretsCwdProblem이 NUL·심링크 루프·접근 불가 경로를 모두 한국어로 거절한다", () => {
			const root = tempDir("jabbu-qa57-");
			const locked = join(root, "locked");
			// A locked directory must be openable again before it can be removed.
			cleanups.push(() => {
				if (existsSync(locked)) chmodSync(locked, 0o700);
			});

			expect(secretsCwdProblem("/tmp/bad\0dir", false, root)).toContain("NUL");
			expect(secretsCwdProblem("/tmp/ok", false, `${root}\0bad`)).toContain("NUL");

			const loopA = join(root, "loop-a");
			const loopB = join(root, "loop-b");
			symlinkSync(loopB, loopA);
			symlinkSync(loopA, loopB);
			const loopMsg = secretsCwdProblem(loopA, false, root);
			expect(loopMsg).toContain("확인할 수 없습니다");
			expect(loopMsg).toContain("ELOOP");

			if (process.getuid?.() !== 0) {
				mkdirSync(locked, { mode: 0o700 });
				chmodSync(locked, 0o000);
				const denied = secretsCwdProblem(join(locked, "child"), false, root);
				expect(denied).toContain("확인할 수 없습니다");
				expect(denied).toContain("EACCES");
			}
		});

		test("secretsCwdProblem blocks home credential stores, symlink bypasses, and extraForbiddenPaths locally and remotely", () => {
			const root = tempDir("jabbu-creds-cwd-");
			const fakeUserHome = join(root, "user-home");
			const botHome = join(root, "bot-home");
			const ws = join(root, "ws");
			mkdirSync(join(fakeUserHome, ".ssh"), { recursive: true });
			mkdirSync(join(fakeUserHome, ".aws"), { recursive: true });
			mkdirSync(join(fakeUserHome, ".config", "gh"), { recursive: true });
			mkdirSync(join(ws, "vault"), { recursive: true });
			mkdirSync(join(ws, "safe"), { recursive: true });
			const linkToSsh = join(ws, "ssh-link");
			symlinkSync(join(fakeUserHome, ".ssh"), linkToSsh);

			const opts = {
				userHome: fakeUserHome,
				workspaceDir: ws,
				extraForbiddenPaths: ["~/custom-secrets", "vault"],
			};
			expect(secretsCwdProblem(join(fakeUserHome, ".ssh"), false, botHome, opts)).toContain("비밀 디렉터리");
			expect(secretsCwdProblem(join(fakeUserHome, ".aws", "sub"), false, botHome, opts)).toContain("비밀 디렉터리");
			expect(secretsCwdProblem(join(fakeUserHome, ".config", "gh"), false, botHome, opts)).toContain("비밀 디렉터리");
			expect(secretsCwdProblem(join(linkToSsh, "missing"), false, botHome, opts)).toContain("비밀 디렉터리");
			expect(secretsCwdProblem(join(fakeUserHome, "custom-secrets", "repo"), false, botHome, opts)).toContain(
				"비밀 디렉터리",
			);
			expect(secretsCwdProblem(join(ws, "vault"), false, botHome, opts)).toContain("비밀 디렉터리");
			expect(secretsCwdProblem(join(ws, "safe"), false, botHome, opts)).toBeUndefined();
			expect(secretsCwdProblem(join(ws, "safe"), false, botHome, { extraForbiddenPaths: ["/bad\0path"] })).toContain(
				"NUL",
			);

			expect(secretsCwdProblem("~/.ssh", true, botHome, opts)).toContain("비밀 디렉터리");
			expect(secretsCwdProblem("/home/u/.aws/keys", true, botHome, opts)).toContain("비밀 디렉터리");
			expect(secretsCwdProblem("/home/u/.config/gh", true, botHome, opts)).toContain("비밀 디렉터리");
			expect(secretsCwdProblem("/home/u/work/foo/../../.ssh", true, botHome, opts)).toContain("비밀 디렉터리");
			expect(secretsCwdProblem("/home/u/custom-secrets/repo", true, botHome, opts)).toContain("비밀 디렉터리");
			expect(secretsCwdProblem("/home/u/work/safe", true, botHome, opts)).toBeUndefined();
		});

		test("#59: MAX_TITLE_CHARS 이상 긴 제목이 reuseOpen에서 titleHash로 구별된다", async () => {
			const prefix = "a".repeat(120);
			const nA = normalizeLaneTitle(`${prefix}-A`);
			const nB = normalizeLaneTitle(`${prefix}-B`);
			expect(nA.title).toBe(nB.title);
			expect(nA.titleHash).toBeDefined();
			expect(nB.titleHash).toBeDefined();
			expect(nA.titleHash).not.toBe(nB.titleHash);

			const home = newHome("jabbu-qa59-");
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);
			cleanups.push(async () => {
				await h.manager.stop();
				h.close();
			});
			const startReuse = (suffix: string) =>
				h.manager.start({
					title: `${prefix}-${suffix}`,
					cwd: repo,
					channel: CHANNEL,
					risk: "L1",
					parentOrigin: `discord/ch/${CHANNEL}`,
					reuseOpen: true,
				});

			const first = await startReuse("A");
			const second = await startReuse("B");
			const reused = await startReuse("A");

			expect(first.reused).not.toBe(true);
			expect(second.reused).not.toBe(true);
			expect(second.name).not.toBe(first.name);
			expect(reused.reused).toBe(true);
			expect(reused.name).toBe(first.name);
		});

		test("#60: jabbu_work_start force 파라미터 설명에 프로바이더 쿼터 보류가 포함된다", () => {
			const home = newHome("jabbu-qa60-");
			const h = laneHarness(home.dir);
			cleanups.push(async () => {
				await h.manager.stop();
				h.close();
			});
			const tool = buildWorkStartTool(h.manager, CHANNEL, `discord/ch/${CHANNEL}`);
			const forceDesc = (tool.parameters as { properties: { force: { description: string } } }).properties.force
				.description;
			expect(forceDesc).toContain("프로바이더 쿼터 보류");
		});

		test("#61: 이름에 '..'이 들어간 저장소 경로도 작업 레인이 허용한다", async () => {
			const root = tempDir("jabbu-qa61-");
			const repoDir = join(root, "proj..v1");
			mkdirSync(repoDir);
			git(repoDir, "init", "-q", "-b", "main");
			writeFileSync(join(repoDir, "README.md"), "ok\n");
			git(repoDir, "add", "--", "README.md");
			git(repoDir, "commit", "-q", "-m", "init");

			const checked = await resolveLaneRepo(repoDir, defaultGit);
			expect(checked.ok).toBe(true);
			if (checked.ok) expect(checked.value.repo).toBe(realpathSync(repoDir));

			expect(parseLaneTrigger(`작업: 점두개 @${repoDir} 브리프`)?.cwd).toBe(repoDir);
		});

		test("#62: 체크 없는 레인도 HEAD가 아닌 조상 커밋으로 완료를 주장하면 거부된다", async () => {
			const home = newHome("jabbu-qa62-");
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);
			cleanups.push(async () => {
				await h.manager.stop();
				h.close();
			});

			const lane = await h.manager.start({
				title: "조상 커밋 거부",
				cwd: repo,
				channel: CHANNEL,
				risk: "L1",
			});
			writeFileSync(join(lane.cwd, "a.txt"), "one\n");
			git(lane.cwd, "add", "--", "a.txt");
			git(lane.cwd, "commit", "-q", "-m", "commit A");
			const shaA = git(lane.cwd, "rev-parse", "HEAD");

			writeFileSync(join(lane.cwd, "b.txt"), "two\n");
			git(lane.cwd, "add", "--", "b.txt");
			git(lane.cwd, "commit", "-q", "-m", "commit B");

			const reply = await h.manager.claimDone(lane.originKey, {
				repo: lane.cwd,
				commit: shaA,
				summary: "결과: done\n변경: a\n증거: echo -> ok\n미확인: 없음\n인계: 없음",
			});
			expect(reply).toContain("[not-done]");
			expect(reply).toContain("HEAD가 클레임 커밋이 아님");
			expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		});

		test("#63: parseLaneAcceptance가 평문 토큰은 가리고 [check:] 내부 토큰은 거부한다", () => {
			const masked = parseLaneAcceptance([`토큰 ${FAKE_TOKEN} 확인`]);
			expect(masked.ok).toBe(true);
			if (masked.ok) {
				expect(masked.value[0]?.text).not.toContain(FAKE_TOKEN);
				expect(masked.value[0]?.text).toContain("[REDACTED]");
			}

			const badCheck = parseLaneAcceptance([`실행 [check: command ["echo","${FAKE_TOKEN}"]]`]);
			expect(badCheck.ok).toBe(false);
		});

		test("#64: releaseHold와 headless resumeTask가 일시정지된 작업의 pause 표시를 해제한다", async () => {
			const home = newHome("jabbu-qa64-");
			const repo = makeRepo(repos);
			const now = 1_795_500_000_000;
			const db = new Database(":memory:", { strict: true });
			const ledger = new TaskLedger(db, { clock: { now: () => now }, timezone: "Asia/Seoul" });
			cleanups.push(() => db.close());

			const row = ledger.register({
				title: "headless 일시정지 해제",
				risk: "L1",
				originKey: `discord/ch/${CHANNEL}/t/2001`,
				threadRef: `${CHANNEL}:2001`,
				host: null,
				repo,
				acceptance: acceptanceItems(["하나"]),
				runtime: "headless",
			});
			ledger.pauseTask(row.taskId);
			expect(ledger.isPaused(ledger.require(row.taskId))).toBe(true);

			releaseHold(ledger, ledger.require(row.taskId));
			expect(ledger.isPaused(ledger.require(row.taskId))).toBe(false);

			ledger.pauseTask(row.taskId);
			const blocked = ledger.transition(row.taskId, "blocked", "bot", "waiting");
			mkdirSync(blocked.worktree, { recursive: true });
			const transport = new FakeDiscordTransport();
			const mb = fakeMailbox();
			mb.port.ensureOrigin(taskOriginKey(row.agent), `/sessions/${row.agent}`);
			const deps: TaskDispatchDeps = {
				ledger,
				originKey: `discord/ch/${CHANNEL}`,
				threadRef: () => blocked.threadRef,
				rootText: () => "",
				channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
				now: () => now + 1000,
				timezone: "Asia/Seoul",
				workspaceDir: home.config.workspaceDir,
				secretsDir: join(home.dir, "secrets"),
				log: { info: () => undefined, warn: () => undefined },
				headless: mb.port,
			};
			const reply = await resumeTask(deps, { id: blocked.taskId, task: "재개 진행", host: null });
			expect(reply).toContain("working");
			expect(ledger.isPaused(ledger.require(row.taskId))).toBe(false);
		});

		test("#65: JSON 신호 파싱이 비유한 수를 거부하고 객체 키 순서에 무관하게 비교한다", async () => {
			expect(() => parseChecks("파일 [check: file out.json json:.x=1e999]")).toThrow(SignalSyntaxError);

			let payload = JSON.stringify({ b: 2, a: 1, v: { x: 1, y: 2 } });
			const io: SignalIo = {
				runCheck: async () => ({ code: 0, output: "", timedOut: false }),
				readBytes: async () => Buffer.from(payload, "utf8"),
			};
			expect((await runSignal('file out.json json:.v={"y":2,"x":1}', io)).ok).toBe(true);

			payload = '{"v":1e999}';
			expect((await runSignal("file out.json json:.v=null", io)).ok).toBe(false);
		});

		test("#66: testRegexBounded와 stdout~ 신호가 catastrophic ReDoS에서 inconclusive를 반환한다", async () => {
			const adversarial = `${"a".repeat(30)}!`;
			expect(await testRegexBounded(/(a+)+$/, adversarial, 100)).toBe("timeout");

			const io: SignalIo = {
				runCheck: async () => ({ code: 0, output: adversarial, timedOut: false }),
				readBytes: async () => undefined,
			};
			const result = await runSignal('command ["x"] stdout~"(a+)+$"', io);
			expect(result.ok).toBe(false);
			expect(result.inconclusive).toBe(true);
		});
	});
});

const sh = (cwd: string, cmd: string): void => {
	const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`${cmd}: ${r.stderr}`);
};

describe("qa-y 41: core.fileMode=false", () => {
	test("an executable file the index holds as 100755 is not a hidden change when the mode is not tracked", async () => {
		const dir = tempDir("jabbu-filemode-");
		sh(
			dir,
			"git init -q . && git config user.email a@b && git config user.name n && printf x > build.sh && chmod 755 build.sh && git add build.sh && git commit -qm i && git config core.fileMode false && git update-index --assume-unchanged build.sh",
		);
		const git = async (args: string[]) => {
			const r = spawnSync("git", args, { encoding: "utf8" });
			return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
		};
		expect(await hiddenChanges(git, dir)).toEqual([]);
	});
});

describe("qa-aa 27: trigger regex", () => {
	test("a long run of blanks after `작업:` that never becomes a trigger is refused in linear time", () => {
		const blanks = " ".repeat(4_000);
		const start = performance.now();
		// No path, a path glued to the title, a path on the next line: each took seconds with the title group `(.+?)`.
		for (const text of [`작업:${blanks}@x`, `작업:${blanks}x@/p`, `작업:${blanks}x\n @/p`]) {
			expect(parseLaneTrigger(text)).toBeUndefined();
		}
		expect(performance.now() - start).toBeLessThan(1_000);
	});

	test("leading blanks and a no-break space before the title still parse", () => {
		expect(parseLaneTrigger("작업:   로그인 고치기 @/r\n본문")).toEqual({
			title: "로그인 고치기",
			cwd: "/r",
			brief: "본문",
		});
		expect(parseLaneTrigger("작업:\u00a0제목 @/r")?.title).toBe("제목");
	});
});
