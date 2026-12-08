import type { TaskLedger, TaskRow } from "./ledger";
import type { TaskStartResult } from "./runtime";
import { agyModelOf } from "./worker-tier";

/** The agy worker trial runs one task at a time: the agy task (other than `except`) still working or blocked, if any. */
export function agyOccupant(ledger: TaskLedger, except?: string): string | undefined {
	return ledger.listActive().find((row) => row.taskId !== except && agyModelOf(row.workerModel) !== undefined)?.taskId;
}

/** The previous agy start's tail: a queued start runs after it settles, whatever it came to. */
let agyTail: Promise<void> = Promise.resolve();

/**
 * Starts an agy worker one at a time. The `agyOccupant` snapshot is check-then-act, so a queued start re-checks
 * occupancy on its turn and refuses when the worker is taken by then; other workers start at once. A review row is
 * not in `listActive` yet, so the turn claims the slot by moving it to working first (the caller moves it anyway
 * after a successful start) and puts it back when the start fails.
 */
export async function startAgyChecked(
	ledger: TaskLedger,
	row: TaskRow,
	start: () => Promise<TaskStartResult>,
): Promise<TaskStartResult> {
	if (agyModelOf(row.workerModel) === undefined) return start();
	const run = agyTail.then(async (): Promise<TaskStartResult> => {
		const busy = agyOccupant(ledger, row.taskId);
		if (busy !== undefined)
			return { ok: false, error: `agy 워커는 동시 1개만 — ${busy}가 점유 중입니다(working·blocked).` };
		const prev = ledger.get(row.taskId)?.status;
		if (prev === "review") ledger.transition(row.taskId, "working", "bot", "agy start");
		// Roll back only while the row is still the working row this start claimed: the owner may have
		// closed the task mid-start, and a rollback `transition` from done/cancelled would throw and mask
		// the original start error. The get → transition pair has no await between it, so nothing interleaves.
		const rollback = (): void => {
			if (prev === "review" && ledger.get(row.taskId)?.status === "working")
				ledger.transition(row.taskId, "review", "bot", "agy start failed");
		};
		let result: TaskStartResult;
		try {
			result = await start();
		} catch (error) {
			rollback();
			throw error;
		}
		if (!result.ok && result.unconfirmed !== true) rollback();
		return result;
	});
	agyTail = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}
