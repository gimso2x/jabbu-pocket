import type { TaskLedger, TaskRow } from "./ledger";
import type { TaskStartResult } from "./runtime";
import { agyModelOf } from "./worker-tier";

/**
 * Rows whose agy start was refused or failed and whose caller discards the row, per ledger. The row stays listed
 * while the caller's cleanup awaits, so a queued start that runs in between must not read it as the occupant —
 * otherwise two concurrent new starts refuse each other and both registrations are lost. A mark is dropped once its
 * row is gone or left working/blocked, so a row that survives (a resume put back to review) counts again.
 */
const discarding = new WeakMap<TaskLedger, Set<string>>();

function discardingOf(ledger: TaskLedger): Set<string> {
	let set = discarding.get(ledger);
	if (set === undefined) {
		set = new Set();
		discarding.set(ledger, set);
	}
	return set;
}

/** The agy worker trial runs one task at a time: the agy task (other than `except`) still working or blocked, if any. */
export function agyOccupant(ledger: TaskLedger, except?: string): string | undefined {
	const pending = discardingOf(ledger);
	for (const taskId of pending) {
		const row = ledger.get(taskId);
		if (row === undefined || (row.status !== "working" && row.status !== "blocked")) pending.delete(taskId);
	}
	return ledger
		.listActive()
		.find((row) => row.taskId !== except && !pending.has(row.taskId) && agyModelOf(row.workerModel) !== undefined)
		?.taskId;
}

/** The previous agy start's tail: a queued start runs after it settles, whatever it came to. */
let agyTail: Promise<void> = Promise.resolve();

/**
 * Starts an agy worker one at a time. The `agyOccupant` snapshot is check-then-act, so a queued start re-checks
 * occupancy on its turn and refuses when the worker is taken by then; other workers start at once. A review row is
 * not in `listActive` yet, so the turn claims the slot by moving it to working first (the caller moves it anyway
 * after a successful start) and puts it back when the start fails.
 *
 * `discardOnFail` is for a new start only: its caller discards the row when the start is refused or fails, so the
 * row is marked as going away and the next queued start does not refuse on it. A resume keeps its row, so it must
 * not pass this — a surviving row stays a real occupant.
 */
export async function startAgyChecked(
	ledger: TaskLedger,
	row: TaskRow,
	start: () => Promise<TaskStartResult>,
	discardOnFail?: boolean,
): Promise<TaskStartResult> {
	if (agyModelOf(row.workerModel) === undefined) return start();
	const markDiscarding = (): void => {
		if (discardOnFail === true) discardingOf(ledger).add(row.taskId);
	};
	const run = agyTail.then(async (): Promise<TaskStartResult> => {
		const busy = agyOccupant(ledger, row.taskId);
		if (busy !== undefined) {
			markDiscarding();
			return { ok: false, error: `agy 워커는 동시 1개만 — ${busy}가 점유 중입니다(working·blocked).` };
		}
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
			markDiscarding();
			throw error;
		}
		if (!result.ok && result.unconfirmed !== true) {
			rollback();
			markDiscarding();
		}
		return result;
	});
	agyTail = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}
