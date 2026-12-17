import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as fc from "fast-check";
import { DiscordChannel } from "../src/discord/channel";
import type { WorkerAgentStatusResult } from "../src/dispatch/worker-status";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import type { TaskJudgement } from "../src/tasks/checker";
import { resumeTask } from "../src/tasks/dispatch";
import { acceptanceItems, parseProgress } from "../src/tasks/docs";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import { NO_EVIDENCE_LINE, NUDGE_MAX } from "../src/tasks/notify";
import { progressWithoutUpdated, taskChangedPaths, taskProgressEvidence } from "../src/tasks/progress-evidence";
import {
	REVIEW_REALERT_MS,
	STALE_NOTICE_MS,
	STALE_REMIND_MS,
	TASK_SWEEP_MS,
	type TaskSweepDeps,
	TaskSweeper,
	WORKING_SILENT_NOTICE_MS,
} from "../src/tasks/sweeper";
import { blockedNoticeKey, silenceNoticeKey } from "../src/tasks/sweeper-notices";
import { localIso } from "../src/time";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { git, makeRepo } from "./helpers/git-fixtures";
import { assertAsyncProp } from "./helpers/prop";
import {
	added,
	CH,
	FREEZE,
	type Freeze,
	formatAgentWaitingNotice,
	inThread,
	judgement,
	MIN,
	posts,
	reachedJudgement,
	resumeDeps,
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
		const statuses: WorkerAgentStatusResult[] = [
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

// T-20261122-06: a [TASK] block with `needs_owner: yes`,
// `fallback_ok: yes` and a `recommend` goes ahead on the recommendation once after `OWNER_SILENCE_MINUTES`.
describe("task-owner-silence", () => {
	const CH = "300000000000000001";
	const T1 = "400000000000000001";
	const T0 = Date.parse("2026-10-26T06:00:00Z");
	const MIN = 60_000;
	const SILENCE = "[오너 무응답 30분] 추천안(A로 진행)으로 범위를 좁혀 진행. 보고에 무응답 진행이라고 적을 것";

	function judgement(over: Partial<TaskJudgement> = {}): TaskJudgement {
		return {
			reached: false,
			acChecked: 0,
			acTotal: 2,
			stepsDone: 0,
			stepsTotal: 1,
			status: "blocked",
			updatedAt: localIso(T0, "Asia/Seoul"),
			updatedAtMs: T0,
			specChanged: false,
			specKey: "spec1",
			blocked: true,
			needsOwner: true,
			blockedReason: "A·B 중 하나",
			decision: { question: "어느 쪽?", recommend: "A로 진행", impact: "없음", fallbackOk: true },
			current: "S1",
			restated: "",
			evidence: {},
			summary: [],
			checks: [],
			integrityWarnings: [],
			reachKey: "k1",
			acceptance: [],
			steps: [],
			problems: [],
			...over,
		};
	}

	function rig(minutes: () => number, frozen?: TaskSweepDeps["frozen"]) {
		const clock = { ms: T0 };
		const db = new Database(":memory:", { strict: true });
		const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => clock.ms } });
		const row = ledger.register({
			title: "로그 회전",
			risk: "L2",
			originKey: `discord/ch/${CH}/t/${T1}`,
			threadRef: `${CH}:${T1}`,
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나", "둘"]),
		});
		const transport = new FakeDiscordTransport();
		const next = { value: judgement() };
		const reminders: string[] = [];
		const remindOk = { value: true };
		const deps: TaskSweepDeps = {
			ledger,
			evaluate: async () => ({ ok: true, judgement: next.value }),
			remind: async (_row, text) => {
				if (!remindOk.value) return { ok: false, error: "no agent" };
				reminders.push(text);
				return { ok: true };
			},
			agentStatus: async () => ({ ok: true, status: "idle" }),
			readAgent: async () => ({ ok: true, output: "" }),
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			ownerSilenceMinutes: () => minutes(),
			...(frozen === undefined ? {} : { frozen }),
			now: () => clock.ms,
			log: { info() {}, warn() {} },
		};
		return {
			deps,
			ledger,
			row,
			clock,
			next,
			reminders,
			remindOk,
			sweeper: new TaskSweeper(deps),
			posts: () =>
				transport.calls.flatMap((call) =>
					call.method === "createMessage" ? [JSON.stringify(call.content ?? "")] : [],
				),
		};
	}

	const silenceReminders = (reminders: string[]): string[] => reminders.filter((text) => text.includes("오너 무응답"));

	describe("TASK owner silence fallback", () => {
		test("PROGRESS.md fallback_ok is parsed like needs_owner", () => {
			const text = (value: string) =>
				`---\ntask: T-1\nstatus: blocked\nneeds_owner: yes\nfallback_ok: ${value}\n---\n# 단계\n`;
			expect(parseProgress(text("yes")).fallbackOk).toBe(true);
			expect(parseProgress(text("TRUE")).fallbackOk).toBe(true);
			expect(parseProgress(text("no")).fallbackOk).toBe(false);
			expect(parseProgress("---\ntask: T-1\n---\n").fallbackOk).toBe(false);
		});

		test("blocked/silence notice keys hash the reason: bounded, stable, distinct per reason (r38 F5)", () => {
			const expected = createHash("sha256").update(JSON.stringify("A·B 중 하나")).digest("hex").slice(0, 12);
			expect(blockedNoticeKey(91, "A·B 중 하나")).toBe(`blocked:91:${expected}`);
			expect(blockedNoticeKey(91, "a".repeat(10_000))).toHaveLength("blocked:91:".length + 12);
			expect(blockedNoticeKey(91, "a".repeat(10_000))).not.toBe(blockedNoticeKey(91, "b".repeat(10_000)));
			expect(silenceNoticeKey(91, "x")).toBe(
				`silence:91:${createHash("sha256").update(JSON.stringify("x")).digest("hex").slice(0, 12)}`,
			);
			expect(silenceNoticeKey(91, "x")).not.toBe(blockedNoticeKey(91, "x"));
		});

		test("AC-2: the recommendation goes ahead once, after the window counted from the question card", async () => {
			const r = rig(() => 30);
			await r.sweeper.sweep();
			expect(r.posts().some((post) => post.includes("A·B 중 하나"))).toBe(true);
			r.clock.ms = T0 + 30 * MIN - 1;
			await r.sweeper.sweep();
			expect(silenceReminders(r.reminders)).toEqual([]);
			r.clock.ms = T0 + 30 * MIN;
			await r.sweeper.sweep();
			expect(silenceReminders(r.reminders)).toEqual([SILENCE]);
			expect(r.posts().some((post) => post.includes("추천안(A로 진행)으로 진행합니다"))).toBe(true);
			for (const hours of [1, 2, 5]) {
				r.clock.ms = T0 + hours * 60 * MIN;
				await r.sweeper.sweep();
			}
			expect(silenceReminders(r.reminders)).toHaveLength(1);
		});

		test("AC-2: a restart (new sweeper over the same ledger) neither repeats it nor forgets a pending deadline", async () => {
			const r = rig(() => 30);
			await r.sweeper.sweep();
			// Down past the deadline: the first sweep of the next process meets it.
			r.clock.ms = T0 + 90 * MIN;
			const restarted = new TaskSweeper(r.deps);
			await restarted.sweep();
			expect(silenceReminders(r.reminders)).toHaveLength(1);
			r.clock.ms = T0 + 200 * MIN;
			await new TaskSweeper(r.deps).sweep();
			expect(silenceReminders(r.reminders)).toHaveLength(1);
		});

		test("AC-2: without fallback_ok, without a recommendation, or at 0 minutes the block keeps waiting", async () => {
			for (const [over, minutes] of [
				[{ decision: { question: "q", recommend: "A로 진행", impact: "", fallbackOk: false } }, 30],
				[{ decision: { question: "q", recommend: "", impact: "", fallbackOk: true } }, 30],
				[{ needsOwner: false }, 30],
				[{}, 0],
			] as const) {
				const r = rig(() => minutes);
				r.next.value = judgement(over);
				await r.sweeper.sweep();
				r.clock.ms = T0 + 600 * MIN;
				await r.sweeper.sweep();
				expect(silenceReminders(r.reminders)).toEqual([]);
			}
		});

		test("AC-2: a frozen bot waits; the prompt follows the unfreeze", async () => {
			const frozen = { value: true };
			const r = rig(
				() => 30,
				() => (frozen.value ? { since: "x", reason: "r", by: "b" } : undefined),
			);
			await r.sweeper.sweep();
			r.clock.ms = T0 + 60 * MIN;
			await r.sweeper.sweep();
			expect(silenceReminders(r.reminders)).toEqual([]);
			frozen.value = false;
			await r.sweeper.sweep();
			expect(silenceReminders(r.reminders)).toHaveLength(1);
		});

		test("AC-2: a new question after the owner's answer starts its own window", async () => {
			const r = rig(() => 30);
			await r.sweeper.sweep();
			r.clock.ms = T0 + 31 * MIN;
			await r.sweeper.sweep();
			expect(silenceReminders(r.reminders)).toHaveLength(1);
			r.next.value = judgement({
				blockedReason: "다른 질문",
				decision: { question: "q", recommend: "B로 진행", impact: "", fallbackOk: true },
			});
			await r.sweeper.sweep();
			r.clock.ms = T0 + 62 * MIN;
			await r.sweeper.sweep();
			expect(silenceReminders(r.reminders)).toHaveLength(2);
			expect(silenceReminders(r.reminders)[1]).toContain("추천안(B로 진행)");
		});
		test("qa-z #49: a prompt the agent never got is not announced as going ahead, and is not sent again", async () => {
			const r = rig(() => 30);
			r.remindOk.value = false;
			await r.sweeper.sweep();
			r.clock.ms = T0 + 30 * MIN;
			await r.sweeper.sweep();
			expect(r.posts().some((post) => post.includes("추천안(A로 진행)으로 진행합니다"))).toBe(false);
			expect(r.posts().some((post) => post.includes("전달하지 못했습니다"))).toBe(true);
			r.remindOk.value = true;
			r.clock.ms = T0 + 90 * MIN;
			await r.sweeper.sweep();
			expect(silenceReminders(r.reminders)).toEqual([]);
		});
	});
});

describe("task-progress-evidence", () => {
	const repos: string[] = [];
	afterEach(() => {
		for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const TASK = "T-20261120-04";
	const PROGRESS = `docs/tasks/${TASK}/PROGRESS.md`;
	const PROGRESS_TEXT = (updated: string, current: string): string =>
		[
			"---",
			`task: ${TASK}`,
			"status: working",
			`updated: ${updated}`,
			`current: ${current}`,
			"next: 다음 단계",
			"---",
			"# 단계",
			"- [ ] S1: 하나",
			"",
		].join("\n");

	/** A repo with the task's docs committed; the PROGRESS.md text is `body`. */
	function taskRepo(body: string): string {
		const dir = makeRepo(repos);
		mkdirSync(join(dir, "docs/tasks", TASK), { recursive: true });
		writeFileSync(join(dir, "src.txt"), "v1\n");
		writeFileSync(join(dir, PROGRESS), body);
		git(dir, "add", "src.txt", PROGRESS);
		git(dir, "commit", "-q", "-m", "docs");
		return dir;
	}

	const keyOf = async (dir: string): Promise<string> => {
		const evidence = await taskProgressEvidence({ worktree: dir, docsDir: join(dir, "docs/tasks", TASK) }, realRun);
		if (!evidence.ok) throw new Error(`evidence failed: ${evidence.reason}`);
		return evidence.key;
	};

	const realRun: ProcessRunner = async (cmd, opts) => {
		const run = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", cwd: opts?.cwd });
		return { code: run.exitCode ?? 1, stdout: run.stdout.toString(), timedOut: false };
	};

	describe("taskProgressEvidence", () => {
		test("a rewritten `updated` line leaves the key as it was", async () => {
			const dir = taskRepo(PROGRESS_TEXT("2026-11-20T10:00:00+09:00", "S1"));
			const before = await keyOf(dir);
			writeFileSync(join(dir, PROGRESS), PROGRESS_TEXT("2026-11-20T10:20:00+09:00", "S1"));
			expect(await keyOf(dir)).toBe(before);
		});

		test("PROGRESS.md current·next moving is progress", async () => {
			const dir = taskRepo(PROGRESS_TEXT("2026-11-20T10:00:00+09:00", "S1"));
			const before = await keyOf(dir);
			writeFileSync(join(dir, PROGRESS), PROGRESS_TEXT("2026-11-20T10:20:00+09:00", "S2"));
			expect(await keyOf(dir)).not.toBe(before);
		});

		test("a commit is progress", async () => {
			const dir = taskRepo(PROGRESS_TEXT("2026-11-20T10:00:00+09:00", "S1"));
			const before = await keyOf(dir);
			writeFileSync(join(dir, "src.txt"), "v2\n");
			git(dir, "commit", "-q", "-am", "work");
			expect(await keyOf(dir)).not.toBe(before);
		});

		test("an uncommitted change to the same path's content is progress, and so is the next one", async () => {
			const dir = taskRepo(PROGRESS_TEXT("2026-11-20T10:00:00+09:00", "S1"));
			const before = await keyOf(dir);
			writeFileSync(join(dir, "src.txt"), "v2\n");
			const changed = await keyOf(dir);
			expect(changed).not.toBe(before);
			writeFileSync(join(dir, "src.txt"), "v3\n");
			expect(await keyOf(dir)).not.toBe(changed);
		});

		test("a new untracked file is progress", async () => {
			const dir = taskRepo(PROGRESS_TEXT("2026-11-20T10:00:00+09:00", "S1"));
			const before = await keyOf(dir);
			writeFileSync(join(dir, "new.txt"), "x\n");
			expect(await keyOf(dir)).not.toBe(before);
		});

		test("an unreadable worktree reports ok: false", async () => {
			const dir = join(repos[0] ?? "/nonexistent", "no-such-dir");
			const evidence = await taskProgressEvidence({ worktree: dir, docsDir: join(dir, "docs/tasks", TASK) }, realRun);
			expect(evidence).toMatchObject({ ok: false });
		});

		test("a capped (truncated) git output is not evidence: ok: false, never a key hashed from a prefix", async () => {
			const dir = taskRepo(PROGRESS_TEXT("2026-11-20T10:00:00+09:00", "S1"));
			const capped: ProcessRunner = async (cmd, opts) => {
				const result = await realRun(cmd, opts);
				return cmd.includes("diff") ? { ...result, truncated: true } : result;
			};
			const evidence = await taskProgressEvidence({ worktree: dir, docsDir: join(dir, "docs/tasks", TASK) }, capped);
			expect(evidence).toEqual({ ok: false, reason: "diff_failed" });
			const paths = await taskChangedPaths(dir, async (cmd, opts) => ({
				...(await realRun(cmd, opts)),
				truncated: cmd.includes("--name-only"),
			}));
			expect(paths.ok).toBe(false);
		});

		test("records mode: PROGRESS.md outside the worktree still counts by content, `updated` alone does not move the key", async () => {
			const dir = taskRepo(PROGRESS_TEXT("2026-11-20T10:00:00+09:00", "S1"));
			const records = join(dir, "..", `${basename(dir)}-records`, "docs/tasks", TASK);
			repos.push(join(records, "..", "..", ".."));
			mkdirSync(records, { recursive: true });
			const progress = join(records, "PROGRESS.md");
			writeFileSync(progress, PROGRESS_TEXT("2026-11-20T10:00:00+09:00", "S1"));
			const key = async (): Promise<string> => {
				const evidence = await taskProgressEvidence({ worktree: dir, docsDir: records }, realRun);
				if (!evidence.ok) throw new Error(`evidence failed: ${evidence.reason}`);
				return evidence.key;
			};
			const before = await key();
			writeFileSync(progress, PROGRESS_TEXT("2026-11-20T10:20:00+09:00", "S1"));
			expect(await key()).toBe(before);
			writeFileSync(progress, PROGRESS_TEXT("2026-11-20T10:20:00+09:00", "S2"));
			expect(await key()).not.toBe(before);
			// The outside file never shows up in the worktree's own diff: the worktree stays clean.
			expect(git(dir, "status", "--porcelain")).toBe("");
		});

		test("progressWithoutUpdated drops only the `updated` line", () => {
			expect(progressWithoutUpdated("a\nupdated: 1\nb")).toBe("a\nb");
		});
	});

	const T0 = Date.parse("2026-11-20T01:00:00Z");
	const MIN = 60_000;

	function judgement(over: Partial<TaskJudgement> = {}): TaskJudgement {
		return {
			reached: false,
			acChecked: 0,
			acTotal: 1,
			stepsDone: 0,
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
			evidence: {},
			summary: [],
			checks: [],
			integrityWarnings: [],
			reachKey: "k1",
			acceptance: [],
			steps: [],
			problems: [],
			...over,
		};
	}

	interface Rig {
		sweeper: TaskSweeper;
		ledger: TaskLedger;
		row: TaskRow;
		clock: { ms: number };
		next: { value: TaskJudgement };
		reminders: string[];
		evidence: { value: string | undefined; throws?: boolean; calls: number };
		infos: Array<{ event: string; fields?: Record<string, unknown> }>;
		warnings: Array<{ event: string; fields?: Record<string, unknown> }>;
	}

	function rig(withEvidence = true): Rig {
		const clock = { ms: T0 };
		const db = new Database(":memory:", { strict: true });
		const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => clock.ms } });
		const row = ledger.register({
			title: "정체 시계",
			risk: "L2",
			originKey: "discord/ch/1/t/2",
			threadRef: "1:2",
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나"]),
		});
		const reminders: string[] = [];
		const next: Rig["next"] = { value: judgement() };
		const evidence: Rig["evidence"] = { value: "e1", calls: 0 };
		const infos: Rig["infos"] = [];
		const warnings: Rig["warnings"] = [];
		const agent: WorkerAgentStatusResult = { ok: true, status: "idle" };
		const deps: TaskSweepDeps = {
			ledger,
			evaluate: async () => ({ ok: true, judgement: next.value }),
			remind: async (_row, text) => {
				reminders.push(text);
				return { ok: true };
			},
			agentStatus: async () => agent,
			readAgent: async () => ({ ok: true, output: "" }),
			channels: registryOf(new DiscordChannel(new FakeDiscordTransport(), { ownerUserId: "1" })),
			ownerUserId: "1",
			now: () => clock.ms,
			log: {
				info: (event, fields) => infos.push({ event, fields }),
				warn: (event, fields) => warnings.push({ event, fields }),
			},
			...(withEvidence
				? {
						progressEvidence: async () => {
							evidence.calls += 1;
							if (evidence.throws) throw new Error("git down");
							return evidence.value;
						},
					}
				: {}),
		};
		return { sweeper: new TaskSweeper(deps), ledger, row, clock, next, reminders, evidence, infos, warnings };
	}

	const progressAt = (r: Rig): number => r.ledger.require(r.row.taskId).progressAt ?? 0;

	describe("TaskSweeper progress evidence", () => {
		test("a new `updated` with unchanged evidence keeps progressAt, reminds, and says the clock alone moved", async () => {
			const r = rig();
			await r.sweeper.sweep(); // baseline: the first evidence reading counts
			expect(progressAt(r)).toBe(T0);

			r.clock.ms = T0 + 40 * MIN;
			r.next.value = judgement({ updatedAt: localIso(T0 + 35 * MIN, "Asia/Seoul"), updatedAtMs: T0 + 35 * MIN });
			const [result] = await r.sweeper.sweep();
			expect(progressAt(r)).toBe(T0);
			expect(result?.actions).toContain("stale reminder to agent");
			expect(r.reminders).toHaveLength(1);
			expect(r.reminders[0]).toContain("`updated`만 바꾸면 진행으로 치지 않으니 current·next에 실제 진척을 적으세요.");
			expect(r.reminders[0]).toContain(NO_EVIDENCE_LINE);
			expect(r.infos.map((entry) => entry.event)).toContain("task_progress_no_evidence");
		});

		test("a new `updated` with new evidence moves progressAt", async () => {
			const r = rig();
			await r.sweeper.sweep();
			r.evidence.value = "e2";
			r.clock.ms = T0 + 10 * MIN;
			r.next.value = judgement({ updatedAt: localIso(T0 + 10 * MIN, "Asia/Seoul"), updatedAtMs: T0 + 10 * MIN });
			await r.sweeper.sweep();
			expect(progressAt(r)).toBe(T0 + 10 * MIN);
			expect(r.reminders).toEqual([]);
			// The no-evidence line is not carried once real evidence came in.
			r.clock.ms = T0 + 40 * MIN;
			await r.sweeper.sweep();
			expect(r.reminders[0] ?? "").not.toContain(NO_EVIDENCE_LINE);
		});

		test("unreadable evidence keeps the old time-based rule", async () => {
			const r = rig();
			await r.sweeper.sweep();
			r.evidence.value = undefined; // remote task, missing worktree, git failure
			r.clock.ms = T0 + 10 * MIN;
			r.next.value = judgement({ updatedAt: localIso(T0 + 10 * MIN, "Asia/Seoul"), updatedAtMs: T0 + 10 * MIN });
			await r.sweeper.sweep();
			expect(progressAt(r)).toBe(T0 + 10 * MIN);
		});

		test("a throwing evidence read counts as unreadable and warns once", async () => {
			const r = rig();
			await r.sweeper.sweep();
			r.evidence.throws = true;
			for (const minutes of [10, 20]) {
				r.clock.ms = T0 + minutes * MIN;
				r.next.value = judgement({
					updatedAt: localIso(T0 + minutes * MIN, "Asia/Seoul"),
					updatedAtMs: T0 + minutes * MIN,
				});
				await r.sweeper.sweep();
			}
			expect(progressAt(r)).toBe(T0 + 20 * MIN);
			expect(r.warnings.filter((entry) => entry.event === "task_progress_evidence_failed")).toHaveLength(1);
		});

		test("without the dep every new `updated` counts, as before", async () => {
			const r = rig(false);
			await r.sweeper.sweep();
			r.clock.ms = T0 + 10 * MIN;
			r.next.value = judgement({ updatedAt: localIso(T0 + 10 * MIN, "Asia/Seoul"), updatedAtMs: T0 + 10 * MIN });
			await r.sweeper.sweep();
			expect(progressAt(r)).toBe(T0 + 10 * MIN);
			expect(r.evidence.calls).toBe(0);
		});

		test("the same `updated` read twice is not a second progress", async () => {
			const r = rig();
			await r.sweeper.sweep();
			r.evidence.value = "e2";
			r.clock.ms = T0 + 10 * MIN;
			await r.sweeper.sweep(); // same judgement value: no new `updated`
			expect(progressAt(r)).toBe(T0);
			expect(r.evidence.calls).toBe(1);
		});
	});
});
