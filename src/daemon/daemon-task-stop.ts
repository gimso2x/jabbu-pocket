import { parseTaskStopAction, taskRunId } from "../tasks/card-buttons";
import { postToThread } from "../tasks/notify";
import { type DaemonContext, startedStore } from "./daemon-context";
import type { TaskCardButtonHost } from "./daemon-task-cancel";
import { SWEEP_HERDR_TIMEOUT_MS, taskHostConfigured, taskRuntimeOf } from "./daemon-task-resume";
import { withControlSource } from "./daemon-task-web";

/** Shared pause + worker interrupt implementation for CLI/web `controlTask("pause")` and one-shot Stop buttons. */
export async function pauseTaskAndInterrupt(
	ctx: DaemonContext,
	taskId: string,
): Promise<{ ok: boolean; text: string }> {
	const tasks = startedStore(ctx).tasks;
	const row = tasks.get(taskId);
	if (row === undefined) return { ok: false, text: `TASK를 찾지 못했습니다: ${taskId}` };
	if (row.status !== "working" && row.status !== "blocked") {
		return { ok: false, text: `${taskId}는 ${row.status} 상태라 멈추지 않았습니다(working·blocked만 멈춥니다).` };
	}
	const after = tasks.pauseTask(taskId);
	if (!tasks.isPaused(after)) return { ok: false, text: `⚠️ ${taskId} 멈춤을 기록하지 못했습니다.` };
	ctx.log.info("task_paused", withControlSource({ task: taskId }));
	let worker: string;
	let stopped = false;
	const hostGone = row.runtime !== "headless" && !taskHostConfigured(ctx, row);
	if ((row.runtime === "herdr" && ctx.options.config.herdr === undefined) || hostGone) {
		worker = hostGone ? "호스트를 찾을 수 없어 Esc를 보내지 않았습니다" : "herdr가 꺼져 있어 Esc를 보내지 않았습니다";
	} else {
		const interrupted = await taskRuntimeOf(ctx, row, SWEEP_HERDR_TIMEOUT_MS).interrupt(row);
		ctx.log.info(
			"task_interrupt",
			withControlSource({ task: taskId, confirmed: interrupted.confirmed, status: interrupted.status }),
		);
		worker = interrupted.text;
		stopped = interrupted.confirmed;
	}
	const lead = stopped ? `⏸ ${taskId} 멈췄습니다` : `⚠️ ${taskId} 스윕만 멈췄습니다(워커 멈춤 미확인)`;
	return {
		ok: true,
		text: `${lead} — 스윕 재촉·stale 알림·자동 머지를 보류합니다. 워커: ${worker}. 재개는 \`계속\` 또는 \`jabbu-pocket tasks resume ${taskId}\`.`,
	};
}

/** Matches and handles `jabbu:task:stop:<taskId>:<runId>` clicks synchronously so non-stop actions return `undefined`. */
export function routeTaskStopAction(
	host: TaskCardButtonHost,
	actionId: string,
	channel: string | undefined,
	messageTs: string | undefined,
): Promise<void> | undefined {
	const stop = parseTaskStopAction(actionId);
	return stop === undefined ? undefined : handleTaskStopAction(host, stop, channel, messageTs);
}

/** Handles a `[TASK]` one-shot owner Stop button click (`jabbu:task:stop:<taskId>:<runId>`). */
export async function handleTaskStopAction(
	host: TaskCardButtonHost,
	action: { taskId: string; runId: number },
	channel: string | undefined,
	messageTs: string | undefined,
): Promise<void> {
	const { taskId, runId } = action;
	const strip = (text: string) => host.redraw("stop", taskId, channel, messageTs, { text, buttons: [] });
	const tasks = host.ctx.store?.tasks;
	const row = tasks?.get(taskId);
	if (tasks === undefined || row === undefined) {
		host.ctx.log.info("task_stop_ignored", { task: taskId, reason: "not_found" });
		await strip(`⚠️ 이 TASK를 찾을 수 없음 (${taskId})`);
		return;
	}
	if (runId !== taskRunId(row)) {
		host.ctx.log.info("task_stop_ignored", { task: taskId, runId, reason: "stale_run" });
		await strip("⚠️ 이전 실행의 중지 버튼이라 무효화되었습니다.");
		return;
	}
	if (row.status !== "working" && row.status !== "blocked") {
		host.ctx.log.info("task_stop_ignored", { task: taskId, status: row.status, reason: "wrong_status" });
		await strip(`⚠️ ${taskId}는 ${row.status} 상태라 중지할 수 없습니다.`);
		return;
	}
	if (!tasks.recordNotice(taskId, `stop:${runId}`)) {
		host.ctx.log.info("task_stop_ignored", { task: taskId, runId, reason: "already_stopped" });
		await strip("⏹ 이미 처리된 단발 중지 버튼입니다.");
		return;
	}
	const outcome = await pauseTaskAndInterrupt(host.ctx, taskId);
	host.ctx.log.info("task_stop_requested", { task: taskId, runId, ok: outcome.ok });
	await strip(`⏹ ${outcome.text}`);
	await postToThread(host.ctx.channels, host.ctx.log, row.threadRef, outcome.text);
}
