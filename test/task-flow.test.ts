import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type TasksCommandOptions, tasksCommand } from "../src/cli/tasks";
import { checkIpcTimeoutMs } from "../src/cli/tasks-ipc";
import { taskFlowStatus, taskStage } from "../src/flow/task-flow";
import { receiptNowOf } from "../src/lanes/land";
import { defaultGit } from "../src/lanes/verify";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { TaskJudgement } from "../src/tasks/checker";
import {
	exhaustedReason,
	GATE_STARTS_MAX,
	gateRuntimeKey,
	type TaskGateDeps,
	type TaskGateHooks,
	TaskGateRunner,
} from "../src/tasks/gate";
import { openTaskLedger, type TaskActor, type TaskRow, type TaskStatus } from "../src/tasks/ledger";
import { CHECK_TIMEOUT_MS } from "../src/tasks/signals";
import {
	GATE_RIG_NOW,
	type GateRig,
	gateQaExhaustedReason,
	makeGateRig,
	runGateWithQaStarts,
} from "./helpers/task-gate-rig";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("task-flow", () => {
	const tempDir = useTempDirs();

	const T0 = Date.parse("2026-11-08T00:00:00Z");
	const min = (m: number) => T0 + m * 60_000;
	type Move = [TaskStatus | null, TaskStatus, TaskActor, string, number];

	/** Node → "status msg" of one task whose history is `moves` after registration; minutes are offsets from T0. */
	function flow(
		status: TaskStatus,
		notices: Record<string, number>,
		moves: Move[],
		review = true,
	): Record<string, string> {
		const transitions = [[null, "working", "bot", "registered", 0] as Move, ...moves].map(
			([fromStatus, toStatus, actor, reason, m]) => ({
				taskId: "T-1",
				fromStatus,
				toStatus,
				actor,
				reason,
				at: min(m),
			}),
		);
		const out = taskFlowStatus(
			[{ taskId: "T-1", status, createdAt: min(0), progressAt: min(1), notices }],
			transitions,
			review,
		);
		expect(out.every((s) => s.task === "T-1" && s.at === new Date(s.at).toISOString())).toBe(true);
		return Object.fromEntries(out.map((s) => [s.node, `${s.status} ${s.msg}`.trim()]));
	}

	const LONG = `무결성 검사용 git diff가 73,481바이트로 스윕 상한 64,000바이트를 넘어 검사가 미뤄짐 ${"·".repeat(120)}`;
	const JUDGE = ["ac", "integrity", "signals", "outcome"];

	describe("taskFlowStatus", () => {
		test("① review→done: every node passes, landing carries the close reason", () => {
			const n = flow("done", { "reached:abc": min(5) }, [
				["working", "review", "bot", "reached", 5],
				["review", "done", "human", "close --as done", 9],
			]);
			for (const id of ["register", "worktree", "agent", "progress", ...JUDGE]) expect(n[id]).toStartWith("pass");
			for (const id of ["spec", "review", "dispatch"]) expect(n[id]).toBe("pass 등록 전 단계 · 기록 없음");
			expect(n.ownerReview).toBe("pass close --as done");
			expect(n.land).toBe("pass close --as done");
		});

		// an install without peer bots has no review step to draw.
		test("without peer bots there is no review node; with them it passes like the other pre-registration steps", () => {
			const moves: Move[] = [["working", "review", "bot", "reached", 5]];
			const without = flow("review", { "reached:abc": min(5) }, moves, false);
			expect(without.review).toBeUndefined();
			for (const id of ["spec", "dispatch"]) expect(without[id]).toBe("pass 등록 전 단계 · 기록 없음");
			expect(flow("review", { "reached:abc": min(5) }, moves, true).review).toBe("pass 등록 전 단계 · 기록 없음");
		});

		test("② blocked on an integrity reason fails integrity with the first 120 characters", () => {
			const n = flow("blocked", { [`blocked:91:${LONG}`]: min(4) }, [["working", "blocked", "bot", LONG, 4]]);
			expect(n.integrity).toBe(`fail ${LONG.slice(0, 120)}`);
			expect(n.build ?? "").not.toStartWith("fail");
		});

		test("②′ a hashed blocked reason keeps the transition's message instead of showing the digest (r38 F5)", () => {
			const reason = "AC-5는 제외 파일(snapshot.ts 데이터 계약)을 고쳐야만 맞출 수 있다";
			const n = flow("blocked", { "blocked:3:a1b2c3d4e5f6": min(4) }, [["working", "blocked", "bot", reason, 4]]);
			expect(n.build).toBe(`fail ${reason}`);
			expect(n.build).not.toContain("a1b2c3d4e5f6");
			expect(n.integrity).toBeUndefined();
		});

		test("②″ a block reason cut at an astral character keeps the whole character (r24 F6)", () => {
			const reason = `${"x".repeat(119)}😀${"y".repeat(10)}`;
			const n = flow("blocked", { [`blocked:91:${reason}`]: min(4) }, [["working", "blocked", "bot", reason, 4]]);
			expect(n.build).toBe(`fail ${"x".repeat(119)}😀`);
			expect(n.build?.endsWith("😀")).toBe(true);
		});

		test("②′ agy-limit block without a blocked: notice still fails build (r24 F2)", () => {
			// `blockOnAgyLimit` (sweeper) writes only the transition + an `agylimit:` notice, so the flow must
			// derive the fail from the transition itself; a later `blocked:` notice refines the same node.
			const n = flow("blocked", { "agylimit:deadbeef": min(4) }, [["working", "blocked", "bot", "agy 한도", 4]]);
			expect(n.build).toBe("fail agy 한도");
			expect(n.integrity).toBeUndefined();
		});

		test("③ blocked on any other reason fails build", () => {
			const reason = "AC-5는 제외 파일(snapshot.ts 데이터 계약)을 고쳐야만 맞출 수 있다";
			const n = flow("blocked", { [`blocked:3:${reason}`]: min(4) }, [["working", "blocked", "bot", reason, 4]]);
			expect(n.build).toBe(`fail ${reason}`);
			expect(n.integrity).toBeUndefined();
		});

		test('④′ "diff" inside another word fails build, not integrity (r24 F4)', () => {
			const reason = "difficult test setup, cannot proceed";
			const n = flow("blocked", { [`blocked:3:${reason}`]: min(4) }, [["working", "blocked", "bot", reason, 4]]);
			expect(n.build).toBe(`fail ${reason}`);
			expect(n.integrity).toBeUndefined();
		});

		test('④″ a capitalised "Diff" still fails integrity (r24 F4)', () => {
			const reason = "Diff in checkout is too big to fetch";
			const n = flow("blocked", { [`blocked:3:${reason}`]: min(4) }, [["working", "blocked", "bot", reason, 4]]);
			expect(n.integrity).toBe(`fail ${reason}`);
			expect(n.build ?? "").not.toStartWith("fail");
		});

		test('④‴ "too large" inside another word fails build (r24 F4)', () => {
			const reason = "checkout is too largely scoped to fetch";
			const n = flow("blocked", { [`blocked:3:${reason}`]: min(4) }, [["working", "blocked", "bot", reason, 4]]);
			expect(n.build).toBe(`fail ${reason}`);
			expect(n.integrity).toBeUndefined();
		});

		test("③′ a blocked: notice with an empty reason keeps the fail message (r24 F3)", () => {
			// Sweeper writes the transition reason with the "PROGRESS status: blocked" fallback but puts the raw
			// (empty) `blockedReason` in the notice key (`blocked:91:`); the stage must still name the reason.
			const n = flow("blocked", { "blocked:91:": min(4) }, [
				["working", "blocked", "bot", "PROGRESS status: blocked", 4],
			]);
			expect(n.build).toBe("fail PROGRESS status: blocked");
		});

		test("③″ an empty blocked: notice after a resume keeps the earlier fail message (r24 F3)", () => {
			const n = flow(
				"blocked",
				{
					"blocked:105:워커가 테스트를 끝내지 못했다": min(2),
					"resume:1": min(3),
					"blocked:107:": min(4),
				},
				[
					["working", "blocked", "bot", "워커가 테스트를 끝내지 못했다", 2],
					["blocked", "working", "bot", "resume dispatch", 3],
				],
			);
			expect(n.build).toBe("fail 워커가 테스트를 끝내지 못했다");
		});

		test("④ blocked/resume interleaving: the state is the end of the replay", () => {
			const n = flow(
				"blocked",
				{
					"unmet:1a15": min(1),
					"blocked:105:jabbu diff 한도를 넘는다": min(2),
					"resume:1": min(3),
					'blocked:107:무결성 검사가 "diff too large"로 미뤄진다': min(4),
					"resume:2": min(5),
					"blocked:109:워커가 테스트를 끝내지 못했다": min(6),
				},
				[
					["working", "blocked", "bot", "x", 2],
					["blocked", "working", "bot", "resume dispatch", 3],
					["working", "blocked", "bot", "x", 4],
					["blocked", "working", "bot", "resume dispatch", 5],
					["working", "blocked", "bot", "x", 6],
				],
			);
			expect(n.ac).toStartWith("fixed");
			expect(n.integrity).toStartWith("fixed");
			expect(n.build).toBe("fail 워커가 테스트를 끝내지 못했다");
		});

		test("⑤ review rejected, then reviewed again: ownerReview is fixed", () => {
			const n = flow("review", { "reached:a": min(3), "reached:b": min(7) }, [
				["working", "review", "bot", "reached", 3],
				["review", "working", "bot", "resume", 5],
				["working", "review", "bot", "reached", 7],
			]);
			expect(n.ownerReview).toStartWith("fixed");
			for (const id of JUDGE) expect(n[id]).toStartWith("pass");
			expect(n.land).toBeUndefined();
		});

		test("⑤′ review rejected and not yet back: ownerReview fails", () => {
			const n = flow("working", { "reached:a": min(3) }, [
				["working", "review", "bot", "reached", 3],
				["review", "working", "bot", "resume", 5],
			]);
			expect(n.ownerReview).toBe("fail 리뷰 반려");
		});

		test("⑤″ review rejected then resumed: ownerReview stays failed until re-review (r24 F1)", () => {
			// `resumeTask` writes the `review → working` transition and the `resume:` notice in one call, so at base
			// the rejection is fixed in the same replay; the sweeper unblock path clears it the same way.
			const rejected = flow("working", { "reached:a": min(3), "resume:1": min(6) }, [
				["working", "review", "bot", "reached", 3],
				["review", "working", "bot", "resume", 5],
			]);
			expect(rejected.ownerReview).toBe("fail 리뷰 반려");
			const reReviewed = flow("review", { "reached:a": min(3), "resume:1": min(6), "reached:b": min(7) }, [
				["working", "review", "bot", "reached", 3],
				["review", "working", "bot", "resume", 5],
				["working", "review", "bot", "reached", 7],
			]);
			expect(reReviewed.ownerReview).toStartWith("fixed");
		});

		test("⑤‴ review rejected then blocked and unblocked: ownerReview stays failed (r24 F1)", () => {
			const n = flow("working", { "reached:a": min(3), "blocked:91:x": min(6) }, [
				["working", "review", "bot", "reached", 3],
				["review", "working", "bot", "resume", 5],
				["working", "blocked", "bot", "x", 6],
				["blocked", "working", "bot", "resume dispatch", 7],
			]);
			expect(n.ownerReview).toBe("fail 리뷰 반려");
			expect(n.build).toBe("fixed x");
		});

		test("⑥ cancelled fails land", () => {
			const n = flow("cancelled", {}, [["working", "cancelled", "human", "close --as cancelled", 3]]);
			expect(n.land).toBe("fail 취소");
		});

		test("⑦ blocked→done by the owner fixes the failures and skips the remaining judgement", () => {
			const n = flow("done", { "unmet:1a": min(2), [`blocked:91:${LONG}`]: min(4) }, [
				["working", "blocked", "bot", LONG, 4],
				["blocked", "done", "human", "close --as done", 8],
			]);
			expect(n.ac).toBe("fixed 오너 종료 · close --as done");
			expect(n.integrity).toBe("fixed 오너 종료 · close --as done");
			expect(n.signals).toBe("fixed 오너 종료 · 판정 생략");
			expect(n.outcome).toBe("fixed 오너 종료 · 판정 생략");
			expect(n.ownerReview).toStartWith("pass");
			expect(n.land).toStartWith("pass");
		});

		test("⑧ working→done by the owner skips every judgement", () => {
			const n = flow("done", {}, [["working", "done", "human", "close --as done", 4]]);
			for (const id of JUDGE) expect(n[id]).toBe("fixed 오너 종료 · 판정 생략");
			expect(n.ownerReview).toStartWith("pass");
			expect(n.land).toStartWith("pass");
		});

		test("a working task without judgement is building; lost and stale notices mark agent and progress", () => {
			const n = flow("working", { "lost:1": min(3), "stale2h:1": min(4) }, []);
			expect(n.build).toStartWith("running");
			expect(n.agent).toBe("fail 에이전트 없음");
			expect(n.progress).toBe("pass 2시간 무갱신");
		});

		test("r42 F2: a lost agent is fixed on reach, so a review task stages as 오너 리뷰 차례", () => {
			const notices = { "lost:1": min(3), "reached:a": min(5) };
			const moves: Move[] = [["working", "review", "bot", "reached", 5]];
			expect(flow("review", notices, moves).agent).toBe("fixed 완료 조건 충족");
			expect(stageOf("review", notices, moves)).toEqual({
				label: "오너 리뷰 차례",
				msg: "완료 조건 충족 · 머지 대기",
				tone: "wait",
			});
		});
	});

	/** `taskStage` of one task whose history is `moves` after registration (progress at minute 1, KST = T0 + 9h). */
	function stageOf(status: TaskStatus, notices: Record<string, number>, moves: Move[], closedAt: number | null = null) {
		const transitions = [[null, "working", "bot", "registered", 0] as Move, ...moves].map(
			([fromStatus, toStatus, actor, reason, m]) => ({
				taskId: "T-1",
				fromStatus,
				toStatus,
				actor,
				reason,
				at: min(m),
			}),
		);
		const task = { taskId: "T-1", status, createdAt: min(0), progressAt: min(1), notices, closedAt };
		// A status line of another task must not leak into this one's stage.
		const other = taskFlowStatus(
			[{ taskId: "T-2", status: "blocked", createdAt: min(0), progressAt: null, notices: { "unmet:x": min(1) } }],
			[],
			true,
		);
		return taskStage(task, [...other, ...taskFlowStatus([task], transitions, true)], "Asia/Seoul");
	}

	describe("taskStage", () => {
		test("done: 완료 with the close time in KST", () => {
			const stage = stageOf(
				"done",
				{ "reached:a": min(5) },
				[
					["working", "review", "bot", "reached", 5],
					["review", "done", "human", "close --as done", 9],
				],
				min(9),
			);
			expect(stage).toEqual({ label: "완료", msg: "close 11-08 09:09", tone: "done" });
		});

		test("cancelled: 취소, off", () => {
			const stage = stageOf("cancelled", {}, [["working", "cancelled", "human", "close --as cancelled", 3]], min(3));
			expect(stage).toEqual({ label: "취소", msg: "", tone: "off" });
		});

		test("review rejected then resumed: 오너 리뷰에서 막힘 until re-review (r24 F1)", () => {
			const stage = stageOf("working", { "reached:a": min(3), "resume:1": min(6) }, [
				["working", "review", "bot", "reached", 3],
				["review", "working", "bot", "resume", 5],
			]);
			expect(stage).toEqual({ label: "오너 리뷰에서 막힘", msg: "리뷰 반려", tone: "fail" });
		});

		test("review: 오너 리뷰 차례, wait", () => {
			const stage = stageOf("review", { "reached:a": min(3) }, [["working", "review", "bot", "reached", 3]]);
			expect(stage).toEqual({ label: "오너 리뷰 차례", msg: "완료 조건 충족 · 머지 대기", tone: "wait" });
		});

		test("a silent working task with no progress record stages as 구현 중, not 진행 기록 중 (r24 F5)", () => {
			// A `silent45` notice inserts a `running` `progress` node before the trailing `build: running` node,
			// so picking the first running node by insertion order claims progress-recording is underway.
			const task = {
				taskId: "T-1",
				status: "working" as TaskStatus,
				createdAt: min(0),
				progressAt: null,
				notices: { "silent45:1": min(50) },
				closedAt: null,
			};
			const statuses = taskFlowStatus(
				[task],
				[{ taskId: "T-1", fromStatus: null, toStatus: "working", actor: "bot", reason: "registered", at: min(0) }],
				true,
			);
			expect(taskStage(task, statuses, "Asia/Seoul")).toEqual({ label: "구현 중", msg: "", tone: "run" });
		});

		test("working with a running node: <node> 중 with the progress time", () => {
			expect(stageOf("working", {}, [])).toEqual({ label: "구현 중", msg: "진행 기록 11-08 09:01", tone: "run" });
		});

		test("blocked on an integrity reason: 무결성에서 막힘 with the reason", () => {
			const stage = stageOf("blocked", { [`blocked:91:${LONG}`]: min(4) }, [["working", "blocked", "bot", LONG, 4]]);
			expect(stage).toEqual({ label: "무결성에서 막힘", msg: LONG.slice(0, 120), tone: "fail" });
		});

		test("blocked by an agy limit with no blocked: notice: 구현에서 막힘 (r24 F2)", () => {
			const stage = stageOf("blocked", { "agylimit:deadbeef": min(4) }, [["working", "blocked", "bot", "agy 한도", 4]]);
			expect(stage).toEqual({ label: "구현에서 막힘", msg: "agy 한도", tone: "fail" });
		});

		test("two unresolved failures: the one earlier in the flow wins", () => {
			const stage = stageOf("blocked", { "unmet:1": min(2), [`blocked:91:${LONG}`]: min(4) }, [
				["working", "blocked", "bot", LONG, 4],
			]);
			expect(stage.label).toBe("수락기준에서 막힘");
			expect(stage.tone).toBe("fail");
		});

		test("blocked then resumed: the fixed node is no block; past a judged node no node runs, so 진행 중", () => {
			const stage = stageOf("working", { [`blocked:91:${LONG}`]: min(4), "resume:1": min(5) }, [
				["working", "blocked", "bot", LONG, 4],
				["blocked", "working", "bot", "resume dispatch", 5],
			]);
			expect(stage).toEqual({ label: "진행 중", msg: "진행 기록 11-08 09:01", tone: "run" });
		});
	});

	describe("flow code", () => {
		test("carries no bot nicknames or provider model ids", () => {
			const text = readFileSync(new URL("../src/flow/task-flow.ts", import.meta.url), "utf8");
			expect(text).not.toMatch(/떡|쑥|anthropic\/|google-antigravity\//);
		});
	});

	describe("tasks check against a slow daemon (qa50b H-6)", () => {
		/** One registered task in a fresh home whose acceptance carries `checks` `[check: …]` signals. */
		function homeWithTask(checks: number): { home: string; taskId: string; row: TaskRow } {
			const home = tempDir("task-check-");
			const ledger = openTaskLedger(join(home, "jabbu.db"), "Asia/Seoul", { now: () => T0 });
			const acceptance = Array.from({ length: checks }, (_, i) => ({
				id: `AC-${i + 1}`,
				text: `기준 ${i + 1} [check: command ["true"]]`,
			}));
			const row = ledger.register({
				title: "slow",
				risk: "L1",
				originKey: "o",
				threadRef: "t",
				host: null,
				repo: "local:/r",
				acceptance,
			});
			ledger.close();
			return { home, taskId: row.taskId, row };
		}
		/** Runs the CLI with its stdout/stderr captured. */
		async function runCli(args: string[], home: string, options?: TasksCommandOptions) {
			const out: string[] = [];
			const err: string[] = [];
			const write = { out: process.stdout.write, err: process.stderr.write };
			process.stdout.write = ((chunk: string) => out.push(String(chunk)) > 0) as typeof process.stdout.write;
			process.stderr.write = ((chunk: string) => err.push(String(chunk)) > 0) as typeof process.stderr.write;
			try {
				const code = await tasksCommand(args, home, options);
				return { code, stdout: out.join(""), stderr: err.join("") };
			} finally {
				process.stdout.write = write.out;
				process.stderr.write = write.err;
			}
		}

		test("the check wait covers every signal's check bound, so a check past 60 s is still waited for", () => {
			const none = homeWithTask(0);
			const three = homeWithTask(3);
			expect(checkIpcTimeoutMs(none.row)).toBeGreaterThanOrEqual(60_000);
			expect(checkIpcTimeoutMs(three.row)).toBeGreaterThan(3 * CHECK_TIMEOUT_MS);
			rmSync(none.home, { recursive: true, force: true });
			rmSync(three.home, { recursive: true, force: true });
		});

		test("a daemon that takes the request but does not answer in time is a delay, not 'not reachable', and nothing is judged locally", async () => {
			const { home, taskId } = homeWithTask(1);
			const received = Promise.withResolvers<void>();
			const server = Bun.listen<undefined>({
				unix: join(home, "jabbu.sock"),
				socket: {
					data() {
						// Holds the request like a check that runs past the CLI's wait.
						received.resolve();
					},
				},
			});
			try {
				const result = await runCli(["check", taskId], home, { checkTimeoutMs: 200 });
				await received.promise;
				expect(result.stderr).not.toContain("not reachable");
				expect(result.stderr).toContain("응답 지연 — 게시 여부 모름");
				expect(result.stdout).not.toContain("judgement");
				expect(result.code).toBe(1);
			} finally {
				server.stop(true);
			}
		});

		test("no daemon socket at all is still 'not reachable' and judged locally", async () => {
			const { home, taskId } = homeWithTask(1);
			const result = await runCli(["check", taskId], home);
			expect(result.stderr).toContain("daemon not reachable — judging only, nothing posted");
			expect(result.stderr).not.toContain("응답 지연");
		});
	});
});

// r42 F7: the gate's second kind (QA after a CLEAR review) ran out of starts without recording the
// `gate:<sha>:<rt>:exhausted` notice, so the next sweep restarted the gate and posted the card again.
describe("TaskGateRunner second-kind exhaustion (r42 F7)", () => {
	let rig: GateRig;

	beforeEach(() => {
		rig = makeGateRig();
	});

	afterEach(() => {
		rig.cleanup();
	});

	test("both QA starts used: the run records the exhausted notice, ends with the exhausted reason, and pending() is false", async () => {
		const { runner, decideResult, end, rt } = await runGateWithQaStarts(rig, 2);
		expect(decideResult).toEqual({ state: "gating" });
		expect(end.blockers).toEqual([gateQaExhaustedReason()]);
		expect(end.landed).toBeUndefined();
		expect(end.gate).toMatchObject({ review: { verdict: "CLEAR", confidence: 0.9 } });
		expect(end.gate?.qa).toBeUndefined();
		const notices = rig.ledger.require(rig.row.taskId).notices;
		expect(`gate:${rig.tip}:${rt}:exhausted` in notices).toBe(true);
		expect(await runner.pending(rig.ledger.require(rig.row.taskId), rig.policy)).toBe(false);
		expect(runner.has(rig.row.taskId)).toBe(false);
	});

	test("one QA start left: the run claims it, records no exhausted notice, and pending() is false on the QA receipt", async () => {
		const { runner, decideResult, end, rt } = await runGateWithQaStarts(rig, 1);
		expect(decideResult).toEqual({ state: "gating" });
		expect(end.blockers).toEqual(["실행 QA 확인 불가(QA 실행기 없음)"]);
		expect(end.landed).toBeUndefined();
		expect(end.gate).toMatchObject({ review: { verdict: "CLEAR", confidence: 0.9 }, qa: { verdict: "inconclusive" } });
		const notices = rig.ledger.require(rig.row.taskId).notices;
		expect(`gate:${rig.tip}:${rt}:exhausted` in notices).toBe(false);
		expect(await runner.pending(rig.ledger.require(rig.row.taskId), rig.policy)).toBe(false);
		expect(runner.has(rig.row.taskId)).toBe(false);
	});
});

// r49 F5: a second decide() after exhaustion returned held with empty reasons, so the reached card rendered
// "자동 머지 안 함: " with nothing after it — the new reach is a card the owner reads for the first time.
describe("TaskGateRunner exhausted decide (r49 F5)", () => {
	let rig: GateRig;

	beforeEach(() => {
		rig = makeGateRig();
	});

	afterEach(() => {
		rig.cleanup();
	});

	test("both review starts already used: the first and the second decide() both return held with the exhausted reason", async () => {
		const rt = gateRuntimeKey(receiptNowOf(rig.policy));
		for (let n = 1; n <= GATE_STARTS_MAX; n++)
			rig.ledger.recordNotice(rig.row.taskId, `gate:${rig.tip}:${rt}:review:${n}`);
		const deps: TaskGateDeps = {
			ledger: rig.ledger,
			slot: async () => () => {},
			headOf: async () => ({ sha: rig.tip, clean: true }),
			git: defaultGit,
			now: () => GATE_RIG_NOW,
			log: createLogger({ sink: () => {}, clock: { now: () => GATE_RIG_NOW }, redact }),
			// The decision ends on exhaustion, so the landing never runs; the stub only guards the shape.
			land: async () => ({ state: "held", reasons: [] }),
		};
		const hooks: TaskGateHooks = {
			judgement: {
				checks: [],
				problems: [],
				integrityWarnings: [],
				evidence: {},
				steps: [],
				summary: ["요약"],
			} as Partial<TaskJudgement> as TaskJudgement,
			gating: async () => undefined,
			ended: async () => undefined,
		};
		const runner = new TaskGateRunner(deps);
		expect(await runner.decide(rig.ledger.require(rig.row.taskId), hooks, rig.policy)).toEqual({
			state: "held",
			reasons: [exhaustedReason("review")],
		});
		expect(await runner.decide(rig.ledger.require(rig.row.taskId), hooks, rig.policy)).toEqual({
			state: "held",
			reasons: [exhaustedReason("review")],
		});
		expect(`gate:${rig.tip}:${rt}:exhausted` in rig.ledger.require(rig.row.taskId).notices).toBe(true);
		expect(runner.has(rig.row.taskId)).toBe(false);
	});
});
