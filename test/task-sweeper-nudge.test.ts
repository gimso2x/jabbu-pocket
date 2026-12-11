import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { HerdrAgentStatusResult } from "../src/dispatch/omp";
import { resumeTask } from "../src/tasks/dispatch";
import { NUDGE_MAX } from "../src/tasks/notify";
import { REVIEW_REALERT_MS, STALE_NOTICE_MS, STALE_REMIND_MS, WORKING_SILENT_NOTICE_MS } from "../src/tasks/sweeper";
import { assertAsyncProp } from "./helpers/prop";
import {
	added,
	FREEZE,
	type Freeze,
	inThread,
	judgement,
	MIN,
	posts,
	reachedJudgement,
	resumeDeps,
	rig,
	T0,
	T1,
	textOf,
	UNMET,
} from "./helpers/task-sweeper-harness";

describe("TaskSweeper: nudges, lost agents and review re-alerts", () => {
	test("qa-z #109: a task the owner closes while the sweep is judging it gets no stale card and no reminder", async () => {
		let close = (): void => undefined;
		const r = rig({
			agentStatus: async () => {
				close();
				return { ok: true, status: "idle" };
			},
		});
		close = () => {
			r.ledger.transition(r.row.taskId, "cancelled", "human", "owner closed");
		};
		await r.sweep({ at: T0 + STALE_NOTICE_MS });
		expect(r.ledger.require(r.row.taskId).status).toBe("cancelled");
		expect(posts(r)).toHaveLength(0);
		expect(r.reminders).toEqual([]);
	});

	test("a working agent silent for 45 minutes: one early thread notice with the screen tail, none when idle", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		r.screen.value = { ok: true, output: "bun test …\n⠋ 실행 중" };
		await r.sweep({ at: T0 + WORKING_SILENT_NOTICE_MS - MIN });
		expect(posts(r)).toHaveLength(0);

		const [first] = await r.sweep({ at: T0 + WORKING_SILENT_NOTICE_MS });
		expect(first?.actions).toContain("working silent notice");
		await r.sweep({ after: 5 * MIN });
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0])).toContain("45분째 그대로입니다");
		expect(textOf(posts(r)[0])).toContain("⠋ 실행 중");
		expect(r.reminders).toEqual([]);

		await r.sweep({ at: T0 + STALE_NOTICE_MS });
		expect(posts(r)).toHaveLength(2);
		expect(textOf(posts(r)[1])).toContain("120분 넘게 갱신되지 않았습니다");

		const idle = rig();
		await idle.sweep({ at: T0 + WORKING_SILENT_NOTICE_MS });
		expect(posts(idle).filter((post) => textOf(post).includes("그대로입니다"))).toEqual([]);
	});

	test("herdr is asked once per working task per sweep, never for a blocked or reached one", async () => {
		const r = rig();
		// The reminder is due: the LOST check and the reminder share one answer.
		await r.sweep({ at: T0 + STALE_REMIND_MS });
		expect(r.reminders).toHaveLength(1);
		expect(r.statusCalls.count).toBe(1);
		r.agent.value = { ok: true, status: "working" };
		await r.sweep({ after: STALE_REMIND_MS });
		expect(r.statusCalls.count).toBe(2);

		await r.sweep({ judgement: judgement({ blocked: true, blockedReason: "토큰 없음" }) });
		expect(r.statusCalls.count).toBe(2);
		await r.sweep({ judgement: reachedJudgement() });
		expect(r.statusCalls.count).toBe(2);
	});

	test("an idle agent with unmet conditions is nudged once with the problem list, well before 30 minutes", async () => {
		const r = rig();
		const problems = ["AC-1: spec.md 체크박스가 [x]가 아닙니다", "AC-2: commit 또는 test 증거가 없습니다"];
		const [first] = await r.sweep({ at: T0 + 5 * MIN, judgement: judgement({ problems }) });
		expect(r.reminders).toEqual([
			"Outcome 판정이 아직 미도달입니다. 아래를 채우거나, 진행할 수 없으면 PROGRESS.md status를 blocked로 바꾸고 사유를 적으세요.\n- AC-1: spec.md 체크박스가 [x]가 아닙니다\n- AC-2: commit 또는 test 증거가 없습니다",
		]);
		expect(first?.actions).toEqual(["unmet nudge to agent"]);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBe(r.clock.ms);
		await r.sweep({ after: 5 * MIN });
		expect(r.reminders).toHaveLength(1);
	});

	test("changed unmet conditions nudge an idle or done agent once more", async () => {
		const r = rig();
		await r.sweep({ at: T0 + MIN, judgement: judgement({ problems: UNMET }) });
		r.agent.value = { ok: true, status: "done" };
		await r.sweep({ after: 5 * MIN }); // same problems while done: nothing
		expect(r.reminders).toHaveLength(1);
		const other = judgement({ problems: ["AC-2: commit 또는 test 증거가 없습니다"] });
		const [changed] = await r.sweep({ after: 5 * MIN, judgement: other });
		expect(changed?.actions).toEqual(["unmet nudge to agent"]);
		expect(r.reminders).toHaveLength(2);
		expect(r.reminders[1]?.split("\n").slice(1)).toEqual(["- AC-2: commit 또는 test 증거가 없습니다"]);
		await r.sweep({ after: 5 * MIN });
		expect(r.reminders).toHaveLength(2);
	});

	test("no nudge for a busy, waiting, vanished, unknown or unanswerable agent, nor while frozen", async () => {
		const unmet = judgement({ problems: ["AC-1: spec.md 체크박스가 [x]가 아닙니다"] });
		const statuses: HerdrAgentStatusResult[] = [
			{ ok: true, status: "working" },
			{ ok: true, status: "blocked" },
			{ ok: true, status: "gone" },
			{ ok: true, status: "unknown" },
			{ ok: false, error: "agent list failed" },
		];
		for (const value of statuses) {
			const r = rig();
			r.agent.value = value;
			const [result] = await r.sweep({ at: T0 + 5 * MIN, judgement: unmet });
			expect(r.reminders).toEqual([]);
			expect(result?.actions).not.toContain("unmet nudge to agent");
			expect(Object.keys(r.ledger.require(r.row.taskId).notices).some((key) => key.startsWith("unmet:"))).toBe(false);
		}
		const state: { value: Freeze } = { value: FREEZE };
		const frozen = rig({ frozen: () => state.value });
		await frozen.sweep({ at: T0 + 5 * MIN, judgement: unmet });
		expect(frozen.reminders).toEqual([]);
		state.value = undefined; // the nudge follows the unfreeze
		await frozen.sweeper.sweep();
		expect(frozen.reminders).toHaveLength(1);
	});

	test("a failed nudge records nothing and is tried again on the next sweep", async () => {
		const r = rig();
		r.remindOk.value = false;
		const [failed] = await r.sweep({ at: T0 + 5 * MIN, judgement: judgement({ problems: UNMET }) });
		expect(failed?.actions).toEqual([]);
		expect(r.warnings.map((w) => w.event)).toContain("task_remind_failed");
		expect(r.ledger.require(r.row.taskId)).toMatchObject({ notices: {}, remindedAt: null });
		r.remindOk.value = true;
		await r.sweep({ after: 5 * MIN });
		expect(r.reminders).toHaveLength(1);
		expect(r.reminders[0]).toStartWith("Outcome 판정이 아직 미도달입니다.");
	});

	test("the 30-minute reminder carries the unmet list, and one sweep sends the agent at most one prompt", async () => {
		const r = rig();
		const problems = Array.from({ length: 10 }, (_, i) => `AC-${i + 1}: ${"가".repeat(i === 0 ? 250 : 3)}`);
		// The nudge and the reminder are both due: only the nudge goes.
		const [first] = await r.sweep({ at: T0 + STALE_REMIND_MS, judgement: judgement({ problems }) });
		expect(first?.actions).toEqual(["unmet nudge to agent"]);
		expect(r.reminders).toHaveLength(1);

		const [second] = await r.sweep({ after: STALE_REMIND_MS });
		expect(second?.actions).toEqual(["stale reminder to agent"]);
		expect(r.reminders).toHaveLength(2);
		const lines = (r.reminders[1] ?? "").split("\n");
		expect(lines[0]).toBe(
			"PROGRESS.md가 60분 넘게 갱신되지 않았습니다. 지금 단계와 다음 행동을 PROGRESS.md의 updated·current·next에 반영하세요. 한 단계가 30분을 넘으면 30분마다 중간 갱신합니다.",
		);
		expect(lines[1]).toBe("`updated`만 바꾸면 진행으로 치지 않으니 current·next에 실제 진척을 적으세요.");
		expect(lines.slice(2)).toEqual([
			`- AC-1: ${"가".repeat(194)}`,
			...problems.slice(1, 8).map((problem) => `- ${problem}`),
			"- …외 2개",
		]);
		// The nudge carries the same list.
		expect((r.reminders[0] ?? "").split("\n").slice(1)).toEqual(lines.slice(2));
	});

	test("AC-4: ever-changing unmet conditions get exactly NUDGE_MAX nudges, then one owner notice; a resume counts anew", async () => {
		const r = rig();
		const herdr: string[][] = [];
		const sweepWith = async (n: number) =>
			(await r.sweep({ after: MIN, judgement: judgement({ problems: [`AC-1: 조건 ${n}`] }) }))[0]?.actions ?? [];
		const limitNotices = () => posts(r).filter((p) => textOf(p).includes("nudge 상한"));

		for (let n = 1; n <= NUDGE_MAX; n++) expect(await sweepWith(n)).toEqual(["unmet nudge to agent"]);
		expect(r.reminders).toHaveLength(4);
		expect(await sweepWith(5)).toEqual(["nudge limit notice"]);
		expect(await sweepWith(6)).toEqual([]);
		expect(await sweepWith(7)).toEqual([]);
		expect(r.reminders).toHaveLength(4);
		expect(limitNotices()).toHaveLength(1);
		const notice = limitNotices()[0];
		expect(textOf(notice).split("\n")).toEqual([
			`⚠️ nudge 상한 · 로그 회전 — 미충족 조건을 4번 알렸지만 Outcome에 닿지 않았습니다. (local/${r.row.agent} · ${r.row.taskId}) <@100000000000000001>`,
			"**남은 조건**:",
			"- AC-1: 조건 5",
			"**답하는 법**: 이 스레드에 지시를 적으면 담당 에이전트에 넘겨 재개하고, 알림 횟수를 다시 셉니다.",
		]);
		expect(notice).toMatchObject(inThread(T1));

		r.clock.ms += MIN;
		expect(await resumeTask(resumeDeps(r, herdr), { id: r.row.taskId, task: "다시 해", host: undefined })).toContain(
			"살아 있는 에이전트에 재개 프롬프트를 보냈습니다",
		);
		expect(herdr.some((cmd) => cmd.includes("prompt"))).toBe(true);
		for (let n = 8; n < 8 + NUDGE_MAX; n++) expect(await sweepWith(n)).toEqual(["unmet nudge to agent"]);
		expect(r.reminders).toHaveLength(8);
		expect(await sweepWith(99)).toEqual(["nudge limit notice"]);
		expect(limitNotices()).toHaveLength(2);
	});

	test("AC-4: the nudge-limit notice reaches the owner while frozen; the agent still hears nothing", async () => {
		const state: { value: Freeze } = { value: undefined };
		const r = rig({ frozen: () => state.value });
		const sweepWith = async (n: number) =>
			(await r.sweep({ after: MIN, judgement: judgement({ problems: [`AC-1: 조건 ${n}`] }) }))[0]?.actions ?? [];
		for (let n = 1; n <= NUDGE_MAX; n++) await sweepWith(n);
		state.value = FREEZE;
		expect(await sweepWith(5)).toEqual(["nudge limit notice"]);
		expect(r.reminders).toHaveLength(NUDGE_MAX);
	});

	test("AC-5: a task left in review is brought up again at 24 and 48 hours, once each, judged once per re-alert day", async () => {
		const r = rig();
		await r.sweep({ judgement: reachedJudgement() });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		const evaluated = r.evaluations.count;
		const asked = r.statusCalls.count;
		const waiting = () => posts(r).flatMap((p) => (textOf(p).includes("리뷰 대기") ? [textOf(p)] : []));

		r.clock.ms = T0 + REVIEW_REALERT_MS - MIN;
		expect(await r.sweeper.sweep()).toMatchObject([{ status: "review", summary: "리뷰 대기 23시간", actions: [] }]);
		expect(await r.sweep({ at: T0 + REVIEW_REALERT_MS + 3 * MIN })).toEqual([
			{ taskId: r.row.taskId, status: "review", read: true, summary: "리뷰 대기 24시간", actions: ["review re-alert"] },
		]);
		expect(waiting()).toEqual([
			[
				`🔍 리뷰 대기 24시간 · 로그 회전 — Outcome 도달 뒤 닫히지 않았습니다. (local/${r.row.agent} · ${r.row.taskId}) <@100000000000000001>`,
				`**답하는 법**: "머지해"라고 답하거나 고칠 점을 적어 주세요. 그만두려면 \`tasks close ${r.row.taskId} --as cancelled\`.`,
			].join("\n"),
		]);
		for (const hours of [25, 30, 47]) await r.sweep({ at: T0 + hours * 60 * MIN });
		expect(waiting()).toHaveLength(1);
		await r.sweep({ at: T0 + 2 * REVIEW_REALERT_MS + MIN });
		await r.sweeper.sweep();
		expect(waiting()).toHaveLength(2);
		expect(waiting()[1]).toStartWith("🔍 리뷰 대기 48시간 · 로그 회전");
		expect([r.evaluations.count, r.statusCalls.count]).toEqual([evaluated + 2, asked]); // one re-judge per re-alert day
	});

	test("AC-5b: a review task whose outcome regressed is told once per reach at the daily re-alert, and stays in review", async () => {
		const r = rig();
		await r.sweep({ judgement: reachedJudgement() });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		// The docs regress after the reach: the next daily re-alert re-judges and tells the owner once.
		const regress = reachedJudgement({ reached: false, problems: ["AC-1: 조건"], reachKey: "k-regressed" });
		const [result] = await r.sweep({ at: T0 + REVIEW_REALERT_MS + 3 * MIN, judgement: regress });
		expect(result?.actions).toEqual(["regression notice", "review re-alert"]);
		const regressed = () => posts(r).filter((p) => textOf(p).includes("Outcome 미도달"));
		expect(regressed()).toHaveLength(1);
		expect(textOf(regressed()[0])).toContain("AC-1: 조건");
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		// A second sweep the same day re-judges nothing and tells the regression no second time.
		const evaluated = r.evaluations.count;
		await r.sweeper.sweep();
		expect(r.evaluations.count).toBe(evaluated);
		expect(regressed()).toHaveLength(1);
		// The next day re-judges once more (same reach: still one regression notice) and re-alerts.
		await r.sweep({ at: T0 + 2 * REVIEW_REALERT_MS + MIN });
		expect(r.evaluations.count).toBe(evaluated + 1);
		expect(regressed()).toHaveLength(1);
	});

	test("r64 F3: a regressed review task is told once even when the unreached state changes between re-alert days", async () => {
		const r = rig();
		await r.sweep({ judgement: reachedJudgement() });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		// Day 1: the docs regress; the re-alert tells the regression once.
		const day1 = reachedJudgement({ reached: false, problems: ["AC-1: 조건"], reachKey: "k-regressed" });
		await r.sweep({ at: T0 + REVIEW_REALERT_MS + 3 * MIN, judgement: day1 });
		const regressed = () => posts(r).filter((p) => textOf(p).includes("Outcome 미도달"));
		expect(regressed()).toHaveLength(1);
		// Day 2: the unreached state changed (a new head, new check results), so its digest differs — but it is the
		// same regressed reach, so no second regression notice goes out.
		const day2 = reachedJudgement({ reached: false, problems: ["AC-2: 조건"], reachKey: "k-regressed-2" });
		await r.sweep({ at: T0 + 2 * REVIEW_REALERT_MS + MIN, judgement: day2 });
		expect(regressed()).toHaveLength(1);
	});

	test("property (r61 F2): a regressed review task is told once per reach, at most once per re-alert day", async () => {
		await assertAsyncProp(
			fc.asyncProperty(fc.boolean(), fc.integer({ min: 0, max: 3 }), async (reached, days) => {
				const r = rig();
				await r.sweep({ judgement: reachedJudgement() });
				const before = r.evaluations.count;
				const [result] = await r.sweep({
					at: T0 + days * REVIEW_REALERT_MS + 3 * MIN,
					judgement: reachedJudgement({ reached, problems: reached ? [] : ["AC-1: 조건"] }),
				});
				const regressed = posts(r).filter((p) => textOf(p).includes("Outcome 미도달"));
				// The daily re-alert re-judges once (whatever the verdict); only a regressed one is told.
				expect(r.evaluations.count).toBe(before + (days >= 1 ? 1 : 0));
				if (days >= 1 && !reached) {
					expect(regressed).toHaveLength(1);
					expect(result?.actions).toContain("regression notice");
				} else {
					expect(regressed).toHaveLength(0);
					expect(result?.actions ?? []).not.toContain("regression notice");
				}
				// A second sweep the same day never re-judges and never re-tells the regression.
				await r.sweeper.sweep();
				expect(r.evaluations.count).toBe(before + (days >= 1 ? 1 : 0));
				expect(posts(r).filter((p) => textOf(p).includes("Outcome 미도달"))).toHaveLength(regressed.length);
			}),
		);
	});

	test("AC-5: the review re-alert is posted while frozen, and a resumed task (working again) is not re-alerted", async () => {
		const r = rig({ frozen: () => FREEZE });
		await r.sweep({ judgement: reachedJudgement() });
		const [result] = await r.sweep({ at: T0 + REVIEW_REALERT_MS });
		expect(result?.actions).toEqual(["review re-alert"]);

		const back = rig();
		await back.sweep({ judgement: reachedJudgement() });
		back.ledger.transition(back.row.taskId, "working", "bot", "resume dispatch");
		await back.sweep({ at: T0 + REVIEW_REALERT_MS + MIN, judgement: judgement({ problems: ["AC-1: 조건"] }) });
		expect(posts(back).some((p) => textOf(p).includes("리뷰 대기"))).toBe(false);
	});

	test("syncReaction puts the single reaction of the closed status on the root", async () => {
		const r = rig();
		r.ledger.transition(r.row.taskId, "done", "human");
		expect(await r.sweeper.syncReaction(r.row.taskId)).toBe(true);
		expect(added(r)).toEqual(["✅"]);
		expect(await r.sweeper.syncReaction("T-19990101-01")).toBe(false);
	});
});
