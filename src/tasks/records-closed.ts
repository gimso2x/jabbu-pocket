/**
 * Closed [TASK] records helpers: persist completion once the final `docs(task): <id> <status> 기록` commit
 * lands on `recordsRepo` `main`, and back off `skipped`/`failed` retries (a stuck repo must not spam a warn per sweep).
 */
import { defaultGit, type GitRunner } from "../lanes/verify";
import type { TaskRow } from "./ledger";

/** Backoff between skipped retries of a closed remote task whose host is unreachable. */
export const RECORDS_CLOSED_SKIP_BACKOFF_MS = 10 * 60_000;
/** A closed task's final records commit is retried this long after it closed (the sweep never visits a closed task). */
export const RECORDS_CLOSE_RETRY_MS = 24 * 60 * 60_000;
/** Upper bound for per-task in-memory tracking maps (`recordsTicker` / `recordClosedTasks`). */
export const RECORDS_TICKER_MAX_TRACKED = 500;

export type RecordsCommit =
	| { state: "committed"; sha: string }
	| { state: "clean" }
	| { state: "failed"; error: string };

export type RecordStatusResult = RecordsCommit | { state: "skipped"; error: string } | undefined;

/** The one switch between the two modes: the documents sit inside the worktree (committed on the branch) or not. */
export const insideWorktree = (row: Pick<TaskRow, "worktree" | "docsDir">): boolean =>
	row.docsDir.startsWith(`${row.worktree}/`);

/** Notice key recording that a closed task's final records commit already landed on `recordsRepo` `main`. */
export const closedRecordsNoticeKey = (status: TaskRow["status"]): string => `records:closed:${status}`;

/** Whether `recordsRepo`'s `main` branch already carries this closed task's final `docs(task): <id> <status> 기록` commit. */
async function hasClosedRecordsCommit(
	recordsRepo: string,
	row: Pick<TaskRow, "taskId" | "status">,
	git: GitRunner = defaultGit,
): Promise<boolean> {
	if (!/^T-\d{8}-\d{2,}$/.test(row.taskId)) return false;
	const grep = `--grep=docs(task): ${row.taskId} ${row.status} 기록`;
	const dir = `docs/tasks/${row.taskId}`;
	try {
		const out = await git(["-C", recordsRepo, "log", "-1", "--format=%H", "--fixed-strings", grep, "main", "--", dir]);
		return out.code === 0 && out.stdout.trim() !== "";
	} catch {
		return false;
	}
}

/**
 * Retries the final records commit of tasks closed (`done`/`cancelled`) in the last `RECORDS_CLOSE_RETRY_MS` (the
 * sweep never visits them: they are not `listActive`). Persists completion via `closedRecordsNoticeKey` (or existing
 * `main` commit) and backs off `skipped` and `failed` results for `RECORDS_CLOSED_SKIP_BACKOFF_MS` (a `failed`
 * commit is retried at most every 10 minutes, like an unreachable host — not every sweep). One row throwing never
 * stops the others: the failure is warned and the pass goes on.
 */
export async function recordClosedTasks(
	ledger: { listClosedSince(since: number): TaskRow[]; recordNotice?: (taskId: string, key: string) => boolean },
	record: (row: TaskRow) => Promise<RecordStatusResult>,
	now: number,
	options?: {
		recordsRepo?: string;
		git?: GitRunner;
		skipBackoffMs?: number;
		skippedAt?: Map<string, number>;
		log?: { warn(event: string, fields?: Record<string, unknown>): void };
	},
): Promise<void> {
	const backoffMs = options?.skipBackoffMs ?? RECORDS_CLOSED_SKIP_BACKOFF_MS;
	for (const row of ledger.listClosedSince(now - RECORDS_CLOSE_RETRY_MS)) {
		const key = closedRecordsNoticeKey(row.status);
		if (key in row.notices) continue;
		if (
			options?.recordsRepo !== undefined &&
			!insideWorktree(row) &&
			(await hasClosedRecordsCommit(options.recordsRepo, row, options.git))
		) {
			ledger.recordNotice?.(row.taskId, key);
			options.skippedAt?.delete(row.taskId);
			continue;
		}
		const lastSkip = options?.skippedAt?.get(row.taskId);
		if (lastSkip !== undefined && now - lastSkip < backoffMs) continue;
		let result: RecordStatusResult;
		try {
			result = await record(row);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options?.log?.warn("records_closed_retry_failed", { task: row.taskId, error: message });
			continue;
		}
		if (result?.state === "committed" || result?.state === "clean") {
			options?.skippedAt?.delete(row.taskId);
			ledger.recordNotice?.(row.taskId, key);
		} else if ((result?.state === "skipped" || result?.state === "failed") && options?.skippedAt !== undefined) {
			options.skippedAt.set(row.taskId, now);
			if (options.skippedAt.size > RECORDS_TICKER_MAX_TRACKED) {
				const oldest = options.skippedAt.keys().next().value;
				if (oldest !== undefined) options.skippedAt.delete(oldest);
			}
		}
	}
}
