import { docsDirOf } from "../tasks/docs";
import { type ExtraDenyCommands, evaluateTask, type TaskEvaluation } from "../tasks/evaluate";
import type { TaskHostOps } from "../tasks/host";
import type { TaskRow } from "../tasks/ledger";

/** A dashboard evaluation is re-served this long after its inputs stop moving, even when the stamps stand still. */
export const EVAL_MEMO_BACKSTOP_MS = 10 * 60_000;
/** Entries are dropped wholesale past this many tasks; a home holds tens of open tasks. */
const MAX_ENTRIES = 500;
/** The three documents `evaluateTask` reads (documents-only: no checks, no branch diff). */
const EVAL_FILES = ["spec.md", "PROGRESS.md", "outcome.md"] as const;

/**
 * A task's dashboard evaluation, keyed on its three documents' `(size, mtime)` plus the registered acceptance (the
 * only other judgement input that can move): while the key stands, a snapshot rebuild re-serves the judgement instead
 * of reading the files again — one `stat` round-trip per host instead of three reads (three ssh reads for a remote
 * task). A failed evaluation is never stored, and a reader without `statFiles` (or an unreadable key) always reads.
 */
export class TaskEvalMemo {
	readonly #entries = new Map<string, { key: string; at: number; evaluation: TaskEvaluation }>();

	async evaluate(
		row: TaskRow,
		ops: TaskHostOps,
		now: () => number = Date.now,
		extraDenyCommands?: ExtraDenyCommands,
	): Promise<TaskEvaluation> {
		// Worktree paths and task ids never contain `|` (`TASK_PATH_PATTERN`, `T-…`), so this cannot collide.
		const taskKey = `${row.worktree}|${row.taskId}`;
		const dir = docsDirOf(row);
		let key: string | undefined;
		try {
			const stats = await ops.statFiles?.(EVAL_FILES.map((name) => `${dir}/${name}`));
			if (stats?.ok)
				key = JSON.stringify([
					row.acceptance,
					stats.value.map((stat) => (stat === undefined ? null : [stat.size, stat.mtimeMs])),
				]);
		} catch {
			key = undefined;
		}
		const at = now();
		if (key !== undefined) {
			const hit = this.#entries.get(taskKey);
			if (hit !== undefined && hit.key === key && at - hit.at < EVAL_MEMO_BACKSTOP_MS) return hit.evaluation;
		}
		const evaluation = await evaluateTask(row, ops, undefined, undefined, undefined, extraDenyCommands);
		if (evaluation.ok && key !== undefined) {
			if (this.#entries.size >= MAX_ENTRIES) this.#entries.clear();
			this.#entries.set(taskKey, { key, at, evaluation });
		}
		return evaluation;
	}
}

/** The dashboard's shared memo: one per process, so a snapshot rebuild re-serves an unchanged task's judgement. */
export const sharedTaskEvalMemo = new TaskEvalMemo();
