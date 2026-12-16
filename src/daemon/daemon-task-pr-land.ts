import type { LanePrLand, PrLandOutcome } from "../lane-meta-deps";
import { defaultPrTools, type PrTools } from "../lanes/pr";
import { BOUNCES_MAX, openPrLanding, runPrLanding } from "../lanes/pr-land";
import { prLandDeps } from "../lanes/pr-land-deps";
import { runPrLandSerialized } from "../lanes/pr-land-queue";
import type { RemoteLandMode } from "../lanes/pr-land-remote";
import {
	type LaneLandMode,
	PR_LAND_POLL_MS,
	type PrLandDeps,
	prOpenedText,
	reworkedPrLand,
} from "../lanes/pr-land-steps";
import { defaultGit, type GitRunner } from "../lanes/verify";
import { readAutoLandHold } from "../ops/apply";
import { resumeTask } from "../tasks/dispatch";
import { resolveTaskHost } from "../tasks/host";
import { clip, type TaskLandDeps, type TaskLandResult, taskLandHold, taskPausedHold } from "../tasks/land";
import {
	dropTaskTempRef,
	isRemoteMode,
	landModeOfRow,
	localRepoOf,
	type RemoteLandEnv,
	remoteWorktree,
} from "../tasks/land-remote";
import type { TaskRow } from "../tasks/ledger";
import type { TaskLandRecord } from "../tasks/ledger-schema";
import { postPrLandStop, prLandNoticeKey } from "../tasks/pr-land-retry";
import {
	activePrLandRecord,
	allowMergeOf,
	finishTaskPrLand,
	openPrAtTip,
	planTaskPrLand,
	prLandInputOf,
	reworkPrompt,
	settledPrLandRecord,
} from "../tasks/pr-land-task";
import { type DaemonContext, postThreadNotices } from "./daemon-context";
import { reworkRecord, stoppedRecord } from "./daemon-task-pr-rework";
import { taskResumeDeps } from "./daemon-task-resume";

/** Consecutive failed runs (git or gh could not run) after which a landing is left to the owner (`blocked`). */
const ERRORS_MAX = 3;

/** The landing of a task on a host: its mode, the commit and base branch, and the PR's repository once it is pushed. */
type RemoteAt = { mode: RemoteLandMode; sha: string; baseBranch: string; slug?: string | undefined };
/** One landing's identity: who asked, the commit that was judged and the base branch it goes onto. */
type LandAt = { requestedBy: TaskLandRecord["requestedBy"]; sha: string; baseBranch: string };

/**
 * The PR landing of a reached [TASK] (local, or on a `dispatchHosts` host) in a `lanes.land` pr repository: the landing
 * call (`hook`), the sweep's CI poll (`poll`) and what a run comes to (`tasks.land_json`, thread lines, a worker sent
 * back). Shares `DaemonTaskLanding`'s lock: a landing, a click and a poll never overlap.
 */
export class DaemonTaskPrLand {
	readonly #ctx: DaemonContext;
	readonly #locks: Set<string>;
	readonly #afterDone: (row: TaskRow) => Promise<string[]>;
	/** Consecutive failed runs per task (in memory: a restart starts the count again). */
	readonly #errors = new Map<string, number>();
	/** The last read failure told per task: the same reason is not repeated until a read succeeds. */
	readonly #warned = new Map<string, string>();
	/** Cut on stop (as PrLandHost's): in-flight reads die with the daemon instead of running to their timeout. */
	readonly #abort = new AbortController();

	constructor(ctx: DaemonContext, locks: Set<string>, afterDone: (row: TaskRow) => Promise<string[]>) {
		this.#ctx = ctx;
		this.#locks = locks;
		this.#afterDone = afterDone;
	}

	/** The reads of a poll are cut; the write steps are not aborted — a re-run continues from the saved step. */
	stop(): void {
		this.#abort.abort();
	}

	/** The `TaskLandDeps.pr` of one core landing. */
	hook(mode: "auto" | "button", landMode: LaneLandMode | RemoteLandMode): NonNullable<TaskLandDeps["pr"]> {
		return (row, deps) => this.#land(row, deps, mode, landMode);
	}

	/** One poll of a review task's open pull request; a task that is not `active` is left alone. */
	async poll(row: TaskRow): Promise<void> {
		const { taskId } = row;
		if (this.#locks.has(taskId)) return;
		this.#locks.add(taskId);
		try {
			await this.#poll(taskId);
		} catch (error) {
			await this.#failed(taskId, error);
		} finally {
			this.#locks.delete(taskId);
		}
	}

	/** What a task on a `dispatchHosts` host is landed with. */
	#remoteEnv(git: GitRunner): RemoteLandEnv {
		const { options } = this.#ctx;
		return {
			config: options.config,
			run: options.herdrRun,
			tools: this.#tools(),
			git,
			address: options.prLand?.seams?.address,
		};
	}

	#tools(): PrTools {
		return this.#ctx.options.prLand?.tools ?? defaultPrTools;
	}

	/** `remote`: the landing of a task on a host (its worktree and base branch are cleaned up over ssh; `slug` = the PR's repository). */
	#depsOf(row: TaskRow, save: (prLand: LanePrLand) => void, remote?: RemoteAt): PrLandDeps {
		const { tools, seams } = this.#ctx.options.prLand ?? {};
		const beforeCleanup = () => this.#ctx.wikiNotes?.taskDraft(row) ?? Promise.resolve();
		const at = remote === undefined ? undefined : { ...remote, beforeCleanup, preserveEvidence: beforeCleanup };
		const worktree =
			at === undefined ? undefined : remoteWorktree(this.#remoteEnv(seams?.git ?? defaultGit), row, at.mode, at);
		return prLandDeps({
			seams,
			tools,
			signal: this.#abort.signal,
			removeWorktree: (input) => resolveTaskHost(null, undefined).removeWorktree(input),
			beforeCleanup,
			...(worktree === undefined ? {} : { worktree }),
			now: () => this.#ctx.clock.now(),
			save,
		});
	}

	#store() {
		const store = this.#ctx.store;
		if (store === undefined) throw new Error("daemon not started");
		return store.tasks;
	}

	/** The landing call: merge the base branch in, judge the fixed tip again, then open the PR (never a `handoff`). */
	async #land(
		row: TaskRow,
		deps: TaskLandDeps,
		mode: "auto" | "button",
		landMode: LaneLandMode | RemoteLandMode,
	): Promise<TaskLandResult> {
		const requestedBy = mode === "auto" ? "auto" : "owner";
		const tasks = this.#store();
		const now = this.#ctx.clock.now();
		let latest: LanePrLand | undefined;
		const record = tasks.get(row.taskId)?.land ?? undefined;
		try {
			const git = deps.git ?? defaultGit;
			const open = mode === "button" && !isRemoteMode(landMode) ? await openPrAtTip(row, record, git) : undefined;
			if (open !== undefined) return { state: "pr-open", url: open };
			await deps.stopChecks?.(row.taskId);
			const plan = await planTaskPrLand({
				row,
				landMode,
				mode,
				record,
				deps,
				env: this.#remoteEnv(git),
				tools: this.#tools(),
				git,
				log: this.#ctx.log,
				now,
			});
			const paused = deps.pausedReason?.();
			if (paused !== undefined) return await this.#stopped(row, paused, deps);
			if (plan.kind === "stop") return await this.#stopped(row, plan.reason, deps);
			const { sha, baseBranch } = plan;
			if (plan.kind === "rework")
				return await this.#settle(row, { requestedBy, sha, baseBranch }, { kind: "rework", ...plan.rework });
			latest = plan.prLand;
			const outcome = await runPrLandSerialized(plan.repo, () =>
				(plan.resume ? runPrLanding : openPrLanding)(
					prLandInputOf(row, landMode, {
						repo: plan.repo,
						baseBranch,
						sha,
						frozen: () => this.#ctx.frozen() !== undefined,
						prLand: plan.prLand,
						...(plan.allowMerge === undefined ? {} : { allowMerge: plan.allowMerge }),
					}),
					this.#depsOf(
						row,
						(prLand) => {
							latest = prLand;
							tasks.setLand(row.taskId, { mode: "pr", state: "active", requestedBy, sha, baseBranch, prLand });
						},
						isRemoteMode(landMode) ? { mode: landMode, sha, baseBranch, slug: plan.prLand?.slug } : undefined,
					),
				),
			);
			this.#errors.delete(row.taskId);
			const at: LandAt = { requestedBy, sha, baseBranch };
			if (outcome.kind === "waiting") {
				const parked = { ...(latest ?? { branch: row.branch }), lastPolledAt: now };
				tasks.setLand(row.taskId, { mode: "pr", state: "active", requestedBy, sha, baseBranch, prLand: parked });
				return { state: "pr-open", url: parked.url ?? "" };
			}
			if (outcome.kind === "landed")
				return await this.#landed(row, at, outcome, latest ?? { branch: row.branch }, false);
			return await this.#settle(row, at, outcome, latest);
		} catch (error) {
			await this.#failed(row.taskId, error);
			return { state: "blocked", reason: clip(`반영 오류: ${error instanceof Error ? error.message : String(error)}`) };
		}
	}

	/** A landing that stopped before the PR: the record that exists (a landing of an earlier commit) waits for the owner too. */
	async #stopped(row: TaskRow, reason: string, deps: TaskLandDeps, sha?: string): Promise<TaskLandResult> {
		const record = this.#store().get(row.taskId)?.land;
		const clipped = clip(reason);
		if (record) this.#store().setLand(row.taskId, await stoppedRecord(this.#ctx, row, record, clipped, deps.git, sha));
		return { state: "blocked", reason: clipped };
	}

	/** Saves what a run came to: `blocked`/`held` wait for the owner (`announce` says why once), `rework` sends the worker back, `pr-open` stays `active`. */
	async #settle(
		row: TaskRow,
		at: LandAt,
		outcome: Exclude<PrLandOutcome, { kind: "waiting" | "landed" }>,
		latest?: LanePrLand,
		announce = false,
	): Promise<TaskLandResult> {
		const tasks = this.#store();
		if (outcome.kind !== "pr-open") await dropTaskTempRef(this.#remoteEnv(defaultGit), this.#ctx.options.config, row);
		switch (outcome.kind) {
			case "pr-open":
				tasks.setLand(row.taskId, activePrLandRecord(at, outcome.prLand));
				this.#tell(row, prOpenedText(outcome.prLand.url, outcome.autoMerge !== false));
				return { state: "pr-open", url: outcome.prLand.url ?? "" };
			case "blocked":
			case "held": {
				const reason = clip(outcome.reason);
				const prLand = latest ?? tasks.get(row.taskId)?.land?.prLand ?? { branch: row.branch };
				tasks.setLand(row.taskId, settledPrLandRecord(at, outcome.kind, reason, prLand));
				const key = prLandNoticeKey(outcome.kind, at.sha, reason);
				if (announce && !(key in tasks.require(row.taskId).notices))
					if (await postPrLandStop(this.#ctx, row, outcome.kind, reason)) tasks.recordNotice(row.taskId, key);
				return { state: "blocked", reason };
			}
			case "rework":
				return this.#rework(row, at, outcome.reason, outcome.notice, outcome.prLand);
		}
	}

	/** The worker works again on the same branch; the landing record keeps the PR (no step, no commit). */
	async #rework(row: TaskRow, at: LandAt, reason: string, notice: string, saved: LanePrLand): Promise<TaskLandResult> {
		const { log, frozen } = this.#ctx;
		const tasks = this.#store();
		const clipped = clip(reason);
		const prLand = reworkedPrLand(saved);
		const paused = taskPausedHold(tasks.get(row.taskId), tasks);
		const stop =
			paused !== undefined
				? clip(`${paused}: ${clipped}`)
				: (saved.bounces ?? 0) > BOUNCES_MAX && `${BOUNCES_MAX}번 반송된 뒤에도 고쳐지지 않음: ${clipped}`;
		if (stop) {
			tasks.setLand(row.taskId, reworkRecord(at, "blocked", stop, prLand));
			return { state: "blocked", reason: stop };
		}
		tasks.setLand(row.taskId, reworkRecord(at, "rework", clipped, prLand));
		log.info("task_pr_land_rework", { task: row.taskId, reason: clipped });
		this.#tell(row, notice);
		if (frozen() !== undefined) {
			log.warn("task_pr_rework_held_frozen", { task: row.taskId });
			this.#tell(
				row,
				`🔄 ${clipped}. 동결 중이라 워커에 안내를 보내지 않았습니다 — 동결이 풀린 뒤 이 스레드에 지시하세요.`,
			);
			return { state: "rework", reason: clipped };
		}
		try {
			const answer = await resumeTask(taskResumeDeps(this.#ctx, tasks, row), {
				id: row.taskId,
				task: reworkPrompt(row.branch, clipped, notice),
				host: row.host ?? undefined,
			});
			if (answer.startsWith("재개 실패")) this.#tell(row, `⚠️ 워커를 깨우지 못했습니다: ${clip(answer)}`);
		} catch (error) {
			log.warn("task_pr_rework_resume_failed", { task: row.taskId, error: String(error) });
			this.#tell(row, `⚠️ 워커를 깨우지 못했습니다: ${clip(String(error))}`);
		}
		return { state: "rework", reason: clipped };
	}

	/** A one-line notice in the task's thread. */
	#tell(row: TaskRow, text: string): void {
		postThreadNotices(this.#ctx, [row.threadRef], text);
	}

	async #poll(taskId: string): Promise<void> {
		const { log, clock, options, frozen } = this.#ctx;
		const tasks = this.#store();
		const row = tasks.get(taskId);
		const record = row?.land;
		if (row === undefined || row.status !== "review" || record?.state !== "active") return;
		const now = clock.now();
		if (record.prLand.lastPolledAt !== undefined && now - record.prLand.lastPolledAt < PR_LAND_POLL_MS) return;
		const { sha, baseBranch } = record;
		const at = { requestedBy: record.requestedBy, sha: sha ?? "", baseBranch: baseBranch ?? "" };
		const landMode =
			sha === undefined || baseBranch === undefined ? undefined : await landModeOfRow(options.config, row);
		if (sha === undefined || baseBranch === undefined || landMode?.config.mode !== "pr") {
			const reason =
				sha === undefined || baseBranch === undefined
					? "PR 반영 기록에 커밋·기준 브랜치가 없습니다."
					: "lanes.land 설정이 pr이 아닙니다.";
			await this.#settle(row, at, { kind: "blocked", reason }, record.prLand, true);
			return;
		}
		// A freeze, an owner pause or an apply rollback's hold stops the merge step; the PR is still read.
		const held = () =>
			taskLandHold(tasks.get(taskId) ?? row, {
				frozen: frozen() !== undefined,
				paused: tasks.isPaused(tasks.get(taskId) ?? row),
				hold: record.requestedBy === "auto" ? readAutoLandHold(options.config.homeDir) : undefined,
			}) !== undefined;
		let latest = record.prLand;
		const input = prLandInputOf(row, landMode, {
			repo: localRepoOf(row, landMode),
			baseBranch,
			sha,
			frozen: held,
			prLand: record.prLand,
			allowMerge: allowMergeOf(record.prLand, landMode.config),
		});
		const remote = isRemoteMode(landMode) ? { mode: landMode, sha, baseBranch, slug: record.prLand.slug } : undefined;
		const outcome = await runPrLandSerialized(localRepoOf(row, landMode), () =>
			runPrLanding(
				input,
				this.#depsOf(
					row,
					(prLand) => {
						latest = prLand;
						tasks.setLand(taskId, { ...record, prLand });
					},
					remote,
				),
			),
		);
		this.#errors.delete(taskId);
		if (outcome.kind === "waiting") {
			tasks.setLand(taskId, { ...record, prLand: { ...latest, lastPolledAt: now } });
			if (outcome.warn === undefined) this.#warned.delete(taskId);
			else if (this.#warned.get(taskId) !== outcome.warn) {
				this.#warned.set(taskId, outcome.warn);
				log.warn("task_pr_land_read_failed", { task: taskId, reason: outcome.warn });
				this.#tell(row, `⚠️ PR 반영 읽기 실패 · ${outcome.warn}`);
			}
			return;
		}
		if (outcome.kind === "landed") await this.#landed(row, at, outcome, latest);
		else await this.#settle(row, at, outcome, latest, true);
	}

	/** Merged and synced: the task is `done` by the core, its worker and note are closed out, the thread told once. */
	async #landed(
		row: TaskRow,
		at: LandAt,
		outcome: Extract<PrLandOutcome, { kind: "landed" }>,
		prLand: LanePrLand,
		noteWiki = true,
	): Promise<TaskLandResult> {
		return await finishTaskPrLand({
			row,
			at,
			outcome,
			prLand,
			noteWiki,
			transition: (reason) => this.#store().transition(row.taskId, "done", "core-land", reason),
			afterDone: () => this.#afterDone(row),
			wikiDone: async (lines) => {
				await this.#ctx.wikiNotes?.taskDone(row.taskId, lines);
			},
			log: this.#ctx.log,
			tell: (text) => this.#tell(row, text),
		});
	}

	/** A run that threw (git or gh could not run): the fetched temporary ref is dropped on every error — the next attempt re-fetches it, and a restart resets this in-memory count — the step stays saved and the third in a row waits for the owner. The stop card is posted once per reason: the settle path's `prLandNoticeKey` dedup applies here too, so a retried landing that fails three more times does not post the same card again. */
	async #failed(taskId: string, error: unknown): Promise<void> {
		const count = (this.#errors.get(taskId) ?? 0) + 1;
		this.#errors.set(taskId, count);
		const text = error instanceof Error ? error.message : String(error);
		this.#ctx.log.warn("task_pr_land_failed", { task: taskId, count, error: text });
		const row = this.#store().get(taskId);
		if (row !== undefined) await dropTaskTempRef(this.#remoteEnv(defaultGit), this.#ctx.options.config, row);
		if (count < ERRORS_MAX || row?.land === null || row === undefined) return;
		this.#errors.delete(taskId);
		const reason = clip(`${count}번 연속 실패: ${text}`);
		const key = prLandNoticeKey("blocked", row.land?.sha, reason);
		this.#store().setLand(taskId, { ...row.land, state: "blocked", reason });
		await dropTaskTempRef(this.#remoteEnv(defaultGit), this.#ctx.options.config, row);
		if (!(key in this.#store().require(taskId).notices) && (await postPrLandStop(this.#ctx, row, "blocked", reason)))
			this.#store().recordNotice(taskId, key);
	}
}
