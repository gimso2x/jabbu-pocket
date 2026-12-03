import type { TaskJudgement } from "./checker";
import type { TaskLedger, TaskRow } from "./ledger";

/** The tip of a task's worktree (on its host for a remote task) and whether it is clean; rejects when the host cannot answer. */
export interface ReworkTipDeps {
	headOf?(row: TaskRow): Promise<{ sha: string; clean: boolean }>;
}

/** Why a reached judgement of a reworked task waits (`defer`), or the new clean tip it reached at (`tip`). */
export type ReworkTip = { tip: string } | { defer: string; sha?: string };

/**
 * A task whose PR landing was sent back (`land.state` `rework`, with the tip it was judged at) reaches review only at a
 * clean tip other than that one: the judgement's own check run names the tip, else the worktree is read. `undefined`
 * for any other task. `row` is read fresh from the ledger (after the evaluation): its `checks.head` and `land`.
 */
export async function reworkTip(
	deps: ReworkTipDeps,
	row: TaskRow,
	judgement: TaskJudgement,
): Promise<ReworkTip | undefined> {
	const sentBack = row.land?.state === "rework" ? row.land.sha : undefined;
	if (sentBack === undefined) return undefined;
	let tip: { sha: string; clean: boolean } | undefined;
	if (judgement.checks.length > 0 && row.checks !== null) tip = { sha: row.checks.head, clean: true };
	else tip = await deps.headOf?.(row).catch(() => undefined);
	if (tip === undefined) return { defer: "rework_tip_unknown" };
	if (!tip.clean) return { defer: "rework_uncommitted", sha: tip.sha };
	return tip.sha === sentBack ? { defer: "rework_same_tip", sha: tip.sha } : { tip: tip.sha };
}

/**
 * Whether a reach posts its card: the reach key is new, or it was never reported (as before), or the task was sent
 * back and reached at a new tip (`reached:rework:<tip>`, once per tip — the key alone stays the same for it).
 * Decides only: the keys are recorded by `recordReached`, after the card went out.
 */
export function reachAnnounced(ledger: TaskLedger, row: TaskRow, reachKey: string, tip: string | undefined): boolean {
	const notices = ledger.require(row.taskId).notices;
	const at = notices[`reached:${reachKey}`];
	const reported =
		at !== undefined && ledger.history(row.taskId).some((item) => item.toStatus === "review" && item.at >= at);
	const noticed = !(`reached:${reachKey}` in notices);
	const again = tip !== undefined && !(`reached:rework:${tip}` in notices);
	return noticed || again || !reported;
}

/** Records a reach as announced, after its card went out (the rework tip key too, when this reach is a rework). */
export function recordReached(ledger: TaskLedger, row: TaskRow, reachKey: string, tip?: string): void {
	ledger.recordNotice(row.taskId, `reached:${reachKey}`);
	if (tip !== undefined) ledger.recordNotice(row.taskId, `reached:rework:${tip}`);
}

/** The one log line of a deferred reach per (task, reason, tip): `rework_defer:<reason>:<sha>` keeps it from repeating each sweep. */
export function logReworkDefer(
	ledger: TaskLedger,
	log: { info(event: string, fields?: Record<string, unknown>): void },
	row: TaskRow,
	defer: { defer: string; sha?: string },
): void {
	if (ledger.recordNotice(row.taskId, `rework_defer:${defer.defer}:${defer.sha ?? "-"}`))
		log.info("task_reach_deferred", {
			task: row.taskId,
			reason: defer.defer,
			...(defer.sha === undefined ? {} : { sha: defer.sha }),
		});
}
