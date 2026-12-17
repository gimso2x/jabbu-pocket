import { createHash } from "node:crypto";
import type { ChannelRegistry } from "../channel/registry";
import { WORKER_INTERRUPT_WAIT_MS, type WorkerAgentStatusResult } from "../dispatch/worker-status";
import { confidentBand } from "../lanes/land";
import { type LastAnswer, questionOf } from "../omp/session-tail";
import type { FreezeState } from "../ops/freeze";
import type { AutoLandPolicy } from "./auto-land-policy";
import type { TaskCheckRunner } from "./check-runner";
import type { TaskJudgement } from "./checker";
import { digest, summarizeJudgement } from "./checker";
import { ledgerTaskChecks, type TaskCheckCache, type TaskEvaluation } from "./evaluate";
import type { TaskGateHooks } from "./gate";
import { gateCardHooks } from "./gate-cards";
import type { TaskLandOutcome } from "./land";
import type { TaskLedger, TaskRow } from "./ledger";
import { TaskTransitionError, taskPausedAt } from "./ledger";
import {
	agyLimitLine,
	autoLandBlockers,
	buildAgentQuestionCard,
	buildAgentWaitingCard,
	buildAgyLimitCard,
	buildAutoLandCard,
	buildBlockedCard,
	buildLostCard,
	buildNudgeLimitCard,
	buildReachedCard,
	buildReviewWaitingCard,
	formatReadFailureNotice,
	formatSpecChangedNotice,
	formatStaleNotice,
	formatWorkingSilentNotice,
	NO_EVIDENCE_LINE,
	NUDGE_MAX,
	postToThread,
	type ReachedAutoLandNote,
	setStatusReaction,
	type TaskCard,
	type TaskChatLog,
	taskLandNote,
	unmetLines,
} from "./notify";
import { silenceFallback } from "./owner-silence";
import { effectiveStalenessAge, TASK_DOCS_PREFIX } from "./progress-evidence";
import { insideWorktree } from "./records";
import { RemoteJudgeClock } from "./remote-judge";
import { restatedHash } from "./resume-check";
import {
	agyLimitHeld,
	blockedNoticeKey,
	blockRetriesSince,
	lastResumeAt,
	nudgeBase,
	nudgesSince,
	pendingBlockRetry,
} from "./sweeper-notices";
import { logReworkDefer, type ReworkTipDeps, reachAnnounced, recordReached, reworkTip } from "./sweeper-rework";
import { agyModelOf } from "./worker-tier";

/** Sweep cadence of the daemon. */
export const TASK_SWEEP_MS = 60_000;
/** PROGRESS.md untouched this long → the agent gets a reminder (once per interval). */
export const STALE_REMIND_MS = 30 * 60_000;
/** ... and this long → the task thread is told once. */
export const STALE_NOTICE_MS = 2 * 60 * 60_000;
/**
 * A herdr-working agent gets no reminder, so a hung or looping worker would stay silent until the 2-hour notice: this
 * long without a PROGRESS.md update while working, the thread is told once earlier with the screen tail (dori `STALLED`).
 */
export const WORKING_SILENT_NOTICE_MS = 45 * 60_000;
/** A task left in review this long is brought up to the owner again, once per interval. */
export const REVIEW_REALERT_MS = 24 * 60 * 60_000;
/** A task unreadable this long (since its first failed read) tells the thread once. */
export const READ_FAILURE_NOTICE_MS = 15 * 60_000;
const NUDGE_HEAD =
	"Outcome 판정이 아직 미도달입니다. 아래를 채우거나, 진행할 수 없으면 PROGRESS.md status를 blocked로 바꾸고 사유를 적으세요.";
/** The prompt a block gets once before it reaches the owner (the worker's `blocked_reason` follows as one line). */
export const BLOCK_RETRY_HEAD =
	"막힘으로 보고하기 전에 한 번 더: 지금까지와 다른 접근을 하나 이상 시도하라. 풀리면 `status: working`으로 돌려 이어 가라. 그래도 막히면 시도한 것 2가지와 결과를 `blocked_reason`에 적고 `updated`를 고친 뒤 멈춰라. 승인·자격증명·실계정·오너만 정할 범위 선택이 원인이면 시도하지 말고 `needs_owner: yes`를 쓰고 `updated`를 고쳐라.";
/** Sent once per block and HEAD when every `[check: …]` passes while PROGRESS still says blocked (records mode: no docs commit). */
export const blockedChecksPassHead = (recordsInRepo: boolean): string =>
	`jabbu가 이 HEAD에서 수락기준 \`[check: …]\`를 다시 돌렸고 모두 통과했다. 막힌 원인이 검사 환경(명령을 못 찾음 등)이었다면 해소됐으니 PROGRESS.md를 \`status: working\`(끝났으면 완료 상태)으로 돌리고 \`updated\`를 고쳐 ${recordsInRepo ? "docs만 커밋하라" : "저장하라(기록 문서는 커밋하지 않는다)"}. 다른 이유로 막혔다면 그대로 두라.`;
/** Retry prompts per resume window (since the latest resume, else the registration); a block past it goes to the owner. */
export const BLOCK_RETRY_MAX = 3;
/** After a retry prompt a block still standing this long goes to the owner, whatever herdr says. */
export const BLOCK_RETRY_WAIT_MS = 30 * 60_000;

/** Shared paths an overlap notice names before it counts the rest. */
const OVERLAP_PATHS_SHOWN = 5;

export interface TaskSweepDeps extends ReworkTipDeps {
	ledger: TaskLedger;
	/** Judges a task; `checks` is the sweeper's check-result cache, to hand to `evaluateTask` so checks run. */
	evaluate(row: TaskRow, checks: TaskCheckCache): Promise<TaskEvaluation>;
	recordClosed?(): Promise<void>; // retries the final records commit of recently closed tasks (not `listActive`)
	afterSweep?(): Promise<void>; // runs once the tasks are judged (the threads' state words); must not throw
	/** Freeze switch (`<home>/FROZEN`): while it returns a state no reminder is sent to the agent. */
	frozen?: () => FreezeState | undefined;
	/**
	 * Sends a prompt to the task's herdr agent. `unconfirmed`: herdr took the prompt but saw no start (it may have
	 * landed), so the sweep counts it as sent rather than repeating it next sweep.
	 */
	remind(row: TaskRow, text: string): Promise<{ ok: boolean; error?: string; unconfirmed?: boolean }>;
	/** What herdr says the task's agent is doing: working/blocked defer the reminder, gone posts the LOST notice. */
	agentStatus(row: TaskRow): Promise<WorkerAgentStatusResult>;
	/** One shared `herdr agent list` per sweep (a failed batch falls back to `agentStatus` per task). */
	agentStatuses?(rows: readonly TaskRow[]): Promise<ReadonlyMap<string, WorkerAgentStatusResult>>;
	/** The agent's screen tail (`herdr agent read`), read only for a wait notice that is about to be posted. */
	readAgent(row: TaskRow): Promise<{ ok: boolean; output?: string; error?: string }>;
	/**
	 * The last assistant answer in the agent's omp session file (herdr's `sessionPath`), asked only while herdr says
	 * idle or done, once per task per sweep: `undefined` when none is within the byte cap; throws when the file cannot
	 * be read. Absent = no question check.
	 */
	lastAnswer?(row: TaskRow, sessionPath: string): Promise<LastAnswer | undefined>;
	channels: ChannelRegistry;
	/** The daemon's check queue: told each sweep which tasks still count, so a closed task's checks are cancelled. */
	checkRunner?: Pick<TaskCheckRunner, "retain">;
	/** The remote tasks' check queue (same contract as `checkRunner`). */
	remoteCheckRunner?: Pick<TaskCheckRunner, "retain">;
	/** The task's herdr board card link for the reached/blocked/stale notices; absent → no board footer. */
	boardLink?(row: TaskRow): Promise<string | undefined>;
	/** The dashboard's diff view of the task for the reached card; absent or undefined → no `변경 보기:` line. */
	diffLink?(row: TaskRow): string | undefined;
	/** Live `taskAutoLand` (maxRisk defaulted); `undefined` (or absent) → every reached task gets the 머지 question. */
	autoLandPolicy?(): AutoLandPolicy | undefined;
	/** Whether a task's repository (for a task on a host: its local clone, when it lands through a PR) shares its git common directory with one of `repos`. */
	repoMatches?(row: TaskRow, repos: readonly string[]): Promise<boolean>;
	/**
	 * Files a local task changes (`taskChangedPaths`), for the overlap check between active tasks of one repository;
	 * `undefined` leaves the task out of this sweep's check. Never asked for a remote task. Absent = no overlap check.
	 * The daemon's dep caches a task's answer while its (HEAD, index) stands, so repeated reads are cheap.
	 */
	changedPaths?(row: TaskRow): Promise<string[] | undefined>;
	/**
	 * The task worktree's progress evidence (`taskProgressEvidence`), compared between `updated` values so that a
	 * rewrite of the clock alone does not count as progress. `undefined` = no evidence readable (remote task, no
	 * worktree, a git failure): the `updated` then counts as before. Absent = time-based behavior for every task.
	 */
	progressEvidence?(row: TaskRow): Promise<string | undefined>;
	/** Latest completed work timestamp of a running single turn on the task's worker, used to defer stale alerts while actively working. */
	turnWorkAt?(row: TaskRow): number | undefined;
	/**
	 * Lands the task through the core, or hands it to the thread as "머지해" (`Daemon.autoLand`); what it came to. A task
	 * in the confident band gets `gate`: the review·QA gate runs first and reports through it (`gating`, `held`).
	 */
	autoLand?(row: TaskRow, gate?: TaskGateHooks): Promise<TaskLandOutcome>;
	/** Reads a review task's open pull request (`row.land` active) and goes on with its landing; never asked for another state. */
	pollTaskPrLand?(row: TaskRow): Promise<void>;
	/** Retries a review task's `blocked` PR landing when its branch got a new tip (the tip is the only read otherwise); never throws. */
	retryPrLand?(row: TaskRow): Promise<void>;
	/** How the task's repository lands (`pr`/`ff` through `lanes.land`, or the local clone a host's `repos` maps it to), `remote` when nothing maps it to this machine. */
	landKind?(row: TaskRow): Promise<"pr" | "ff" | "remote">;
	/** Whether a review task's gate was cut off (a restart) before its receipts: the sweep starts it again. */
	gatePending?(row: TaskRow): Promise<boolean>;
	/** Why auto-merge is held after an apply code rollback (`<home>/autoland.hold`); undefined = not held. */
	autoLandHold?(): string | undefined;
	/** `false` while the daemon cannot land (draining, unstarted): a reach then waits for the next sweep, without a card. */
	autoLandReady?(): boolean;
	ownerUserId: string;
	/** Minutes an owner question waits before its recommendation goes ahead; absent: the silence fallback is off. */
	ownerSilenceMinutes?(): number;
	now(): number;
	log: TaskChatLog & { info(event: string, fields?: Record<string, unknown>): void };
}

/** What one check did, for the CLI (`tasks check`). */
export interface TaskCheckResult {
	taskId: string;
	status: TaskRow["status"];
	read: boolean;
	summary: string;
	judgement?: TaskJudgement;
	/** Human-readable list of the side effects this check had (posts, reaction swaps, reminders). */
	actions: string[];
	error?: string;
}

/**
 * The [TASK] sweep: files and git only, never an LLM. Each notice kind is posted at most once per key (the ledger
 * records the key only after the post went out, so a failed post is tried again on the next sweep), the single status
 * reaction on the thread root follows the registry status, and the bot can only move working ⇄ blocked/review.
 */
export class TaskSweeper {
	readonly #deps: TaskSweepDeps;
	readonly #remoteClock = new RemoteJudgeClock();
	/** How each reached task's repository lands, as of its reach (in memory: the auto-merge gate and the card's wording); a task on a host stays `remote` when the lookup is absent. */
	readonly #landKind = new Map<string, "pr" | "ff" | "remote">();
	/** Consecutive read failures per task (in memory: a restart only delays the alert). */
	readonly #failures = new Map<string, { count: number; since: number }>();
	/** Last `updated` value read from each task's PROGRESS.md (in memory: a restart re-reads it once). */
	readonly #seenUpdated = new Map<string, number>();
	/** Progress evidence hash last seen for each task (in memory: a restart only takes a new baseline). */
	readonly #seenEvidence = new Map<string, string>();
	/**
	 * The `updated` value whose new reading came with no new evidence: a reminder or notice for that time says so.
	 * Holds one value per task (the latest ignored one): a later `updated` with evidence clears it.
	 */
	readonly #noEvidenceUpdated = new Map<string, number>();
	/** Tasks whose evidence read threw in this run (in memory): one `task_progress_evidence_failed` per task. */
	readonly #evidenceFailing = new Set<string>();
	/** Tasks whose held reminder was already logged during the current freeze (one `task_remind_frozen` per freeze). */
	readonly #remindHeld = new Set<string>();
	/** `<task>:<pausedAt>` of the owner pauses already logged as holding a prompt (one `task_remind_paused` per pause). */
	readonly #pauseLogged = new Set<string>();
	/** `[check: …]` results per task HEAD, kept in the ledger (a restart does not run them again). */
	readonly #checks: TaskCheckCache;
	/**
	 * When each task's agent was first seen herdr-`blocked` in its current wait (in memory: a restart may tell the
	 * owner once more about a wait that is still going on). The wait notice is keyed by it.
	 */
	readonly #waitingSince = new Map<string, number>();
	/** Tasks whose agent was sent a prompt in the current sweep: at most one prompt per agent per sweep. */
	readonly #prompted = new Set<string>();
	/** herdr status read for each task in the current sweep, shared by the reminder and the overlap prompt. */
	readonly #sweepAgents = new Map<string, WorkerAgentStatusResult>();
	/** The prose question each task's idle/done agent stopped on in the current sweep (no entry: none, or unknown). */
	readonly #sweepQuestions = new Map<string, string>();
	/** Tasks whose last session read failed (in memory): one `task_question_read_failed` per run of failures. */
	readonly #questionReadFailing = new Set<string>();
	/** Serializes `check()` calls per `taskId` so concurrent sweep and `tasks check` never double-post. */
	readonly #checking = new Map<string, Promise<TaskCheckResult>>();

	constructor(deps: TaskSweepDeps) {
		this.#deps = deps;
		this.#checks = ledgerTaskChecks(deps.ledger);
	}

	/**
	 * One pass over every working or blocked task, then over the tasks left in review (a reminder to the owner only).
	 * A task that throws never stops the others.
	 */
	async sweep(due: ReadonlySet<string> = new Set()): Promise<TaskCheckResult[]> {
		const results: TaskCheckResult[] = [];
		const startedAt = this.#deps.now();
		let skippedRemote = 0;
		this.#prompted.clear();
		this.#sweepAgents.clear();
		this.#sweepQuestions.clear();
		const active = this.#deps.ledger.listActive();
		const ordered = [...active.filter((row) => due.has(row.taskId)), ...active.filter((row) => !due.has(row.taskId))]; // due first
		const inReview = this.#deps.ledger.listInReview();
		const keep = new Set([...active, ...inReview].map((row) => row.taskId));
		this.#deps.checkRunner?.retain(keep);
		this.#deps.remoteCheckRunner?.retain(keep);
		const shared = await this.#deps.agentStatuses?.(ordered).catch(() => undefined);
		if (shared !== undefined) for (const [taskId, agent] of shared) this.#sweepAgents.set(taskId, agent);
		// Poll review PRs before the active pass; tasks reaching review here are polled next tick.
		for (const row of inReview) await this.#judge(results, row, () => this.#reviewWaiting(row));
		// Warm the in-gap remote probes in parallel so the loop below reads them from the cache.
		const inGap = ordered.filter((row) => this.#remoteClock.inGap(row, startedAt, due.has(row.taskId)));
		await Promise.all(inGap.map((row) => this.#sweepAgent(row)));
		for (const row of ordered) {
			if (await this.#remoteClock.waits(row, startedAt, due.has(row.taskId), () => this.#sweepAgent(row))) {
				skippedRemote += 1;
				continue;
			}
			await this.#judge(results, row, () => this.check(row));
			this.#remoteClock.judged(row, this.#deps.now(), this.#sweepAgents.get(row.taskId));
		}
		await this.#overlaps().catch((error: unknown) =>
			this.#deps.log.warn("task_overlap_failed", { error: String(error) }),
		);
		await this.#deps.recordClosed?.();
		await this.#deps.afterSweep?.();
		// An idle sweep (nothing judged, no remote task waiting) runs every minute; its line would be most of the log.
		if (results.length > 0 || skippedRemote > 0) {
			this.#deps.log.info("task_sweep_done", {
				ms: this.#deps.now() - startedAt,
				judged: results.length,
				skippedRemote,
			});
		}
		return results;
	}

	/** One task's judgement, logged and skipped on failure so the rest of the sweep continues. */
	async #judge(results: TaskCheckResult[], row: TaskRow, run: () => Promise<TaskCheckResult>): Promise<void> {
		await run()
			.then((result) => results.push(result))
			.catch((error: unknown) => this.#deps.log.warn("task_sweep_failed", { task: row.taskId, error: String(error) }));
	}

	/** A review task is judged no more: it tells the owner once per full day waited since its last move to review (no freeze hold). */
	async #reviewWaiting(row: TaskRow): Promise<TaskCheckResult> {
		const { ledger } = this.#deps;
		// A pull request being waited for is not waiting for the owner: its CI is read, nothing re-alerted.
		if (row.land?.state === "active") {
			await this.#deps.pollTaskPrLand?.(row);
			return this.#plainResult(row, "PR 반영 진행 중", ["pr land poll"]);
		}
		if (row.land?.state === "blocked") await this.#deps.retryPrLand?.(row);
		await this.#resumeGate(row);
		const entry = ledger.history(row.taskId).findLast((item) => item.toStatus === "review");
		const since = entry?.at ?? row.updatedAt;
		const waited = this.#deps.now() - since;
		const hours = Math.max(0, Math.floor(waited / 3_600_000));
		const days = Math.floor(waited / REVIEW_REALERT_MS);
		const actions: string[] = [];
		if (days >= 1) {
			// Re-judged once per re-alert day (the day's key is still unrecorded): a regressed outcome is told once
			// per reach, naming the first problem. A PR-landing task is skipped (its landing re-judges it itself).
			const reAlertKey = `review:${entry?.transitionId ?? 0}:${days}`;
			if (row.land === null && !(reAlertKey in ledger.require(row.taskId).notices)) {
				const evaluation = await this.#deps.evaluate(row, this.#checks).catch(() => undefined);
				if (evaluation?.ok && !evaluation.judgement.reached) {
					const first = evaluation.judgement.problems[0];
					if (first !== undefined) {
						const regression = `⚠️ 리뷰 대기 중 Outcome 미도달: ${first} — 도달했던 Outcome이 더 이상 충족되지 않습니다.`;
						const key = `regressed:review:${entry?.transitionId ?? 0}`;
						await this.#notice(row, key, regression, "regression notice", actions);
					}
				}
			}
			const card = buildReviewWaitingCard(row, hours, this.#deps.ownerUserId, await this.#boardLink(row));
			await this.#notice(row, reAlertKey, card, "review re-alert", actions);
		}
		return this.#plainResult(row, `리뷰 대기 ${hours}시간`, actions);
	}

	/** Re-applies the single status reaction of a task (after a human `close`). */
	async syncReaction(taskId: string): Promise<boolean> {
		const row = this.#deps.ledger.get(taskId);
		if (row === undefined) return false;
		await setStatusReaction(this.#deps.channels, this.#deps.log, row.threadRef, row.status);
		return true;
	}

	/** Judges one task and applies the sweep's rules to it (serialized per `taskId`). */
	async check(row: TaskRow): Promise<TaskCheckResult> {
		const prev = this.#checking.get(row.taskId) ?? Promise.resolve();
		const run = prev.catch(() => undefined).then(() => this.#checkSerialized(row));
		this.#checking.set(row.taskId, run);
		try {
			return await run;
		} catch (error) {
			// A post-evaluation transition lost the race with a human close: the clean "already moved" result.
			if (!(error instanceof TaskTransitionError)) throw error;
			const status = this.#deps.ledger.get(row.taskId)?.status ?? row.status;
			return { taskId: row.taskId, status, read: true, summary: "이미 전환됨", actions: [] };
		} finally {
			if (this.#checking.get(row.taskId) === run) this.#checking.delete(row.taskId);
		}
	}

	async #checkSerialized(staleRow: TaskRow): Promise<TaskCheckResult> {
		const { ledger, log } = this.#deps;
		const row = ledger.get(staleRow.taskId);
		if (row === undefined) return this.#plainResult(staleRow, "작업을 찾지 못했습니다", [], false);
		if (row.status !== staleRow.status && row.status !== "working" && row.status !== "blocked")
			return { taskId: row.taskId, status: row.status, read: true, summary: "이미 전환됨", actions: [] };
		const now = this.#deps.now();
		const actions: string[] = [];
		let evaluation: TaskEvaluation;
		try {
			evaluation = await this.#deps.evaluate(row, this.#checks);
		} catch (error) {
			evaluation = { ok: false, error: error instanceof Error ? error.message : String(error) };
		}

		if (!evaluation.ok) {
			const streak = this.#failures.get(row.taskId) ?? { count: 0, since: now };
			streak.count += 1;
			this.#failures.set(row.taskId, streak);
			log.warn("task_read_failed", { task: row.taskId, count: streak.count, error: evaluation.error });
			if (now - streak.since >= READ_FAILURE_NOTICE_MS) {
				const card = formatReadFailureNotice(row, streak.count, evaluation.error);
				await this.#notice(row, `readfail:${streak.since}`, card, "read-failure notice", actions);
			}
			return this.#plainResult(row, `판정 읽기 실패: ${evaluation.error}`, actions, false, evaluation.error);
		}
		this.#failures.delete(row.taskId);
		const judgement = evaluation.judgement;

		const written = judgement.updatedAtMs;
		if (written !== undefined && written !== this.#seenUpdated.get(row.taskId)) {
			// Each written `updated` counts once, when first seen. A time later than the real one counts as now —
			// otherwise it would push the stale reminder back by the difference, then again once the clock passes it.
			this.#seenUpdated.set(row.taskId, written);
			let progressAt = written;
			if (written > now) {
				log.warn("task_updated_future", { task: row.taskId, updatedAtMs: written, now });
				progressAt = now;
			}
			// A new `updated` counts as progress only when the worktree moved with it: rewriting PROGRESS.md's clock
			// alone used to buy a fresh 30 minutes. An unreadable worktree
			// (remote task, no git) keeps the old time-based rule, and so does the first `updated` of a run.
			const evidence = await this.#progressEvidence(row);
			const seen = evidence === undefined ? undefined : this.#seenEvidence.get(row.taskId);
			if (evidence !== undefined) this.#seenEvidence.set(row.taskId, evidence);
			if (evidence !== undefined && seen !== undefined && seen === evidence) {
				this.#noEvidenceUpdated.set(row.taskId, written);
				log.info("task_progress_no_evidence", { task: row.taskId, updatedAtMs: written });
			} else {
				this.#noEvidenceUpdated.delete(row.taskId);
				if (progressAt > (row.progressAt ?? 0)) ledger.setProgressAt(row.taskId, progressAt);
			}
		}
		await this.#restated(row, judgement, actions);
		if (judgement.specChanged) {
			const card = formatSpecChangedNotice(row);
			await this.#notice(row, `spec:${judgement.specKey}`, card, "spec-change warning", actions);
		}

		let status: TaskRow["status"] = row.status;
		const retry = pendingBlockRetry(ledger.require(row.taskId), ledger.history(row.taskId));
		if (!judgement.blocked && retry !== undefined) {
			// The agent got past the block on its own after the retry prompt: that block ends here, without a card.
			ledger.recordNotice(row.taskId, `blockcleared:${retry}`);
			actions.push("block cleared after retry");
		}
		if (judgement.blocked) {
			const step = await this.#blockRetryStep(row, judgement, status, retry, now, actions);
			if (step === "hold") return this.#result(row, status, judgement, actions);
			if (status === "working") {
				ledger.transition(row.taskId, "blocked", "bot", judgement.blockedReason || "PROGRESS status: blocked");
				status = "blocked";
				await setStatusReaction(this.#deps.channels, log, row.threadRef, "blocked");
				actions.push("working → blocked, 🚧");
			}
			// Keyed by the block itself (its working → blocked transition): a resume and a new block report again,
			// even for the same reason; repeated sweeps over one block stay silent.
			const since = ledger.history(row.taskId).findLast((entry) => entry.toStatus === "blocked")?.transitionId ?? 0;
			const link = await this.#boardLink(row);
			const card = buildBlockedCard(row, judgement, this.#deps.ownerUserId, link, step === "retried");
			await this.#notice(row, blockedNoticeKey(since, judgement.blockedReason), card, "blocked notice", actions);
			const silence = await silenceFallback(
				{ ledger, minutes: this.#deps.ownerSilenceMinutes?.(), frozen: this.#deps.frozen?.() !== undefined },
				{ remind: (text) => this.#remind(row, text), post: (text) => this.#post(row, text) },
				row,
				judgement,
				since,
				now,
			);
			if (silence !== undefined) actions.push(silence);
			const passHead = judgement.blockedChecksPassHead;
			// A frozen bot or an owner-paused task sends nothing and marks nothing: it goes out on the first sweep after.
			const held =
				this.#deps.frozen?.() !== undefined
					? "frozen"
					: ledger.isPaused(ledger.require(row.taskId))
						? "paused"
						: undefined;
			if (passHead !== undefined && held !== undefined) {
				actions.push(`checks pass while blocked, held (${held})`);
				return this.#result(row, status, judgement, actions);
			}
			// Recorded only after the prompt goes out, so a failed send is tried again on the next sweep.
			const checksPassKey = `blockedcheckspass:${since}:${passHead}`;
			if (passHead !== undefined && !(checksPassKey in ledger.require(row.taskId).notices)) {
				const sent = await this.#remind(row, blockedChecksPassHead(insideWorktree(row)));
				if (sent) ledger.recordNotice(row.taskId, checksPassKey);
				actions.push(sent ? "checks pass while blocked, told agent" : "checks-pass prompt failed");
			}
			return this.#result(row, status, judgement, actions);
		}
		// An agy limit block holds until a resume: PROGRESS still says working, so it must not undo the block.
		if (status === "blocked" && !judgement.reached && agyLimitHeld(ledger.require(row.taskId))) {
			actions.push("agy limit held");
			return this.#result(row, status, judgement, actions);
		}
		if (status === "blocked") {
			ledger.transition(row.taskId, "working", "bot", "PROGRESS status: working");
			status = "working";
			await setStatusReaction(this.#deps.channels, log, row.threadRef, "working");
			actions.push("blocked → working, ⏳");
		}

		// A task sent back by its PR landing reaches only at a clean tip other than the one sent back.
		const rework = judgement.reached ? await reworkTip(this.#deps, ledger.require(row.taskId), judgement) : undefined;
		if (rework !== undefined && "defer" in rework) logReworkDefer(ledger, log, row, rework);
		else if (judgement.reached) {
			// A daemon that cannot land now (a restart's drain) leaves the reach to the next sweep: nothing to ask the owner.
			if (this.#deps.autoLandPolicy?.() !== undefined && this.#deps.autoLandReady?.() === false) {
				log.info("task_reach_deferred", { task: row.taskId, reason: "not_ready" });
				return this.#result(row, status, judgement, actions);
			}
			// The reach is announced only after its card posts (`reachAnnounced` decides, `#reachedNotice` records):
			// a failed card leaves the key unrecorded, so a later re-reach (after a send-back) tells the owner again.
			const announce = reachAnnounced(ledger, row, judgement.reachKey, rework?.tip);
			// The reviewed row, not the swept one: the core landing behind `autoLand` refuses a task not in review.
			const reviewed = ledger.transition(
				row.taskId,
				"review",
				"bot",
				`outcome reached AC ${judgement.acChecked}/${judgement.acTotal}`,
			);
			status = "review";
			await setStatusReaction(this.#deps.channels, log, row.threadRef, "review");
			actions.push("working → review, 🔍");
			if (announce) await this.#reachedNotice(reviewed, judgement, actions, rework?.tip);
			// `#reachedNotice` may land the task (`done`) behind `autoLand`: re-read before reporting.
			status = ledger.require(row.taskId).status;
			return this.#result(row, status, judgement, actions);
		}

		// An agy worker is asked about first, once: a limit on its screen stops every prompt below.
		const agyAgent =
			agyModelOf(row.workerModel) === undefined || row.runtime !== "herdr" ? undefined : await this.#sweepAgent(row);
		if (agyAgent !== undefined && (await this.#agyLimit(row, agyAgent, actions)))
			return this.#result(row, "blocked", judgement, actions);
		await this.#staleness(row, now, actions, judgement, agyAgent);
		return this.#result(row, status, judgement, actions);
	}

	/** Herdr agy limit: reads screen tail when stopped/unknown; a limit line blocks and stops prompts (true). */
	async #agyLimit(row: TaskRow, agent: WorkerAgentStatusResult, actions: string[]): Promise<boolean> {
		const { log } = this.#deps;
		const status = agent.ok ? agent.status : undefined;
		if (status === "working" || status === "blocked" || status === "gone") return false;
		const screen = await this.#readAgent(row);
		if (!screen.ok) {
			log.info("task_agy_screen_read_failed", { task: row.taskId, error: screen.error ?? "unknown" });
			return false;
		}
		const line = agyLimitLine(screen.output ?? "");
		if (line === undefined) return false;
		await this.blockOnAgyLimit(row, line, actions);
		return true;
	}

	/** One owner card per limit line per resume window, the task blocked; shared with a headless agy 429 turn end. */
	async blockOnAgyLimit(row: TaskRow, line: string, actions: string[] = []): Promise<void> {
		const { ledger, log } = this.#deps;
		const fresh = ledger.require(row.taskId);
		if (fresh.status !== "working" && fresh.status !== "blocked") return;
		if (fresh.status === "working") {
			ledger.transition(row.taskId, "blocked", "bot", "agy 한도");
			await setStatusReaction(this.#deps.channels, log, row.threadRef, "blocked");
			actions.push("working → blocked (agy 한도), 🚧");
		}
		const card = buildAgyLimitCard(row, line, this.#deps.ownerUserId, await this.#boardLink(row));
		await this.#notice(row, `agylimit:${digest([String(nudgeBase(fresh)), line])}`, card, "agy limit notice", actions);
	}

	/**
	 * The agent's `restated` line (task / first next / done condition, written first on a resume) goes to the thread
	 * once per value. Like the other notices it is recorded only after the post went out, so a failed post is tried
	 * again on the next sweep. A resume after which PROGRESS.md moved on with `restated` empty or as it was before the
	 * resume (`restated-before:<resume ms>:<hash>`, kept by `resumeTask`) is told once.
	 */
	async #restated(row: TaskRow, judgement: TaskJudgement, actions: string[]): Promise<void> {
		const { ledger, log } = this.#deps;
		const { restated } = judgement;
		const posted = `restated:${restatedHash(restated)}`;
		if (restated !== "" && !(posted in ledger.require(row.taskId).notices)) {
			if (await this.#post(row, `🔁 재개 이해: ${restated}`)) {
				ledger.recordNotice(row.taskId, posted);
				actions.push("restated posted");
			} else {
				log.warn("task_restated_post_failed", { task: row.taskId, error: "post failed (see task_post_failed)" });
			}
		}
		const fresh = ledger.require(row.taskId);
		const resumedAt = lastResumeAt(fresh, ledger.history(row.taskId));
		if (resumedAt === undefined || judgement.updatedAtMs === undefined || judgement.updatedAtMs <= resumedAt) return;
		const beforePrefix = `restated-before:${resumedAt}:`;
		const before = Object.keys(fresh.notices)
			.find((key) => key.startsWith(beforePrefix))
			?.slice(beforePrefix.length);
		const unchanged = restated === "" || before === restatedHash(restated);
		const line = "⚠️ 재개 뒤 PROGRESS는 갱신됐지만 재개 이해(restated)가 없습니다";
		if (unchanged) await this.#notice(row, `restated-missing:${resumedAt}`, line, "restated missing notice", actions);
	}

	/**
	 * The one card of a reach (its `reached:<reachKey>` notice key is recorded before the review transition, so a
	 * repeat sweep over the reviewed task never gets here). With `taskAutoLand` on and nothing in the way, the landing
	 * runs first (`autoLand`: the core's landing, or "머지해" for the model turn on a handoff) and the card reports
	 * what it came to; a skipped, blocked or failed auto-merge leaves today's 머지 question with one line saying why.
	 */
	async #reachedNotice(row: TaskRow, judgement: TaskJudgement, actions: string[], tip?: string): Promise<void> {
		const { log, ownerUserId } = this.#deps;
		const policy = this.#deps.autoLandPolicy?.();
		const link = await this.#boardLink(row);
		const post = this.#reachPost(row, judgement, tip);
		this.#landKind.set(row.taskId, (await this.#deps.landKind?.(row)) ?? (row.host === null ? "ff" : "remote"));
		if (policy === undefined || this.#deps.autoLand === undefined) {
			await post(this.#reached(row, judgement, ownerUserId, link));
			actions.push("Outcome notice");
			return;
		}
		// A task on a host is landed here when its repository maps to a local clone and it is not in the confident band (a remote task gets no review·QA gate); anything else is refused for being remote.
		const band = confidentBand(row.risk, policy);
		const mapped = this.#landKind.get(row.taskId) !== "remote";
		const remoteMapped = row.host !== null && mapped && band === undefined;
		const repoMatched = mapped && (await this.#repoMatches(row, policy.repos));
		// After an apply reverted the code, the commit that broke the daemon must not be merged again unasked.
		const hold = this.#deps.autoLandHold?.();
		if (hold !== undefined) log.info("task_autoland_held", { task: row.taskId, reason: hold });
		// A freeze (or an owner pause of this task) stops autonomous actions, merging unasked too: the owner is asked.
		const held = [
			...(hold === undefined ? [] : [`autoland.hold: ${hold}`]),
			...(this.#deps.frozen?.() === undefined ? [] : ["동결 중"]),
			// Re-read: the owner may have paused it while this sweep judged (the checks can take minutes).
			...(this.#deps.ledger.isPaused(this.#deps.ledger.require(row.taskId)) ? ["멈춤 중"] : []),
		];
		// A task in the confident band is judged without the gate's receipts first: only one the gate alone holds back
		// reaches `autoLand`, whose gate then runs review → QA → landing.
		const ungated = band === undefined ? policy : { repos: policy.repos, maxRisk: band.maxRisk };
		const blockers = [...held, ...autoLandBlockers(row, judgement, ungated, repoMatched, remoteMapped)];
		if (blockers.length > 0) {
			log.info("task_autoland_skipped", { task: row.taskId, reasons: blockers.join(" · ") });
			await post(this.#reached(row, judgement, ownerUserId, link, { kind: "skipped", reasons: blockers }));
			actions.push("Outcome notice (auto-merge skipped)");
			return;
		}
		let outcome: TaskLandOutcome = { state: "not_accepted" };
		const gate = band === undefined ? undefined : this.#gateHooks(row, judgement, link, true);
		try {
			outcome = await this.#deps.autoLand(row, gate);
			if (outcome.state === "not_accepted")
				log.warn("task_autoland_failed", { task: row.taskId, error: "not_accepted" });
		} catch (error) {
			log.warn("task_autoland_failed", { task: row.taskId, error: String(error) });
		}
		// One card per reach, by what the landing came to.
		if (outcome.state === "not_accepted") {
			await post(this.#reached(row, judgement, ownerUserId, link, { kind: "failed" }));
			actions.push("Outcome notice (auto-merge failed)");
			return;
		}
		if (outcome.state === "gating") {
			actions.push("Outcome notice (gate running)");
			return;
		}
		if (outcome.state === "held") {
			log.info("task_autoland_skipped", { task: row.taskId, reasons: outcome.reasons.join(" · ") });
			const card = {
				kind: "skipped" as const,
				reasons: outcome.reasons,
				gate: this.#deps.ledger.require(row.taskId).gate,
			};
			await post(this.#reached(row, judgement, ownerUserId, link, card));
			actions.push("Outcome notice (gate held)");
			return;
		}
		if (outcome.state === "rework") {
			actions.push("auto-merge rework");
			return;
		}
		if (outcome.state === "blocked") {
			const reasons = [taskLandNote(outcome)];
			await post(this.#reached(row, judgement, ownerUserId, link, { kind: "skipped", reasons }));
			actions.push("Outcome notice (auto-merge blocked)");
			return;
		}
		await post(buildAutoLandCard(row, judgement, outcome, link));
		actions.push(`auto-merge ${outcome.state}`);
	}

	/** The gate's card hooks (`gateCardHooks`): the running card, and what its end redraws or posts. */
	#gateHooks(row: TaskRow, judgement: TaskJudgement, link: string | undefined, onReach: boolean): TaskGateHooks {
		const { channels, log, ownerUserId } = this.#deps;
		const reached = (note?: ReachedAutoLandNote) => this.#reached(row, judgement, ownerUserId, link, note);
		const post = this.#reachPost(row, judgement);
		return gateCardHooks({ channels, log, reached, post }, row, judgement, link, onReach);
	}

	/**
	 * A review task whose gate a restart cut off before its receipts (`gatePending`) is judged again — the checks run
	 * again for its subject — and its gate restarted, unless something else holds it now. No running card: the end
	 * posts its own.
	 */
	async #resumeGate(row: TaskRow): Promise<void> {
		const { autoLand, gatePending, ledger, log } = this.#deps;
		const policy = this.#deps.autoLandPolicy?.();
		// A task with a PR landing (`land`) never starts its gate again.
		if (
			policy === undefined ||
			autoLand === undefined ||
			gatePending === undefined ||
			row.host !== null ||
			row.land !== null
		)
			return;
		const band = confidentBand(row.risk, policy);
		if (band === undefined || this.#deps.autoLandHold?.() !== undefined || this.#deps.frozen?.() !== undefined) return;
		if (ledger.isPaused(row) || !(await gatePending(row))) return;
		const evaluation = await this.#deps.evaluate(row, this.#checks);
		if (!evaluation.ok || !(await this.#repoMatches(row, policy.repos))) return;
		const { judgement } = evaluation;
		if (!judgement.reached) return; // the gate is for the reached outcome only
		const ungated = {
			repos: policy.repos,
			maxRisk: band.maxRisk,
		};
		if (autoLandBlockers(row, judgement, ungated, true).length > 0) return;
		const link = await this.#boardLink(row);
		const outcome = await autoLand(row, this.#gateHooks(row, judgement, link, false));
		log.info("task_gate_resumed", { task: row.taskId, state: outcome.state });
		if (outcome.state === "held" && outcome.reasons.length > 0) {
			const card = { kind: "skipped" as const, reasons: outcome.reasons, gate: ledger.require(row.taskId).gate };
			if (await this.#post(row, this.#reached(row, judgement, this.#deps.ownerUserId, link, card)))
				recordReached(ledger, row, judgement.reachKey);
		}
	}

	/**
	 * What a PROGRESS block does this sweep before it may reach the owner. Without a retry pending: a block the owner
	 * must decide (`needs_owner`), a frozen or paused task, an already reported block or a used-up resume window goes to
	 * the card at once (`card`); otherwise the agent is sent the retry prompt once (marked only after it goes out, so a
	 * failed send consumes no retry window and is retried on a later block, like `#notice`) and the block is held (`hold`)
	 * — a failed send goes to the card at once. With a retry pending the block is held until the agent wrote PROGRESS
	 * since and herdr says it is not working, herdr says it stopped, `BLOCK_RETRY_WAIT_MS` passed, or `needs_owner` was set; then `retried`.
	 */
	async #blockRetryStep(
		row: TaskRow,
		judgement: TaskJudgement,
		status: TaskRow["status"],
		retry: number | undefined,
		now: number,
		actions: string[],
	): Promise<"hold" | "card" | "retried"> {
		const { ledger } = this.#deps;
		if (retry === undefined) {
			const fresh = ledger.require(row.taskId);
			const direct =
				judgement.needsOwner ||
				status !== "working" ||
				this.#deps.frozen?.() !== undefined ||
				ledger.isPaused(fresh) ||
				blockRetriesSince(fresh) >= BLOCK_RETRY_MAX;
			if (direct) return "card";
			const reason = judgement.blockedReason === "" ? [] : unmetLines([`blocked_reason: ${judgement.blockedReason}`]);
			if (await this.#remind(row, [BLOCK_RETRY_HEAD, ...reason].join("\n"))) {
				ledger.recordNotice(row.taskId, `blockretry:${now}`);
				actions.push("block retry to agent");
				return "hold";
			}
			actions.push("block retry failed");
			return "card";
		}
		if (judgement.needsOwner) return "retried";
		const agent = await this.#sweepAgent(row);
		const herdr = agent.ok ? agent.status : undefined;
		const wrote = agent.ok && herdr !== "working" && (judgement.updatedAtMs ?? 0) > retry;
		const stopped = herdr === "idle" || herdr === "done" || herdr === "blocked" || herdr === "gone";
		const waited = now - retry >= BLOCK_RETRY_WAIT_MS;
		if (wrote || stopped || waited) return "retried";
		actions.push("block retry pending");
		return "hold";
	}

	/** A failed or throwing comparison is a mismatch: the owner is asked as before. */
	async #repoMatches(row: TaskRow, repos: readonly string[]): Promise<boolean> {
		if (this.#deps.repoMatches === undefined) return false;
		return this.#deps.repoMatches(row, repos).catch((error: unknown) => {
			this.#deps.log.warn("task_repo_match_failed", { task: row.taskId, error: String(error) });
			return false;
		});
	}

	/**
	 * The worktree's progress key for this task (`taskProgressEvidence`, wired by the daemon), or `undefined` when it
	 * cannot be read: a throw is logged once per task per run, and the caller keeps the time-based behavior.
	 */
	async #progressEvidence(row: TaskRow): Promise<string | undefined> {
		const read = this.#deps.progressEvidence;
		if (read === undefined) return undefined;
		let key: string | undefined;
		try {
			key = await read(row);
		} catch (error) {
			if (!this.#evidenceFailing.has(row.taskId)) {
				this.#evidenceFailing.add(row.taskId);
				this.#deps.log.warn("task_progress_evidence_failed", { task: row.taskId, error: String(error) });
			}
			return undefined;
		}
		if (key === undefined) return undefined;
		this.#evidenceFailing.delete(row.taskId);
		return key;
	}

	async #staleness(
		row: TaskRow,
		now: number,
		actions: string[],
		judgement: TaskJudgement,
		known?: WorkerAgentStatusResult,
	): Promise<void> {
		const { ledger } = this.#deps;
		const fresh = ledger.require(row.taskId);
		const base = Math.max(fresh.progressAt ?? 0, fresh.createdAt);
		const age = now - base;
		// A frozen bot sends the agent nothing and does not mark the task reminded: the reminder follows the unfreeze.
		const frozen = this.#deps.frozen?.() !== undefined;
		// An owner pause of this task holds the same prompts plus the stale notice, until the unpause.
		const pausedAt = taskPausedAt(fresh);
		// One herdr question per working task per sweep, shared by the LOST check and the reminder below.
		const agent = known ?? (await this.#sweepAgent(row));
		// Re-check closed()/paused() after awaits: an owner close or pause holds further prompts and notices.
		const closed = (): boolean => /^(done|cancelled)$/.test(ledger.require(row.taskId).status);
		const paused = (): boolean => taskPausedAt(ledger.require(row.taskId)) !== undefined;
		if (closed()) return;
		this.#sweepAgents.set(row.taskId, agent);
		const status = agent.ok ? agent.status : undefined;
		const workAge = effectiveStalenessAge(base, now, status === "working", this.#deps.turnWorkAt?.(fresh));
		// The latest `updated` moved nothing else: the reminder and notices below say so instead of implying progress.
		const noEvidence =
			judgement.updatedAtMs !== undefined && this.#noEvidenceUpdated.get(row.taskId) === judgement.updatedAtMs;
		// The LOST notice is for the owner, not the agent, so a freeze does not hold it. A resume moves the base.
		if (status === "gone" && !closed()) {
			const card = buildLostCard(row, this.#deps.ownerUserId, await this.#boardLink(row));
			await this.#notice(row, `lost:${base}`, card, "LOST notice", actions);
		}
		// A waiting agent refuses new prompts, so only the owner can unblock it (told once per wait, frozen or not).
		if (status === "blocked") {
			const since = this.#waitingSince.get(row.taskId) ?? now;
			this.#waitingSince.set(row.taskId, since);
			if (!closed() && !(`agentwait:${since}` in ledger.require(row.taskId).notices)) {
				const screen = await this.#readAgent(row);
				if (closed()) return;
				const card = buildAgentWaitingCard(row, screen, this.#deps.ownerUserId, await this.#boardLink(row));
				await this.#notice(row, `agentwait:${since}`, card, "agent waiting notice", actions);
			}
		} else if (agent.ok) this.#waitingSince.delete(row.taskId);
		// Paused task worker is herdr-working past interrupt grace: told once per pause.
		if (pausedAt !== undefined && now - pausedAt > WORKER_INTERRUPT_WAIT_MS && status === "working") {
			const notice = `⚠️ 멈춘 TASK ${row.taskId}의 워커가 작업 중입니다(herdr working) — Esc가 듣지 않았을 수 있습니다. 스레드에 \`멈춰\`라고 다시 쓰거나 \`jabbu-pocket tasks pause ${row.taskId}\`로 Esc를 다시 보내세요.`;
			await this.#notice(row, `pausework:${pausedAt}`, notice, "working-while-paused notice", actions);
		}
		// Question in prose waits for owner once per question (even frozen/paused), recorded only after posting.
		const question = status === "idle" || status === "done" ? await this.#question(row, agent) : undefined;
		if (question !== undefined) {
			this.#sweepQuestions.set(row.taskId, question);
			const key = `question:${digest(question)}`;
			if (!closed() && !(key in ledger.require(row.taskId).notices)) {
				const card = buildAgentQuestionCard(row, question, this.#deps.ownerUserId, await this.#boardLink(row));
				if (await this.#post(row, card)) {
					ledger.recordNotice(row.taskId, key);
					actions.push("question notice");
				} else {
					this.#deps.log.warn("task_question_post_failed", {
						task: row.taskId,
						error: "post failed (see task_post_failed)",
					});
				}
			}
		}
		const stale =
			workAge >= STALE_REMIND_MS && !(fresh.remindedAt !== null && now - fresh.remindedAt < STALE_REMIND_MS);
		if (!frozen) this.#remindHeld.delete(row.taskId);
		else if (stale && status !== "gone" && !this.#remindHeld.has(row.taskId)) {
			this.#remindHeld.add(row.taskId);
			this.#deps.log.info("task_remind_frozen", { task: row.taskId });
		}
		if (pausedAt !== undefined && !this.#pauseLogged.has(`${row.taskId}:${pausedAt}`)) {
			this.#pauseLogged.add(`${row.taskId}:${pausedAt}`);
			this.#deps.log.info("task_remind_paused", { task: row.taskId, pausedAt });
		}
		// Idle/done worker short of outcome gets one unmet nudge per set instead of the 30m reminder.
		const unmetKey = `unmet:${digest(judgement.problems)}`;
		const unmetPending =
			(status === "idle" || status === "done") && judgement.problems.length > 0 && !(unmetKey in fresh.notices);
		// A question holds the nudge back (not counted either): the owner's answer comes first.
		const wantsNudge = unmetPending && question === undefined;
		// At most NUDGE_MAX nudges since the last resume (or registration); past that the owner hears it once, even frozen.
		const capped = wantsNudge && nudgesSince(fresh) >= NUDGE_MAX;
		if (capped) {
			const card = buildNudgeLimitCard(row, judgement.problems, this.#deps.ownerUserId, await this.#boardLink(row));
			await this.#notice(row, `nudgecap:${nudgeBase(fresh)}`, card, "nudge limit notice", actions);
		}
		// Re-read after awaits: a concurrent pause or freeze holds prompts without marking reminded.
		if (closed()) return;
		const held = this.#deps.frozen?.() !== undefined || paused();
		const due = !held && stale;
		const nudge = !held && wantsNudge && !capped;
		if (nudge) {
			if (await this.#remind(row, [NUDGE_HEAD, ...unmetLines(judgement.problems)].join("\n"))) {
				ledger.recordNotice(row.taskId, unmetKey);
				ledger.markReminded(row.taskId, now);
				actions.push("unmet nudge to agent");
			}
		} else if (question !== undefined && (due || (unmetPending && !held))) {
			this.#deps.log.info("task_remind_deferred", { task: row.taskId, agentStatus: "question" });
			actions.push("reminder deferred (question)");
		} else if (due && (status === "working" || status === "blocked")) {
			// A busy or waiting agent is not interrupted; the next sweep judges again, so the reminder follows idle.
			this.#deps.log.info("task_remind_deferred", { task: row.taskId, agentStatus: status });
			actions.push(`reminder deferred (${status})`);
		} else if (due && status !== "gone") {
			const minutes = Math.floor(age / 60_000);
			const text = [
				`PROGRESS.md가 ${minutes}분 넘게 갱신되지 않았습니다. 지금 단계와 다음 행동을 PROGRESS.md의 updated·current·next에 반영하세요. 한 단계가 30분을 넘으면 30분마다 중간 갱신합니다.`,
				"`updated`만 바꾸면 진행으로 치지 않으니 current·next에 실제 진척을 적으세요.",
				...unmetLines(judgement.problems),
				...(noEvidence ? [NO_EVIDENCE_LINE] : []),
			].join("\n");
			if (await this.#remind(row, text)) {
				ledger.markReminded(row.taskId, now);
				actions.push("stale reminder to agent");
			}
		}
		if (closed()) return;
		const silentKey = `silent45:${base}`;
		const silentDue =
			!paused() && status === "working" && workAge >= WORKING_SILENT_NOTICE_MS && workAge < STALE_NOTICE_MS;
		if (silentDue && !(silentKey in ledger.require(row.taskId).notices)) {
			const screen = await this.#readAgent(row);
			if (closed() || paused()) return;
			const link = await this.#boardLink(row);
			if (closed() || paused()) return;
			const card = formatWorkingSilentNotice(row, Math.floor(age / 60_000), screen, link, noEvidence);
			await this.#notice(row, silentKey, card, "working silent notice", actions);
		}
		if (closed()) return;
		const staleKey = `stale2h:${base}`;
		if (!paused() && workAge >= STALE_NOTICE_MS && !(staleKey in ledger.require(row.taskId).notices)) {
			const link = await this.#boardLink(row);
			if (closed() || paused()) return;
			const asked = question === undefined ? undefined : this.#deps.ownerUserId;
			const card = formatStaleNotice(row, Math.floor(age / 60_000), link, asked, noEvidence);
			await this.#notice(row, staleKey, card, "stale notice", actions);
		}
	}

	/**
	 * File overlap between the active local tasks of one repository (same path or git common dir). Each pair sharing a
	 * file outside `docs/tasks/**` tells both task threads once per set of shared paths (frozen or not: it is for the
	 * owner) and both agents once, recorded only after the prompt went out.
	 */
	async #overlaps(): Promise<void> {
		const { changedPaths, ledger, log } = this.#deps;
		if (changedPaths === undefined) return;
		// A remote task's worktree is on another machine: never read here.
		const local = ledger.listActive().filter((row) => row.host === null);
		const pairs: Array<[TaskRow, TaskRow]> = [];
		const seen = new Map<string, boolean>(); // one repo-pair comparison per sweep, failures included
		for (const [i, a] of local.entries()) {
			for (const b of local.slice(i + 1)) {
				const key = [a.repo, b.repo].sort().join("\n");
				const known = seen.get(key) ?? (a.repo === b.repo || (await this.#repoMatches(a, [b.repo])));
				seen.set(key, known);
				if (known) pairs.push([a, b]);
			}
		}
		// The dep caches across sweeps, so a repeated read here is a map lookup, not git.
		const pathsOf = async (row: TaskRow): Promise<ReadonlySet<string> | undefined> => {
			const read = await changedPaths(row).catch((error: unknown) => {
				log.warn("task_changed_paths_failed", { task: row.taskId, error: String(error) });
				return undefined;
			});
			return read === undefined ? undefined : new Set(read);
		};
		for (const [a, b] of pairs) {
			const ofA = await pathsOf(a);
			const ofB = await pathsOf(b);
			if (ofA === undefined || ofB === undefined) continue;
			const shared = [...ofA].filter((path) => ofB.has(path) && !path.startsWith(TASK_DOCS_PREFIX)).sort();
			if (shared.length > 0) await this.#overlapNotice(a, b, shared);
		}
	}

	async #overlapNotice(a: TaskRow, b: TaskRow, shared: string[]): Promise<void> {
		const { ledger, log } = this.#deps;
		const hash = createHash("sha1").update(shared.join("\n")).digest("hex").slice(0, 8);
		const rest = shared.length - OVERLAP_PATHS_SHOWN;
		const shown = `${shared.slice(0, OVERLAP_PATHS_SHOWN).join(", ")}${rest > 0 ? ` 외 ${rest}개` : ""}`;
		const pair: Array<[TaskRow, TaskRow]> = [
			[a, b],
			[b, a],
		];
		for (const [own, other] of pair) {
			// Recorded only after the post went out, like `#restated`: a failed post is tried again next sweep.
			const key = `overlap:${other.taskId}:${hash}`;
			if (key in ledger.require(own.taskId).notices) continue;
			log.info("task_overlap", { task: own.taskId, other: other.taskId, paths: shared.length });
			const warning = `⚠️ 파일 겹침: ${a.taskId}와 ${b.taskId}가 ${shown}를 함께 고칩니다. 먼저 끝나는 쪽을 랜딩한 뒤 다른 쪽을 rebase하세요.`;
			if (await this.#post(own, warning)) ledger.recordNotice(own.taskId, key);
		}
		for (const [own, other] of pair) {
			const key = `overlapworker:${other.taskId}:${hash}`;
			if (key in ledger.require(own.taskId).notices) continue;
			const ask = `다른 TASK ${other.taskId}가 같은 파일(${shown})을 고치고 있습니다. 그 파일 변경은 범위 안에서 최소로 하고, 겹치는 함수·절을 PROGRESS.md 메모에 적으세요.`;
			const deferred = await this.#overlapPrompt(own, ask);
			if (deferred === undefined) ledger.recordNotice(own.taskId, key);
			else log.info("task_overlap_remind_deferred", { task: own.taskId, other: other.taskId, reason: deferred });
		}
	}

	/**
	 * Sends the overlap prompt unless the bot is frozen, the owner paused the task, the agent already got a prompt this
	 * sweep, or herdr says it is busy, waiting or gone; returns why it did not go out (`undefined` = sent).
	 */
	async #overlapPrompt(row: TaskRow, text: string): Promise<string | undefined> {
		if (this.#deps.frozen?.() !== undefined) return "frozen";
		const fresh = this.#deps.ledger.require(row.taskId);
		if (this.#deps.ledger.isPaused(fresh)) return "paused";
		if (agyLimitHeld(fresh)) return "agy_limit";
		if (this.#prompted.has(row.taskId)) return "prompted";
		if (this.#sweepQuestions.has(row.taskId)) return "question";
		const agent = await this.#sweepAgent(row);
		const status = agent.ok ? agent.status : undefined;
		if (status === "working" || status === "blocked" || status === "gone") return status;
		return (await this.#remind(row, text)) ? undefined : "send_failed";
	}

	/**
	 * One prompt to the agent; true when it counts as sent. An unconfirmed delivery (herdr saw no start, the text may
	 * have landed) counts too, so the agent is not sent the same prompt again on the next sweep.
	 */
	async #remind(row: TaskRow, text: string): Promise<boolean> {
		const sent = await this.#deps.remind(row, text);
		if (sent.ok) {
			this.#prompted.add(row.taskId);
			return true;
		}
		if (sent.unconfirmed === true) {
			this.#deps.log.warn("task_remind_unconfirmed", { task: row.taskId, error: sent.error ?? "unknown" });
			this.#prompted.add(row.taskId);
			return true;
		}
		this.#deps.log.warn("task_remind_failed", { task: row.taskId, error: sent.error ?? "unknown" });
		return false;
	}

	/** The screen for a wait notice; a failed or throwing read becomes the notice's "could not read" line. */
	async #readAgent(row: TaskRow): Promise<{ ok: boolean; output?: string; error?: string }> {
		return this.#deps.readAgent(row).catch((error: unknown) => ({
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		}));
	}

	/**
	 * The prose question the agent stopped on (see `questionOf`), from its session file. An unknown answer — no
	 * reader, no session path, a session file not written yet, nothing within the byte cap, a failed read — is no
	 * question, and the flow stays as it was; a failed read is logged once per run of failures.
	 */
	async #question(row: TaskRow, agent: WorkerAgentStatusResult): Promise<string | undefined> {
		const read = this.#deps.lastAnswer;
		if (read === undefined || !agent.ok || agent.sessionPath === undefined) return undefined;
		let answer: LastAnswer | undefined;
		try {
			answer = await read(row, agent.sessionPath);
		} catch (error) {
			// omp writes the session file with its first entry: a path herdr already names may not exist yet.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			if (!this.#questionReadFailing.has(row.taskId)) {
				this.#questionReadFailing.add(row.taskId);
				this.#deps.log.warn("task_question_read_failed", {
					task: row.taskId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return undefined;
		}
		this.#questionReadFailing.delete(row.taskId);
		return answer === undefined ? undefined : questionOf(answer);
	}

	/** herdr's view of the task's agent, read once per sweep. */
	async #sweepAgent(row: TaskRow): Promise<WorkerAgentStatusResult> {
		const agent = this.#sweepAgents.get(row.taskId) ?? (await this.#agentStatus(row));
		this.#sweepAgents.set(row.taskId, agent);
		return agent;
	}

	/** herdr's view of the task's agent; a failed or throwing lookup is logged and leaves the reminder as before. */
	async #agentStatus(row: TaskRow): Promise<WorkerAgentStatusResult> {
		const result = await this.#deps.agentStatus(row).catch(
			(error: unknown): WorkerAgentStatusResult => ({
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		if (!result.ok) this.#deps.log.warn("task_agent_status_failed", { task: row.taskId, error: result.error });
		return result;
	}

	#reachPost(row: TaskRow, judgement: TaskJudgement, tip?: string): (card: TaskCard) => Promise<boolean> {
		return async (card) => {
			const ok = await this.#post(row, card);
			if (ok) recordReached(this.#deps.ledger, row, judgement.reachKey, tip);
			return ok;
		};
	}

	/** The reached card with the diff view line when the board is configured. */
	#reached(
		row: TaskRow,
		judgement: TaskJudgement,
		ownerUserId: string,
		link: string | undefined,
		note?: ReachedAutoLandNote,
	): TaskCard {
		const prMode = this.#landKind.get(row.taskId) === "pr";
		return buildReachedCard(row, judgement, ownerUserId, link, note, this.#deps.diffLink?.(row), prMode);
	}

	async #boardLink(row: TaskRow): Promise<string | undefined> {
		if (this.#deps.boardLink === undefined) return undefined;
		return this.#deps.boardLink(row).catch((error: unknown) => {
			this.#deps.log.warn("task_board_link_failed", { task: row.taskId, error: String(error) });
			return undefined;
		});
	}

	/**
	 * A one-shot owner notice: posted first, recorded only when the post went out, so a failed post is tried again
	 * on the next sweep instead of losing the notice for that state.
	 */
	async #notice(row: TaskRow, key: string, card: TaskCard | string, action: string, actions: string[]): Promise<void> {
		if (key in this.#deps.ledger.require(row.taskId).notices) return;
		if (await this.#post(row, card)) {
			this.#deps.ledger.recordNotice(row.taskId, key);
			actions.push(action);
		} else this.#deps.log.warn("task_notice_post_failed", { task: row.taskId, key });
	}

	#post(row: TaskRow, card: TaskCard | string): Promise<boolean> {
		return postToThread(this.#deps.channels, this.#deps.log, row.threadRef, card);
	}

	#plainResult(row: TaskRow, summary: string, actions: string[], read = true, error?: string): TaskCheckResult {
		const result: TaskCheckResult = { taskId: row.taskId, status: row.status, read, summary, actions };
		if (error !== undefined) result.error = error;
		return result;
	}

	#result(row: TaskRow, status: TaskRow["status"], judgement: TaskJudgement, actions: string[]): TaskCheckResult {
		return {
			taskId: row.taskId,
			status,
			read: true,
			summary: summarizeJudgement(judgement, status),
			judgement,
			actions,
		};
	}
}
