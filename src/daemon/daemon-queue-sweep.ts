// 작업 백로그 큐 스윕을 데몬에 잇는다: [TASK] 스윕 한 번에 한 건씩, 사람 승인 없는 무인 착수(위험 게이트는 보류 방식).
import { join } from "node:path";
import { parseThreadRef } from "../core/normalize";
import { parseChatOrigin } from "../core/origin-key";
import { dispatchTaskSpecCore } from "../dispatch/remote-dispatch";
import { readAutoLandHold } from "../ops/apply";
import { contextMapFile, soulFilesOf } from "../safety/prompt-files";
import type { WorkerPromptInput } from "../store/db-rows";
import type { TaskDispatchDeps } from "../tasks/dispatch";
import type { QueueRow } from "../tasks/queue-records";
import { QueueSweep, type QueueSweepDeps, type QueueSweepDispatchResult } from "../tasks/queue-sweep";
import { skipExhaustedSpecTier } from "../tasks/worker-tier-quota";
import { diskHeadroom, resolvedCeiling } from "../turn/host-resources";
import { type DaemonContext, postThreadNotices, startedStore } from "./daemon-context";
import { dailyCostRefusal } from "./daemon-cost";
import { taskMailboxPort } from "./daemon-task-resume";

/** 큐 행의 `[TASK]`를 시작할 때 쓰는 `TaskDispatchDeps`: 도구 배선(`daemon-dispatch-tool.ts`)과 같은 모양이다. */
function taskDepsOf(ctx: DaemonContext, row: QueueRow, threadRef: string): TaskDispatchDeps {
	const { config } = ctx.options;
	return {
		ledger: startedStore(ctx).tasks,
		originKey: row.originKey,
		threadRef: () => threadRef,
		rootText: (ref: string) => ctx.store?.getInbound(ref)?.textRef,
		channels: ctx.channels,
		headless: taskMailboxPort(ctx),
		now: () => ctx.clock.now(),
		timezone: config.timezone,
		...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
		...(config.ompProfile === undefined ? {} : { ompProfile: config.ompProfile }),
		idStart: () => ctx.options.config.idStart,
		...(config.recordsRepo === undefined ? {} : { recordsRepo: config.recordsRepo }),
		...(ctx.options.statfs === undefined
			? {}
			: { diskHeadroom: (path: string) => diskHeadroom(path, ctx.options.statfs) }),
		...(ctx.options.hostLoad === undefined ? {} : { hostLoad: ctx.options.hostLoad }),
		hostSessions: {
			ceiling: resolvedCeiling(ctx.options.config.hostSessionCeiling),
			onPressure: () => ctx.requestIdleSweep(),
		},
		...(ctx.quotaRefusal === undefined ? {} : { quotaRefusal: ctx.quotaRefusal }),
		workspaceDir: config.workspaceDir,
		...(config.dispatchHosts === undefined ? {} : { dispatchHosts: config.dispatchHosts }),
		...(config.workerOmpArgs === undefined ? {} : { workerOmpArgs: config.workerOmpArgs }),
		...(config.hostTools?.extraDenyCommands === undefined
			? {}
			: { extraDenyCommands: config.hostTools.extraDenyCommands }),
		secretsDir: join(config.homeDir, "secrets"),
		soulFiles: soulFilesOf(config.homeDir),
		contextMap: contextMapFile(config.homeDir),
		recordPrompt: (input: WorkerPromptInput) => ctx.store?.recordWorkerPrompt(input),
		log: ctx.log,
	};
}

/** 큐 행 하나를 `[TASK]`로 시작한다: 게이트는 호출자가 준 무인 게이트, 결과는 `text`만 떼어 돌려준다. */
async function dispatchRow(
	ctx: DaemonContext,
	row: QueueRow,
	input: Parameters<QueueSweepDeps["dispatch"]>[1],
): Promise<QueueSweepDispatchResult> {
	if (row.spec === null) return { kind: "failed", error: "damaged spec_json" };
	const { config } = ctx.options;
	const laneModels = config.lanes?.models;
	const taskDeps = taskDepsOf(ctx, row, input.threadRef);
	const { gate, signal } = input;
	const result = await dispatchTaskSpecCore({
		rawHost: row.spec.requestedHost,
		spec: skipExhaustedSpecTier(row.spec.spec, laneModels, ctx.quotaRefusal),
		workerKind: row.spec.workerKind,
		task: row.spec.task,
		force: false,
		herdrOn: config.herdr !== undefined,
		hosts: config.dispatchHosts,
		dispatchPool: config.dispatchPool,
		laneLand: config.lanes?.land,
		laneModels,
		workerAgy: config.workerAgy,
		...(config.hostTools?.extraDenyCommands === undefined
			? {}
			: { extraDenyCommands: config.hostTools.extraDenyCommands }),
		probeCache: undefined,
		run: undefined,
		homeDir: config.homeDir,
		originKey: row.originKey,
		herdrOffMessage: "herdr가 꺼져 있어 원격·agy 워커를 시작할 수 없습니다",
		taskDeps: { ...taskDeps, gateBrief: async (brief) => gate(brief) },
		gateWork: async (text) => gate(text),
		signal,
	});
	switch (result.kind) {
		case "started":
			return { kind: "started", taskId: result.taskId };
		case "failed":
			return { kind: "failed", error: result.error };
		case "refused":
		case "needs_approval":
			return { kind: result.kind, reasons: result.reasons };
	}
}

/**
 * 쓸 만한 스레드가 없는 행의 새 스레드: 행의 출처 채널에 루트 글을 올리고 그 글에서 스레드를 연다.
 * 채널을 못 찾거나 플랫폼이 스레드를 열 수 없거나 게시가 실패하면 undefined(스윕이 백오프한다).
 */
async function openRowThread(ctx: DaemonContext, row: QueueRow): Promise<string | undefined> {
	try {
		const origin = parseChatOrigin(row.originKey);
		const channel = origin?.kind === "ch" ? origin.conversationId : parseThreadRef(row.threadRef)?.channel;
		const route = channel === undefined ? undefined : ctx.channels.forConversation(channel);
		if (channel === undefined || route === undefined || route.port.openThread === undefined) {
			ctx.log.warn("task_queue_thread_failed", { queue_id: row.queueId, error: "no channel to open a thread in" });
			return undefined;
		}
		const { messageId } = await route.port.post(route.target, {
			text: `[TASK] ${row.title}\n작업 백로그 큐(${row.queueId})에서 자동으로 시작합니다.`,
		});
		await route.port.openThread(
			{ platform: route.port.platform, conversationId: channel, messageId, threadId: messageId },
			`[working] ${row.title}`,
		);
		return `${channel}:${messageId}`;
	} catch (error) {
		ctx.log.warn("task_queue_thread_failed", { queue_id: row.queueId, error: String(error) });
		return undefined;
	}
}

const runners = new WeakMap<DaemonContext, { run(): Promise<void> }>();

/**
 * `ctx`의 큐 스윕 실행기(처음 부를 때 한 번 만든다). 의존성은 호출마다 `ctx`의 지금 상태를 읽어 reload가 바로 반영된다.
 * 착수 신호는 실행기당 하나: 데몬이 드레인에 들어가면 다음 `run()`이 중단하고 이후 착수는 없다(드레인은 되돌릴 수 없다).
 */
export function queueSweepOf(ctx: DaemonContext): { run(): Promise<void> } {
	const known = runners.get(ctx);
	if (known !== undefined) return known;
	const abort = new AbortController();
	const sweep = new QueueSweep({
		queue: {
			claimNext: () => startedStore(ctx).tasks.queue.claimNext(),
			markDispatched: (id, taskId) => startedStore(ctx).tasks.queue.markDispatched(id, taskId),
			markQueued: (id, reason) => startedStore(ctx).tasks.queue.markQueued(id, reason),
			markFailed: (id, error) => startedStore(ctx).tasks.queue.markFailed(id, error),
			hold: (id, reason) => startedStore(ctx).tasks.queue.hold(id, reason),
			setThreadRef: (id, ref) => startedStore(ctx).tasks.queue.setThreadRef(id, ref),
		},
		now: () => ctx.clock.now(),
		log: ctx.log,
		frozen: ctx.frozen,
		draining: () => ctx.router?.draining === true || ctx.adapters.size === 0 || ctx.store === undefined,
		autoLandHold: () => readAutoLandHold(ctx.options.config.homeDir),
		costRefusal: () => dailyCostRefusal(ctx),
		quotaRefusal: (model, originKey) => ctx.quotaRefusal?.(model, originKey),
		laneModels: () => ctx.options.config.lanes?.models,
		extraDenyCommands: () => ctx.options.config.hostTools?.extraDenyCommands,
		dispatch: (row, input) => dispatchRow(ctx, row, input),
		thread: (row) => openRowThread(ctx, row),
		notify: (threadRef, text) => postThreadNotices(ctx, [threadRef], text),
		signal: abort.signal,
	});
	const runner = {
		async run(): Promise<void> {
			if (ctx.store === undefined) {
				ctx.log.info("task_queue_sweep_no_store");
				return;
			}
			if (ctx.router?.draining === true) abort.abort();
			await sweep.run();
		},
	};
	runners.set(ctx, runner);
	return runner;
}
