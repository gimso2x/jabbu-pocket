import { type JabbuConfig, primaryOwnerUserId } from "../config";
import { boardCardLink, diffViewLink } from "../dispatch/board";
import { herdrAgentPane, realProcessRunner } from "../dispatch/omp";
import { readRemoteLastAssistant } from "../dispatch/remote-session-tail";
import type { ProcessRunner } from "../omp/process-runner-types";
import { lastAnswerOf, readLastAssistant } from "../omp/session-tail";
import { readAutoLandHold } from "../ops/apply";
import { HerdrHealthProbe } from "../ops/herdr-health";
import { OWNER_SILENCE_MINUTES } from "../owner-silence";
import type { TaskCheckRunner } from "../tasks/check-runner";
import { evaluateTask } from "../tasks/evaluate";
import type { TaskGateHooks } from "../tasks/gate";
import type { TaskLandOutcome } from "../tasks/land";
import { landKindOf } from "../tasks/land-remote";
import type { TaskRow } from "../tasks/ledger";
import { integrityBaseOf } from "../tasks/pr-land-task";
import { cachedChangedPaths, taskProgressEvidence } from "../tasks/progress-evidence";
import { notePrompt } from "../tasks/prompt-notes";
import { recordClosedTasks, recordsTicker, taskHostOf } from "../tasks/records";
import { batchAgentStatuses } from "../tasks/runtime";
import { TaskSweeper } from "../tasks/sweeper";
import { autoLandPolicy, type DaemonContext } from "./daemon-context";
import type { DaemonStore } from "./daemon-store";
import { herdrOptionsOf, SWEEP_WORKER_TIMEOUT_MS, taskRuntimeOf, taskTurnWorkAt } from "./daemon-task-resume";
import { createTaskCheckRunners } from "./task-check-runners";
import { createAfterSweep, sweepLedgerOf } from "./task-host-removed";

/** What the [TASK] sweep needs from the daemon beyond its context. */
export interface TaskSweepDeps {
	store: DaemonStore;
	config: JabbuConfig;
	herdr: JabbuConfig["herdr"];
	hostRun: ProcessRunner | undefined;
	requestTaskSweep: (taskId: string) => void;
	repoMatches: (row: TaskRow, repos: readonly string[]) => Promise<boolean>;
	autoLand: (row: TaskRow, gate?: TaskGateHooks) => Promise<TaskLandOutcome>;
	landReady: () => boolean;
	pollTaskPrLand: (row: TaskRow) => Promise<void>;
	retryPrLand: (row: TaskRow) => Promise<void>;
}

/** The herdr reachability probe (herdr on only), the local `[check: …]` queue and the [TASK] sweeper. */
export function createTaskSweep(
	ctx: DaemonContext,
	deps: TaskSweepDeps,
): {
	herdrHealth: HerdrHealthProbe | undefined;
	checkRunner: TaskCheckRunner;
	remoteCheckRunner: TaskCheckRunner;
	taskSweeper: TaskSweeper;
} {
	const { store, config, hostRun } = deps;
	const { log } = ctx;
	const skipSeen = new Set<string>(); // a read a task was left out of is logged once per `<event>:<task>:<reason>`
	const skipOnce = (event: string, row: TaskRow, reason: string) => {
		const key = `${event}:${row.taskId}:${reason}`;
		if (!skipSeen.has(key)) log.info(event, { task: row.taskId, reason });
		skipSeen.add(key);
		return undefined;
	};
	const herdrHealth =
		deps.herdr === undefined
			? undefined
			: new HerdrHealthProbe({
					homeDir: config.homeDir,
					bin: deps.herdr.bin ?? "herdr",
					run: hostRun ?? realProcessRunner,
					now: () => ctx.clock.now(),
				});
	// `deps.config` is the boot snapshot: reloadable fields (dispatchHosts, recordsRepo, herdrBoard, taskAutoLand) are read live from `ctx.options.config`.
	const hostOf = (host: string | null) => taskHostOf(ctx.options.config, host);
	const recordTask = recordsTicker(ctx, (row) => hostOf(row.host));
	const skippedAt = new Map<string, number>();
	const closedOpts = () => ({ recordsRepo: ctx.options.config.recordsRepo, skippedAt, log: ctx.log });
	const { checkRunner, remoteCheckRunner } = createTaskCheckRunners({
		tasks: store.tasks,
		hostOf,
		onDone: (taskId) => deps.requestTaskSweep(taskId),
		now: () => ctx.clock.now(),
		log,
		extraDenyCommands: () => ctx.options.config.hostTools?.extraDenyCommands,
	});
	const taskSweeper = new TaskSweeper({
		ledger: sweepLedgerOf(store.tasks, deps.herdr === undefined, ctx),
		frozen: ctx.frozen,
		checkRunner,
		evaluate: async (row, checks) => {
			await recordTask(row);
			const { tools, seams } = ctx.options.prLand ?? {};
			const base = () => integrityBaseOf(ctx.options.config, row, tools, seams?.address);
			return evaluateTask(
				row,
				hostOf(row.host),
				checks,
				row.host === null ? checkRunner : remoteCheckRunner,
				base,
				() => ctx.options.config.hostTools?.extraDenyCommands,
			);
		},
		recordClosed: () => recordClosedTasks(store.tasks, recordTask, ctx.clock.now(), closedOpts()),
		afterSweep: createAfterSweep({ ctx, store, logOnce: skipOnce }),
		pollTaskPrLand: (row) => deps.pollTaskPrLand(row),
		retryPrLand: (row) => deps.retryPrLand(row),
		landKind: (row) => landKindOf(ctx.options.config, row),
		headOf: (row) => hostOf(row.host).headOf(row.worktree),
		remind: async (row, text) => {
			const sent = await taskRuntimeOf(ctx, row, SWEEP_WORKER_TIMEOUT_MS).prompt(row, text);
			if (sent.ok || sent.unconfirmed === true)
				notePrompt(
					{ recordPrompt: (input) => store.recordWorkerPrompt(input), log },
					{ host: row.host, agent: row.agent, kind: "remind", text, originKey: row.originKey },
				);
			return sent;
		},
		agentStatus: (row) => taskRuntimeOf(ctx, row, SWEEP_WORKER_TIMEOUT_MS).status(row),
		agentStatuses: (rows) => batchAgentStatuses(rows, (row) => herdrOptionsOf(ctx, row, SWEEP_WORKER_TIMEOUT_MS)),
		readAgent: (row) => taskRuntimeOf(ctx, row, SWEEP_WORKER_TIMEOUT_MS).read(row),
		lastAnswer: async (row, sessionPath) => {
			if (row.host === null) {
				const found = readLastAssistant(sessionPath);
				return found === undefined ? undefined : lastAnswerOf(found);
			}
			const hosts = ctx.options.config.dispatchHosts;
			const entry = hosts !== undefined && Object.hasOwn(hosts, row.host) ? hosts[row.host] : undefined;
			if (entry === undefined) throw new Error(`dispatchHosts has no ${row.host}`);
			const found = await readRemoteLastAssistant(entry.ssh, sessionPath, hostRun ?? realProcessRunner);
			return found === undefined ? undefined : lastAnswerOf(found);
		},
		boardLink: async (row) => {
			if (ctx.options.config.herdrBoard === undefined || row.runtime !== "herdr") return undefined;
			const pane = await herdrAgentPane(row.agent, herdrOptionsOf(ctx, row, SWEEP_WORKER_TIMEOUT_MS));
			return boardCardLink(ctx.options.config.herdrBoard, row.host, pane, {
				onError: (error) => log.warn("task_board_link_failed", { task: row.taskId, error }),
			});
		},
		diffLink: (row) => {
			const board = ctx.options.config.herdrBoard;
			return board === undefined || row.host !== null ? undefined : diffViewLink(board, `task:${row.taskId}`);
		},
		autoLandPolicy: () => autoLandPolicy(ctx),
		repoMatches: (row, repos) => deps.repoMatches(row, repos),
		changedPaths: cachedChangedPaths(realProcessRunner, (row, reason) => skipOnce("task_overlap_skipped", row, reason)),
		progressEvidence: async (row) => {
			if (row.host !== null) return undefined;
			const evidence = await taskProgressEvidence(row, realProcessRunner);
			return evidence.ok ? evidence.key : skipOnce("task_progress_evidence_skipped", row, evidence.reason);
		},
		turnWorkAt: (row) => taskTurnWorkAt(ctx, row),
		autoLand: (row, gate) => deps.autoLand(row, gate),
		gatePending: async (row) => {
			const policy = autoLandPolicy(ctx);
			return policy !== undefined && (ctx.taskGates?.pending(row, policy) ?? false);
		},
		autoLandHold: () => readAutoLandHold(config.homeDir),
		autoLandReady: () => deps.landReady(),
		channels: ctx.channels,
		ownerUserId: primaryOwnerUserId(config.channels),
		ownerSilenceMinutes: () => OWNER_SILENCE_MINUTES,
		now: () => ctx.clock.now(),
		log,
	});
	return { herdrHealth, checkRunner, remoteCheckRunner, taskSweeper };
}
