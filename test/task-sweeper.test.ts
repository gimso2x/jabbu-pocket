import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { previewLine } from "../src/core/preview-line";
import { Daemon } from "../src/daemon/daemon";
import { SWEEP_HERDR_TIMEOUT_MS } from "../src/daemon/daemon-task-resume";
import { DiscordChannel } from "../src/discord/channel";
import { type HerdrAgentStatusResult, realProcessRunner, setLocalHerdrBin } from "../src/dispatch/omp";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import type { LastAnswer } from "../src/omp/session-tail";
import { redact } from "../src/redact";
import { HERDR_PROMPT_PREVIEW_CHARS } from "../src/store/db";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import { checkTask, type TaskJudgement } from "../src/tasks/checker";
import { resumeTask, type TaskDispatchDeps } from "../src/tasks/dispatch";
import {
	acceptanceItems,
	docsDirOf,
	renderContext,
	renderOutcome,
	renderProgress,
	renderSpec,
} from "../src/tasks/docs";
import type { TaskEvaluation } from "../src/tasks/evaluate";
import type { TaskGateHooks } from "../src/tasks/gate";
import { GATE_STALE_REASON } from "../src/tasks/gate";
import type { TaskLandOutcome } from "../src/tasks/land";
import { repoMatchesTask } from "../src/tasks/land-remote";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import { buildAgentWaitingCard, GATE_RUNNING_LINE, NUDGE_MAX, taskLandNote } from "../src/tasks/notify";
import { landsViaPr } from "../src/tasks/pr-land-task";
import { taskChangedPaths } from "../src/tasks/progress-evidence";
import { restatedHash } from "../src/tasks/resume-check";
import {
	BLOCK_RETRY_HEAD,
	BLOCK_RETRY_MAX,
	BLOCK_RETRY_WAIT_MS,
	blockedChecksPassHead,
	REVIEW_REALERT_MS,
	STALE_NOTICE_MS,
	STALE_REMIND_MS,
	TASK_SWEEP_MS,
	type TaskSweepDeps,
	TaskSweeper,
	WORKING_SILENT_NOTICE_MS,
} from "../src/tasks/sweeper";
import { localIso } from "../src/time";
import { discordBinding, makeHome, OWNER, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { killSpawned, runMain } from "./helpers/daemon-process";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { daemonTestOptions } from "./helpers/disk";
import { git as gitFixture } from "./helpers/git-fixtures";
import { assertAsyncProp } from "./helpers/prop";

const formatAgentWaitingNotice = (...args: Parameters<typeof buildAgentWaitingCard>): string =>
	buildAgentWaitingCard(...args).text;

/** The server channel the tasks' threads live in, and the thread (starter message) ids of three tasks. */
const CH = "300000000000000001";
const T1 = "400000000000000001";
const T2 = "400000000000000002";
const T3 = "400000000000000003";
/** Where a task thread's post lands on Discord: the channel, as a reply to the thread's message. */
const inThread = (thread: string) => ({ channelId: CH, messageReference: { messageId: thread } });

const T0 = Date.parse("2026-10-26T06:00:00Z");
const MIN = 60_000;
const noop = { info() {}, warn() {} };

function judgement(over: Partial<TaskJudgement> = {}): TaskJudgement {
	return {
		reached: false,
		acChecked: 0,
		acTotal: 2,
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

const SUMMARY = ["로그 파일이 10MB를 넘으면 회전합니다.", "bun test 5 pass 0 fail, 스펙 밖 예외 없음."];

const reachedJudgement = (over: Partial<TaskJudgement> = {}): TaskJudgement =>
	judgement({
		reached: true,
		acChecked: 2,
		evidence: { "AC-1": ["commit abc1234 feat"], "AC-2": ["test bun test → 5 pass"] },
		summary: SUMMARY,
		...over,
	});

/** The text of the first Outcome card a fresh rig posts for `over`. */
async function reachedCard(over: Partial<TaskJudgement> = {}): Promise<string> {
	const r = rig();
	r.next.value = { ok: true, judgement: reachedJudgement(over) };
	await r.sweeper.sweep();
	return textOf(posts(r)[0]);
}

interface Rig {
	sweeper: TaskSweeper;
	ledger: TaskLedger;
	db: Database;
	transport: FakeDiscordTransport;
	clock: { ms: number };
	row: TaskRow;
	next: { value: TaskEvaluation };
	reminders: string[];
	remindOk: { value: boolean };
	evaluations: { count: number };
	/** What the fake herdr answers for the task's agent (idle unless a test says otherwise). */
	agent: { value: HerdrAgentStatusResult };
	statusCalls: { count: number };
	/** What the fake `herdr agent read` answers, and how often the sweeper asked. */
	screen: { value: { ok: boolean; output?: string; error?: string } };
	readCalls: { count: number };
	/** What the fake session reader answers (an `Error` is thrown), and the paths it was asked for. */
	answer: { value: LastAnswer | undefined | Error };
	answerCalls: string[];
	warnings: Array<{ event: string; fields?: Record<string, unknown> }>;
	infos: Array<{ event: string; fields?: Record<string, unknown> }>;
}

function rig(
	over: Partial<
		Pick<
			TaskSweepDeps,
			| "boardLink"
			| "diffLink"
			| "log"
			| "frozen"
			| "remind"
			| "agentStatus"
			| "autoLandPolicy"
			| "repoMatches"
			| "autoLand"
			| "gatePending"
			| "autoLandHold"
			| "autoLandReady"
			| "pollTaskPrLand"
			| "landsViaPr"
			| "evaluate"
			| "recordClosed"
		>
	> = {},
	task: Partial<Pick<TaskRow, "host" | "risk" | "runtime">> & { workerModel?: string } = {},
): Rig {
	const clock = { ms: T0 };
	const db = new Database(":memory:", { strict: true });
	const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => clock.ms } });
	const row = ledger.register({
		title: "로그 회전",
		risk: task.risk ?? "L2",
		originKey: `discord/ch/${CH}/t/${T1}`,
		threadRef: `${CH}:${T1}`,
		host: task.host ?? null,
		repo: "/r/repo",
		acceptance: acceptanceItems(["하나", "둘"]),
		...(task.runtime === undefined ? {} : { runtime: task.runtime }),
		...(task.workerModel === undefined
			? {}
			: { worker: { tier: "low" as const, tierReason: "기본값", model: task.workerModel } }),
	});
	const transport = new FakeDiscordTransport();
	const next: { value: TaskEvaluation } = { value: { ok: true, judgement: judgement() } };
	const reminders: string[] = [];
	const remindOk = { value: true };
	const evaluations = { count: 0 };
	const agent: { value: HerdrAgentStatusResult } = { value: { ok: true, status: "idle" } };
	const statusCalls = { count: 0 };
	const screen: Rig["screen"] = { value: { ok: true, output: "› 승인할까요? [y/n]" } };
	const readCalls = { count: 0 };
	const answer: Rig["answer"] = { value: undefined };
	const answerCalls: string[] = [];
	const warnings: Rig["warnings"] = [];
	const infos: Rig["infos"] = [];
	const deps: TaskSweepDeps = {
		ledger,
		evaluate: async () => {
			evaluations.count += 1;
			return next.value;
		},
		remind: async (_row, text) => {
			if (!remindOk.value) return { ok: false, error: "no agent" };
			reminders.push(text);
			return { ok: true };
		},
		agentStatus: async () => {
			statusCalls.count += 1;
			return agent.value;
		},
		readAgent: async () => {
			readCalls.count += 1;
			return screen.value;
		},
		lastAnswer: async (_row, path) => {
			answerCalls.push(path);
			if (answer.value instanceof Error) throw answer.value;
			return answer.value;
		},
		channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		ownerUserId: OWNER,
		now: () => clock.ms,
		log: {
			info: (event, fields) => infos.push({ event, fields }),
			warn: (event, fields) => warnings.push({ event, fields }),
		},
		...over,
	};
	return {
		sweeper: new TaskSweeper(deps),
		ledger,
		db,
		transport,
		clock,
		row,
		next,
		reminders,
		remindOk,
		evaluations,
		agent,
		statusCalls,
		screen,
		readCalls,
		answer,
		answerCalls,
		warnings,
		infos,
	};
}

type Post = Extract<FakeDiscordCall, { method: "createMessage" }>;
const postsOf = (transport: FakeDiscordTransport): Post[] =>
	transport.calls.filter((c): c is Post => c.method === "createMessage");
const posts = (r: Rig) => postsOf(r.transport);
/** A post's message text (Discord `content`); a card's body and fields are in its embed. */
const textOf = (post: Post | undefined): string => post?.content ?? "";
const embedOf = (post: Post | undefined) =>
	(post?.embeds?.[0] as { title?: string; description?: string; fields?: Array<{ name: string; value: string }> }) ??
	undefined;
const reactions = (r: Rig) =>
	r.transport.calls.filter((c) => c.method === "addReaction" || c.method === "removeReaction");
const added = (r: Rig) => r.transport.calls.flatMap((c) => (c.method === "addReaction" ? [c.emoji] : []));

describe("TaskSweeper", () => {
	test("a review task's PR is polled before the active tasks are judged", async () => {
		const order: string[] = [];
		const r = rig({
			evaluate: async (row) => {
				order.push(`eval:${row.taskId}`);
				return { ok: true, judgement: judgement() };
			},
			pollTaskPrLand: async (row) => {
				order.push(`poll:${row.taskId}`);
			},
		});
		const second = r.ledger.register({
			title: "둘",
			risk: "L2",
			originKey: `discord/ch/${CH}/t/${T2}`,
			threadRef: `${CH}:${T2}`,
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나", "둘"]),
		});
		r.ledger.setLand(r.row.taskId, {
			mode: "pr",
			state: "active",
			requestedBy: "owner",
			prLand: { branch: r.row.branch },
		});
		r.ledger.transition(r.row.taskId, "review", "bot");
		await r.sweeper.sweep();
		expect(order).toEqual([`poll:${r.row.taskId}`, `eval:${second.taskId}`]);
	});

	test("a due task is judged before tasks with nothing new, in creation order otherwise", async () => {
		const order: string[] = [];
		const r = rig({
			evaluate: async (row) => {
				order.push(row.taskId);
				return { ok: true, judgement: judgement() };
			},
		});
		const second = r.ledger.register({
			title: "둘",
			risk: "L2",
			originKey: `discord/ch/${CH}/t/${T2}`,
			threadRef: `${CH}:${T2}`,
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나", "둘"]),
		});
		const third = r.ledger.register({
			title: "셋",
			risk: "L2",
			originKey: `discord/ch/${CH}/t/${T3}`,
			threadRef: `${CH}:${T3}`,
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나", "둘"]),
		});
		const results = await r.sweeper.sweep(new Set([third.taskId]));
		expect(order).toEqual([third.taskId, r.row.taskId, second.taskId]);
		expect(results.map((result) => result.taskId)).toEqual([third.taskId, r.row.taskId, second.taskId]);
	});

	test("Outcome reached: review, 🔍, one notice with owner mention and evidence; the next sweep does nothing", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(r.ledger.history(r.row.taskId).at(-1)).toMatchObject({
			fromStatus: "working",
			toStatus: "review",
			actor: "bot",
			reason: "outcome reached AC 2/2",
		});
		expect(added(r)).toEqual(["🔍"]);
		expect(reactions(r).some((c) => c.method === "removeReaction" && c.emoji === "⏳")).toBe(true);
		expect(posts(r)).toHaveLength(1);
		const post = posts(r)[0];
		expect(post).toMatchObject(inThread(T1));
		const text = textOf(post);
		expect(text.split("\n")[0]).toStartWith("🔍 Outcome 도달 · 로그 회전");
		expect(text.split("\n")[0]).toContain("2/2");
		expect(text.split("\n")[0]).toEndWith("(local/t-20261026-01 · T-20261026-01) <@100000000000000001>");
		expect(text).not.toContain("증거 약함");
		expect(text).toContain("git -C /r/repo-t-20261026-01 log --oneline main..task/T-20261026-01");
		expect(text).toContain('"머지해"라고 답하면 봇이 close→merge→push');
		expect(text).not.toContain("작업 보드"); // no board configured → no footer

		const callsBefore = r.transport.calls.length;
		await r.sweeper.sweep(); // review tasks are not swept
		expect(r.transport.calls).toHaveLength(callsBefore);
		// r53 F1: the same judgement key re-checked directly after a resume reposts — the resume re-arms the
		// announcement, so the re-reach tells the owner again instead of slipping into review silently.
		r.ledger.transition(r.row.taskId, "working", "bot");
		await r.sweeper.check(r.ledger.require(r.row.taskId));
		expect(posts(r)).toHaveLength(2);
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		// New evidence is a new key and reports again.
		r.ledger.transition(r.row.taskId, "working", "bot");
		r.next.value = { ok: true, judgement: { ...reachedJudgement(), reachKey: "k2" } };
		await r.sweeper.check(r.ledger.require(r.row.taskId));
		expect(posts(r)).toHaveLength(3);
	});

	test("Outcome reached with the notice already recorded but no review transition (an earlier attempt died between the two writes): the flow still runs", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: reachedJudgement() };
		// The crashed attempt recorded the notice and died before the transition: no history entry, still working.
		r.ledger.recordNotice(r.row.taskId, "reached:k1");
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0]).split("\n")[0]).toStartWith("🔍 Outcome 도달");
	});

	test("a human close during evaluation returns '이미 전환됨' instead of throwing (TOCTOU)", async () => {
		// The close lands while evaluate() runs, so each post-evaluation transition throws TaskTransitionError.
		const closing = (judgementValue: TaskJudgement) => {
			let ledger!: TaskLedger;
			const r = rig({
				evaluate: async (row) => {
					ledger.transition(row.taskId, "done", "human", "owner closed");
					return { ok: true, judgement: judgementValue };
				},
			});
			ledger = r.ledger;
			return r;
		};
		const reached = closing(reachedJudgement());
		const review = await reached.sweeper.check(reached.ledger.require(reached.row.taskId));
		expect(review).toMatchObject({ summary: "이미 전환됨", status: "done", read: true });
		expect(reached.ledger.require(reached.row.taskId).status).toBe("done");

		const blocked = closing(judgement({ blocked: true, blockedReason: "막힘", needsOwner: true }));
		const toBlocked = await blocked.sweeper.check(blocked.ledger.require(blocked.row.taskId));
		expect(toBlocked).toMatchObject({ summary: "이미 전환됨", status: "done", read: true });

		const unblocked = closing(judgement());
		unblocked.ledger.transition(unblocked.row.taskId, "blocked", "bot", "막힘");
		const toWorking = await unblocked.sweeper.check(unblocked.ledger.require(unblocked.row.taskId));
		expect(toWorking).toMatchObject({ summary: "이미 전환됨", status: "done", read: true });
	});

	test("sweep runs the closed-tasks records retry on every pass (round 21 F1)", async () => {
		const calls = { count: 0 };
		const r = rig({
			recordClosed: async () => {
				calls.count += 1;
			},
		});
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(calls.count).toBe(2);
	});

	test("Outcome card post: header 🔍 머지 대기 · <title>, criteria and branch fields, primary 머지 and danger 취소 buttons with the task id", async () => {
		const r = rig({ boardLink: async () => "https://board.test/c/1" });
		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		const post = posts(r)[0];
		const embed = embedOf(post);
		expect(embed?.title).toBe("🔍 머지 대기 · 로그 회전");
		expect(embed?.fields).toEqual([
			{ name: "수락기준", value: "2/2" },
			{ name: "브랜치", value: "`task/T-20261026-01`" },
			{ name: "워커", value: "local/t-20261026-01 · T-20261026-01" },
		]);
		expect(post?.components).toEqual([
			{
				type: 1,
				components: [
					{ type: 2, style: 1, label: "머지", custom_id: "jabbu:task:merge:T-20261026-01" },
					{ type: 2, style: 4, label: "취소", custom_id: "jabbu:task:cancel:T-20261026-01" },
				],
			},
		]);
		// The button's note is the card's last line, as a Discord subtext.
		expect(embed?.description?.split("\n").at(-1)).toBe(
			"-# 머지 = close → ff merge → push → 정리 · 재시작은 포함 안 됨 · 취소 = 작업 중단(워크트리·브랜치 보존) · 작업 보드: https://board.test/c/1",
		);
		expect(embed?.description).toContain("로그 파일이 10MB를 넘으면 회전합니다.");
		expect(embed?.description).toContain("<@100000000000000001>");
	});

	test("Outcome card shows the worker's summary lines, not the criteria or the evidence list", async () => {
		const text = await reachedCard();
		const lines = text.split("\n");
		expect(lines.slice(1, 5)).toEqual(["", `• ${SUMMARY[0]}`, `• ${SUMMARY[1]}`, ""]);
		expect(text).not.toContain("*수락기준*");
		expect(text).not.toContain("*증거*");
		expect(text).not.toContain("[1] commit");
		expect(text).not.toContain("abc1234");
		expect(text).not.toContain("• AC-1");
		expect(text).not.toContain("요약 없음");
	});

	test("no summary: one warning line in its place", async () => {
		const text = await reachedCard({ summary: [] });
		expect(text.split("\n").slice(1, 4)).toEqual([
			"",
			"⚠️ 요약 없음 — /r/repo-t-20261026-01/docs/tasks/T-20261026-01/outcome.md를 직접 봐 주세요.",
			"",
		]);
		expect(text).not.toContain("• ");
	});

	test("a long summary: the first three lines, each clipped to 200 characters", async () => {
		const long = "가".repeat(250);
		const text = await reachedCard({ summary: ["하나", long, "셋", "넷", "다섯"] });
		const bullets = text.split("\n").filter((line) => line.startsWith("• "));
		expect(bullets).toEqual(["• 하나", `• ${"가".repeat(199)}…`, "• 셋"]);
		for (const line of bullets) expect(line.slice(2).length).toBeLessThanOrEqual(200);
		expect(text).not.toContain("넷");
	});

	test("criteria citing the same commit-only evidence still raise the weak-evidence warning", async () => {
		const shared = { "AC-1": ["commit abc1234 feat"], "AC-2": ["commit abc1234 feat"] };
		const flagged = await reachedCard({ evidence: shared });
		expect(flagged).toContain(
			`• ${SUMMARY[1]}\n\n⚠️ 증거 약함: AC-1·AC-2가 같은 커밋 증거만 댔습니다. 커밋이 각 기준을 채우는지는 봇이 판정하지 않습니다.\n\n**질문**`,
		);
		// A criterion with its own test line is not commit-only.
		const own = await reachedCard({
			evidence: { "AC-1": ["commit abc1234 feat"], "AC-2": ["commit abc1234 feat", "test bun test → 5 pass"] },
		});
		expect(own).not.toContain("증거 약함");
	});

	test("the card closes with the question, how to answer and where the evidence lives", async () => {
		const lines = (await reachedCard()).split("\n");
		expect(lines.slice(-3)).toEqual([
			"**질문**: 브랜치 `task/T-20261026-01`를 main에 머지할까요?",
			'**답하는 법**: 이 스레드에 "머지해"라고 답하면 봇이 close→merge→push·워크트리 정리까지 하고, 서비스 반영(재시작)은 머지에 포함되지 않습니다. 고칠 점이 있으면 그 내용을 적어 주세요.',
			"**근거**: `/r/repo-t-20261026-01/docs/tasks/T-20261026-01/outcome.md` · `git -C /r/repo-t-20261026-01 log --oneline main..task/T-20261026-01` (local)",
		]);
		expect(lines.join("\n")).not.toContain("*변경 보기*");
	});

	test("blocked: 🚧 and one owner-mention report per reason; unblocking returns to ⏳", async () => {
		const r = rig();
		r.next.value = {
			ok: true,
			judgement: judgement({
				blocked: true,
				needsOwner: true,
				status: "blocked",
				blockedReason: "토큰 없음",
				current: "S2",
			}),
		};
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(added(r)).toEqual(["🚧"]);
		expect(posts(r)).toHaveLength(1);
		const text = textOf(posts(r)[0]);
		expect(text.split("\n")[0]).toBe(
			"🚧 멈춤 · 로그 회전 — 결정이 필요합니다. (local/t-20261026-01 · T-20261026-01) <@100000000000000001>",
		);
		expect(text).toContain("**사유**: 토큰 없음");
		expect(text).toContain("**지금 단계**: S2");
		// Decision parts the agent did not write are left out, not printed empty.
		expect(text).not.toContain("*질문*");
		expect(text).not.toContain("*추천*");

		r.next.value = { ok: true, judgement: judgement() };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(added(r)).toEqual(["🚧", "⏳"]);
		// A different reason reports again.
		r.next.value = { ok: true, judgement: judgement({ blocked: true, needsOwner: true, blockedReason: "다른 사유" }) };
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
		// Each sweep move is one history line carrying the PROGRESS reason.
		expect(r.ledger.history(r.row.taskId).map((h) => [h.fromStatus, h.toStatus, h.actor, h.reason])).toEqual([
			[null, "working", "bot", "registered"],
			["working", "blocked", "bot", "토큰 없음"],
			["blocked", "working", "bot", "PROGRESS status: working"],
			["working", "blocked", "bot", "다른 사유"],
		]);
	});

	test("blocked again after a resume reports again, even with the same (or no) reason; one block reports once", async () => {
		const r = rig();
		for (const blockedReason of ["토큰 없음", ""]) {
			const before = posts(r).length;
			r.next.value = {
				ok: true,
				judgement: judgement({ blocked: true, needsOwner: true, status: "blocked", blockedReason }),
			};
			await r.sweeper.sweep();
			await r.sweeper.sweep();
			expect(posts(r)).toHaveLength(before + 1);
			// The owner answered, the agent resumed, then it hit the same wall again.
			r.next.value = { ok: true, judgement: judgement() };
			await r.sweeper.sweep();
			expect(r.ledger.require(r.row.taskId).status).toBe("working");
			r.next.value = {
				ok: true,
				judgement: judgement({ blocked: true, needsOwner: true, status: "blocked", blockedReason }),
			};
			await r.sweeper.sweep();
			await r.sweeper.sweep();
			expect(posts(r)).toHaveLength(before + 2);
			r.next.value = { ok: true, judgement: judgement() };
			await r.sweeper.sweep();
		}
	});

	test("blocked without a written reason is recorded as the PROGRESS status", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ blocked: true, needsOwner: true, status: "blocked" }) };
		await r.sweeper.sweep();
		expect(r.ledger.history(r.row.taskId).at(-1)).toMatchObject({
			toStatus: "blocked",
			reason: "PROGRESS status: blocked",
		});
	});

	test("the reached card links the diff view only when the board address is configured", async () => {
		const r = rig({ diffLink: (row) => `https://board.test/?diff=task%3A${row.taskId}` });
		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		expect(textOf(posts(r)[0]).split("\n")).toContain(`변경 보기: https://board.test/?diff=task%3A${r.row.taskId}`);
		const bare = rig();
		bare.next.value = { ok: true, judgement: reachedJudgement() };
		await bare.sweeper.sweep();
		expect(textOf(posts(bare)[0])).not.toContain("변경 보기");
	});

	test("blocked with a decision request: question, recommendation and impact, then the board card", async () => {
		const r = rig({ boardLink: async () => "https://board.test/task/?card=w1:p2" });
		r.next.value = {
			ok: true,
			judgement: judgement({
				blocked: true,
				needsOwner: true,
				status: "blocked",
				blockedReason: "push 승인 필요",
				decision: {
					question: "origin에 push할까요?",
					recommend: "push 후 CI 확인",
					impact: "CI가 처음 돈다",
					fallbackOk: false,
				},
				current: "S3",
			}),
		};
		await r.sweeper.sweep();
		const lines = textOf(posts(r)[0]).split("\n");
		expect(lines).toContain("**질문**: origin에 push할까요?");
		expect(lines).toContain("**추천**: push 후 CI 확인");
		expect(lines).toContain("**영향**: CI가 처음 돈다");
		expect(lines.slice(-3)).toEqual(["", "작업 보드", "https://board.test/task/?card=w1:p2"]);
	});

	test("a failing board lookup still posts the notice, without the footer", async () => {
		const warnings: string[] = [];
		const r = rig({
			boardLink: async () => {
				throw new Error("herdr down");
			},
			log: { info() {}, warn: (event) => warnings.push(event) },
		});
		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0])).not.toContain("작업 보드");
		expect(warnings).toContain("task_board_link_failed");
	});

	test("a changed spec warns once without an owner mention and never reaches", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ specChanged: true, specKey: "changed" }) };
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		const text = textOf(posts(r)[0]);
		expect(text).toContain("수락기준이 등록 스냅샷과 다릅니다");
		expect(text).not.toContain("<@");
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
	});

	test("frozen: no reminder reaches the agent and none is marked sent, so it follows the unfreeze", async () => {
		const state: { value: { since: string; reason: string; by: string } | undefined } = {
			value: { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" },
		};
		const events: string[] = [];
		const log = {
			info: (event: string, fields?: Record<string, unknown>) => void events.push(`${event} ${fields?.task}`),
			warn() {},
		};
		const r = rig({ frozen: () => state.value, log });
		r.clock.ms = T0 + STALE_REMIND_MS;
		await r.sweeper.sweep();
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep(); // still frozen, next 5-minute sweep: no second line
		expect(r.reminders).toEqual([]);
		const held = () => events.filter((event) => event === `task_remind_frozen ${r.row.taskId}`);
		expect(held()).toHaveLength(1);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBeNull();
		state.value = undefined;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		// A new freeze logs the next held reminder once again.
		state.value = { since: "2026-10-30T09:00:00.000Z", reason: "재점검", by: "cli" };
		r.clock.ms += STALE_REMIND_MS;
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(held()).toHaveLength(2);
	});

	// qa-l low B #86: an owner pause or freeze that arrives while the sweep waits on herdr holds the prompt.
	test("a pause or freeze that lands during the herdr status lookup sends no reminder and marks none", async () => {
		const paused = { ledger: undefined as TaskLedger | undefined, id: "" };
		const frozen: { value: { since: string; reason: string; by: string } | undefined } = { value: undefined };
		const r = rig({
			frozen: () => frozen.value,
			agentStatus: async () => {
				paused.ledger?.pauseTask(paused.id);
				return { ok: true, status: "idle" };
			},
		});
		paused.ledger = r.ledger;
		paused.id = r.row.taskId;
		r.clock.ms = T0 + STALE_REMIND_MS;
		await r.sweeper.sweep();
		expect(r.reminders).toEqual([]);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBeNull();

		const f = rig({
			frozen: () => frozen.value,
			agentStatus: async () => {
				frozen.value = { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" };
				return { ok: true, status: "idle" };
			},
		});
		f.clock.ms = T0 + STALE_REMIND_MS;
		await f.sweeper.sweep();
		expect(f.reminders).toEqual([]);
		expect(f.ledger.require(f.row.taskId).remindedAt).toBeNull();
	});

	test("stale PROGRESS: reminder to the agent every 30 minutes, one thread notice after 2 hours", async () => {
		const r = rig();
		r.clock.ms = T0 + STALE_REMIND_MS - MIN;
		await r.sweeper.sweep();
		expect(r.reminders).toEqual([]);

		r.clock.ms = T0 + STALE_REMIND_MS;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		expect(r.reminders[0]).toContain("30분 넘게 갱신되지 않았습니다");
		await r.sweeper.sweep(); // same instant: not again
		r.clock.ms += 10 * MIN;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);

		r.clock.ms = T0 + 2 * STALE_REMIND_MS;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(2);
		expect(posts(r)).toHaveLength(0);

		r.clock.ms = T0 + STALE_NOTICE_MS;
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0])).toContain("120분 넘게 갱신되지 않았습니다");
	});

	test("a progress update resets the staleness clock; a failed reminder is retried", async () => {
		const r = rig();
		r.remindOk.value = false;
		r.clock.ms = T0 + STALE_REMIND_MS;
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).remindedAt).toBeNull();
		r.remindOk.value = true;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);

		r.next.value = {
			ok: true,
			judgement: judgement({ updatedAtMs: r.clock.ms, updatedAt: localIso(r.clock.ms, "Asia/Seoul") }),
		};
		r.clock.ms += 29 * MIN;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		expect(r.ledger.require(r.row.taskId).progressAt).toBe(T0 + STALE_REMIND_MS);
	});

	test("a future updated (agent wrote 15:25 at 15:22) counts as now, so the reminder is not pushed back", async () => {
		const r = rig();
		r.clock.ms = T0 + 10 * MIN;
		const written = r.clock.ms + 3 * MIN;
		r.next.value = {
			ok: true,
			judgement: judgement({ updatedAtMs: written, updatedAt: localIso(written, "Asia/Seoul") }),
		};
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).progressAt).toBe(T0 + 10 * MIN);

		r.clock.ms = T0 + 10 * MIN + STALE_REMIND_MS;
		await r.sweeper.sweep();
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

		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
	});

	test("the sweep cadence is one minute; a remote task is judged every five minutes unless its checks just ended", async () => {
		expect(TASK_SWEEP_MS).toBe(MIN);
		const r = rig({}, { host: "wsl" });
		await r.sweeper.sweep();
		expect(r.evaluations.count).toBe(1);
		for (let i = 1; i < 5; i++) {
			r.clock.ms += MIN;
			await r.sweeper.sweep();
		}
		expect(r.evaluations.count).toBe(1);
		r.clock.ms += MIN;
		await r.sweeper.sweep();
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
		r.clock.ms += MIN;
		await r.sweeper.sweep();
		expect(r.evaluations.count).toBe(1);
		r.agent.value = { ok: true, status: "idle" };
		r.clock.ms += MIN;
		await r.sweeper.sweep();
		expect(r.evaluations.count).toBe(2);
		r.clock.ms += MIN;
		await r.sweeper.sweep();
		expect(r.evaluations.count).toBe(2);
		r.agent.value = { ok: true, status: "working" };
		r.clock.ms += MIN;
		await r.sweeper.sweep();
		r.agent.value = { ok: true, status: "done" };
		r.clock.ms += MIN;
		await r.sweeper.sweep();
		expect(r.evaluations.count).toBe(3);
	});

	test("an evaluator that throws counts as a read failure and does not stop other tasks", async () => {
		const r = rig();
		const other = r.ledger.register({ ...r.row, host: null, acceptance: r.row.acceptance, threadRef: `${CH}:${T2}` });
		let calls = 0;
		const sweeper = new TaskSweeper({
			ledger: r.ledger,
			evaluate: async () => {
				calls += 1;
				if (calls === 1) throw new Error("boom");
				return { ok: true, judgement: reachedJudgement() };
			},
			remind: async () => ({ ok: true }),
			agentStatus: async () => ({ ok: true, status: "idle" }),
			readAgent: async () => ({ ok: true, output: "" }),
			channels: registryOf(new DiscordChannel(r.transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			now: () => r.clock.ms,
			log: noop,
		});
		const results = await sweeper.sweep();
		expect(results.map((x) => x.read)).toEqual([false, true]);
		expect(r.ledger.require(other.taskId).status).toBe("review");
	});

	test("the bot-side status path can never produce done or cancelled", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		expect(["review", "working", "blocked"]).toContain(r.ledger.require(r.row.taskId).status);
		expect(() => r.ledger.transition(r.row.taskId, "done", "bot")).toThrow();
	});

	test("a working agent is not interrupted: the reminder waits, then goes once on the first idle sweep", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		r.clock.ms = T0 + STALE_REMIND_MS + 5 * MIN;
		const [first] = await r.sweeper.sweep();
		expect(r.reminders).toEqual([]);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBeNull();
		expect(first?.actions).toContain("reminder deferred (working)");
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(r.reminders).toEqual([]);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBeNull();

		r.agent.value = { ok: true, status: "idle" };
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBe(r.clock.ms);
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
	});

	test("an agent waiting for input (blocked in herdr) gets no reminder either; the owner is told instead", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "blocked" };
		r.clock.ms = T0 + STALE_REMIND_MS;
		const [result] = await r.sweeper.sweep();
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
		r.clock.ms = T0 + 5 * MIN;
		const [first] = await r.sweeper.sweep();
		expect(first?.actions).toContain("agent waiting notice");
		expect(waitNotices()).toHaveLength(1);
		expect(waitNotices()[0]).toMatchObject(inThread(T1));
		const text = textOf(waitNotices()[0]);
		expect(text.split("\n")[0]).toBe(
			"⚠️ 워커 대기 · 로그 회전 — herdr 에이전트 `t-20261026-01`가 입력을 기다리거나 오류로 멈췄습니다. (local/t-20261026-01 · T-20261026-01) <@100000000000000001>",
		);
		expect(text).toContain("**화면 끝부분**:\n```\n작업 중…\n› 이 파일을 지울까요? [y/n]\n```");
		expect(text).toContain("agent_blocked");

		for (let i = 0; i < 2; i++) {
			r.clock.ms += 5 * MIN;
			await r.sweeper.sweep();
		}
		expect(waitNotices()).toHaveLength(1);

		for (const between of ["working", "idle"] as const) {
			r.agent.value = { ok: true, status: between };
			r.clock.ms += 5 * MIN;
			await r.sweeper.sweep();
			r.agent.value = { ok: true, status: "blocked" };
			r.clock.ms += 5 * MIN;
			await r.sweeper.sweep();
			r.clock.ms += 5 * MIN;
			await r.sweeper.sweep();
		}
		expect(waitNotices()).toHaveLength(3);
	});

	test("the wait notice goes out while frozen, says when the screen cannot be read, and masks secret shapes", async () => {
		const r = rig({ frozen: () => ({ since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" }) });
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
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		r.agent.value = { ok: true, status: "blocked" };
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(posts(r).filter((post) => textOf(post).includes("워커 대기"))).toHaveLength(1);
	});

	test("one status question per working task per sweep; the screen is read only by the sweep that posts", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "blocked" };
		for (let i = 1; i <= 3; i++) {
			r.clock.ms += 5 * MIN;
			await r.sweeper.sweep();
			expect(r.statusCalls.count).toBe(i);
			expect(r.readCalls.count).toBe(1);
		}
		r.agent.value = { ok: true, status: "idle" };
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		r.agent.value = { ok: true, status: "blocked" };
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(r.statusCalls.count).toBe(5);
		expect(r.readCalls.count).toBe(2);
	});

	test("an unconfirmed reminder or nudge counts as sent: warned once, not repeated on the next sweep", async () => {
		const warnings: Array<{ event: string; fields?: Record<string, unknown> }> = [];
		const sent: string[] = [];
		const r = rig({
			log: { info() {}, warn: (event, fields) => warnings.push({ event, fields }) },
			remind: async (_row, text) => {
				sent.push(text);
				return { ok: false, unconfirmed: true, error: "agent prompt unconfirmed: agent_prompt_stalled" };
			},
		});
		r.clock.ms = T0 + STALE_REMIND_MS;
		const [first] = await r.sweeper.sweep();
		expect(first?.actions).toEqual(["stale reminder to agent"]);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBe(r.clock.ms);
		expect(warnings).toEqual([
			{
				event: "task_remind_unconfirmed",
				fields: { task: r.row.taskId, error: "agent prompt unconfirmed: agent_prompt_stalled" },
			},
		]);
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(sent).toHaveLength(1);

		r.next.value = { ok: true, judgement: judgement({ problems: ["AC-1: outcome.md에 절이 없습니다"] }) };
		r.clock.ms += 5 * MIN;
		const [nudged] = await r.sweeper.sweep();
		expect(nudged?.actions).toEqual(["unmet nudge to agent"]);
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(sent).toHaveLength(2);
		expect(warnings.filter((w) => w.event === "task_remind_failed")).toEqual([]);
	});

	test("a vanished agent: no reminder, one LOST notice with the resume call per progress base", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "gone" };
		r.clock.ms = T0 + STALE_REMIND_MS;
		const [result] = await r.sweeper.sweep();
		expect(r.reminders).toEqual([]);
		expect(result?.actions).toEqual(["LOST notice"]);
		expect(posts(r)).toHaveLength(1);
		expect(posts(r)[0]).toMatchObject(inThread(T1));
		const text = textOf(posts(r)[0]);
		expect(text.split("\n")[0]).toBe(
			"👻 에이전트 없음 · 로그 회전 — herdr에 `t-20261026-01` 에이전트가 없습니다. (local/t-20261026-01 · T-20261026-01) <@100000000000000001>",
		);
		expect(text).toContain('taskSpec:{id:"T-20261026-01"}');

		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		expect(r.reminders).toEqual([]);

		// A resume (`resumeTask`) restarts the progress clock; vanishing again is a new loss.
		r.ledger.setProgressAt(r.row.taskId, r.clock.ms);
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
		expect(textOf(posts(r)[1])).toContain("👻 에이전트 없음");
	});

	test("frozen: the LOST notice is still posted (it tells the owner, not the agent)", async () => {
		const r = rig({ frozen: () => ({ since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" }) });
		r.agent.value = { ok: true, status: "gone" };
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0])).toContain("👻 에이전트 없음");
	});

	test("an unanswerable herdr or an unknown status leaves the reminder as before", async () => {
		const warnings: Array<{ event: string; fields?: Record<string, unknown> }> = [];
		const r = rig({ log: { info() {}, warn: (event, fields) => warnings.push({ event, fields }) } });
		r.agent.value = { ok: false, error: "agent list failed: server not running" };
		r.clock.ms = T0 + STALE_REMIND_MS;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		expect(warnings).toContainEqual({
			event: "task_agent_status_failed",
			fields: { task: r.row.taskId, error: "agent list failed: server not running" },
		});

		r.agent.value = { ok: true, status: "unknown" };
		r.clock.ms += STALE_REMIND_MS;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(2);
		expect(posts(r)).toHaveLength(0);
	});

	test("a working agent still gets the 2-hour thread notice once", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		r.clock.ms = T0 + STALE_NOTICE_MS;
		await r.sweeper.sweep();
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(r.reminders).toEqual([]);
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0])).toContain("120분 넘게 갱신되지 않았습니다");
	});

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
		r.clock.ms = T0 + STALE_NOTICE_MS;
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("cancelled");
		expect(posts(r)).toHaveLength(0);
		expect(r.reminders).toEqual([]);
	});

	test("a working agent silent for 45 minutes: one early thread notice with the screen tail, none when idle", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		r.screen.value = { ok: true, output: "bun test …\n⠋ 실행 중" };
		r.clock.ms = T0 + WORKING_SILENT_NOTICE_MS - MIN;
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(0);

		r.clock.ms = T0 + WORKING_SILENT_NOTICE_MS;
		const [first] = await r.sweeper.sweep();
		expect(first?.actions).toContain("working silent notice");
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0])).toContain("45분째 그대로입니다");
		expect(textOf(posts(r)[0])).toContain("⠋ 실행 중");
		expect(r.reminders).toEqual([]);

		r.clock.ms = T0 + STALE_NOTICE_MS;
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
		expect(textOf(posts(r)[1])).toContain("120분 넘게 갱신되지 않았습니다");

		const idle = rig();
		idle.clock.ms = T0 + WORKING_SILENT_NOTICE_MS;
		await idle.sweeper.sweep();
		expect(posts(idle).filter((post) => textOf(post).includes("그대로입니다"))).toEqual([]);
	});

	test("herdr is asked once per working task per sweep, never for a blocked or reached one", async () => {
		const r = rig();
		r.clock.ms = T0 + STALE_REMIND_MS; // reminder due: the LOST check and the reminder share one answer
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		expect(r.statusCalls.count).toBe(1);
		r.agent.value = { ok: true, status: "working" };
		r.clock.ms += STALE_REMIND_MS;
		await r.sweeper.sweep();
		expect(r.statusCalls.count).toBe(2);

		r.next.value = { ok: true, judgement: judgement({ blocked: true, blockedReason: "토큰 없음" }) };
		await r.sweeper.sweep();
		expect(r.statusCalls.count).toBe(2);
		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		expect(r.statusCalls.count).toBe(2);
	});

	test("an idle agent with unmet conditions is nudged once with the problem list, well before 30 minutes", async () => {
		const r = rig();
		const problems = ["AC-1: spec.md 체크박스가 [x]가 아닙니다", "AC-2: commit 또는 test 증거가 없습니다"];
		r.next.value = { ok: true, judgement: judgement({ problems }) };
		r.clock.ms = T0 + 5 * MIN;
		const [first] = await r.sweeper.sweep();
		expect(r.reminders).toEqual([
			"Outcome 판정이 아직 미도달입니다. 아래를 채우거나, 진행할 수 없으면 PROGRESS.md status를 blocked로 바꾸고 사유를 적으세요.\n- AC-1: spec.md 체크박스가 [x]가 아닙니다\n- AC-2: commit 또는 test 증거가 없습니다",
		]);
		expect(first?.actions).toEqual(["unmet nudge to agent"]);
		expect(r.ledger.require(r.row.taskId).remindedAt).toBe(r.clock.ms);
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
	});

	test("changed unmet conditions nudge an idle or done agent once more", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ problems: ["AC-1: outcome.md에 절이 없습니다"] }) };
		r.clock.ms = T0 + MIN;
		await r.sweeper.sweep();
		r.agent.value = { ok: true, status: "done" };
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep(); // same problems while done: nothing
		expect(r.reminders).toHaveLength(1);
		r.next.value = { ok: true, judgement: judgement({ problems: ["AC-2: commit 또는 test 증거가 없습니다"] }) };
		r.clock.ms += 5 * MIN;
		const [changed] = await r.sweeper.sweep();
		expect(changed?.actions).toEqual(["unmet nudge to agent"]);
		expect(r.reminders).toHaveLength(2);
		expect(r.reminders[1]?.split("\n").slice(1)).toEqual(["- AC-2: commit 또는 test 증거가 없습니다"]);
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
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
			r.next.value = { ok: true, judgement: unmet };
			r.clock.ms = T0 + 5 * MIN;
			const [result] = await r.sweeper.sweep();
			expect(r.reminders).toEqual([]);
			expect(result?.actions).not.toContain("unmet nudge to agent");
			expect(Object.keys(r.ledger.require(r.row.taskId).notices).some((key) => key.startsWith("unmet:"))).toBe(false);
		}
		const state: { value: { since: string; reason: string; by: string } | undefined } = {
			value: { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" },
		};
		const frozen = rig({ frozen: () => state.value });
		frozen.next.value = { ok: true, judgement: unmet };
		frozen.clock.ms = T0 + 5 * MIN;
		await frozen.sweeper.sweep();
		expect(frozen.reminders).toEqual([]);
		state.value = undefined; // the nudge follows the unfreeze
		await frozen.sweeper.sweep();
		expect(frozen.reminders).toHaveLength(1);
	});

	test("a failed nudge records nothing and is tried again on the next sweep", async () => {
		const warnings: string[] = [];
		const r = rig({ log: { info() {}, warn: (event) => warnings.push(event) } });
		r.next.value = { ok: true, judgement: judgement({ problems: ["AC-1: outcome.md에 절이 없습니다"] }) };
		r.remindOk.value = false;
		r.clock.ms = T0 + 5 * MIN;
		const [failed] = await r.sweeper.sweep();
		expect(failed?.actions).toEqual([]);
		expect(warnings).toContain("task_remind_failed");
		expect(r.ledger.require(r.row.taskId)).toMatchObject({ notices: {}, remindedAt: null });
		r.remindOk.value = true;
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		expect(r.reminders[0]).toStartWith("Outcome 판정이 아직 미도달입니다.");
	});

	test("the 30-minute reminder carries the unmet list, and one sweep sends the agent at most one prompt", async () => {
		const r = rig();
		const problems = Array.from({ length: 10 }, (_, i) => `AC-${i + 1}: ${"가".repeat(i === 0 ? 250 : 3)}`);
		r.next.value = { ok: true, judgement: judgement({ problems }) };
		r.clock.ms = T0 + STALE_REMIND_MS; // the nudge and the reminder are both due: only the nudge goes
		const [first] = await r.sweeper.sweep();
		expect(first?.actions).toEqual(["unmet nudge to agent"]);
		expect(r.reminders).toHaveLength(1);

		r.clock.ms += STALE_REMIND_MS;
		const [second] = await r.sweeper.sweep();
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
		const dispatch: TaskDispatchDeps = {
			ledger: r.ledger,
			secretsDir: "/home/secrets",
			timezone: "Asia/Seoul",
			originKey: `discord/ch/${CH}/t/${T1}`,
			threadRef: () => `${CH}:${T1}`,
			rootText: () => undefined,
			channels: registryOf(new DiscordChannel(r.transport, { ownerUserId: OWNER })),
			now: () => r.clock.ms,
			workspaceDir: "/ws",
			run: async (cmd) => {
				herdr.push(cmd);
				const agents = [{ name: r.row.agent, agent_status: "idle" }];
				return {
					code: 0,
					stdout: cmd.includes("list") ? JSON.stringify({ result: { agents } }) : "{}",
					timedOut: false,
				};
			},
			log: noop,
		};
		const sweepWith = async (n: number) => {
			r.next.value = { ok: true, judgement: judgement({ problems: [`AC-1: 조건 ${n}`] }) };
			r.clock.ms += MIN;
			const [result] = await r.sweeper.sweep();
			return result?.actions ?? [];
		};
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
		expect(await resumeTask(dispatch, { id: r.row.taskId, task: "다시 해", host: undefined })).toContain(
			"살아 있는 에이전트에 재개 프롬프트를 보냈습니다",
		);
		expect(herdr.some((cmd) => cmd.includes("prompt"))).toBe(true);
		for (let n = 8; n < 8 + NUDGE_MAX; n++) expect(await sweepWith(n)).toEqual(["unmet nudge to agent"]);
		expect(r.reminders).toHaveLength(8);
		expect(await sweepWith(99)).toEqual(["nudge limit notice"]);
		expect(limitNotices()).toHaveLength(2);
	});

	test("AC-4: the nudge-limit notice reaches the owner while frozen; the agent still hears nothing", async () => {
		const state: { value: { since: string; reason: string; by: string } | undefined } = {
			value: undefined,
		};
		const r = rig({ frozen: () => state.value });
		const sweepWith = async (n: number) => {
			r.next.value = { ok: true, judgement: judgement({ problems: [`AC-1: 조건 ${n}`] }) };
			r.clock.ms += MIN;
			return (await r.sweeper.sweep())[0]?.actions ?? [];
		};
		for (let n = 1; n <= NUDGE_MAX; n++) await sweepWith(n);
		state.value = { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" };
		expect(await sweepWith(5)).toEqual(["nudge limit notice"]);
		expect(r.reminders).toHaveLength(NUDGE_MAX);
	});

	test("AC-5: a task left in review is brought up again at 24 and 48 hours, once each, judged once per re-alert day", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		const evaluated = r.evaluations.count;
		const asked = r.statusCalls.count;
		const waiting = () => posts(r).flatMap((p) => (textOf(p).includes("리뷰 대기") ? [textOf(p)] : []));

		r.clock.ms = T0 + REVIEW_REALERT_MS - MIN;
		expect(await r.sweeper.sweep()).toMatchObject([{ status: "review", summary: "리뷰 대기 23시간", actions: [] }]);
		r.clock.ms = T0 + REVIEW_REALERT_MS + 3 * MIN;
		expect(await r.sweeper.sweep()).toEqual([
			{ taskId: r.row.taskId, status: "review", read: true, summary: "리뷰 대기 24시간", actions: ["review re-alert"] },
		]);
		expect(waiting()).toEqual([
			[
				`🔍 리뷰 대기 24시간 · 로그 회전 — Outcome 도달 뒤 닫히지 않았습니다. (local/${r.row.agent} · ${r.row.taskId}) <@100000000000000001>`,
				`**답하는 법**: "머지해"라고 답하거나 고칠 점을 적어 주세요. 그만두려면 \`tasks close ${r.row.taskId} --as cancelled\`.`,
			].join("\n"),
		]);
		for (const hours of [25, 30, 47]) {
			r.clock.ms = T0 + hours * 60 * MIN;
			await r.sweeper.sweep();
		}
		expect(waiting()).toHaveLength(1);
		r.clock.ms = T0 + 2 * REVIEW_REALERT_MS + MIN;
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(waiting()).toHaveLength(2);
		expect(waiting()[1]).toStartWith("🔍 리뷰 대기 48시간 · 로그 회전");
		expect([r.evaluations.count, r.statusCalls.count]).toEqual([evaluated + 2, asked]); // one re-judge per re-alert day
	});

	test("AC-5b: a review task whose outcome regressed is told once per reach at the daily re-alert, and stays in review", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		// The docs regress after the reach: the next daily re-alert re-judges and tells the owner once.
		r.next.value = {
			ok: true,
			judgement: reachedJudgement({ reached: false, problems: ["AC-1: 조건"], reachKey: "k-regressed" }),
		};
		r.clock.ms = T0 + REVIEW_REALERT_MS + 3 * MIN;
		const [result] = await r.sweeper.sweep();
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
		r.clock.ms = T0 + 2 * REVIEW_REALERT_MS + MIN;
		await r.sweeper.sweep();
		expect(r.evaluations.count).toBe(evaluated + 1);
		expect(regressed()).toHaveLength(1);
	});

	test("r64 F3: a regressed review task is told once even when the unreached state changes between re-alert days", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		// Day 1: the docs regress; the re-alert tells the regression once.
		r.next.value = {
			ok: true,
			judgement: reachedJudgement({ reached: false, problems: ["AC-1: 조건"], reachKey: "k-regressed" }),
		};
		r.clock.ms = T0 + REVIEW_REALERT_MS + 3 * MIN;
		await r.sweeper.sweep();
		const regressed = () => posts(r).filter((p) => textOf(p).includes("Outcome 미도달"));
		expect(regressed()).toHaveLength(1);
		// Day 2: the unreached state changed (a new head, new check results), so its digest differs — but it is the
		// same regressed reach, so no second regression notice goes out.
		r.next.value = {
			ok: true,
			judgement: reachedJudgement({ reached: false, problems: ["AC-2: 조건"], reachKey: "k-regressed-2" }),
		};
		r.clock.ms = T0 + 2 * REVIEW_REALERT_MS + MIN;
		await r.sweeper.sweep();
		expect(regressed()).toHaveLength(1);
	});

	test("property (r61 F2): a regressed review task is told once per reach, at most once per re-alert day", async () => {
		await assertAsyncProp(
			fc.asyncProperty(fc.boolean(), fc.integer({ min: 0, max: 3 }), async (reached, days) => {
				const r = rig();
				r.next.value = { ok: true, judgement: reachedJudgement() };
				await r.sweeper.sweep();
				r.next.value = {
					ok: true,
					judgement: reachedJudgement({ reached, problems: reached ? [] : ["AC-1: 조건"] }),
				};
				r.clock.ms = T0 + days * REVIEW_REALERT_MS + 3 * MIN;
				const before = r.evaluations.count;
				const [result] = await r.sweeper.sweep();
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
		const state = { value: { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" } };
		const r = rig({ frozen: () => state.value });
		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		r.clock.ms = T0 + REVIEW_REALERT_MS;
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toEqual(["review re-alert"]);

		const back = rig();
		back.next.value = { ok: true, judgement: reachedJudgement() };
		await back.sweeper.sweep();
		back.ledger.transition(back.row.taskId, "working", "bot", "resume dispatch");
		back.next.value = { ok: true, judgement: judgement({ problems: ["AC-1: 조건"] }) };
		back.clock.ms = T0 + REVIEW_REALERT_MS + MIN;
		await back.sweeper.sweep();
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

describe("TaskSweeper: worker prose with a secret never reaches the ledger or the cards", () => {
	// Fake token shapes only, built at run time.
	const XOXB = ["xoxb", "TEST", "0", "sweep"].join("-");
	const GH = `ghp_${"T".repeat(36)}`;
	const progress = (status: string) =>
		[
			"---",
			"task: T-20261026-01",
			`status: ${status}`,
			`updated: ${localIso(T0, "Asia/Seoul")}`,
			`current: S2 ${XOXB}`,
			"next: 기다린다",
			"needs_owner: yes",
			`blocked_reason: 토큰 ${GH} 만료`,
			`question: ${XOXB}를 바꿀까요?`,
			`recommend: ${GH} 회전`,
			`impact: ${XOXB} 무효`,
			"---",
			"# 단계",
			"- [x] S1: 구현 | 완료 조건: 테스트 | 증거: commit abc1234",
		].join("\n");
	const spec = "---\ntask: T-20261026-01\n---\n# 수락기준\n- [x] AC-1: 하나\n- [x] AC-2: 둘\n";
	const outcome = `## 요약\n- 토큰 ${GH} 회전을 마쳤습니다.\n- ${XOXB} 없이 5 pass.\n## AC-1\n- commit: abc1234 feat\n## AC-2\n- test: bun test → 5 pass\n`;
	/** The judgement the evaluator builds from these documents (the real parsers, no fake judgement). */
	const judged = (r: Rig, status: string) =>
		checkTask({
			snapshot: r.row.acceptance,
			spec,
			progress: progress(status),
			outcome,
			commitCheck: async () => "ok",
		});
	const leaked = (r: Rig): string[] => {
		const { notices_json } = r.db.query("SELECT notices_json FROM tasks").get() as { notices_json: string };
		const surfaces = [notices_json, JSON.stringify(r.ledger.history(r.row.taskId)), JSON.stringify(posts(r))];
		return surfaces.filter((text) => text.includes(XOXB) || text.includes(GH));
	};

	test("AC-2b: a blocked reason and decision request with a token: notices_json, history and the blocked card are masked", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: await judged(r, "blocked") };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(posts(r)).toHaveLength(1);
		expect(leaked(r)).toEqual([]);
		const lines = textOf(posts(r)[0]).split("\n");
		expect(lines).toContain("**사유**: 토큰 [REDACTED] 만료");
		expect(lines).toContain("**질문**: [REDACTED]를 바꿀까요?");
		expect(lines).toContain("**추천**: [REDACTED] 회전");
		expect(lines).toContain("**영향**: [REDACTED] 무효");
		// The key carries the reason's digest, not the text: it can never leak the token even if redaction
		// missed a pattern, and the masked reason itself is nowhere in the key.
		expect(
			Object.keys(r.ledger.require(r.row.taskId).notices).some((key) => /^blocked:\d+:[0-9a-f]{12}$/.test(key)),
		).toBe(true);
		expect(Object.keys(r.ledger.require(r.row.taskId).notices).join()).not.toContain("토큰");
	});

	test("AC-2b: an outcome summary with a token: the reached card and notices_json are masked", async () => {
		const r = rig();
		const judgement = await judged(r, "working");
		expect(judgement.reached).toBe(true);
		r.next.value = { ok: true, judgement };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		expect(leaked(r)).toEqual([]);
		const text = textOf(posts(r)[0]);
		expect(text).toContain("• 토큰 [REDACTED] 회전을 마쳤습니다.");
		expect(text).toContain("• [REDACTED] 없이 5 pass.");
	});
});

describe("TaskSweeper: auto-land (taskAutoLand)", () => {
	const HANDOFF: TaskLandOutcome = { state: "handoff", reason: "재판정 문제" };
	const POLICY = { repos: ["/r/repo"], maxRisk: "L2" as const };
	const PASSED = [{ id: "AC-2", signal: 'command ["bun","test"]', ok: true, detail: "exit 0" }];
	const hasMergeButton = (post: Post | undefined): boolean =>
		JSON.stringify(post?.components ?? []).includes('"custom_id":"jabbu:task:merge:');
	const header = (post: Post | undefined): string => embedOf(post)?.title ?? "";

	/** A rig with the policy on, `repoMatches` answering `matched`, and `autoLand` answering `landed`. */
	function autoRig(
		opts: { matched?: boolean; landed?: (row: TaskRow) => Promise<TaskLandOutcome>; frozen?: boolean } = {},
		task: Partial<Pick<TaskRow, "host" | "risk">> = {},
	) {
		const calls = { autoLand: 0, repoMatches: 0, postsAtAutoLand: [] as number[], repos: [] as string[][] };
		const warnings: string[] = [];
		const r: Rig = rig(
			{
				...(opts.frozen === true
					? { frozen: () => ({ since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" }) }
					: {}),
				autoLandPolicy: () => POLICY,
				repoMatches: async (_row, repos) => {
					calls.repoMatches += 1;
					calls.repos.push([...repos]);
					return opts.matched ?? true;
				},
				autoLand: async (row) => {
					calls.autoLand += 1;
					calls.postsAtAutoLand.push(posts(r).length);
					return opts.landed === undefined ? HANDOFF : opts.landed(row);
				},
				log: { info() {}, warn: (event) => warnings.push(event) },
			},
			task,
		);
		return { r, calls, warnings };
	}

	test("AC-1: without taskAutoLand a task meeting every condition gets today's card and side effects, autoLand never called", async () => {
		const reached = reachedJudgement({ checks: PASSED });
		let autoLands = 0;
		let matches = 0;
		const off = rig({
			autoLandPolicy: () => undefined,
			repoMatches: async () => {
				matches += 1;
				return true;
			},
			autoLand: async () => {
				autoLands += 1;
				return HANDOFF;
			},
		});
		off.next.value = { ok: true, judgement: reached };
		await off.sweeper.sweep();
		// Today's sweeper: no auto-land dependencies at all.
		const today = rig();
		today.next.value = { ok: true, judgement: reached };
		await today.sweeper.sweep();

		expect(off.ledger.require(off.row.taskId).status).toBe("review");
		expect(added(off)).toEqual(["🔍"]);
		expect(reactions(off)).toEqual(reactions(today));
		expect(posts(off)).toHaveLength(1);
		expect(posts(off)).toEqual(posts(today));
		expect(hasMergeButton(posts(off)[0])).toBe(true);
		expect(textOf(posts(off)[0])).not.toContain("자동 머지");
		expect(autoLands).toBe(0);
		expect(matches).toBe(0);
		await off.sweeper.sweep();
		expect(posts(off)).toHaveLength(1);
		expect(autoLands).toBe(0);
	});

	test("AC-2: a local task meeting every condition: autoLand once, then one buttonless 🚚 card; the same reachKey again adds nothing", async () => {
		const { r, calls } = autoRig();
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(added(r)).toEqual(["🔍"]);
		expect(calls.autoLand).toBe(1);
		expect(calls.postsAtAutoLand).toEqual([0]); // autoLand goes first, the card after it
		expect(calls.repos).toEqual([POLICY.repos]);
		expect(posts(r)).toHaveLength(1);
		const card = posts(r)[0];
		expect(card).toMatchObject(inThread(T1));
		expect(header(card)).toContain("🚚 자동 머지 · 모델 턴 · 로그 회전");
		expect(card?.components).toBeUndefined();
		expect(textOf(card)).not.toContain("<@100000000000000001>");
		expect(textOf(card)).not.toContain("*질문*");
		expect(textOf(card)).toContain("재실행 검사 1/1 통과");
		expect(textOf(card)).toContain(`• ${SUMMARY[0]}`);
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(calls.autoLand).toBe(1);
		expect(posts(r)).toHaveLength(1);
	});

	test("a reach while the daemon cannot land waits for the next sweep: no card, no transition, then lands once", async () => {
		let ready = false;
		let autoLands = 0;
		const r = rig({
			autoLandPolicy: () => POLICY,
			repoMatches: async () => true,
			autoLandReady: () => ready,
			autoLand: async () => {
				autoLands += 1;
				return HANDOFF;
			},
		});
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(posts(r)).toHaveLength(0);
		expect(autoLands).toBe(0);
		ready = true;
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(autoLands).toBe(1);
		expect(posts(r)).toHaveLength(1);
	});

	test("autoLand gets the task as it is after the reach: status review, not the swept working row", async () => {
		const seen: string[] = [];
		const { r } = autoRig({
			landed: async (row) => {
				seen.push(row.status);
				return HANDOFF;
			},
		});
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await r.sweeper.sweep();
		expect(seen).toEqual(["review"]);
	});

	test("a reach autoLand lands all the way: check() reports done, not the stale review", async () => {
		const { r } = autoRig({
			landed: async (row) => {
				// The core landing behind `autoLand`: review → done, then the landed outcome.
				r.ledger.transition(row.taskId, "done", "core-land", "코어 착지 main abc1234");
				return { state: "landed", baseBranch: "main", sha: "a".repeat(40), notes: [] };
			},
		});
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		const result = await r.sweeper.check(r.ledger.require(r.row.taskId));
		expect(result.status).toBe("done");
		expect(r.ledger.require(r.row.taskId).status).toBe("done");
	});

	const failed = { id: "AC-2", signal: 'command ["bun","test"]', ok: false, detail: "exit 1" };
	test.each<
		[
			string,
			{ matched?: boolean; frozen?: boolean },
			Partial<Pick<TaskRow, "host" | "risk">>,
			Partial<TaskJudgement>,
			string,
		]
	>([
		["① a remote host key", {}, { host: "wsl" }, { checks: PASSED }, "원격"],
		["② repoMatches false", { matched: false }, {}, { checks: PASSED }, "taskAutoLand.repos"],
		["③ risk above maxRisk", {}, { risk: "L3" }, { checks: PASSED }, "L3"],
		["④ no re-run check", {}, {}, { checks: [] }, "재실행 검사 없음"],
		["⑤ one re-run check failed", {}, {}, { checks: [...PASSED, failed] }, "재실행 검사 실패"],
		["⑥ an integrity warning", {}, {}, { checks: PASSED, integrityWarnings: ["무결성 guard: x"] }, "무결성"],
		[
			"⑦ a shared commit evidence warning",
			{},
			{},
			{ checks: PASSED, evidence: { "AC-1": ["commit abc1234 feat"], "AC-2": ["commit abc1234 feat"] } },
			"공유 커밋",
		],
		[
			"⑧ an unfinished PROGRESS step",
			{},
			{},
			{
				checks: PASSED,
				steps: [
					{ id: "S1", text: "step 1", done: true },
					{ id: "S9", text: "review-work", done: false },
				],
			},
			"PROGRESS 미완료 단계",
		],
		["(freeze) the bot is frozen", { frozen: true }, {}, { checks: PASSED }, "동결 중"],
	])("AC-3 %s: no autoLand, one 머지 card with the '자동 머지 안 함' line", async (_name, opts, task, over, reason) => {
		const { r, calls } = autoRig(opts, task);
		r.next.value = { ok: true, judgement: reachedJudgement(over) };
		await r.sweeper.sweep();
		expect(calls.autoLand).toBe(0);
		expect(posts(r)).toHaveLength(1);
		const card = posts(r)[0];
		expect(header(card)).toContain("🔍 머지 대기 · 로그 회전");
		expect(hasMergeButton(card)).toBe(true);
		const skip = textOf(card)
			.split("\n")
			.find((line) => line.startsWith("자동 머지 안 함: "));
		expect(skip).toContain(reason);
		expect(embedOf(card)?.description).toContain("자동 머지 안 함: ");
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		expect(calls.autoLand).toBe(0);
	});

	test.each<[TaskLandOutcome, string, boolean]>([
		[{ state: "landed", baseBranch: "main", sha: "a".repeat(40), notes: [] }, "✅ 자동 머지 완료", false],
		[
			{ state: "merged-not-pushed", baseBranch: "main", sha: "a".repeat(40), reason: "rejected", notes: [] },
			"⚠️ 자동 머지 · push 거부",
			false,
		],
		[{ state: "handoff", reason: "rebase 실패(충돌)" }, "🚚 자동 머지 · 모델 턴", false],
		[{ state: "in_flight" }, "🚚 자동 머지 · 이미 착지 중", false],
		[{ state: "blocked", reason: "동결 중" }, "🔍 머지 대기", true],
	])("task-core-land AC-6: autoLand %o posts exactly one card (%s)", async (outcome, title, button) => {
		const { r, calls } = autoRig({ landed: async () => outcome });
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(calls.autoLand).toBe(1);
		expect(posts(r)).toHaveLength(1);
		expect(header(posts(r)[0])).toContain(title);
		expect(hasMergeButton(posts(r)[0])).toBe(button);
		if (outcome.state === "merged-not-pushed")
			expect(textOf(posts(r)[0])).toContain("push 거부: rejected — 손으로 push 필요");
		if (outcome.state === "blocked") expect(textOf(posts(r)[0])).toContain("자동 머지 안 함: ⛔ 착지 멈춤: 동결 중");
	});

	test("AC-7: a remote task (host set) never reaches repoMatches", async () => {
		const { r, calls } = autoRig({}, { host: "wsl" });
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await r.sweeper.sweep();
		expect(calls.repoMatches).toBe(0);
		expect(calls.autoLand).toBe(0);
		expect(posts(r)).toHaveLength(1);
	});

	test.each<[string, () => Promise<TaskLandOutcome>]>([
		["returns not_accepted", async () => ({ state: "not_accepted" })],
		[
			"throws",
			async () => {
				throw new Error("marker post failed");
			},
		],
	])(
		"AC-4: autoLand %s: one 머지 card with the ⚠️ line, no 🚚 card; the other task goes on; a repeat sweep adds nothing",
		async (_name, failure) => {
			const { r, calls, warnings } = autoRig({
				landed: async (row) => (row.taskId === r.row.taskId ? failure() : HANDOFF),
			});
			const other = r.ledger.register({ ...r.row, host: null, acceptance: r.row.acceptance, threadRef: `${CH}:${T2}` });
			r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
			await r.sweeper.sweep();
			expect(calls.autoLand).toBe(2);
			const first = posts(r).filter((p) => p.messageReference?.messageId === T1);
			expect(first).toHaveLength(1);
			expect(header(first[0])).toContain("🔍 머지 대기");
			expect(hasMergeButton(first[0])).toBe(true);
			expect(textOf(first[0]).split("\n")[0]).toStartWith("⚠️ 자동 머지를 시작하지 못해");
			expect(embedOf(first[0])?.description).toContain("⚠️ 자동 머지를 시작하지 못해");
			expect(posts(r).filter((p) => header(p).includes("🚚"))).toHaveLength(1); // the other task's
			const second = posts(r).filter((p) => p.messageReference?.messageId === T2);
			expect(second).toHaveLength(1);
			expect(header(second[0])).toContain("🚚 자동 머지");
			expect(r.ledger.require(r.row.taskId).status).toBe("review");
			expect(r.ledger.require(other.taskId).status).toBe("review");
			expect(warnings).toContain("task_autoland_failed");
			await r.sweeper.sweep();
			expect(calls.autoLand).toBe(2);
			expect(posts(r)).toHaveLength(2);
		},
	);

	// T-20261113-08 AC-5: after an apply code rollback `<home>/autoland.hold` stops auto-merge until the next good apply.
	test("autoland.hold: no autoLand, task_autoland_held logged, the 머지 card names the hold", async () => {
		let hold: string | undefined = "코드 롤백(apply 20261113-070000): revert 1234567";
		let autoLands = 0;
		const infos: Array<[string, Record<string, unknown> | undefined]> = [];
		const r: Rig = rig({
			autoLandPolicy: () => POLICY,
			repoMatches: async () => true,
			autoLandHold: () => hold,
			autoLand: async () => {
				autoLands += 1;
				return HANDOFF;
			},
			log: { info: (event, fields) => infos.push([event, fields]), warn() {} },
		});
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await r.sweeper.sweep();
		expect(autoLands).toBe(0);
		expect(infos.find(([event]) => event === "task_autoland_held")?.[1]).toMatchObject({
			task: r.row.taskId,
			reason: hold,
		});
		expect(posts(r)).toHaveLength(1);
		expect(hasMergeButton(posts(r)[0])).toBe(true);
		expect(textOf(posts(r)[0])).toContain(`자동 머지 안 함: autoland.hold: ${hold}`);
		hold = undefined;
		await r.sweeper.sweep();
		expect(autoLands).toBe(0); // the reach was already reported; the owner's 머지 is not blocked by the hold
	});
});

describe("TaskSweeper: the confident band's ungated reach and the resumed gate (#reachedNotice · #resumeGate)", () => {
	const POLICY: AutoLandPolicy = { repos: ["/r/repo"], maxRisk: "L2" };
	const BAND_POLICY: AutoLandPolicy = {
		...POLICY,
		review: { model: "review-model", timeoutMs: 60_000, confident: { maxRisk: "L3", minConfidence: 0.8 } },
	};
	const PASSED = [{ id: "AC-2", signal: 'command ["bun","test"]', ok: true, detail: "exit 0" }];
	const failedCheck = { id: "AC-2", signal: 'command ["bun","test"]', ok: false, detail: "exit 1" };
	const HANDOFF: TaskLandOutcome = { state: "handoff", reason: "재판정 문제" };
	const header = (post: Post | undefined): string => embedOf(post)?.title ?? "";
	const skipLine = (r: Rig): string | undefined =>
		posts(r)
			.flatMap((post) => textOf(post).split("\n"))
			.find((line) => line.startsWith("자동 머지 안 함: "));

	interface BandOpts {
		policy?: AutoLandPolicy;
		risk?: TaskRow["risk"];
		host?: TaskRow["host"];
		gatePending?: TaskSweepDeps["gatePending"];
		hold?: string;
		frozen?: boolean;
	}

	/** A rig with the band policy on, `repoMatches` answering matched, and `autoLand` recording the gate it was given. */
	function bandRig(opts: BandOpts = {}, outcome: TaskLandOutcome = HANDOFF) {
		const gates: Array<TaskGateHooks | undefined> = [];
		const infos: Array<{ event: string; fields?: Record<string, unknown> }> = [];
		const r: Rig = rig(
			{
				autoLandPolicy: () => opts.policy ?? BAND_POLICY,
				repoMatches: async () => true,
				gatePending: opts.gatePending,
				autoLandHold: opts.hold === undefined ? undefined : () => opts.hold,
				frozen:
					opts.frozen === true ? () => ({ since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" }) : undefined,
				autoLand: async (_row, gate) => {
					gates.push(gate);
					return outcome;
				},
				log: { info: (event, fields) => infos.push({ event, fields }), warn() {} },
			},
			{ risk: opts.risk, host: opts.host },
		);
		return { r, gates, infos };
	}

	/** Puts the rig's fresh task straight into review, as a reach whose gate a restart cut off leaves it. */
	const inReview = (r: Rig): void => {
		r.ledger.transition(r.row.taskId, "review", "bot", "outcome reached AC 2/2");
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
	};

	test("#reachedNotice ①: in the band a task the plain policy holds for its missing review receipt lands ungated, with the gate hooks", async () => {
		// risk L3 is above the policy's maxRisk L2 and inside the confident band (L3): judged with `ungated`, not `policy`.
		const { r, gates } = bandRig({ risk: "L3" });
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(gates).toHaveLength(1);
		const gate = gates[0];
		expect(gate?.judgement.reached).toBe(true);
		expect(typeof gate?.gating).toBe("function");
		expect(typeof gate?.ended).toBe("function");
		expect(posts(r)).toHaveLength(1);
		expect(header(posts(r)[0])).toContain("🚚 자동 머지 · 모델 턴");
		expect(textOf(posts(r)[0])).not.toContain("자동 머지 안 함");
		await r.sweeper.sweep();
		expect(gates).toHaveLength(1);
	});

	test("#reachedNotice ②: out of the band autoLand gets no gate; held anyway, the skipped card names the plain-policy reason", async () => {
		// No confident band at all: the gate hooks never exist.
		const plain = bandRig({ policy: POLICY });
		plain.r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await plain.r.sweeper.sweep();
		expect(plain.r.ledger.require(plain.r.row.taskId).status).toBe("review");
		expect(plain.gates).toHaveLength(1);
		expect(plain.gates[0]).toBeUndefined();
		expect(posts(plain.r)).toHaveLength(1);
		expect(header(posts(plain.r)[0])).toContain("🚚 자동 머지 · 모델 턴");

		// risk L4 is outside the band (L4 > confident L3) and above maxRisk: skipped, with the ungated (== plain) reason.
		const above = bandRig({ risk: "L4" });
		above.r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await above.r.sweeper.sweep();
		expect(above.gates).toEqual([]);
		expect(posts(above.r)).toHaveLength(1);
		expect(skipLine(above.r)).toContain("위험 L4 > L2");
	});

	test("#reachedNotice ③: in the band but held by the ungated policy too (a failed re-run check): no autoLand, one skipped card", async () => {
		const { r, gates } = bandRig({ risk: "L3" });
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: [...PASSED, failedCheck] }) };
		await r.sweeper.sweep();
		expect(gates).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		expect(skipLine(r)).toContain("재실행 검사 실패 1/2");
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
	});

	test("#reachedNotice ③a: the skipped card names only the ungated reason — no receipt absences before the gate ran", async () => {
		const { r, gates } = bandRig({ risk: "L3" });
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: [...PASSED, failedCheck] }) };
		await r.sweeper.sweep();
		expect(gates).toEqual([]);
		expect(skipLine(r)).toContain("재실행 검사 실패 1/2");
		expect(skipLine(r)).not.toContain("독립 리뷰 없음");
		expect(skipLine(r)).not.toContain("실행 QA 없음");
	});

	test("#resumeGate ④: a review task with a cut-off gate is judged again and its gate restarted; held, one skipped card", async () => {
		const { r, gates, infos } = bandRig(
			{ risk: "L3", gatePending: async () => true },
			{ state: "held", reasons: ["QA 영수증 없음"] },
		);
		inReview(r);
		await r.sweeper.sweep();
		expect(r.evaluations.count).toBe(1); // the checks ran again for the subject
		expect(gates).toHaveLength(1);
		expect(gates[0]?.judgement.reached).toBe(true);
		expect(infos).toContainEqual({ event: "task_gate_resumed", fields: { task: r.row.taskId, state: "held" } });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		expect(skipLine(r)).toContain("QA 영수증 없음");
	});

	test.each<[string, BandOpts]>([
		["gatePending false", { gatePending: async () => false }],
		["autoland.hold 있음", { hold: "코드 롤백(apply 20261119-010000)" }],
		["동결 중", { frozen: true }],
		["원격 host TASK", { host: "wsl" }],
		["밴드 밖(정책에 confident 없음)", { policy: POLICY }],
	])("#resumeGate ⑤: %s → autoLand 0회, 카드 없음", async (_name, opts) => {
		const { r, gates } = bandRig({ ...opts, risk: "L3", gatePending: opts.gatePending ?? (async () => true) });
		inReview(r);
		await r.sweeper.sweep();
		expect(gates).toEqual([]);
		expect(posts(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
	});
	test("#resumeGate ⑥: a review task whose judgement no longer reaches does not restart the gate", async () => {
		const { r, gates } = bandRig({ risk: "L3", gatePending: async () => true });
		inReview(r);
		r.next.value = { ok: true, judgement: reachedJudgement({ reached: false, problems: ["AC-1: 조건"] }) };
		await r.sweeper.sweep();
		expect(r.evaluations.count).toBe(1); // the checks ran again for the subject
		expect(gates).toEqual([]);
		expect(posts(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
	});

	test("property (r61 F1): #resumeGate restarts the gate exactly when the re-judgement reaches", async () => {
		await assertAsyncProp(
			fc.asyncProperty(fc.boolean(), async (reached) => {
				const { r, gates } = bandRig({ risk: "L3", gatePending: async () => true });
				inReview(r);
				r.next.value = {
					ok: true,
					judgement: reachedJudgement({ reached, problems: reached ? [] : ["AC-1: 조건"], checks: PASSED }),
				};
				await r.sweeper.sweep();
				expect(gates).toHaveLength(reached ? 1 : 0);
			}),
		);
	});
});

describe("daemon: sweep, IPC and CLI on a real local worktree", () => {
	let home: TestHome;
	let transport: WaitingDiscordTransport;
	let daemon: Daemon;
	let worktreeRoot: string;
	/** Every argv the daemon handed to herdr (and its timeout), and the agents its fake `agent list` reports (idle). */
	let herdrCalls: string[][];
	let herdrTimeouts: Array<number | undefined>;
	let herdrAgents: string[];
	/** Added to the real time the daemon sees: moves a test past the staleness thresholds. */
	let skew = 0;
	const clock = { now: () => Date.now() + skew };

	beforeEach(async () => {
		skew = 0;
		home = makeHome("jabbu-task-daemon-");
		transport = new WaitingDiscordTransport();
		worktreeRoot = mkdtempSync(join(tmpdir(), "jabbu-task-wt-"));
		herdrCalls = [];
		herdrTimeouts = [];
		herdrAgents = [];
		const sessions = new FakeSessionStore();
		daemon = new Daemon({
			...daemonTestOptions(),
			herdrRun: async (cmd, opts) => {
				herdrCalls.push(cmd);
				herdrTimeouts.push(opts.timeoutMs);
				const agents = herdrAgents.map((name) => ({ name, pane_id: `p-${name}`, agent_status: "idle" }));
				return { code: 0, stdout: JSON.stringify({ result: { agents } }), timedOut: false };
			},
			config: { ...home.config, herdr: {} },
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => undefined, clock, redact }),
			ompVersion: "omp-test 0",
			bootId: "boot",
			taskSweepMs: 0,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		killSpawned();
		home.remove();
		rmSync(worktreeRoot, { recursive: true, force: true });
	});

	/** A git command that must succeed (the task worktree is a real one: the sweep reads its branch diff). */
	function git(cwd: string, ...args: string[]): void {
		const result = Bun.spawnSync(["git", "-C", cwd, ...args]);
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	}

	/** Registers a task whose worktree is what `startTask` leaves: a branch off main opened by the docs commit. */
	function registerWithDocs(done: boolean): TaskRow {
		const acceptance = acceptanceItems(["회전 테스트가 통과한다"]);
		const row = daemon.store.tasks.register({
			title: "t",
			risk: "L1",
			originKey: `discord/ch/${CH}`,
			threadRef: `${CH}:${T1}`,
			host: null,
			repo: join(worktreeRoot, "repo"),
			acceptance,
		});
		herdrAgents.push(row.agent);
		mkdirSync(row.repo);
		git(row.repo, "init", "-q", "-b", "main");
		git(row.repo, "config", "user.name", "t");
		git(row.repo, "config", "user.email", "t@t");
		git(row.repo, "commit", "-q", "--allow-empty", "-m", "init");
		git(row.repo, "worktree", "add", "-q", "-b", row.branch, row.worktree);
		daemon.store.tasks.setBaseSha(
			row.taskId,
			Bun.spawnSync(["git", "-C", row.worktree, "rev-parse", "HEAD"]).stdout.toString().trim(),
		);
		const dir = docsDirOf(row);
		mkdirSync(dir, { recursive: true });
		const meta = {
			taskId: row.taskId,
			hostLabel: "local",
			repo: row.repo,
			worktree: row.worktree,
			branch: row.branch,
			agent: row.agent,
			threadLink: "x",
			registeredAt: row.createdAt,
			timezone: "Asia/Seoul",
		};
		const spec = {
			title: "t",
			risk: "L1" as const,
			goal: "g",
			scope: [],
			exclusions: [],
			acceptance: [],
			repo: row.repo,
		};
		const specText = renderSpec(meta, spec, acceptance);
		writeFileSync(join(dir, "spec.md"), done ? specText.replace("- [ ]", "- [x]") : specText);
		writeFileSync(join(dir, "PROGRESS.md"), renderProgress(row.taskId, Date.now(), "Asia/Seoul"));
		writeFileSync(
			join(dir, "outcome.md"),
			done ? `${renderOutcome(row.taskId)}## AC-1\n- test: bun test → 5 pass\n` : renderOutcome(row.taskId),
		);
		writeFileSync(join(dir, "context.md"), renderContext(meta, { ...spec, acceptance: ["x"] }, "원문"));
		git(row.worktree, "add", "--", `docs/tasks/${row.taskId}`);
		git(row.worktree, "commit", "-q", "-m", `docs(task): ${row.taskId} 4문서`);
		return row;
	}

	test("sweepTasks: nothing while incomplete; once complete exactly one notice and 🔍, then silence", async () => {
		const row = registerWithDocs(false);
		await daemon.sweepTasks();
		// The only platform call is the thread's state word reading the thread name.
		expect(transport.calls).toEqual([{ method: "getChannel", channelId: T1 }]);
		expect(herdrCalls).toContainEqual(["herdr", "agent", "list"]);
		expect(daemon.store.tasks.require(row.taskId).status).toBe("working");

		const dir = docsDirOf(row);
		const spec = join(dir, "spec.md");
		writeFileSync(spec, (await Bun.file(spec).text()).replace("- [ ]", "- [x]"));
		writeFileSync(join(dir, "outcome.md"), `${renderOutcome(row.taskId)}## AC-1\n- test: bun test → 5 pass\n`);
		await daemon.sweepTasks();
		expect(transport.posts((t) => t.includes("Outcome 도달"))).toHaveLength(1);
		expect(transport.posts()[0]).toMatchObject(inThread(T1));
		expect(transport.calls.filter((c) => c.method === "addReaction")).toMatchObject([
			{ channelId: CH, messageId: T1, emoji: "🔍" },
		]);
		expect(daemon.store.tasks.require(row.taskId).status).toBe("review");
		const count = transport.calls.length;
		await daemon.sweepTasks();
		expect(transport.calls).toHaveLength(count);
	});

	test("the sweep bounds its herdr calls at 20s (a wedged herdr stalls one row, not the sweep)", async () => {
		registerWithDocs(false);
		const before = herdrTimeouts.length;
		await daemon.sweepTasks();
		const during = herdrTimeouts.slice(before);
		expect(during.length).toBeGreaterThan(0);
		expect(during.every((timeoutMs) => timeoutMs === SWEEP_HERDR_TIMEOUT_MS)).toBe(true);
		expect(SWEEP_HERDR_TIMEOUT_MS).toBe(20_000);
	});

	test("with herdrBoard.url the daemon's Outcome card links the dashboard diff view of the task", async () => {
		await daemon.stop();
		const sessions = new FakeSessionStore();
		daemon = new Daemon({
			...daemonTestOptions(),
			herdrRun: async () => ({ code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false }),
			config: { ...home.config, herdr: {}, herdrBoard: { url: "https://board.test/", api: "http://127.0.0.1:9" } },
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => undefined, clock, redact }),
			ompVersion: "omp-test 0",
			bootId: "boot",
			taskSweepMs: 0,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
		const row = registerWithDocs(true);
		await daemon.sweepTasks();
		const [card] = transport.posts((t) => t.includes("Outcome 도달"));
		expect(textOf(card)).toContain(`변경 보기: https://board.test/?diff=task%3A${row.taskId}`);
	});

	test("AC-5: a stale task's reminder that herdr took is kept as a remind prompt of its agent", async () => {
		const row = registerWithDocs(false);
		skew = STALE_REMIND_MS + 60_000;
		await daemon.sweepTasks();
		const sent = herdrCalls.find((cmd) => cmd[1] === "agent" && cmd[2] === "prompt" && cmd[3] === row.agent)?.[4];
		expect(sent).toBeString();
		const db = new Database(join(home.dir, "jabbu.db"), { readonly: true });
		try {
			const rows = db.query("SELECT host, agent, kind, preview, origin_key AS originKey FROM herdr_prompts").all();
			expect(rows).toEqual([
				{
					host: "",
					agent: row.agent,
					kind: "remind",
					preview: previewLine(sent ?? "", undefined, HERDR_PROMPT_PREVIEW_CHARS),
					originKey: `discord/ch/${CH}`,
				},
			]);
		} finally {
			db.close();
		}
	});

	test("jabbu-pocket tasks check goes through the daemon; close is human-only and flips the reaction to ✅", async () => {
		const row = registerWithDocs(true);
		const checked = await runMain(home.dir, ["tasks", "check", row.taskId]);
		expect(checked.code).toBe(0);
		const body = JSON.parse(checked.stdout) as { ok: boolean; status: string; actions: string[]; summary: string };
		expect(body).toMatchObject({ ok: true, status: "review", summary: expect.stringContaining("AC 1/1") });
		expect(body.actions).toEqual(["working → review, 🔍", "Outcome notice"]);
		expect(transport.posts((t) => t.includes("Outcome 도달"))).toHaveLength(1);

		const closed = await runMain(home.dir, ["tasks", "close", row.taskId, "--as", "done"]);
		expect(closed.code).toBe(0);
		expect(closed.stderr).toBe("");
		expect(daemon.store.tasks.require(row.taskId)).toMatchObject({ status: "done" });
		const last = transport.calls.filter((c) => c.method === "addReaction").at(-1);
		expect(last).toMatchObject({ channelId: CH, messageId: T1, emoji: "✅" });
	});
});

describe("daemon: herdr off (config without herdr)", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;
	const clock = { now: () => Date.now() };

	beforeEach(() => {
		home = makeHome("jabbu-herdr-off-");
		daemon = undefined;
	});
	afterEach(async () => {
		await daemon?.stop();
		setLocalHerdrBin(undefined);
		home.remove();
	});

	async function boot(config: ConstructorParameters<typeof Daemon>[0]["config"]) {
		const lines: string[] = [];
		const herdrCalls: string[][] = [];
		const sessions = new FakeSessionStore();
		daemon = new Daemon({
			...daemonTestOptions(),
			herdrRun: async (cmd) => {
				herdrCalls.push(cmd);
				return { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false };
			},
			config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			clock,
			log: createLogger({ sink: (line) => void lines.push(line), clock, redact }),
			ompVersion: "omp-test 0",
			bootId: "boot-herdr-off",
			taskSweepMs: 0,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
		return { lines, herdrCalls, daemon };
	}

	test("no TaskSweeper: sweeps never run; a working row at boot warns tasks_orphaned exactly once and stays", async () => {
		const first = await boot(home.config);
		expect(first.lines.filter((l) => l.includes("event=tasks_orphaned"))).toEqual([]);
		expect(first.lines.some((l) => l.includes("event=daemon_ready") && l.includes("herdr=off"))).toBe(true);
		const row = first.daemon.store.tasks.register({
			title: "t",
			risk: "L1",
			originKey: `discord/ch/${CH}`,
			threadRef: `${CH}:${T1}`,
			host: null,
			repo: "/nonexistent/repo",
			acceptance: acceptanceItems(["x"]),
		});
		await first.daemon.stop();

		const second = await boot(home.config);
		await second.daemon.sweepTasks();
		await second.daemon.sweepTasks();
		expect(second.herdrCalls).toEqual([]);
		const orphaned = second.lines.filter((l) => l.includes("event=tasks_orphaned"));
		expect(orphaned).toHaveLength(1);
		expect(orphaned[0]).toContain("count=1");
		expect(second.daemon.store.tasks.require(row.taskId).status).toBe("working");
	});

	test("herdr on: the sweep asks herdr about the working row and daemon_ready says herdr=on", async () => {
		const first = await boot({ ...home.config, herdr: {} });
		expect(first.lines.some((l) => l.includes("event=daemon_ready") && l.includes("herdr=on"))).toBe(true);
		first.daemon.store.tasks.register({
			title: "t",
			risk: "L1",
			originKey: `discord/ch/${CH}`,
			threadRef: `${CH}:${T1}`,
			host: null,
			repo: "/nonexistent/repo",
			acceptance: acceptanceItems(["x"]),
		});
		await first.daemon.sweepTasks();
		expect(first.herdrCalls.length).toBeGreaterThan(0);
		expect(first.lines.filter((l) => l.includes("event=tasks_orphaned"))).toEqual([]);
	});

	test("herdr health: on, each check asks the local herdr server and writes the stamp; off writes nothing", async () => {
		const off = await boot(home.config);
		await off.daemon.checkHerdrHealth();
		expect(off.herdrCalls).toEqual([]);
		expect(existsSync(join(home.dir, "herdr-health"))).toBe(false);
		await off.daemon.stop();

		const on = await boot({ ...home.config, herdr: {} });
		await on.daemon.checkHerdrHealth(); // the fake herdr prints no `status: running` line
		await on.daemon.checkHerdrHealth();
		expect(on.herdrCalls).toEqual([
			["herdr", "status", "server"],
			["herdr", "status", "server"],
		]);
		expect(readFileSync(join(home.dir, "herdr-health"), "utf8")).toMatch(/^ts=\S+ ok=0 fails=2 since=\S+ error=\S+\n$/);
		expect(on.lines.filter((l) => l.includes("event=herdr_health_failed"))).toHaveLength(2);
	});

	test("chat host tools: without herdr the dispatch tool still has taskSpec (headless workers), the same schema as herdr on", async () => {
		const off = await boot(home.config);
		const offTool = off.daemon.hostToolsFor(`discord/dm/${OWNER_DM}`).find((t) => t.name === "jabbu_dispatch");
		expect(JSON.stringify(offTool?.parameters)).toContain("taskSpec");
		await off.daemon.stop();
		const on = await boot({ ...home.config, herdr: {} });
		const onTool = on.daemon.hostToolsFor(`discord/dm/${OWNER_DM}`).find((t) => t.name === "jabbu_dispatch");
		expect(JSON.stringify(onTool?.parameters)).toBe(JSON.stringify(offTool?.parameters));
	});

	test("herdr.bin: the daemon's local herdr calls run that binary", async () => {
		const argvFile = join(home.dir, "herdr-argv");
		const bin = join(home.dir, "fake-herdr");
		writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${argvFile}'\necho '{"result":{"agents":[]}}'\n`, { mode: 0o755 });
		const { daemon: started } = await boot({ ...home.config, herdr: { bin } });
		const row = started.store.tasks.register({
			title: "t",
			risk: "L1",
			originKey: `discord/ch/${CH}`,
			threadRef: `${CH}:${T1}`,
			host: null,
			repo: "/nonexistent/repo",
			acceptance: acceptanceItems(["x"]),
		});
		const tool = started.hostToolsFor(`discord/dm/${OWNER_DM}`).find((t) => t.name === "jabbu_dispatch");
		await tool?.execute({ mode: "worker", name: row.agent }, { signal: new AbortController().signal });
		expect(await Bun.file(argvFile).text()).toBe(`agent read ${row.agent}\n`);
	});
});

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
		const register = (thread: string, host: string | null = null) =>
			ledger.register({
				title: `작업 ${thread}`,
				risk: "L2",
				originKey: `discord/ch/${CH}/t/${thread}`,
				threadRef: `${CH}:${thread}`,
				host,
				repo: "/r/repo",
				acceptance: acceptanceItems(["하나"]),
			});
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
		const r = overlapRig();
		r.paths.set(r.a.taskId, ["src/daemon/daemon.ts"]);
		r.paths.set(r.b.taskId, ["src/daemon/daemon.ts"]);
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
		const remote = r.ledger.register({
			title: "원격",
			risk: "L2",
			originKey: `discord/ch/${CH}/t/${T3}`,
			threadRef: `${CH}:${T3}`,
			host: "remote1",
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나"]),
		});
		r.paths.set(remote.taskId, ["src/daemon/daemon.ts"]);
		r.paths.set(r.a.taskId, ["src/daemon/daemon.ts"]);
		await r.sweeper.sweep();
		expect(r.asked).not.toContain(remote.taskId);
		expect(threadPosts(r)).toHaveLength(0);
	});

	test("AC-4b: a working agent is not prompted (key not recorded) while the threads hear it once; it is prompted once idle", async () => {
		const r = overlapRig();
		r.paths.set(r.a.taskId, ["src/daemon/daemon.ts"]);
		r.paths.set(r.b.taskId, ["src/daemon/daemon.ts"]);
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
		const r = overlapRig();
		r.paths.set(r.a.taskId, ["src/daemon/daemon.ts"]);
		r.paths.set(r.b.taskId, ["src/daemon/daemon.ts"]);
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
		const r = overlapRig();
		r.paths.set(r.a.taskId, ["src/daemon/daemon.ts"]);
		r.paths.set(r.b.taskId, ["src/daemon/daemon.ts"]);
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
		const r = overlapRig();
		r.paths.set(r.a.taskId, ["src/daemon/daemon.ts"]);
		r.paths.set(r.b.taskId, ["src/daemon/daemon.ts"]);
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
		const r = overlapRig();
		r.paths.set(r.a.taskId, ["src/daemon/daemon.ts"]);
		r.paths.set(r.b.taskId, ["src/daemon/daemon.ts"]);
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
				return ledger.register({
					title: `작업 ${seq}`,
					risk: "L2",
					originKey: `discord/ch/${CH}/t/${thread}`,
					threadRef: `${CH}:${thread}`,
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

describe("taskChangedPaths", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	function repoOn(branch: string): string {
		const repo = mkdtempSync(join(tmpdir(), "jabbu-overlap-"));
		roots.push(repo);
		gitFixture(repo, "init", "-q", "-b", branch);
		writeFileSync(join(repo, "README.md"), "hello\n");
		gitFixture(repo, "add", "README.md");
		gitFixture(repo, "commit", "-q", "-m", "init");
		return repo;
	}

	/** On a task branch: one committed file, one modified tracked file, one untracked file, one docs/tasks file. */
	function work(repo: string): void {
		gitFixture(repo, "checkout", "-q", "-b", "task/T-1");
		mkdirSync(join(repo, "src"));
		writeFileSync(join(repo, "src", "a.ts"), "a\n");
		gitFixture(repo, "add", "src/a.ts");
		gitFixture(repo, "commit", "-q", "-m", "a");
		writeFileSync(join(repo, "README.md"), "changed\n");
		writeFileSync(join(repo, "new file.txt"), "n\n");
		mkdirSync(join(repo, "docs", "tasks", "T-1"), { recursive: true });
		writeFileSync(join(repo, "docs", "tasks", "T-1", "PROGRESS.md"), "p\n");
	}

	test("AC-4b: a repository without main falls back to master", async () => {
		const repo = repoOn("master");
		work(repo);
		expect(await taskChangedPaths(repo, realProcessRunner)).toEqual({
			ok: true,
			paths: ["README.md", "new file.txt", "src/a.ts"],
		});
	});

	test("AC-4b: a clone uses origin/HEAD before main or master", async () => {
		const upstream = repoOn("trunk");
		const clone = mkdtempSync(join(tmpdir(), "jabbu-overlap-clone-"));
		roots.push(clone);
		rmSync(clone, { recursive: true, force: true });
		gitFixture(tmpdir(), "clone", "-q", upstream, clone);
		work(clone);
		expect(await taskChangedPaths(clone, realProcessRunner)).toEqual({
			ok: true,
			paths: ["README.md", "new file.txt", "src/a.ts"],
		});
	});

	test("AC-4b: no base branch at all is a failure with a reason", async () => {
		const repo = repoOn("trunk");
		work(repo);
		const result = await taskChangedPaths(repo, realProcessRunner);
		expect(result.ok).toBe(false);
		expect(result.ok === false && result.reason).toBe("no_base_branch");
	});
});

describe("TaskSweeper: the resumed agent's restated line", () => {
	const RESTATED = "로그 회전 / S2 회전 구현 / bun test 통과";
	const MISSING = "⚠️ 재개 뒤 PROGRESS는 갱신됐지만 재개 이해(restated)가 없습니다";
	const texts = (r: Rig): string[] => posts(r).map((post) => textOf(post));
	/** Marks a resume at `at` the way `resumeTask` does, with the `restated` value PROGRESS.md had then. */
	const resumeAt = (r: Rig, at: number, before: string): void => {
		r.ledger.recordNotice(r.row.taskId, `resume:${at}`);
		r.ledger.recordNotice(r.row.taskId, `restated-before:${at}:${restatedHash(before)}`);
	};

	test("a new value is posted once; the same value never again; a changed one once more", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ restated: RESTATED }) };
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([`🔁 재개 이해: ${RESTATED}`]);
		expect(r.ledger.require(r.row.taskId).notices).toHaveProperty(`restated:${restatedHash(RESTATED)}`);
		await r.sweeper.sweep();
		expect(texts(r)).toHaveLength(1);
		r.next.value = { ok: true, judgement: judgement({ restated: "로그 회전 / S3 문서 / guide.md 두 줄" }) };
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([`🔁 재개 이해: ${RESTATED}`, "🔁 재개 이해: 로그 회전 / S3 문서 / guide.md 두 줄"]);
	});

	test("a failed post records nothing and the next sweep posts it", async () => {
		const warns: Array<[string, Record<string, unknown> | undefined]> = [];
		const r = rig({ log: { info() {}, warn: (event, fields) => warns.push([event, fields]) } });
		r.next.value = { ok: true, judgement: judgement({ restated: RESTATED }) };
		r.transport.failNext.createMessage = [new Error("rate_limited")];
		const attempts = () => texts(r).filter((text) => text === `🔁 재개 이해: ${RESTATED}`).length;
		await r.sweeper.sweep();
		expect(attempts()).toBe(1); // the fake records the call it then fails
		expect(Object.keys(r.ledger.require(r.row.taskId).notices).some((key) => key.startsWith("restated:"))).toBe(false);
		expect(
			warns.some(([event, fields]) => event === "task_restated_post_failed" && fields?.task === r.row.taskId),
		).toBe(true);
		await r.sweeper.sweep();
		expect(attempts()).toBe(2);
		expect(r.ledger.require(r.row.taskId).notices).toHaveProperty(`restated:${restatedHash(RESTATED)}`);
		await r.sweeper.sweep();
		expect(attempts()).toBe(2);
	});

	test("PROGRESS updated after a resume without a restated line: one warning per resume", async () => {
		const r = rig();
		const resumed = T0 + 10 * MIN;
		resumeAt(r, resumed, "");
		r.clock.ms = T0 + 20 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 15 * MIN }) };
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([MISSING]);
		expect(r.ledger.require(r.row.taskId).notices).toHaveProperty(`restated-missing:${resumed}`);
		// The next resume is a new chance to write it, and a new warning when it is skipped again.
		const again = T0 + 30 * MIN;
		resumeAt(r, again, "");
		r.clock.ms = T0 + 40 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 35 * MIN }) };
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([MISSING, MISSING]);
	});

	test("restated left as it was before the resume is missing too; a new one is not", async () => {
		const r = rig();
		const OLD = "로그 회전 / S1 / 테스트";
		r.ledger.recordNotice(r.row.taskId, `restated:${restatedHash(OLD)}`); // posted before the resume
		resumeAt(r, T0 + 10 * MIN, OLD);
		r.clock.ms = T0 + 20 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 15 * MIN, restated: OLD }) };
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([MISSING]);

		const fresh = rig();
		resumeAt(fresh, T0 + 10 * MIN, OLD);
		fresh.clock.ms = T0 + 20 * MIN;
		fresh.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 15 * MIN, restated: RESTATED }) };
		await fresh.sweeper.sweep();
		expect(texts(fresh)).toEqual([`🔁 재개 이해: ${RESTATED}`]);
	});

	test("no warning before PROGRESS moves past the resume, or without any resume", async () => {
		const r = rig();
		resumeAt(r, T0 + 10 * MIN, "");
		r.clock.ms = T0 + 20 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 10 * MIN }) };
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([]);

		const never = rig();
		never.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 15 * MIN }) };
		never.clock.ms = T0 + 20 * MIN;
		await never.sweeper.sweep();
		expect(texts(never)).toEqual([]);
	});

	test("a resume known only from the ledger's resume dispatch transition counts too", async () => {
		const r = rig();
		r.ledger.transition(r.row.taskId, "blocked", "bot", "PROGRESS status: blocked");
		r.clock.ms = T0 + 10 * MIN;
		r.ledger.transition(r.row.taskId, "working", "bot", "resume dispatch");
		r.clock.ms = T0 + 20 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 15 * MIN }) };
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([MISSING]);
		expect(r.ledger.require(r.row.taskId).notices).toHaveProperty(`restated-missing:${T0 + 10 * MIN}`);
	});
});

describe("TaskSweeper: one retry prompt before a blocked card", () => {
	const RETRIED = "**사유**: 토큰 없음 (재도전 1회 뒤)";
	const blocked = (over: Partial<TaskJudgement> = {}): TaskEvaluation => ({
		ok: true,
		judgement: judgement({ blocked: true, status: "blocked", blockedReason: "토큰 없음", current: "S2", ...over }),
	});
	const retries = (r: Rig) => r.reminders.filter((text) => text.startsWith(BLOCK_RETRY_HEAD));
	const marks = (r: Rig, prefix: string) =>
		Object.keys(r.ledger.require(r.row.taskId).notices).filter((key) => key.startsWith(prefix));
	const texts = (r: Rig) => posts(r).map((post) => textOf(post));
	/** A block seen at T0 + 5 min gets its retry prompt; herdr then says the agent is working on it. */
	const retriedRig = async (): Promise<Rig> => {
		const r = rig();
		r.clock.ms = T0 + 5 * MIN;
		r.next.value = blocked();
		await r.sweeper.sweep();
		expect(retries(r)).toHaveLength(1);
		r.agent.value = { ok: true, status: "working" };
		return r;
	};
	/** The block went to the owner in this sweep: blocked, 🚧, one card saying the retry came first. */
	const expectRetriedCard = async (r: Rig) => {
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toContain("working → blocked, 🚧");
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(added(r)).toEqual(["🚧"]);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain(RETRIED);
		await r.sweeper.sweep();
		expect(texts(r)).toHaveLength(1);
		expect(added(r)).toEqual(["🚧"]);
		expect(retries(r)).toHaveLength(1);
	};

	test("AC-1: a first block sends exactly one retry prompt and nothing else; the same state again sends nothing", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		r.clock.ms = T0 + 5 * MIN;
		r.next.value = blocked();
		const [first] = await r.sweeper.sweep();
		expect(first?.actions).toEqual(["block retry to agent"]);
		expect(r.reminders).toEqual([`${BLOCK_RETRY_HEAD}\n- blocked_reason: 토큰 없음`]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(reactions(r)).toEqual([]);
		expect(posts(r)).toEqual([]);
		expect(marks(r, "blockretry:")).toEqual([`blockretry:${T0 + 5 * MIN}`]);
		r.clock.ms += 5 * MIN;
		const [second] = await r.sweeper.sweep();
		expect(second?.actions).toEqual(["block retry pending"]);
		expect(r.reminders).toHaveLength(1);
		expect(posts(r)).toEqual([]);
		expect(reactions(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
	});

	test("AC-2 (a): PROGRESS written after the retry with herdr idle → blocked, 🚧 and one card marked as retried", async () => {
		const r = await retriedRig();
		r.clock.ms += 5 * MIN;
		r.next.value = blocked({ updatedAtMs: T0 + 8 * MIN });
		r.agent.value = { ok: true, status: "idle" };
		await expectRetriedCard(r);
		// Written after the retry with herdr neither working nor stopped (unknown) is enough on its own; unwritten is not.
		for (const [updatedAtMs, carded] of [
			[T0, false],
			[T0 + 8 * MIN, true],
		] as const) {
			const other = await retriedRig();
			other.clock.ms += 5 * MIN;
			other.next.value = blocked({ updatedAtMs });
			other.agent.value = { ok: true, status: "unknown" };
			await other.sweeper.sweep();
			expect(posts(other)).toHaveLength(carded ? 1 : 0);
		}
	});

	test("AC-2 (b): herdr gone or blocked → blocked, 🚧 and one card marked as retried", async () => {
		for (const status of ["gone", "blocked"] as const) {
			const r = await retriedRig();
			r.clock.ms += 5 * MIN;
			r.agent.value = { ok: true, status };
			const [result] = await r.sweeper.sweep();
			expect(result?.actions).toContain("working → blocked, 🚧");
			expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
			expect(added(r)).toEqual(["🚧"]);
			expect(texts(r)).toHaveLength(1);
			expect(texts(r)[0]?.split("\n")).toContain(RETRIED);
			await r.sweeper.sweep();
			expect(texts(r)).toHaveLength(1);
		}
	});

	test("AC-2 (c): 30 minutes after the retry the card goes up whatever herdr says, even when herdr cannot be asked", async () => {
		const r = await retriedRig();
		r.next.value = blocked({ updatedAtMs: T0 + 8 * MIN });
		r.clock.ms = T0 + 5 * MIN + BLOCK_RETRY_WAIT_MS - 1;
		await r.sweeper.sweep();
		expect(posts(r)).toEqual([]);
		r.clock.ms = T0 + 5 * MIN + BLOCK_RETRY_WAIT_MS;
		await expectRetriedCard(r);

		// A failed lookup: only the 30 minutes count, a PROGRESS write does not.
		const lost = await retriedRig();
		lost.agent.value = { ok: false, error: "herdr down" };
		lost.next.value = blocked({ updatedAtMs: T0 + 8 * MIN });
		lost.clock.ms = T0 + 10 * MIN;
		await lost.sweeper.sweep();
		expect(posts(lost)).toEqual([]);
		lost.clock.ms = T0 + 5 * MIN + BLOCK_RETRY_WAIT_MS;
		await lost.sweeper.sweep();
		expect(texts(lost)).toHaveLength(1);
		expect(texts(lost)[0]?.split("\n")).toContain(RETRIED);
	});

	test("AC-3: PROGRESS written after the retry while herdr is working, before 30 minutes → no card", async () => {
		const r = await retriedRig();
		const calls = r.statusCalls.count;
		for (const minutes of [10, 20, 34]) {
			r.clock.ms = T0 + minutes * MIN;
			r.next.value = blocked({ updatedAtMs: T0 + (minutes - 1) * MIN, blockedReason: `시도 ${minutes}` });
			await r.sweeper.sweep();
		}
		expect(posts(r)).toEqual([]);
		expect(reactions(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(retries(r)).toHaveLength(1);
		// One herdr question per sweep.
		expect(r.statusCalls.count).toBe(calls + 3);
	});

	test("AC-4: needs_owner from the start goes to the card at once, without a retry", async () => {
		const r = rig();
		r.clock.ms = T0 + 5 * MIN;
		r.next.value = blocked({ needsOwner: true });
		await r.sweeper.sweep();
		expect(r.reminders).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(added(r)).toEqual(["🚧"]);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");
		expect(marks(r, "blockretry:")).toEqual([]);
	});

	test("AC-4: needs_owner written after the retry goes to the card in that sweep, herdr working or not", async () => {
		const r = await retriedRig();
		r.clock.ms += 5 * MIN;
		r.next.value = blocked({ needsOwner: true, updatedAtMs: T0 + 9 * MIN });
		await expectRetriedCard(r);
		expect(r.reminders).toHaveLength(1);
	});

	test("AC-5: back to working after the retry → no card, a blockcleared mark; a new block is retried once more", async () => {
		const r = await retriedRig();
		r.clock.ms += 5 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 9 * MIN }) };
		const [cleared] = await r.sweeper.sweep();
		expect(cleared?.actions).toContain("block cleared after retry");
		expect(marks(r, "blockcleared:")).toEqual([`blockcleared:${T0 + 5 * MIN}`]);
		expect(posts(r)).toEqual([]);
		expect(reactions(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");

		r.clock.ms += 5 * MIN;
		r.next.value = blocked({ updatedAtMs: T0 + 14 * MIN, blockedReason: "다른 벽" });
		await r.sweeper.sweep();
		expect(retries(r)).toHaveLength(2);
		expect(retries(r)[1]).toBe(`${BLOCK_RETRY_HEAD}\n- blocked_reason: 다른 벽`);
		expect(posts(r)).toEqual([]);
		expect(marks(r, "blockretry:")).toHaveLength(2);
	});

	test("AC-6: the fourth block of one resume window goes to the card at once; after resumeTask it is retried again", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		for (let n = 1; n <= BLOCK_RETRY_MAX; n++) {
			r.clock.ms += 5 * MIN;
			r.next.value = blocked();
			await r.sweeper.sweep();
			expect(retries(r)).toHaveLength(n);
			r.clock.ms += 5 * MIN;
			r.next.value = { ok: true, judgement: judgement() };
			await r.sweeper.sweep();
		}
		expect(marks(r, "blockcleared:")).toHaveLength(BLOCK_RETRY_MAX);
		r.clock.ms += 5 * MIN;
		r.next.value = blocked();
		const [capped] = await r.sweeper.sweep();
		expect(capped?.actions).toEqual(["working → blocked, 🚧", "blocked notice"]);
		expect(retries(r)).toHaveLength(BLOCK_RETRY_MAX);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");

		const dispatch: TaskDispatchDeps = {
			ledger: r.ledger,
			secretsDir: "/home/secrets",
			timezone: "Asia/Seoul",
			originKey: `discord/ch/${CH}/t/${T1}`,
			threadRef: () => `${CH}:${T1}`,
			rootText: () => undefined,
			channels: registryOf(new DiscordChannel(r.transport, { ownerUserId: OWNER })),
			now: () => r.clock.ms,
			workspaceDir: "/ws",
			run: async (cmd) => ({
				code: 0,
				stdout: cmd.includes("list")
					? JSON.stringify({ result: { agents: [{ name: r.row.agent, agent_status: "idle" }] } })
					: "{}",
				timedOut: false,
			}),
			log: noop,
		};
		r.clock.ms += 5 * MIN;
		await resumeTask(dispatch, { id: r.row.taskId, task: "다시 해", host: undefined });
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		const before = texts(r).length;
		r.clock.ms += 5 * MIN;
		r.next.value = blocked();
		await r.sweeper.sweep();
		expect(retries(r)).toHaveLength(BLOCK_RETRY_MAX + 1);
		expect(
			texts(r)
				.slice(before)
				.filter((text) => text.startsWith("🚧")),
		).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
	});

	test("AC-7: a failed retry send goes to the card in that sweep, unmarked, and is not sent again next sweep", async () => {
		const sent: string[] = [];
		const r = rig({
			remind: async (_row, text) => {
				sent.push(text);
				return { ok: false, error: "agent_gone" };
			},
		});
		r.clock.ms = T0 + 5 * MIN;
		r.next.value = blocked();
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toEqual(["block retry failed", "working → blocked, 🚧", "blocked notice"]);
		expect(sent.filter((text) => text.startsWith(BLOCK_RETRY_HEAD))).toHaveLength(1);
		expect(marks(r, "blockretry:")).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(added(r)).toEqual(["🚧"]);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
		expect(sent.filter((text) => text.startsWith(BLOCK_RETRY_HEAD))).toHaveLength(1);
		expect(texts(r)).toHaveLength(1);
	});

	// r67 F2: a failed send must not consume one of the 3 retry windows. Three failed sends in one resume
	// window leave the budget untouched, so the fourth block still gets its retry prompt (the old code recorded
	// the mark before the send, so the fourth block went straight to the card with no prompt attempted).
	test("r67 F2: three failed retry sends leave the budget untouched — the fourth block still gets a retry prompt", async () => {
		const sent: string[] = [];
		let failuresLeft = 3;
		const r = rig({
			remind: async (_row, text) => {
				sent.push(text);
				if (failuresLeft > 0) {
					failuresLeft -= 1;
					return { ok: false, error: "agent_gone" };
				}
				return { ok: true };
			},
		});
		const block = async (): Promise<readonly string[] | undefined> => {
			r.next.value = blocked();
			const [result] = await r.sweeper.sweep();
			return result?.actions;
		};
		const unblock = async (): Promise<void> => {
			r.next.value = { ok: true, judgement: judgement({ updatedAtMs: r.clock.ms }) };
			await r.sweeper.sweep();
			expect(r.ledger.require(r.row.taskId).status).toBe("working");
		};
		for (let i = 0; i < 3; i += 1) {
			r.clock.ms = T0 + (5 + i * 10) * MIN;
			expect(await block()).toEqual(["block retry failed", "working → blocked, 🚧", "blocked notice"]);
			expect(marks(r, "blockretry:")).toEqual([]);
			r.clock.ms += 5 * MIN;
			await unblock();
		}
		r.clock.ms = T0 + 40 * MIN;
		expect(await block()).toEqual(["block retry to agent"]);
		expect(sent.filter((text) => text.startsWith(BLOCK_RETRY_HEAD))).toHaveLength(4);
		expect(marks(r, "blockretry:")).toEqual([`blockretry:${T0 + 40 * MIN}`]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(texts(r)).toHaveLength(3);
	});

	test("AC-7: a frozen or owner-paused task goes to the card at once, without a retry", async () => {
		const frozen = rig({ frozen: () => ({ since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" }) });
		const paused = rig();
		paused.ledger.pauseTask(paused.row.taskId);
		for (const r of [frozen, paused]) {
			r.clock.ms = T0 + 5 * MIN;
			r.next.value = blocked();
			await r.sweeper.sweep();
			expect(r.reminders).toEqual([]);
			expect(marks(r, "blockretry:")).toEqual([]);
			expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
			expect(added(r)).toEqual(["🚧"]);
			expect(texts(r)).toHaveLength(1);
			expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");
		}
	});
});

describe("TaskSweeper: r45 F1 — a failed one-shot notice is retried on the next sweep", () => {
	const blocked = (over: Partial<TaskJudgement> = {}): TaskEvaluation => ({
		ok: true,
		judgement: judgement({ blocked: true, status: "blocked", blockedReason: "토큰 없음", current: "S2", ...over }),
	});
	const marks = (r: Rig, prefix: string) =>
		Object.keys(r.ledger.require(r.row.taskId).notices).filter((key) => key.startsWith(prefix));
	const texts = (r: Rig) => posts(r).map((post) => textOf(post));

	test("a failed blocked card records nothing and the next sweep posts it exactly once", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		r.clock.ms = T0 + 5 * MIN;
		r.next.value = blocked();
		await r.sweeper.sweep();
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
			r.clock.ms += 5 * MIN;
			await r.sweeper.sweep();
			expect(passPrompts(r)).toHaveLength(1);
			expect(passMarks(r)).toHaveLength(1);
		}
	});
});

describe("TaskSweeper: a worker that asks in prose and stops (question stop)", () => {
	const SESSION = "/home/u/.omp/agent/sessions/w/2026-11-13.jsonl";
	const UNMET = ["AC-1: outcome.md에 절이 없습니다"];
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
		r.clock.ms = T0 + STALE_REMIND_MS;
		const [result] = await r.sweeper.sweep();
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
		r.clock.ms = T0 + STALE_NOTICE_MS;
		await r.sweeper.sweep();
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
	const texts = (r: Rig) => posts(r).map((post) => textOf(post));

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
		r.clock.ms += 5 * MIN;
		await r.sweeper.sweep();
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

describe("TaskSweeper: [TASK] PR 착지의 카드(AC-18)와 레코드 상태(AC-20)", () => {
	const POLICY: AutoLandPolicy = { repos: ["/r/repo"], maxRisk: "L2" };
	const BAND_POLICY: AutoLandPolicy = {
		...POLICY,
		review: { model: "review-model", timeoutMs: 60_000, confident: { maxRisk: "L3", minConfidence: 0.8 } },
	};
	const PASSED = [{ id: "AC-2", signal: 'command ["bun","test"]', ok: true, detail: "exit 0" }];
	const URL = "https://github.com/acme/widgets/pull/7";
	const PR_OPEN: TaskLandOutcome = { state: "pr-open", url: URL };
	const REWORK: TaskLandOutcome = { state: "rework", reason: "CI 실패: test" };
	const header = (post: Post | undefined): string => embedOf(post)?.title ?? "";
	const hasButton = (post: Post | undefined): boolean => JSON.stringify(post?.components ?? []).includes("custom_id");
	const everyText = (post: Post | undefined): string => `${textOf(post)}\n${JSON.stringify(post?.embeds ?? [])}`;

	function autoRig(landed: TaskLandOutcome) {
		const calls = { autoLand: 0 };
		const r = rig({
			autoLandPolicy: () => POLICY,
			repoMatches: async () => true,
			autoLand: async () => {
				calls.autoLand += 1;
				return landed;
			},
		});
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		return { r, calls };
	}

	test("AC-18 taskLandNote는 pr-open·rework를 포함한 모든 결과 상태에 문구를 돌려주고, pr 상태 문구는 ff 머지·push origin을 말하지 않는다", () => {
		const outcomes: TaskLandOutcome[] = [
			{ state: "landed", baseBranch: "main", sha: "a".repeat(40), pushed: "origin/main", notes: [] },
			{ state: "merged-not-pushed", baseBranch: "main", sha: "a".repeat(40), reason: "거부", notes: [] },
			{ state: "handoff", reason: "worktree 없음" },
			{ state: "blocked", reason: "누출 검사 실패" },
			{ state: "in_flight" },
			{ state: "not_accepted" },
			{ state: "gating" },
			{ state: "held", reasons: ["동결 중"] },
			PR_OPEN,
			REWORK,
		];
		for (const outcome of outcomes) {
			expect(taskLandNote(outcome).trim().length).toBeGreaterThan(0);
		}
		expect(taskLandNote(PR_OPEN)).toContain(URL);
		expect(taskLandNote(REWORK)).toContain("CI 실패: test");
		for (const outcome of [PR_OPEN, REWORK]) {
			expect(taskLandNote(outcome)).not.toMatch(/ff merge|ff 머지|push origin/);
		}
	});

	test("AC-18 pr 모드 도달 카드는 ff 머지·push 문구 없이 PR 문구를 쓰고, ff 모드 카드는 그대로다", async () => {
		const pr = rig({ landsViaPr: async () => true });
		pr.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await pr.sweeper.sweep();
		const ff = rig({ landsViaPr: async () => false });
		ff.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await ff.sweeper.sweep();
		expect(posts(pr)).toHaveLength(1);
		expect(everyText(posts(pr)[0])).not.toMatch(/ff merge|ff 머지|push|close→merge/);
		expect(everyText(posts(pr)[0])).toContain("PR");
		expect(hasButton(posts(pr)[0])).toBe(true);
		expect(everyText(posts(ff)[0])).toContain("ff merge");
		expect(everyText(posts(ff)[0])).toContain("push");
	});

	test("AC-18 pr-open: 자동 머지 카드(🔄 자동 머지 · PR 열림) 한 번, 버튼·질문 없음, 다음 틱은 카드를 더 올리지 않는다", async () => {
		const { r, calls } = autoRig(PR_OPEN);
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		const card = posts(r)[0];
		expect(header(card)).toBe("🔄 자동 머지 · PR 열림 · 로그 회전");
		expect(hasButton(card)).toBe(false);
		expect(everyText(card)).toContain(URL);
		expect(everyText(card)).not.toContain("*질문*");
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(calls.autoLand).toBe(1);
		expect(posts(r)).toHaveLength(1);
	});

	test("AC-18 rework: 스위퍼 #reachedNotice는 스레드에 카드를 올리지 않는다(워커 반송은 코어가 알린다)", async () => {
		const { r, calls } = autoRig(REWORK);
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toContain("auto-merge rework");
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(0);
		await r.sweeper.sweep();
		expect(calls.autoLand).toBe(1);
		expect(posts(r)).toHaveLength(0);
	});

	test("AC-18 게이트 ended rework: 새 카드 없이 gating 카드의 버튼만 빠지고 줄이 반송 문구로 바뀐다", async () => {
		const r = rig(
			{
				autoLandPolicy: () => BAND_POLICY,
				repoMatches: async () => true,
				autoLand: async (_row, gate) => {
					const card = await gate?.gating();
					await gate?.ended({ gate: null, blockers: [], landed: REWORK }, card);
					return { state: "gating" };
				},
			},
			{ risk: "L3" },
		);
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await r.sweeper.sweep();
		// The running card is the only post; its button is gone and the running line is the rework line.
		expect(posts(r)).toHaveLength(1);
		expect(hasButton(posts(r)[0])).toBe(true);
		const edits = r.transport.calls.filter((c) => c.method === "editMessage");
		expect(edits).toHaveLength(1);
		const edit = edits[0] as Extract<FakeDiscordCall, { method: "editMessage" }>;
		expect(edit.components).toEqual([]);
		expect(JSON.stringify(edit.embeds)).toContain(taskLandNote(REWORK));
		expect(JSON.stringify(edit.embeds)).not.toContain("자동 머지 완료");
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
	});

	test("AC-18 게이트 ended stopped: 새 카드 없이 gating 카드의 버튼만 빠지고 줄이 중단 문구로 바뀐다", async () => {
		const r = rig(
			{
				autoLandPolicy: () => BAND_POLICY,
				repoMatches: async () => true,
				autoLand: async (_row, gate) => {
					const card = await gate?.gating();
					await gate?.ended({ gate: null, blockers: [GATE_STALE_REASON] }, card);
					return { state: "gating" };
				},
			},
			{ risk: "L3" },
		);
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await r.sweeper.sweep();
		// The running card is the only post; its button is gone and the running line is the stop reason.
		expect(posts(r)).toHaveLength(1);
		expect(hasButton(posts(r)[0])).toBe(true);
		const edits = r.transport.calls.filter((c) => c.method === "editMessage");
		expect(edits).toHaveLength(1);
		const edit = edits[0] as Extract<FakeDiscordCall, { method: "editMessage" }>;
		expect(edit.components).toEqual([]);
		expect(JSON.stringify(edit.embeds)).toContain(GATE_STALE_REASON);
		expect(JSON.stringify(edit.embeds)).not.toContain(GATE_RUNNING_LINE);
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
	});

	const OTHER_STATES = ["blocked", "held", "rework"] as const;
	const SHA = "a".repeat(40);

	/** A review task of `rig` whose `land_json` is `state`; returns the sweep's PR poll calls. */
	function landed(
		state: "active" | "blocked" | "held" | "rework",
		over: Parameters<typeof rig>[1] = {},
		deps: Parameters<typeof rig>[0] = {},
	) {
		const polls: string[] = [];
		const gates = { pending: 0, autoLand: 0 };
		const r = rig(
			{
				pollTaskPrLand: async (row) => {
					polls.push(row.taskId);
				},
				gatePending: async () => {
					gates.pending += 1;
					return true;
				},
				autoLand: async () => {
					gates.autoLand += 1;
					return { state: "handoff", reason: "x" };
				},
				...deps,
			},
			over,
		);
		r.ledger.transition(r.row.taskId, "review", "bot", "outcome reached AC 2/2");
		r.ledger.setLand(r.row.taskId, {
			mode: "pr",
			state,
			requestedBy: "auto",
			sha: SHA,
			baseBranch: "main",
			prLand: { branch: r.row.branch, step: "pr-created", number: 7, url: URL, slug: "acme/widgets", pushedSha: SHA },
		});
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		return { r, polls, gates };
	}

	const reAlerts = (r: Rig) => posts(r).filter((post) => textOf(post).includes("리뷰 대기"));

	test.each(OTHER_STATES)(
		"AC-20 레코드 상태 %s: 스위퍼는 폴링하지 않고 24시간 재알림은 평소대로 나간다",
		async (state) => {
			const { r, polls } = landed(state);
			await r.sweeper.sweep();
			expect(polls).toEqual([]);
			expect(reAlerts(r)).toHaveLength(0);
			r.clock.ms = T0 + REVIEW_REALERT_MS + 3 * MIN;
			const [result] = await r.sweeper.sweep();
			expect(result?.actions).toEqual(["review re-alert"]);
			expect(reAlerts(r)).toHaveLength(1);
			r.clock.ms = T0 + REVIEW_REALERT_MS + 6 * MIN;
			await r.sweeper.sweep();
			expect(polls).toEqual([]);
			expect(reAlerts(r)).toHaveLength(1);
			expect(r.ledger.require(r.row.taskId).land?.state).toBe(state);
		},
	);

	test("AC-20 레코드 상태 active: 재알림 없이 틱마다 poll만 부른다", async () => {
		const { r, polls } = landed("active");
		await r.sweeper.sweep();
		r.clock.ms = T0 + REVIEW_REALERT_MS + 3 * MIN;
		const [result] = await r.sweeper.sweep();
		expect(result).toMatchObject({ actions: ["pr land poll"], summary: "PR 착지 진행 중" });
		r.clock.ms = T0 + 3 * REVIEW_REALERT_MS;
		await r.sweeper.sweep();
		expect(polls).toEqual([r.row.taskId, r.row.taskId, r.row.taskId]);
		expect(posts(r)).toHaveLength(0);
	});

	test.each(["active", ...OTHER_STATES] as const)(
		"AC-20 레코드 상태 %s: land가 있는 로컬 L3(확신도 밴드) TASK는 gatePending이 참이어도 게이트를 다시 띄우지 않는다",
		async (state) => {
			const { r, gates, polls } = landed(
				state,
				{ risk: "L3" },
				{ autoLandPolicy: () => BAND_POLICY, repoMatches: async () => true },
			);
			await r.sweeper.sweep();
			r.clock.ms = T0 + REVIEW_REALERT_MS + 3 * MIN;
			await r.sweeper.sweep();
			expect(gates).toEqual({ pending: 0, autoLand: 0 });
			// `active` only has the PR read (once per tick); the other states are left alone.
			expect(polls).toHaveLength(state === "active" ? 2 : 0);
			expect(r.evaluations.count).toBe(0);
		},
	);

	test("AC-20 레코드 상태 없음(land null): 같은 L3 TASK는 게이트 재개를 평소대로 묻는다(위 시험의 대조)", async () => {
		const { r, gates } = landed(
			"active",
			{ risk: "L3" },
			{ autoLandPolicy: () => BAND_POLICY, repoMatches: async () => true },
		);
		r.ledger.setLand(r.row.taskId, null);
		await r.sweeper.sweep();
		expect(gates.pending).toBe(1);
		expect(gates.autoLand).toBe(1);
	});
});

describe("TaskSweeper: 원격 pr TASK의 repoMatched(AC-11f)", () => {
	const PASSED = [{ id: "AC-2", signal: 'command ["bun","test"]', ok: true, detail: "exit 0" }];
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	function repoDir(): string {
		const repo = mkdtempSync(join(tmpdir(), "jabbu-remote-pr-"));
		roots.push(repo);
		gitFixture(repo, "init", "-q", "-b", "main");
		writeFileSync(join(repo, "README.md"), "hello\n");
		gitFixture(repo, "add", "README.md");
		gitFixture(repo, "commit", "-q", "-m", "init");
		return repo;
	}

	/** The sweeper's own `landsViaPr`/`repoMatches` (the daemon's functions) over a config whose `remotes.wsl` is the task's repository `/r/repo`. */
	function remoteRig(
		mode: "pr" | "ff",
		localRepo: string,
		repos: string[],
		task: Parameters<typeof rig>[1] = {},
		band = false,
	) {
		const config = {
			dispatchHosts: { wsl: { ssh: "wsl-ssh", workDir: "/w" } },
			lanes: { land: { [localRepo]: { mode, remotes: { wsl: "/r/repo" } } } },
		};
		const landed = { autoLand: 0 };
		const r = rig(
			{
				autoLandPolicy: (): AutoLandPolicy => ({
					repos,
					maxRisk: "L2",
					...(band
						? { review: { model: "review-model", timeoutMs: 60_000, confident: { maxRisk: "L3", minConfidence: 0.8 } } }
						: {}),
				}),
				landsViaPr: (row) => landsViaPr(config, row),
				repoMatches: (row, list) => repoMatchesTask(config, row, list),
				autoLand: async () => {
					landed.autoLand += 1;
					return { state: "handoff", reason: "x" };
				},
			},
			{ host: "wsl", ...task },
		);
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		return { r, landed };
	}

	const everything = (r: Rig): string => JSON.stringify(posts(r));

	test("원격 pr: repos 안의 localRepo면 스위퍼 카드에 '저장소가 taskAutoLand.repos 밖'도 '원격 호스트'도 없고 autoLand가 불린다", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("pr", local, [local]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(1);
		expect(everything(r)).not.toContain("저장소가 taskAutoLand.repos 밖");
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 pr: repos 밖의 localRepo면 스위퍼 카드가 '저장소가 taskAutoLand.repos 밖'으로 막고 autoLand는 0회", async () => {
		const local = repoDir();
		const other = repoDir();
		const { r, landed } = remoteRig("pr", local, [other]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("저장소가 taskAutoLand.repos 밖");
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 pr: 비교 대상은 원격 경로(/r/repo)가 아니라 localRepo다 — 원격 경로가 repos에 있어도 localRepo가 밖이면 막힌다", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("pr", local, ["/r/repo"]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("저장소가 taskAutoLand.repos 밖");
	});

	test("원격 pr 대조: ff 모드 원격 TASK는 repos 안이어도 '원격 호스트' 사유로 막힌다(저장소 사유는 없다)", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("ff", local, [local]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("원격 호스트(wsl) TASK");
		expect(everything(r)).not.toContain("저장소가 taskAutoLand.repos 밖");
	});

	test("원격 pr 밴드(L3): 확신도 밴드 위험이면 repos 안·pr 모드여도 스위퍼 카드는 '원격 호스트' 사유로 막고 autoLand는 0회", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("pr", local, [local], { risk: "L3" }, true);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("원격 호스트(wsl) TASK");
		expect(everything(r)).not.toContain("저장소가 taskAutoLand.repos 밖");
		expect(posts(r)).toHaveLength(1);
	});
});

describe("TaskSweeper: r53 F1 — a manually resumed task announces its re-reach", () => {
	const POLICY = { repos: ["/r/repo"], maxRisk: "L2" as const };
	const PASSED = [{ id: "AC-2", signal: 'command ["bun","test"]', ok: true, detail: "exit 0" }];

	function resumedRig() {
		let autoLands = 0;
		const r = rig({
			autoLandPolicy: () => POLICY,
			repoMatches: async () => true,
			autoLand: async () => {
				autoLands += 1;
				return { state: "handoff", reason: "첫 도달" };
			},
		});
		const resume = () => {
			// What resumeTask does on a manual resume: review → working, plus a `resume:` mark.
			r.ledger.transition(r.row.taskId, "working", "bot", "resume dispatch");
			r.ledger.recordNotice(r.row.taskId, `resume:${r.clock.ms}`);
		};
		return { r, resume, autoLands: () => autoLands };
	}

	test("수동 재개(review → working) 뒤 같은 reachKey로 다시 도달하면 reached 카드가 다시 나가고 autoLand가 다시 불린다", async () => {
		// The auto-land gate refuses a check-less judgement ("재실행 검사 없음"), so the autoLand call is observed
		// with one passing check; the resume escape itself is key-agnostic — the same key re-reaches either way.
		const { r, resume, autoLands } = resumedRig();
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(autoLands()).toBe(1);
		const cards = posts(r).length;
		resume();
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(autoLands()).toBe(2);
		expect(posts(r)).toHaveLength(cards + 1);
		// A further sweep over the reviewed task announces nothing more.
		await r.sweeper.sweep();
		expect(autoLands()).toBe(2);
		expect(posts(r)).toHaveLength(cards + 1);
	});

	test("검사 없는 TASK도 같다: 재개 뒤 같은 키 재도달에 reached 카드가 다시 나간다(autoLand는 설계상 0회)", async () => {
		const { r, resume, autoLands } = resumedRig();
		r.next.value = { ok: true, judgement: reachedJudgement() };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		expect(autoLands()).toBe(0);
		resume();
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(2);
		expect(autoLands()).toBe(0);
	});
});
