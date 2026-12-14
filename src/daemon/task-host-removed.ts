import type { TaskLedger, TaskRow } from "../tasks/ledger";
import { postToThread } from "../tasks/notify";
import type { DaemonContext } from "./daemon-context";
import { queueSweepOf } from "./daemon-queue-sweep";
import type { DaemonStore } from "./daemon-store";
import { ledgerOf, taskHostConfigured } from "./daemon-task-resume";
import { taskThreadStatusSync } from "./task-thread-status";

/** Logs a skipped read once per `<event>:<task>:<reason>` (the sweep's `skipOnce`). */
export type LogOnce = (event: string, row: TaskRow, reason: string) => void;

/**
 * The sweep's ledger: the herdr-off filter of `ledgerOf`, plus removed-host rows — their host is gone, so every
 * probe of such a row would throw (`taskRuntimeOf`); the sweep skips them instead (their one owner notice is
 * `notifyRemovedHosts` below). The host check reads the live config, so a re-added host's rows return to the
 * sweep on the next pass.
 */
export function sweepLedgerOf(ledger: TaskLedger, herdrOff: boolean, ctx: DaemonContext): TaskLedger {
	return ledgerOf(ledger, (row) => (!herdrOff || row.runtime !== "herdr") && taskHostConfigured(ctx, row));
}

/**
 * A removed dispatch host leaves its tasks out of the sweep (see `sweepLedgerOf`): every probe of such a row would
 * throw, so the sweep would log a failure for it on every pass and never tell the owner. This pass tells the owner
 * once per task and host, recorded on the ledger like the sweeper's other notices; a failed post is retried on the
 * next sweep. It must not throw: it runs as the sweep's `afterSweep`.
 */
async function notifyRemovedHosts(ctx: DaemonContext, store: DaemonStore, logOnce: LogOnce): Promise<void> {
	const { log } = ctx;
	try {
		for (const row of [...store.tasks.listActive(), ...store.tasks.listInReview()]) {
			const key = `host-removed:${row.host ?? "local"}`;
			if (taskHostConfigured(ctx, row)) {
				// A re-added host's rows return to the sweep: drop the notice key so a second removal tells again.
				if (key in store.tasks.require(row.taskId).notices) store.tasks.clearNotice(row.taskId, key);
				continue;
			}
			logOnce("task_host_removed", row, row.host ?? "local");
			if (key in store.tasks.require(row.taskId).notices) continue;
			const posted = await postToThread(
				ctx.channels,
				log,
				row.threadRef,
				`${row.taskId} 작업의 호스트 '${row.host ?? "local"}'를 찾을 수 없습니다(dispatchHosts에서 사라짐). 스윕이 이 작업을 건너뛰고 있으니 호스트를 다시 등록하거나 작업을 닫아주세요.`,
			);
			if (posted) store.tasks.recordNotice(row.taskId, key);
			else log.warn("task_notice_post_failed", { task: row.taskId, key });
		}
	} catch (error) {
		log.warn("task_host_removed_notice_failed", { error: String(error) });
	}
}

/** The sweep's `afterSweep`: the threads' state words, then the removed-host notice for rows the sweep skipped. */
export function createAfterSweep(deps: {
	ctx: DaemonContext;
	store: DaemonStore;
	logOnce: LogOnce;
}): () => Promise<void> {
	const { ctx, store, logOnce } = deps;
	const { log } = ctx;
	const threadStatusSync = taskThreadStatusSync({
		tasks: store.tasks,
		followups: store.followups,
		channels: ctx.channels,
		clock: ctx.clock,
		log,
	});
	return async () => {
		await threadStatusSync();
		await notifyRemovedHosts(ctx, store, logOnce);
		await queueSweepOf(ctx)
			.run()
			.catch((error: unknown) => log.warn("task_queue_sweep_failed", { error: String(error) }));
	};
}
