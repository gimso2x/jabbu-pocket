import { describe, expect, test } from "bun:test";
import type { TaskLedger } from "../src/tasks/ledger";
import { STALE_NOTICE_MS, STALE_REMIND_MS, TASK_SWEEP_MS } from "../src/tasks/sweeper";
import { localIso } from "../src/time";
import { OWNER } from "./helpers/bot-home";
import {
	CH,
	FREEZE,
	type Freeze,
	formatAgentWaitingNotice,
	inThread,
	judgement,
	MIN,
	posts,
	reachedJudgement,
	rig,
	T0,
	T1,
	T2,
	textOf,
	UNMET,
} from "./helpers/task-sweeper-harness";

describe("TaskSweeper: freezes, stale PROGRESS and reminders", () => {
	test("frozen: no reminder reaches the agent and none is marked sent, so it follows the unfreeze", async () => {
		const state: { value: Freeze } = { value: FREEZE };
		const r = rig({ frozen: () => state.value });
		await r.sweep({ at: T0 + STALE_REMIND_MS });
		await r.sweep({ after: 5 * MIN }); // still frozen, next 5-minute sweep: no second line
		expect(r.reminders).toEqual([]);
		const held = () =>
			r.infos.filter((info) => info.event === "task_remind_frozen" && info.fields?.task === r.row.taskId);
		expect(held()).toHaveLength(1);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBeNull();
		state.value = undefined;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		// A new freeze logs the next held reminder once again.
		state.value = { since: "2026-10-30T09:00:00.000Z", reason: "재점검", by: "cli" };
		await r.sweep({ after: STALE_REMIND_MS });
		await r.sweeper.sweep();
		expect(held()).toHaveLength(2);
	});

	// qa-l low B #86: an owner pause or freeze that arrives while the sweep waits on herdr holds the prompt.
	test("a pause or freeze that lands during the herdr status lookup sends no reminder and marks none", async () => {
		const paused = { ledger: undefined as TaskLedger | undefined, id: "" };
		const frozen: { value: Freeze } = { value: undefined };
		const r = rig({
			frozen: () => frozen.value,
			agentStatus: async () => {
				paused.ledger?.pauseTask(paused.id);
				return { ok: true, status: "idle" };
			},
		});
		paused.ledger = r.ledger;
		paused.id = r.row.taskId;
		await r.sweep({ at: T0 + STALE_REMIND_MS });
		expect(r.reminders).toEqual([]);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBeNull();

		const f = rig({
			frozen: () => frozen.value,
			agentStatus: async () => {
				frozen.value = FREEZE;
				return { ok: true, status: "idle" };
			},
		});
		await f.sweep({ at: T0 + STALE_REMIND_MS });
		expect(f.reminders).toEqual([]);
		expect(f.ledger.require(f.row.taskId).remindedAt).toBeNull();
	});

	test("stale PROGRESS: reminder to the agent every 30 minutes, one thread notice after 2 hours", async () => {
		const r = rig();
		await r.sweep({ at: T0 + STALE_REMIND_MS - MIN });
		expect(r.reminders).toEqual([]);

		await r.sweep({ at: T0 + STALE_REMIND_MS });
		expect(r.reminders).toHaveLength(1);
		expect(r.reminders[0]).toContain("30분 넘게 갱신되지 않았습니다");
		await r.sweeper.sweep(); // same instant: not again
		await r.sweep({ after: 10 * MIN });
		expect(r.reminders).toHaveLength(1);

		await r.sweep({ at: T0 + 2 * STALE_REMIND_MS });
		expect(r.reminders).toHaveLength(2);
		expect(posts(r)).toHaveLength(0);

		await r.sweep({ at: T0 + STALE_NOTICE_MS });
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0])).toContain("120분 넘게 갱신되지 않았습니다");
	});

	test("a progress update resets the staleness clock; a failed reminder is retried", async () => {
		const r = rig();
		r.remindOk.value = false;
		await r.sweep({ at: T0 + STALE_REMIND_MS });
		expect(r.ledger.require(r.row.taskId).remindedAt).toBeNull();
		r.remindOk.value = true;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);

		r.next.value = {
			ok: true,
			judgement: judgement({ updatedAtMs: r.clock.ms, updatedAt: localIso(r.clock.ms, "Asia/Seoul") }),
		};
		await r.sweep({ after: 29 * MIN });
		expect(r.reminders).toHaveLength(1);
		expect(r.ledger.require(r.row.taskId).progressAt).toBe(T0 + STALE_REMIND_MS);
	});

	test("a future updated (agent wrote 15:25 at 15:22) counts as now, so the reminder is not pushed back", async () => {
		const r = rig();
		const written = T0 + 10 * MIN + 3 * MIN;
		r.next.value = {
			ok: true,
			judgement: judgement({ updatedAtMs: written, updatedAt: localIso(written, "Asia/Seoul") }),
		};
		await r.sweep({ at: T0 + 10 * MIN });
		expect(r.ledger.require(r.row.taskId).progressAt).toBe(T0 + 10 * MIN);

		await r.sweep({ at: T0 + 10 * MIN + STALE_REMIND_MS });
		expect(r.reminders).toHaveLength(1);
	});

	test("read failures are logged, never a verdict; a failure lasting 15 minutes tells the thread once", async () => {
		const r = rig();
		r.next.value = { ok: false, error: "host unreachable" };
		for (let i = 0; i < 15; i++) {
			await r.sweeper.sweep();
			r.clock.ms += MIN;
		}
		expect(posts(r)).toHaveLength(0);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0])).toContain("16회 연속 읽지 못했습니다");
		expect(r.reminders).toEqual([]);

		await r.sweep({ judgement: reachedJudgement() });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
	});

	test("the sweep cadence is one minute; a remote task is judged every five minutes unless its checks just ended", async () => {
		expect(TASK_SWEEP_MS).toBe(MIN);
		const r = rig({}, { host: "wsl" });
		await r.sweeper.sweep();
		expect(r.evaluations.count).toBe(1);
		for (let i = 1; i < 5; i++) await r.sweep({ after: MIN });
		expect(r.evaluations.count).toBe(1);
		await r.sweep({ after: MIN });
		expect(r.evaluations.count).toBe(2);
		r.clock.ms += MIN;
		await r.sweeper.sweep(new Set([r.row.taskId]));
		expect(r.evaluations.count).toBe(3);
		expect(r.infos.filter((entry) => entry.event === "task_sweep_done")).toHaveLength(7);
		expect(r.infos.findLast((entry) => entry.event === "task_sweep_done")?.fields).toMatchObject({
			judged: 1,
			skippedRemote: 0,
		});
	});

	test("an idle sweep (no open task) writes no task_sweep_done line", async () => {
		const r = rig();
		r.db.run("UPDATE tasks SET status = 'done'");
		expect(await r.sweeper.sweep()).toEqual([]);
		expect(r.infos.filter((entry) => entry.event === "task_sweep_done")).toEqual([]);
	});

	test("a remote task whose agent just stopped is judged at once, once per stop", async () => {
		const r = rig({}, { host: "wsl" });
		r.agent.value = { ok: true, status: "working" };
		await r.sweeper.sweep();
		await r.sweep({ after: MIN });
		expect(r.evaluations.count).toBe(1);
		r.agent.value = { ok: true, status: "idle" };
		await r.sweep({ after: MIN });
		expect(r.evaluations.count).toBe(2);
		await r.sweep({ after: MIN });
		expect(r.evaluations.count).toBe(2);
		r.agent.value = { ok: true, status: "working" };
		await r.sweep({ after: MIN });
		r.agent.value = { ok: true, status: "done" };
		await r.sweep({ after: MIN });
		expect(r.evaluations.count).toBe(3);
	});

	test("an evaluator that throws counts as a read failure and does not stop other tasks", async () => {
		let calls = 0;
		const r = rig({
			evaluate: async () => {
				calls += 1;
				if (calls === 1) throw new Error("boom");
				return { ok: true, judgement: reachedJudgement() };
			},
		});
		const other = r.ledger.register({ ...r.row, host: null, acceptance: r.row.acceptance, threadRef: `${CH}:${T2}` });
		const results = await r.sweeper.sweep();
		expect(results.map((x) => x.read)).toEqual([false, true]);
		expect(r.ledger.require(other.taskId).status).toBe("review");
	});

	test("the bot-side status path can never produce done or cancelled", async () => {
		const r = rig();
		await r.sweep({ judgement: reachedJudgement() });
		expect(["review", "working", "blocked"]).toContain(r.ledger.require(r.row.taskId).status);
		expect(() => r.ledger.transition(r.row.taskId, "done", "bot")).toThrow();
	});

	test("a working agent is not interrupted: the reminder waits, then goes once on the first idle sweep", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		const [first] = await r.sweep({ at: T0 + STALE_REMIND_MS + 5 * MIN });
		expect(r.reminders).toEqual([]);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBeNull();
		expect(first?.actions).toContain("reminder deferred (working)");
		await r.sweep({ after: 5 * MIN });
		expect(r.reminders).toEqual([]);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBeNull();

		r.agent.value = { ok: true, status: "idle" };
		await r.sweep({ after: 5 * MIN });
		expect(r.reminders).toHaveLength(1);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBe(r.clock.ms);
		await r.sweep({ after: 5 * MIN });
		expect(r.reminders).toHaveLength(1);
	});

	test("an agent waiting for input (blocked in herdr) gets no reminder either; the owner is told instead", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "blocked" };
		const [result] = await r.sweep({ at: T0 + STALE_REMIND_MS });
		expect(r.reminders).toEqual([]);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBeNull();
		expect(result?.actions).toEqual(["agent waiting notice", "reminder deferred (blocked)"]);
		expect(posts(r)).toHaveLength(1);
	});

	test("a herdr-blocked worker: one owner notice with the screen tail per wait; working or idle then blocked again tells once more", async () => {
		const r = rig();
		r.screen.value = { ok: true, output: "작업 중…\n\n› 이 파일을 지울까요? [y/n]\n" };
		const waitNotices = () => posts(r).filter((post) => textOf(post).includes("워커 대기"));
		r.agent.value = { ok: true, status: "blocked" };
		const [first] = await r.sweep({ at: T0 + 5 * MIN });
		expect(first?.actions).toContain("agent waiting notice");
		expect(waitNotices()).toHaveLength(1);
		expect(waitNotices()[0]).toMatchObject(inThread(T1));
		const text = textOf(waitNotices()[0]);
		expect(text.split("\n")[0]).toBe(
			"⚠️ 워커 대기 · 로그 회전 — herdr 에이전트 `t-20261026-01`가 입력을 기다리거나 오류로 멈췄습니다. (local/t-20261026-01 · T-20261026-01) <@100000000000000001>",
		);
		expect(text).toContain("**화면 끝부분**:\n```\n작업 중…\n› 이 파일을 지울까요? [y/n]\n```");
		expect(text).toContain("agent_blocked");

		for (let i = 0; i < 2; i++) await r.sweep({ after: 5 * MIN });
		expect(waitNotices()).toHaveLength(1);

		for (const between of ["working", "idle"] as const) {
			r.agent.value = { ok: true, status: between };
			await r.sweep({ after: 5 * MIN });
			r.agent.value = { ok: true, status: "blocked" };
			await r.sweep({ after: 5 * MIN });
			await r.sweep({ after: 5 * MIN });
		}
		expect(waitNotices()).toHaveLength(3);
	});

	test("the wait notice goes out while frozen, says when the screen cannot be read, and masks secret shapes", async () => {
		const r = rig({ frozen: () => FREEZE });
		r.agent.value = { ok: true, status: "blocked" };
		r.screen.value = { ok: false, error: `agent read failed: ${"x".repeat(200)}` };
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		const text = textOf(posts(r)[0]);
		expect(text).toContain("워커 대기");
		expect(text).toContain(
			`**화면**: 읽지 못함 (agent read failed: ${"x".repeat(120 - "agent read failed: ".length)})`,
		);
		expect(text).not.toContain("```");
		expect(r.reminders).toEqual([]);

		const row = r.ledger.require(r.row.taskId);
		const masked = formatAgentWaitingNotice(
			row,
			{ ok: true, output: `토큰은 xoxb-TEST-0 입니다\n${"가".repeat(250)}\n펜스 \`\`\` 안` },
			OWNER,
		);
		expect(masked).not.toContain("xoxb-TEST-0");
		expect(masked).toContain("토큰은 [REDACTED] 입니다");
		expect(masked).toContain(`\n${"가".repeat(200)}\n`);
		expect(masked).toContain("펜스 ʼʼʼ 안");
		const tail = formatAgentWaitingNotice(
			row,
			{ ok: true, output: Array.from({ length: 20 }, (_, i) => `줄${i + 1}`).join("\n") },
			OWNER,
		);
		expect(tail).toContain("```\n줄9\n");
		expect(tail).not.toContain("줄8\n");
	});

	test("a wait notice whose screen shows a provider limit says the worker will not resume by itself, with the reset time", async () => {
		const r = rig();
		const row = r.ledger.require(r.row.taskId);
		const limited = formatAgentWaitingNotice(
			row,
			{
				ok: true,
				output:
					"edit src/a.ts\nError: 429 Usage limit reached for 5 hour. Your limit will reset at 2026-11-09 18:00:46 (type=1308)\n",
			},
			OWNER,
		);
		expect(limited.split("\n")[0]).toContain("공급자 한도(요청 제한·사용량)로 멈췄습니다");
		expect(limited).toContain(
			"*이어가는 법*: 한도가 풀리는 2026-11-09 18:00:46 뒤 작업 보드의 herdr 화면에 `이어서`라고 입력합니다.",
		);
		expect(limited).not.toContain("*답하는 법*");

		// omp 18.18.7 at 80 columns, captured from tmux against a provider that answers 429.
		const wrapped = formatAgentWaitingNotice(
			row,
			{
				ok: true,
				output: [
					" hello",
					"─".repeat(80),
					" ✘ 429 [1308][Usage limit reached for 5 hour. Your limit will reset at",
					"   2026-11-09 18:00:46] (type=rate_limit_error param=1308)",
					" Dismissed when you send your next message.",
					"─".repeat(80),
				].join("\n"),
			},
			OWNER,
		);
		expect(wrapped).toContain("*이어가는 법*: 한도가 풀리는 2026-11-09 18:00:46 뒤");

		const noReset = formatAgentWaitingNotice(
			row,
			{ ok: true, output: '{"type":"error","error":{"type":"rate_limit_error","message":"Please try again later."}}' },
			OWNER,
		);
		expect(noReset).toContain("*이어가는 법*: 한도가 풀린 뒤 작업 보드의 herdr 화면에");

		for (const output of ["› 429줄짜리 파일을 지울까요? [y/n]", "overloaded 함수 시그니처를 고칠까요?"]) {
			const question = formatAgentWaitingNotice(row, { ok: true, output }, OWNER);
			expect(question).toContain("입력을 기다리거나 오류로 멈췄습니다");
			expect(question).toContain("*답하는 법*: 작업 보드의 herdr 화면에서 직접 답합니다.");
		}
	});

	test("an unanswerable herdr keeps the wait: blocked, failed lookup, blocked again posts nothing new", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "blocked" };
		await r.sweeper.sweep();
		r.agent.value = { ok: false, error: "agent list failed: server not running" };
		await r.sweep({ after: 5 * MIN });
		r.agent.value = { ok: true, status: "blocked" };
		await r.sweep({ after: 5 * MIN });
		expect(posts(r).filter((post) => textOf(post).includes("워커 대기"))).toHaveLength(1);
	});

	test("one status question per working task per sweep; the screen is read only by the sweep that posts", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "blocked" };
		for (let i = 1; i <= 3; i++) {
			await r.sweep({ after: 5 * MIN });
			expect(r.statusCalls.count).toBe(i);
			expect(r.readCalls.count).toBe(1);
		}
		r.agent.value = { ok: true, status: "idle" };
		await r.sweep({ after: 5 * MIN });
		r.agent.value = { ok: true, status: "blocked" };
		await r.sweep({ after: 5 * MIN });
		expect(r.statusCalls.count).toBe(5);
		expect(r.readCalls.count).toBe(2);
	});

	test("an unconfirmed reminder or nudge counts as sent: warned once, not repeated on the next sweep", async () => {
		const sent: string[] = [];
		const r = rig({
			remind: async (_row, text) => {
				sent.push(text);
				return { ok: false, unconfirmed: true, error: "agent prompt unconfirmed: agent_prompt_stalled" };
			},
		});
		const [first] = await r.sweep({ at: T0 + STALE_REMIND_MS });
		expect(first?.actions).toEqual(["stale reminder to agent"]);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBe(r.clock.ms);
		expect(r.warnings).toEqual([
			{
				event: "task_remind_unconfirmed",
				fields: { task: r.row.taskId, error: "agent prompt unconfirmed: agent_prompt_stalled" },
			},
		]);
		await r.sweep({ after: 5 * MIN });
		expect(sent).toHaveLength(1);

		const [nudged] = await r.sweep({ after: 5 * MIN, judgement: judgement({ problems: UNMET }) });
		expect(nudged?.actions).toEqual(["unmet nudge to agent"]);
		await r.sweep({ after: 5 * MIN });
		expect(sent).toHaveLength(2);
		expect(r.warnings.filter((w) => w.event === "task_remind_failed")).toEqual([]);
	});

	test("a vanished agent: no reminder, one LOST notice with the resume call per progress base", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "gone" };
		const [result] = await r.sweep({ at: T0 + STALE_REMIND_MS });
		expect(r.reminders).toEqual([]);
		expect(result?.actions).toEqual(["LOST notice"]);
		expect(posts(r)).toHaveLength(1);
		expect(posts(r)[0]).toMatchObject(inThread(T1));
		const text = textOf(posts(r)[0]);
		expect(text.split("\n")[0]).toBe(
			"👻 에이전트 없음 · 로그 회전 — herdr에 `t-20261026-01` 에이전트가 없습니다. (local/t-20261026-01 · T-20261026-01) <@100000000000000001>",
		);
		expect(text).toContain('taskSpec:{id:"T-20261026-01"}');

		await r.sweep({ after: 5 * MIN });
		await r.sweep({ after: 5 * MIN });
		expect(posts(r)).toHaveLength(1);
		expect(r.reminders).toEqual([]);

		// A resume (`resumeTask`) restarts the progress clock; vanishing again is a new loss.
		r.ledger.setProgressAt(r.row.taskId, r.clock.ms);
		await r.sweep({ after: 5 * MIN });
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
		expect(textOf(posts(r)[1])).toContain("👻 에이전트 없음");
	});

	test("frozen: the LOST notice is still posted (it tells the owner, not the agent)", async () => {
		const r = rig({ frozen: () => FREEZE });
		r.agent.value = { ok: true, status: "gone" };
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0])).toContain("👻 에이전트 없음");
	});

	test("an unanswerable herdr or an unknown status leaves the reminder as before", async () => {
		const r = rig();
		r.agent.value = { ok: false, error: "agent list failed: server not running" };
		await r.sweep({ at: T0 + STALE_REMIND_MS });
		expect(r.reminders).toHaveLength(1);
		expect(r.warnings).toContainEqual({
			event: "task_agent_status_failed",
			fields: { task: r.row.taskId, error: "agent list failed: server not running" },
		});

		r.agent.value = { ok: true, status: "unknown" };
		await r.sweep({ after: STALE_REMIND_MS });
		expect(r.reminders).toHaveLength(2);
		expect(posts(r)).toHaveLength(0);
	});

	test("a working agent still gets the 2-hour thread notice once", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		await r.sweep({ at: T0 + STALE_NOTICE_MS });
		await r.sweep({ after: 5 * MIN });
		expect(r.reminders).toEqual([]);
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0])).toContain("120분 넘게 갱신되지 않았습니다");
	});
});
