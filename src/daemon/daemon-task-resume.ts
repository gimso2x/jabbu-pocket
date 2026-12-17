import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { COLD_RESUME_ROTATE_DEFAULT_TOKENS } from "../config";
import { sessionToResume, type TurnSettledInfo } from "../core/mailbox-types";
import { sessionDirFor } from "../core/origin";
import { isLaneOrigin, isTaskOrigin, TASK_ORIGIN_PREFIX, taskOriginKey } from "../core/origin-prefixes";
import type { HerdrRunnerOptions } from "../dispatch/omp";
import type { OmpSessionDriver } from "../omp/driver";
import { hostedOmpOverlayPath } from "../omp/hosted-overlay";
import type { TaskDispatchDeps } from "../tasks/dispatch";
import type { TaskLedger, TaskRow } from "../tasks/ledger";
import type { TaskMailboxPort, TaskRuntime } from "../tasks/runtime";
import { type DaemonContext, startedStore } from "./daemon-context";

/** The ledger row of a [TASK] worker origin `jabbu/task/<agent>`; undefined for any other origin or a row that is gone. */
export function taskOfOrigin(ledger: TaskLedger | undefined, originKey: string): TaskRow | undefined {
	if (ledger === undefined || !isTaskOrigin(originKey)) return undefined;
	return ledger.getByAgent(originKey.slice(TASK_ORIGIN_PREFIX.length), null);
}

/** The headless runtime's view of the daemon: one Mailbox origin per task (`jabbu/task/<agent>`), the same router as lanes. */
export function taskMailboxPort(ctx: DaemonContext): TaskMailboxPort {
	const mailbox = (originKey: string) => {
		if (ctx.router === undefined) throw new Error("daemon not started");
		return ctx.router.mailbox(originKey);
	};
	return {
		sessionDirFor: (originKey) => sessionDirFor(join(ctx.options.config.homeDir, "sessions"), originKey, 1),
		ensureOrigin: (originKey, sessionDir) => startedStore(ctx).ensureOrigin(originKey, sessionDir),
		hasOrigin: (originKey) => startedStore(ctx).getOrigin(originKey) !== undefined,
		route: (record) => ctx.router?.route(record) ?? Promise.reject(new Error("daemon not started")),
		busy: (originKey) => mailbox(originKey).state.busy,
		sessionFile: (originKey) => {
			const origin = startedStore(ctx).getOrigin(originKey);
			return origin === undefined ? undefined : sessionToResume(origin);
		},
		lastAgyAnswer: (originKey) => {
			const origin = startedStore(ctx).getOrigin(originKey);
			if (origin === undefined) return undefined;
			const { AGY_LAST_ANSWER_FILE } = require("../omp/agy-print-answer") as typeof import("../omp/agy-print-answer");
			const path = join(origin.sessionDir, AGY_LAST_ANSWER_FILE);
			return existsSync(path) ? readFileSync(path, "utf8") : undefined;
		},
		pauseTurn: (originKey) => mailbox(originKey).pauseTurn(),
		stopWhenIdle: (originKey) => mailbox(originKey).stopWhenIdle(),
		resumePending: (originKey) => mailbox(originKey).resumePending(),
	};
}

/** The `env` and `baseEnv` every bot RPC child gets (`botRpcEnv` in run.ts). */
export interface TaskRpcEnv {
	env: Record<string, string>;
	baseEnv?: Record<string, string | undefined>;
}

/**
 * The headless resume's extra omp args: the worker floors joined into the owner's `--append-system-prompt`
 * value as ONE flag (like #1448 for ssh starts) — omp's duplicate-flag semantics are unverified, and one
 * combined flag is correct under either (concatenate or last-wins), so neither the floors nor the owner's
 * prompt can be silently dropped for the resumed turn.
 */
export function headlessResumeArgs(
	workerOmpArgs: readonly string[] | undefined,
	workerModel: string | null,
	floors: string,
): string[] {
	const { withWorkerFloors } = require("../tasks/ssh-omp-runtime") as typeof import("../tasks/ssh-omp-runtime");
	const { withWorkerModel } = require("../tasks/worker-tier") as typeof import("../tasks/worker-tier");
	return withWorkerFloors(withWorkerModel(workerOmpArgs, workerModel), floors);
}

/**
 * The child of a [TASK] worker origin, whatever the bot's own `agent`, with the model fixed at registration. An agy row
 * (`agy:<model>`) gets the agy print driver: the herdr worker's `--settings` deny rules, the worker floors ahead of each
 * new conversation. Any other row gets headless omp `--mode rpc` (no dialog answerer, so `ask` is cancelled), no jabbu
 * host tools, the worker floors as system prompt.
 */
export function taskDriver(
	ctx: DaemonContext,
	originKey: string,
	sessionDir: string,
	rpcEnv: TaskRpcEnv,
): OmpSessionDriver {
	const row = taskOfOrigin(ctx.store?.tasks, originKey);
	if (row === undefined) throw new Error(`task_row_missing: ${originKey}`);
	const { config } = ctx.options;
	const secretsDir = join(config.homeDir, "secrets");
	const { agyModelOf, agySecretsDirs, agySettings } =
		require("../tasks/worker-tier") as typeof import("../tasks/worker-tier");
	const { buildWorkerFloorsPrompt } = require("../safety/prompt") as typeof import("../safety/prompt");
	const agy = agyModelOf(row.workerModel);
	if (agy !== undefined) {
		const { agyWorkspacesOf } = require("../tasks/records-docs") as typeof import("../tasks/records-docs");
		const { AgyPrintDriver } = require("../omp/agy-print-driver") as typeof import("../omp/agy-print-driver");
		const workspaces = agyWorkspacesOf(row);
		return new AgyPrintDriver({
			agyExecutable: config.agyExecutable ?? "agy",
			cwd: row.worktree,
			sessionDir,
			model: agy,
			settings: agySettings(workspaces, agySecretsDirs(secretsDir), config.hostTools?.extraDenyCommands),
			addDirs: workspaces.filter((dir) => dir !== row.worktree),
			workerFloors: buildWorkerFloorsPrompt(secretsDir, row, config.promptLanguage),
			rotateTokens: config.coldResumeRotateTokens ?? COLD_RESUME_ROTATE_DEFAULT_TOKENS,
			logName: row.agent,
			// The worker's session note would repeat the brief, as for a herdr worker (`startHerdrAgent`).
			env: { ...rpcEnv.env, OMP_WIKI_NOTE_DISABLE: "1" },
			...(rpcEnv.baseEnv === undefined ? {} : { baseEnv: rpcEnv.baseEnv }),
			log: ctx.log,
			originKey,
		});
	}
	const { RpcOmpDriver } = require("../omp/rpc-driver") as typeof import("../omp/rpc-driver");
	return new RpcOmpDriver({
		ompExecutable: config.ompExecutable,
		cwd: row.worktree,
		sessionDir,
		...rpcEnv,
		baseOverlayConfig: hostedOmpOverlayPath(),
		...(config.ompConfigOverlay === undefined ? {} : { overlayConfig: config.ompConfigOverlay }),
		extraArgs: headlessResumeArgs(
			config.workerOmpArgs,
			row.workerModel,
			buildWorkerFloorsPrompt(secretsDir, row, config.promptLanguage),
		),
		hostTools: [],
		log: ctx.log,
	});
}

/**
 * A headless agy [TASK] turn that ended on agy's limit (the print driver already ended its child): the task is blocked
 * with one owner card, as the sweep does on a herdr agy screen. Run in the background: the turn's settlement never waits
 * on the ledger or a post.
 */
export function noteAgyTaskLimit(ctx: DaemonContext, info: TurnSettledInfo): void {
	const error = info.error;
	if (error === undefined) return;
	const { AGY_RATE_LIMIT_HEAD } = require("../omp/agy-quota") as typeof import("../omp/agy-quota");
	if (!error.startsWith(AGY_RATE_LIMIT_HEAD)) return;
	const row = taskOfOrigin(ctx.store?.tasks, info.originKey);
	const { agyModelOf } = require("../tasks/worker-tier") as typeof import("../tasks/worker-tier");
	if (
		row === undefined ||
		row.runtime !== "headless" ||
		agyModelOf(row.workerModel) === undefined ||
		(row.status !== "working" && row.status !== "blocked")
	)
		return;
	const sweeper = ctx.taskSweeper;
	if (sweeper === undefined) {
		ctx.log.warn("task_agy_limit_unhandled", { task: row.taskId, reason: "no task sweeper" });
		return;
	}
	sweeper.blockOnAgyLimit(row, error).catch((cause: unknown) => {
		ctx.log.warn("task_agy_limit_failed", { task: row.taskId, error: String(cause) });
	});
}

/** Handles turn settlement side effects: the turn's pending approval input is dropped, agy 429 task blocking, and unreported work-lane utterance recovery. */
export function handleTurnSettled(ctx: DaemonContext, info: TurnSettledInfo): void {
	ctx.broker?.dropInput(info.originKey, "turn_ended");
	noteAgyTaskLimit(ctx, info);
	if (!isLaneOrigin(info.originKey)) return;
	const lane = ctx.store?.getLaneByOrigin(info.originKey);
	const { evaluateUnreportedLaneTurn } = require("../lanes/turn-utterance") as typeof import("../lanes/turn-utterance");
	const evaluated = evaluateUnreportedLaneTurn(lane, info);
	if (evaluated === undefined || lane === undefined) return;
	const route = ctx.channels.forThreadRef(lane.threadRef);
	if (route === undefined) return;
	void route.port
		.post(route.target, { text: evaluated.text })
		.then(() => ctx.log.info("lane_unreported_turn_posted", { lane: lane.name, hasUtterance: evaluated.hasUtterance }))
		.catch((error: unknown) => ctx.log.warn("lane_unreported_turn_failed", { lane: lane.name, error: String(error) }));
}

/** `resumeTask`'s deps from the daemon's own: the live config, the ledger, the herdr runner of the sweep and the headless port. */
export function taskResumeDeps(ctx: DaemonContext, ledger: TaskLedger, row: TaskRow): TaskDispatchDeps {
	const { options, store, channels, clock, log } = ctx;
	const config = options.config;
	const { contextMapFile, soulFilesOf } = require("../safety/prompt-files") as typeof import("../safety/prompt-files");
	return {
		ledger,
		originKey: row.originKey,
		threadRef: () => row.threadRef,
		rootText: () => undefined,
		channels,
		now: () => clock.now(),
		timezone: config.timezone,
		...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
		...(config.ompProfile === undefined ? {} : { ompProfile: config.ompProfile }),
		workspaceDir: config.workspaceDir,
		contextMap: contextMapFile(config.homeDir),
		...(config.dispatchHosts === undefined ? {} : { dispatchHosts: config.dispatchHosts }),
		...(config.recordsRepo === undefined ? {} : { recordsRepo: config.recordsRepo }),
		...(config.workerOmpArgs === undefined ? {} : { workerOmpArgs: config.workerOmpArgs }),
		...(config.hostTools?.extraDenyCommands === undefined
			? {}
			: { extraDenyCommands: config.hostTools.extraDenyCommands }),
		secretsDir: join(config.homeDir, "secrets"),
		soulFiles: soulFilesOf(config.homeDir),
		...(options.hostRun === undefined ? {} : { run: options.hostRun }),
		headless: taskMailboxPort(ctx),
		recordPrompt: (input) => store?.recordWorkerPrompt(input),
		log,
	};
}

/**
 * Whether the owner's pause holds the task of a [TASK] origin: its rows wait until a follow-up lifts the hold.
 * `orBlocked`: a task blocked on the owner's answer waits as well (no retry of its pending rows).
 */
export function taskHeld(ledger: TaskLedger | undefined, originKey: string, orBlocked = false): boolean {
	const row = taskOfOrigin(ledger, originKey);
	return row !== undefined && (ledger?.isPaused(row) === true || (orBlocked && row.status === "blocked"));
}

/** A [TASK] origin whose task is closed (done, cancelled) or gone: a cut turn of it is not resumed. */
export function taskClosed(ledger: TaskLedger, originKey: string): boolean {
	if (!isTaskOrigin(originKey)) return false;
	const status = taskOfOrigin(ledger, originKey)?.status;
	return status === undefined || status === "done" || status === "cancelled";
}

/**
 * The ledger as the sweep sees it: only the active and in-review rows `keep` takes (a daemon without herdr leaves the
 * herdr rows alone); every other call goes to the ledger itself.
 */
export function ledgerOf(ledger: TaskLedger, keep: (row: TaskRow) => boolean): TaskLedger {
	return new Proxy(ledger, {
		get(target, key) {
			if (key === "listActive" || key === "listInReview") return () => target[key]().filter(keep);
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** The sweep's bound on one worker-runtime call: a wedged remote host stalls one row, not the sweep. */
export const SWEEP_WORKER_TIMEOUT_MS = 20_000;

/** The herdr call options of a task's host: a dispatch host's ssh target and herdr binary, the local ones otherwise. */
export function herdrOptionsOf(ctx: DaemonContext, row: TaskRow, timeoutMs?: number): HerdrRunnerOptions {
	const entry =
		row.host !== null && Object.hasOwn(ctx.options.config.dispatchHosts ?? {}, row.host)
			? ctx.options.config.dispatchHosts?.[row.host]
			: undefined;
	const run = ctx.options.hostRun;
	return {
		cwd: ctx.options.config.workspaceDir,
		...(entry === undefined ? {} : { sshTarget: entry.ssh }),
		...(entry?.herdrBin === undefined ? {} : { herdrBin: entry.herdrBin }),
		...(run === undefined ? {} : { run }),
		...(timeoutMs === undefined ? {} : { timeoutMs }),
	};
}

/** Whether a row's host is still in dispatchHosts (a local row always is). */
export function taskHostConfigured(ctx: DaemonContext, row: TaskRow): boolean {
	return row.host === null || Object.hasOwn(ctx.options.config.dispatchHosts ?? {}, row.host);
}

/** The worker of a task by its recorded runtime: herdr (the row host's options) or the daemon's Mailbox. */
export function taskRuntimeOf(ctx: DaemonContext, row: TaskRow, timeoutMs?: number): TaskRuntime {
	// A removed dispatch host is an error, not a fallback to the local herdr: herdrOptionsOf returns no sshTarget
	// for it, and the Esc/status/read would then go to the local herdr about a remote agent.
	if (row.runtime !== "headless" && !taskHostConfigured(ctx, row)) throw new Error(`알 수 없는 호스트: ${row.host}`);
	const { runtimeFor } = require("../tasks/runtime") as typeof import("../tasks/runtime");
	const { sshOmpOptionsFromHost } = require("../tasks/ssh-omp-runtime") as typeof import("../tasks/ssh-omp-runtime");
	return runtimeFor(row, {
		herdr: (r) => herdrOptionsOf(ctx, r, timeoutMs),
		headless: taskMailboxPort(ctx),
		sshOmp: (r) =>
			sshOmpOptionsFromHost(
				ctx.options.config.dispatchHosts,
				r.host,
				ctx.options.hostRun,
				join(ctx.options.config.homeDir, "secrets"),
				ctx.options.config.promptLanguage,
				timeoutMs,
				ctx.options.config.ompProfile,
			),
		warn: (event, fields) => ctx.log.warn(event, fields),
	});
}

/** Latest completed work timestamp of a headless task's running turn, or undefined when idle / herdr. */
export function taskTurnWorkAt(ctx: DaemonContext, row: TaskRow): number | undefined {
	if (row.runtime !== "headless") return undefined;
	const origin = taskOriginKey(row.agent);
	if (!ctx.router?.busyOrigins().includes(origin)) return undefined;
	return ctx.router.mailbox(origin).lastTurnWorkAt;
}
