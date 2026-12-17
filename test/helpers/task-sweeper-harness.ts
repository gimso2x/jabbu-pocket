import { Database } from "bun:sqlite";
import { DiscordChannel } from "../../src/discord/channel";
import type { WorkerAgentStatusResult } from "../../src/dispatch/worker-status";
import type { LastAnswer } from "../../src/omp/session-tail";
import type { AutoLandPolicy } from "../../src/tasks/auto-land-policy";
import type { TaskJudgement } from "../../src/tasks/checker";
import type { TaskDispatchDeps } from "../../src/tasks/dispatch";
import { acceptanceItems } from "../../src/tasks/docs";
import type { TaskEvaluation } from "../../src/tasks/evaluate";
import type { TaskLandOutcome } from "../../src/tasks/land";
import { TaskLedger, type TaskRow } from "../../src/tasks/ledger";
import { buildAgentWaitingCard } from "../../src/tasks/notify";
import { type TaskCheckResult, type TaskSweepDeps, TaskSweeper } from "../../src/tasks/sweeper";
import { localIso } from "../../src/time";
import { OWNER } from "./bot-home";
import { registryOf } from "./channels";
import { type FakeDiscordCall, FakeDiscordTransport } from "./discord-fake-transport";
import { useTempDirs } from "./tracked-temp-dir";

export const tempDir = useTempDirs();
export const formatAgentWaitingNotice = (...args: Parameters<typeof buildAgentWaitingCard>): string =>
	buildAgentWaitingCard(...args).text;

/** The server channel the tasks' threads live in, and the thread (starter message) ids of three tasks. */
export const CH = "300000000000000001";
export const T1 = "400000000000000001";
export const T2 = "400000000000000002";
export const T3 = "400000000000000003";
/** Where a task thread's post lands on Discord: the channel, as a reply to the thread's message. */
export const inThread = (thread: string) => ({ channelId: CH, messageReference: { messageId: thread } });

export const T0 = Date.parse("2026-10-26T06:00:00Z");
export const MIN = 60_000;
export const noop = { info() {}, warn() {} };
/** An owner freeze as `frozen` reports it. */
export const FREEZE = { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" };
export type Freeze = typeof FREEZE | undefined;

/** Registers an L2 task on `/r/repo` in the thread `thread` of `CH`; `over` changes any other field. */
export function registerTask(
	ledger: TaskLedger,
	thread: string,
	over: Partial<Parameters<TaskLedger["register"]>[0]> = {},
): TaskRow {
	return ledger.register({
		title: "로그 회전",
		risk: "L2",
		originKey: `discord/ch/${CH}/t/${thread}`,
		threadRef: `${CH}:${thread}`,
		host: null,
		repo: "/r/repo",
		acceptance: acceptanceItems(["하나", "둘"]),
		...over,
	});
}

export function judgement(over: Partial<TaskJudgement> = {}): TaskJudgement {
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

/** One unmet condition the evaluator reports. */
export const UNMET = ["AC-1: outcome.md에 절이 없습니다"];

export const SUMMARY = ["로그 파일이 10MB를 넘으면 회전합니다.", "bun test 5 pass 0 fail, 스펙 밖 예외 없음."];

export const reachedJudgement = (over: Partial<TaskJudgement> = {}): TaskJudgement =>
	judgement({
		reached: true,
		acChecked: 2,
		evidence: { "AC-1": ["commit abc1234 feat"], "AC-2": ["test bun test → 5 pass"] },
		summary: SUMMARY,
		...over,
	});

/** The text of the first Outcome card a fresh rig posts for `over`. */
export async function reachedCard(over: Partial<TaskJudgement> = {}): Promise<string> {
	const r = rig();
	await r.sweep({ judgement: reachedJudgement(over) });
	return textOf(posts(r)[0]);
}

export interface Rig {
	sweeper: TaskSweeper;
	/**
	 * One sweep after the steps before it: `at` sets the clock, `after` moves it on, and `judgement` (or a whole
	 * evaluation as `next`) is what the evaluator answers from then on.
	 */
	sweep(step: {
		at?: number;
		after?: number;
		judgement?: TaskJudgement;
		next?: TaskEvaluation;
	}): Promise<TaskCheckResult[]>;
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
	agent: { value: WorkerAgentStatusResult };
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

export function rig(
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
			| "landKind"
			| "evaluate"
			| "recordClosed"
		>
	> = {},
	task: Partial<Pick<TaskRow, "host" | "risk" | "runtime">> & { workerModel?: string } = {},
): Rig {
	const clock = { ms: T0 };
	const db = new Database(":memory:", { strict: true });
	const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => clock.ms } });
	const row = registerTask(ledger, T1, {
		risk: task.risk ?? "L2",
		host: task.host ?? null,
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
	const agent: { value: WorkerAgentStatusResult } = { value: { ok: true, status: "idle" } };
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
	const sweeper = new TaskSweeper(deps);
	return {
		sweeper,
		sweep: (step) => {
			clock.ms = (step.at ?? clock.ms) + (step.after ?? 0);
			if (step.judgement !== undefined) next.value = { ok: true, judgement: step.judgement };
			if (step.next !== undefined) next.value = step.next;
			return sweeper.sweep();
		},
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

export type Post = Extract<FakeDiscordCall, { method: "createMessage" }>;
export const postsOf = (transport: FakeDiscordTransport): Post[] =>
	transport.calls.filter((c): c is Post => c.method === "createMessage");
export const posts = (r: Rig) => postsOf(r.transport);
/** A post's message text (Discord `content`); a card's body and fields are in its embed. */
export const textOf = (post: Post | undefined): string => post?.content ?? "";
export const embedOf = (post: Post | undefined) =>
	(post?.embeds?.[0] as { title?: string; description?: string; fields?: Array<{ name: string; value: string }> }) ??
	undefined;
export const reactions = (r: Rig) =>
	r.transport.calls.filter((c) => c.method === "addReaction" || c.method === "removeReaction");
export const added = (r: Rig) => r.transport.calls.flatMap((c) => (c.method === "addReaction" ? [c.emoji] : []));
export const texts = (r: Rig): string[] => posts(r).map((post) => textOf(post));
export const header = (post: Post | undefined): string => embedOf(post)?.title ?? "";
export const marks = (r: Rig, prefix: string) =>
	Object.keys(r.ledger.require(r.row.taskId).notices).filter((key) => key.startsWith(prefix));
/** A worker block the agent may still clear itself: no owner needed unless `over` says so. */
export const blocked = (over: Partial<TaskJudgement> = {}): TaskEvaluation => ({
	ok: true,
	judgement: judgement({ blocked: true, status: "blocked", blockedReason: "토큰 없음", current: "S2", ...over }),
});

export const POLICY: AutoLandPolicy = { repos: ["/r/repo"], maxRisk: "L2" };
export const BAND_POLICY: AutoLandPolicy = {
	...POLICY,
	review: { model: "review-model", timeoutMs: 60_000, confident: { maxRisk: "L3", minConfidence: 0.8 } },
};
export const PASSED = [{ id: "AC-2", signal: 'command ["bun","test"]', ok: true, detail: "exit 0" }];
export const failedCheck = { id: "AC-2", signal: 'command ["bun","test"]', ok: false, detail: "exit 1" };
export const HANDOFF: TaskLandOutcome = { state: "handoff", reason: "재판정 문제" };

/** `resumeTask` deps on the rig's ledger and thread; herdr lists the task's agent idle, and `herdr` gets every argv. */
export function resumeDeps(r: Rig, herdr: string[][] = []): TaskDispatchDeps {
	return {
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
			return { code: 0, stdout: cmd.includes("list") ? JSON.stringify({ result: { agents } }) : "{}", timedOut: false };
		},
		log: noop,
	};
}
