import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { reworkRecord, stoppedRecord } from "../src/daemon/daemon-task-pr-rework";
import { DiscordChannel } from "../src/discord/channel";
import type { RunProcessResult } from "../src/omp/process-runner-types";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import type { TaskJudgement } from "../src/tasks/checker";
import { acceptanceItems } from "../src/tasks/docs";
import type { TaskLandOutcome } from "../src/tasks/land";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import type { TaskLandRecord } from "../src/tasks/ledger-schema";
import { PrLandRetry } from "../src/tasks/pr-land-retry";
import { STALE_REMIND_MS, type TaskSweepDeps, TaskSweeper } from "../src/tasks/sweeper";
import { localIso } from "../src/time";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";

// A task whose PR landing was sent back (`rework`) reaches review only at a new clean tip and is then landed once; a
// landing that stops always records the tip it was judged at, so `PrLandRetry` can try again at the next one.

const TIP_A = "a".repeat(40);
const TIP_B = "b".repeat(40);
const TIP_C = "c".repeat(40);
const T0 = Date.parse("2026-12-02T01:00:00Z");
const POLICY: AutoLandPolicy = { repos: ["/r/repo"], maxRisk: "L2" };
const PASSED = [{ id: "AC-2", signal: 'command ["bun","test"]', ok: true, detail: "exit 0" }];

const reached = (): TaskJudgement => ({
	reached: true,
	acChecked: 2,
	acTotal: 2,
	stepsDone: 1,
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
	evidence: { "AC-1": ["commit abc1234 feat"] },
	summary: ["회전합니다."],
	checks: PASSED,
	integrityWarnings: [],
	reachKey: "same-key",
	acceptance: [],
	steps: [],
	problems: [],
});

type Post = Extract<FakeDiscordCall, { method: "createMessage" }>;

function sweepRig(landed: TaskLandOutcome[], over: Partial<TaskSweepDeps> = {}) {
	const clock = { ms: T0 };
	const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
		timezone: "Asia/Seoul",
		clock: { now: () => clock.ms },
	});
	const row = ledger.register({
		title: "로그 회전",
		risk: "L2",
		originKey: "discord/ch/300000000000000001/t/400000000000000001",
		threadRef: "300000000000000001:400000000000000001",
		host: null,
		repo: "/r/repo",
		acceptance: acceptanceItems(["하나", "둘"]),
	});
	const transport = new FakeDiscordTransport();
	const infos: Array<{ event: string; fields?: Record<string, unknown> | undefined }> = [];
	const reminders: string[] = [];
	const state = { judgement: reached(), autoLands: 0 };
	const sweeper = new TaskSweeper({
		ledger,
		evaluate: async () => ({ ok: true, judgement: state.judgement }),
		remind: async (_row, text) => {
			reminders.push(text);
			return { ok: true };
		},
		agentStatus: async () => ({ ok: true, status: "idle" }),
		readAgent: async () => ({ ok: true, output: "" }),
		channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		ownerUserId: OWNER,
		autoLandPolicy: () => POLICY,
		repoMatches: async () => true,
		autoLand: async () => {
			state.autoLands += 1;
			return landed[state.autoLands - 1] ?? { state: "handoff", reason: "재판정 문제" };
		},
		now: () => clock.ms,
		log: { info: (event, fields) => void infos.push({ event, fields }), warn() {} },
		...over,
	});
	const posts = () => transport.calls.filter((call): call is Post => call.method === "createMessage");
	const deferred = () => infos.filter((entry) => entry.event === "task_reach_deferred").map((e) => e.fields?.reason);
	const sendBack = (sha: string): void => {
		const record: TaskLandRecord = {
			mode: "pr",
			state: "rework",
			requestedBy: "auto",
			sha,
			baseBranch: "main",
			reason: "충돌",
			prLand: { branch: row.branch },
		};
		ledger.setLand(row.taskId, record);
		if (ledger.require(row.taskId).status === "review")
			ledger.transition(row.taskId, "working", "bot", "resume dispatch");
	};
	const checksAt = (head: string) => ledger.recordChecks(row.taskId, { head, results: PASSED });
	return { ledger, row, clock, state, sweeper, posts, reminders, deferred, sendBack, checksAt };
}

describe("rework 뒤 도달: 같은 팁은 보류, 새 깨끗한 팁은 한 번 착지", () => {
	test("AC-1: 같은 팁에서 다시 도달 판정을 받아도 working에 남고 autoLand가 불리지 않는다(한 번만 로그)", async () => {
		const r = sweepRig([]);
		await r.sweeper.sweep();
		expect(r.state.autoLands).toBe(1);
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		const cards = r.posts().length;
		// 18초 뒤 같은 팁을 다시 판정한 실제 사고: reachKey도 같다.
		r.sendBack(TIP_A);
		r.checksAt(TIP_A);
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(r.state.autoLands).toBe(1);
		expect(r.posts()).toHaveLength(cards);
		expect(r.deferred()).toEqual(["rework_same_tip"]);
	});

	test("AC-2: 새 깨끗한 팁이면 reachKey가 같아도 autoLand 한 번, 같은 팁 스윕을 더 돌려도 다시 불리지 않고 blocked 카드는 한 번", async () => {
		const r = sweepRig([
			{ state: "handoff", reason: "첫 도달" },
			{ state: "blocked", reason: "누출 검사 실패 1건" },
		]);
		await r.sweeper.sweep();
		const cards = r.posts().length;
		r.sendBack(TIP_A);
		r.checksAt(TIP_A);
		await r.sweeper.sweep();
		expect(r.state.autoLands).toBe(1);
		r.checksAt(TIP_B);
		await r.sweeper.sweep();
		expect(r.state.autoLands).toBe(2);
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		const fresh = r.posts().slice(cards);
		expect(fresh).toHaveLength(1);
		expect(JSON.stringify(fresh[0])).toContain("누출 검사 실패 1건");
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(r.state.autoLands).toBe(2);
		expect(r.posts()).toHaveLength(cards + 1);
	});

	test("AC-2: 체크가 없으면 headOf로 읽은 새 깨끗한 팁으로 도달한다", async () => {
		const r = sweepRig([], { headOf: async () => ({ sha: TIP_B, clean: true }) });
		r.sendBack(TIP_A);
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(r.state.autoLands).toBe(1);
	});

	test("AC-4: 미커밋·팁 읽기 실패는 review로 가지 않고 같은 스윕에서 멈춤 감시(재촉)가 돈다", async () => {
		const heads: Array<() => Promise<{ sha: string; clean: boolean }>> = [
			async () => ({ sha: TIP_B, clean: false }),
			async () => {
				throw new Error("host unreachable");
			},
		];
		for (const [index, head] of heads.entries()) {
			const r = sweepRig([], { headOf: head });
			r.state.judgement = { ...reached(), checks: [] };
			r.sendBack(TIP_A);
			r.clock.ms = T0 + STALE_REMIND_MS;
			await r.sweeper.sweep();
			expect(r.ledger.require(r.row.taskId).status).toBe("working");
			expect(r.state.autoLands).toBe(0);
			expect(r.deferred()).toEqual([index === 0 ? "rework_uncommitted" : "rework_tip_unknown"]);
			expect(r.reminders).toHaveLength(1);
		}
	});
});

const record = (over: Partial<TaskLandRecord> = {}): TaskLandRecord => ({
	mode: "pr",
	state: "active",
	requestedBy: "auto",
	sha: TIP_A,
	baseBranch: "main",
	prLand: { branch: "task/T-1" },
	...over,
});

const localRow = { taskId: "T-20261202-03", host: null, worktree: "/w/local" } as TaskRow;

function reads(opts: { sha?: string; remote?: boolean; gitCode?: number } = {}) {
	const calls = { git: [] as string[][], run: [] as string[][] };
	const warns: string[] = [];
	const ctx = {
		options: {
			config: { dispatchHosts: { box: { ssh: "dev@box" } }, recordsRepo: undefined },
			herdrRun: async (cmd: string[]): Promise<RunProcessResult> => {
				calls.run.push(cmd);
				const tip = cmd.join(" ").includes("rev-parse") ? `${TIP_C}\n` : "";
				return { code: 0, stdout: tip, timedOut: false };
			},
		},
		log: { warn: (event: string) => void warns.push(event) },
	} as unknown as Parameters<typeof stoppedRecord>[0];
	const git = async (args: string[]) => {
		calls.git.push(args);
		return { code: opts.gitCode ?? 0, stdout: `${TIP_B}\n`, stderr: "" };
	};
	return { ctx, git, calls, warns };
}

describe("멈춘 착지 기록의 판정 팁 sha", () => {
	test("AC-3: rework 기록과 반송 상한 blocked 기록은 판정 팁·기준 브랜치를 가진다", () => {
		const at = { requestedBy: "auto" as const, sha: TIP_A, baseBranch: "main" };
		for (const state of ["rework", "blocked"] as const)
			expect(reworkRecord(at, state, "사유", { branch: "b" })).toMatchObject({ state, sha: TIP_A, baseBranch: "main" });
	});

	test("AC-3: #stopped 기록은 준비 단계에서 읽은 sha, 없으면 로컬 워크트리 HEAD를 넣는다", async () => {
		const { ctx, git, calls } = reads();
		expect(await stoppedRecord(ctx, localRow, record(), "멈춤", git, TIP_C)).toMatchObject({
			state: "blocked",
			sha: TIP_C,
		});
		expect(calls.git).toHaveLength(0);
		const stopped = await stoppedRecord(ctx, localRow, record(), "멈춤", git);
		expect(stopped).toMatchObject({ state: "blocked", reason: "멈춤", sha: TIP_B });
		expect(calls.git).toEqual([["-C", "/w/local", "rev-parse", "HEAD"]]);
	});

	test("AC-3: 팁을 읽지 못하면 이전 기록의 낡은 sha를 지우고 task_pr_land_stopped_no_sha를 남긴다", async () => {
		const { ctx, git, warns } = reads({ gitCode: 128 });
		const stopped = await stoppedRecord(ctx, localRow, record(), "멈춤", git);
		expect(stopped.state).toBe("blocked");
		expect("sha" in stopped).toBe(false);
		expect(warns).toEqual(["task_pr_land_stopped_no_sha"]);
	});

	test("AC-3: 원격 TASK는 로컬 git을 부르지 않고 호스트 headOf로 읽는다", async () => {
		const { ctx, git, calls } = reads();
		const remote = { ...localRow, host: "box" } as TaskRow;
		const stopped = await stoppedRecord(ctx, remote, record(), "멈춤", git);
		expect(stopped).toMatchObject({ sha: TIP_C });
		expect(calls.git).toHaveLength(0);
		expect(calls.run.length).toBeGreaterThan(0);
	});

	test("AC-3: 그 blocked 기록에서 새 팁이 생기면 PrLandRetry가 한 번 재시도한다", async () => {
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => T0 },
		});
		const registered = ledger.register({
			title: "로그 회전",
			risk: "L2",
			originKey: "discord/ch/1/t/2",
			threadRef: "1:2",
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나"]),
		});
		ledger.transition(registered.taskId, "review", "bot");
		const { ctx, git } = reads({ gitCode: 128 });
		const stopped = await stoppedRecord(ctx, { ...localRow, taskId: registered.taskId }, record(), "누출", git, TIP_A);
		ledger.setLand(registered.taskId, stopped);
		const head = { value: { sha: TIP_A, clean: true } };
		const lands: string[] = [];
		const retry = new PrLandRetry({
			policy: () => POLICY,
			hold: () => undefined,
			frozen: () => false,
			ready: () => true,
			viaPr: async () => true,
			repoMatches: async () => true,
			headOf: async () => head.value,
			autoLand: async (row) => {
				lands.push(row.taskId);
				return { state: "pr-open", url: "u" };
			},
			stop: async () => true,
			now: () => T0,
			log: { info() {}, warn() {} },
		});
		const sweep = async () => retry.run(ledger.require(registered.taskId), ledger);
		await sweep();
		expect(lands).toEqual([]);
		head.value = { sha: TIP_B, clean: true };
		await sweep();
		await sweep();
		expect(lands).toEqual([registered.taskId]);
	});
});
