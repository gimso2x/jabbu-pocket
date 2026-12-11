import { describe, expect, test } from "bun:test";
import type { LastAnswer } from "../src/omp/session-tail";
import type { TaskEvaluation } from "../src/tasks/evaluate";
import { blockedChecksPassHead, STALE_NOTICE_MS, STALE_REMIND_MS, TASK_SWEEP_MS } from "../src/tasks/sweeper";
import {
	blocked,
	judgement,
	MIN,
	marks,
	posts,
	type Rig,
	rig,
	T0,
	textOf,
	texts,
	UNMET,
} from "./helpers/task-sweeper-harness";

describe("TaskSweeper: r45 F1 — a failed one-shot notice is retried on the next sweep", () => {
	test("a failed blocked card records nothing and the next sweep posts it exactly once", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		r.clock.ms = T0 + 5 * MIN;
		await r.sweep({ next: blocked() });
		expect(r.reminders).toHaveLength(1); // the retry prompt, not a card
		expect(posts(r)).toEqual([]);
		// The agent is gone: the retry is spent, the card goes up — and the first post fails.
		r.clock.ms += 5 * MIN;
		r.agent.value = { ok: true, status: "gone" };
		r.transport.failNext.createMessage = [new Error("discord down")];
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1); // the fake records the call it then fails
		expect(marks(r, "blocked:")).toEqual([]);
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
		expect(texts(r)[1]?.split("\n")).toContain("**사유**: 토큰 없음");
		expect(marks(r, "blocked:")).toHaveLength(1);
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
	});

	test("a failed LOST card records nothing and the next sweep posts it exactly once", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "gone" };
		r.clock.ms = T0 + STALE_REMIND_MS;
		r.transport.failNext.createMessage = [new Error("discord down")];
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1); // the fake records the call it then fails
		expect(marks(r, "lost:")).toEqual([]);
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
		expect(textOf(posts(r)[1])).toContain("👻 에이전트 없음");
		expect(marks(r, "lost:")).toHaveLength(1);
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
	});
});

describe("TaskSweeper: checks pass while blocked, held during a freeze or an owner pause", () => {
	const HEAD = "a".repeat(40);
	const blockedPassing = (): TaskEvaluation => ({
		ok: true,
		judgement: judgement({
			blocked: true,
			status: "blocked",
			blockedReason: "npm 없음",
			current: "S2",
			blockedChecksPassHead: HEAD,
		}),
	});
	const passPrompts = (r: Rig) => r.reminders.filter((text) => text === blockedChecksPassHead(true));
	const passMarks = (r: Rig) =>
		Object.keys(r.ledger.require(r.row.taskId).notices).filter((key) => key.startsWith("blockedcheckspass:"));

	test("E-2: no prompt and no notice while frozen or paused; one prompt on the first sweep after", async () => {
		const state: { value: { since: string; reason: string; by: string } | undefined } = {
			value: { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" },
		};
		const frozen = rig({ frozen: () => state.value });
		const paused = rig();
		paused.ledger.pauseTask(paused.row.taskId);
		for (const r of [frozen, paused]) {
			r.clock.ms = T0 + 5 * MIN;
			r.next.value = blockedPassing();
			for (let i = 0; i < 3; i += 1) {
				const [result] = await r.sweeper.sweep();
				expect(result?.actions.some((action) => action.startsWith("checks pass while blocked, held"))).toBe(true);
				r.clock.ms += 5 * MIN;
			}
			expect(passPrompts(r)).toEqual([]);
			expect(passMarks(r)).toEqual([]);
			expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		}
		state.value = undefined;
		paused.ledger.unpauseTask(paused.row.taskId);
		for (const r of [frozen, paused]) {
			const [result] = await r.sweeper.sweep();
			expect(result?.actions).toContain("checks pass while blocked, told agent");
			await r.sweep({ after: 5 * MIN });
			expect(passPrompts(r)).toHaveLength(1);
			expect(passMarks(r)).toHaveLength(1);
		}
	});
});

describe("TaskSweeper: a worker that asks in prose and stops (question stop)", () => {
	const SESSION = "/home/u/.omp/agent/sessions/w/2026-11-13.jsonl";
	const asking = (text: string): LastAnswer => ({ text, errored: false, pendingTool: false, userAfter: false });
	const QUESTION = "두 가지 방법이 있습니다.\nA로 할까요, B로 할까요?";
	const questionCards = (r: Rig) => posts(r).filter((post) => textOf(post).startsWith("❓ 워커 질문"));

	test("AC-3: idle + unmet conditions + a question: one card, no prompt, no nudge counted; the same question again posts nothing", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ problems: UNMET }) };
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		await r.sweeper.sweep();
		expect(r.reminders).toEqual([]);
		expect(questionCards(r)).toHaveLength(1);
		expect(Object.keys(r.ledger.require(r.row.taskId).notices).filter((key) => key.startsWith("unmet:"))).toEqual([]);
		r.clock.ms += TASK_SWEEP_MS;
		await r.sweeper.sweep();
		expect(questionCards(r)).toHaveLength(1);
		expect(r.reminders).toEqual([]);
	});

	test("AC-3: the card carries the answer's end, the owner mention and the reply-through-the-bot line", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(
			`${Array.from({ length: 14 }, (_, i) => `줄 ${i}`).join("\n")}\n토큰 xoxb-TEST-0 은 어디에 둘까요?`,
		);
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toContain("question notice");
		const text = textOf(questionCards(r)[0]);
		expect(text.split("\n")[0]).toBe(
			"❓ 워커 질문 · 로그 회전 — herdr 에이전트 `t-20261026-01`가 질문하고 멈췄습니다 (local/t-20261026-01 · T-20261026-01) <@100000000000000001>",
		);
		expect(text).toContain("이 스레드에 답을 적어 주시면 그 답을 담당 에이전트에 넘겨 재개합니다.");
		expect(text).not.toContain("줄 2\n");
		expect(text).toContain("줄 3");
		expect(text).not.toContain("xoxb-TEST-0");
		expect(text).toContain("어디에 둘까요?");
		expect(r.answerCalls).toEqual([SESSION]);
	});

	test("AC-3: done + unmet conditions + a question behaves the same", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ problems: UNMET }) };
		r.agent.value = { ok: true, status: "done", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		await r.sweeper.sweep();
		r.clock.ms += TASK_SWEEP_MS;
		await r.sweeper.sweep();
		expect(questionCards(r)).toHaveLength(1);
		expect(r.reminders).toEqual([]);
		expect(Object.keys(r.ledger.require(r.row.taskId).notices).filter((key) => key.startsWith("unmet:"))).toEqual([]);
	});

	test("AC-3: the 30-minute reminder is deferred as a question and logged", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		const [result] = await r.sweep({ at: T0 + STALE_REMIND_MS });
		expect(r.reminders).toEqual([]);
		expect(result?.actions).toContain("reminder deferred (question)");
		expect(r.infos).toContainEqual({
			event: "task_remind_deferred",
			fields: { task: r.row.taskId, agentStatus: "question" },
		});
	});

	test("AC-3: a failed card post records nothing and is posted again on the next sweep", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		const recorded = () =>
			Object.keys(r.ledger.require(r.row.taskId).notices).filter((key) => key.startsWith("question:"));
		r.transport.failNext.createMessage = [new Error("discord down")];
		await r.sweeper.sweep();
		// The fake records the call before it throws: one attempt, nothing recorded.
		expect(questionCards(r)).toHaveLength(1);
		expect(recorded()).toEqual([]);
		await r.sweeper.sweep();
		expect(questionCards(r)).toHaveLength(2);
		expect(recorded()).toHaveLength(1);
		await r.sweeper.sweep();
		expect(questionCards(r)).toHaveLength(2);
		expect(r.reminders).toEqual([]);
	});

	test("AC-3: a new question (another digest) posts one more card", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		await r.sweeper.sweep();
		r.answer.value = asking("그럼 C도 넣을까요?");
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(questionCards(r)).toHaveLength(2);
	});

	test("AC-3: two hours on a question: the stale notice mentions the owner", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		await r.sweep({ at: T0 + STALE_NOTICE_MS });
		const stale = textOf(posts(r).find((post) => textOf(post).startsWith("⏰")));
		expect(stale).toContain("120분 넘게 갱신되지 않았습니다");
		expect(stale).toContain("워커가 질문하고 기다립니다. <@100000000000000001>");
		expect(r.reminders).toEqual([]);
	});

	test("AC-3: no question: the unmet nudge goes out once, as before", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ problems: UNMET }) };
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking("끝났습니다.");
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		expect(r.reminders[0]).toStartWith("Outcome 판정이 아직 미도달입니다.");
		expect(questionCards(r)).toHaveLength(0);
	});

	test("AC-3: a failed session read: the nudge goes out once, one warning per run of failures", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ problems: UNMET }) };
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = new Error("ENOENT: no such file");
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		expect(r.answerCalls).toHaveLength(2);
		expect(r.warnings.filter((w) => w.event === "task_question_read_failed")).toEqual([
			{ event: "task_question_read_failed", fields: { task: r.row.taskId, error: "ENOENT: no such file" } },
		]);
		// A read that works again ends the run: the next failure is told once more.
		r.answer.value = asking("끝났습니다.");
		await r.sweeper.sweep();
		r.answer.value = new Error("EACCES");
		await r.sweeper.sweep();
		expect(r.warnings.filter((w) => w.event === "task_question_read_failed")).toHaveLength(2);
	});

	test("a session file omp has not written yet (ENOENT) is no question and no warning", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ problems: UNMET }) };
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
		await r.sweeper.sweep();
		expect(r.answerCalls).toHaveLength(1);
		expect(r.reminders).toHaveLength(1);
		expect(r.warnings.filter((w) => w.event === "task_question_read_failed")).toEqual([]);
	});

	test("AC-3: working, blocked and gone never ask the session reader", async () => {
		const r = rig();
		r.answer.value = asking(QUESTION);
		for (const status of ["working", "blocked", "gone"] as const) {
			r.agent.value = { ok: true, status, sessionPath: SESSION };
			await r.sweeper.sweep();
		}
		expect(r.answerCalls).toEqual([]);
		expect(questionCards(r)).toHaveLength(0);
	});
});

describe("agy worker limit", () => {
	const LIMIT_SCREEN = "● Ran (bun test) ok\n  Error: RESOURCE_EXHAUSTED: You have exhausted your capacity\n>";
	const agyRig = () => {
		const r = rig({}, { risk: "L1", workerModel: "agy:gemini-4-hydrogen-high" });
		// Unmet conditions with the agent idle and PROGRESS stale: both the nudge and the reminder would go out.
		r.next.value = { ok: true, judgement: judgement({ problems: ["AC-1 증거 없음"] }) };
		r.clock.ms = T0 + 40 * MIN;
		return r;
	};

	test("AC-6: RESOURCE_EXHAUSTED on the screen blocks the task, posts one agy 한도 card and sends no nudge", async () => {
		const r = agyRig();
		r.screen.value = { ok: true, output: LIMIT_SCREEN };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(r.ledger.history(r.row.taskId).at(-1)).toMatchObject({ toStatus: "blocked", reason: "agy 한도" });
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")[0]).toStartWith("⛔ agy 한도 · 로그 회전");
		expect(texts(r)[0]).toContain("<@100000000000000001>");
		expect(texts(r)[0]).toContain("RESOURCE_EXHAUSTED");
		expect(r.reminders).toEqual([]);
		for (let i = 0; i < 3; i++) {
			r.clock.ms += 40 * MIN;
			await r.sweeper.sweep();
		}
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(texts(r).filter((text) => text.includes("agy 한도"))).toHaveLength(1);
		expect(r.reminders).toEqual([]);
	});

	test("AC-6: a resume lifts the hold; the same limit then blocks again with a new card", async () => {
		const r = agyRig();
		r.screen.value = { ok: true, output: LIMIT_SCREEN };
		await r.sweeper.sweep();
		r.clock.ms += 60 * MIN;
		r.ledger.transition(r.row.taskId, "working", "bot", "resume dispatch");
		r.ledger.recordNotice(r.row.taskId, `resume:${r.clock.ms}`);
		await r.sweep({ after: 5 * MIN });
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(texts(r).filter((text) => text.includes("agy 한도"))).toHaveLength(2);
		expect(r.reminders).toEqual([]);
	});

	test("no limit line, an unreadable screen, or an omp worker: the nudge goes out as before", async () => {
		const clean = agyRig();
		clean.screen.value = { ok: true, output: "● Ran (bun test) ok\n>" };
		await clean.sweeper.sweep();
		const unread = agyRig();
		unread.screen.value = { ok: false, error: "agent read failed" };
		await unread.sweeper.sweep();
		const omp = rig({}, { risk: "L1" });
		omp.next.value = { ok: true, judgement: judgement({ problems: ["AC-1 증거 없음"] }) };
		omp.screen.value = { ok: true, output: LIMIT_SCREEN };
		await omp.sweeper.sweep();
		for (const r of [clean, unread, omp]) {
			expect(r.ledger.require(r.row.taskId).status).toBe("working");
			expect(r.reminders).toHaveLength(1);
			expect(texts(r).some((text) => text.includes("agy 한도"))).toBe(false);
		}
		expect(unread.infos.some((entry) => entry.event === "task_agy_screen_read_failed")).toBe(true);
		expect(omp.readCalls.count).toBe(0);
	});

	test("AC-5: a headless agy row's screen is never read; its 429 turn end blocks it with one card and no herdr word", async () => {
		const r = rig({}, { risk: "L0", runtime: "headless", workerModel: "agy:gemini-4-hydrogen-high" });
		r.screen.value = { ok: true, output: LIMIT_SCREEN };
		await r.sweeper.sweep();
		expect(r.readCalls.count).toBe(0);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		const error = "agy rate limited (429): RESOURCE_EXHAUSTED (code 429): Individual quota reached.";
		await r.sweeper.blockOnAgyLimit(r.row, error);
		await r.sweeper.blockOnAgyLimit(r.row, error);
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		const cards = texts(r).filter((text) => text.includes("agy 한도"));
		expect(cards).toHaveLength(1);
		expect(cards[0]).toContain("헤드리스 agy 워커");
		expect(cards[0]).not.toContain("herdr");
		expect(cards[0]).toContain("RESOURCE_EXHAUSTED");
		const reminded = r.reminders.length;
		r.clock.ms += 120 * MIN;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(reminded);
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
	});

	test("blockOnAgyLimit ignores done, cancelled and review tasks without posting an agy 한도 card", async () => {
		const error = "agy rate limited (429): RESOURCE_EXHAUSTED (code 429): Individual quota reached.";
		const inReview = rig({}, { risk: "L0", runtime: "headless", workerModel: "agy:gemini-4-hydrogen-high" });
		inReview.ledger.transition(inReview.row.taskId, "review", "bot", "outcome");
		await inReview.sweeper.blockOnAgyLimit(inReview.row, error);
		expect(inReview.ledger.require(inReview.row.taskId).status).toBe("review");
		expect(texts(inReview).filter((text) => text.includes("agy 한도"))).toHaveLength(0);

		const done = rig({}, { risk: "L0", runtime: "headless", workerModel: "agy:gemini-4-hydrogen-high" });
		done.ledger.transition(done.row.taskId, "review", "bot", "outcome");
		done.ledger.transition(done.row.taskId, "done", "human", "merged");
		await done.sweeper.blockOnAgyLimit(done.row, error);
		expect(done.ledger.require(done.row.taskId).status).toBe("done");
		expect(texts(done).filter((text) => text.includes("agy 한도"))).toHaveLength(0);

		const cancelled = rig({}, { risk: "L0", runtime: "headless", workerModel: "agy:gemini-4-hydrogen-high" });
		cancelled.ledger.transition(cancelled.row.taskId, "cancelled", "human", "stopped");
		await cancelled.sweeper.blockOnAgyLimit(cancelled.row, error);
		expect(cancelled.ledger.require(cancelled.row.taskId).status).toBe("cancelled");
		expect(texts(cancelled).filter((text) => text.includes("agy 한도"))).toHaveLength(0);
	});
});
