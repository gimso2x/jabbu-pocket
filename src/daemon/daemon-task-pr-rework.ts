import { defaultGit, type GitRunner } from "../lanes/verify";
import type { LanePrLand } from "../store/lane-meta-deps";
import { hostOpsOf } from "../tasks/land-remote";
import type { TaskRow } from "../tasks/ledger";
import type { TaskLandRecord } from "../tasks/ledger-schema";
import type { DaemonContext } from "./daemon-context";

const FULL_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The `rework` record of a landing sent back, or the `blocked` one of the bounce cap: both keep the judged tip (`sha`)
 * and the base branch, so the sweep can tell a worker's new commit from the one that was sent back.
 */
export function reworkRecord(
	at: { requestedBy: TaskLandRecord["requestedBy"]; sha: string; baseBranch: string },
	state: "rework" | "blocked",
	reason: string,
	prLand: LanePrLand,
): TaskLandRecord {
	return { mode: "pr", state, requestedBy: at.requestedBy, sha: at.sha, baseBranch: at.baseBranch, reason, prLand };
}

/**
 * The `blocked` record of a landing that stopped before the PR. It always names the tip it was judged at, so the
 * retry has a tip to compare; when none can be read the earlier record's `sha` is dropped (never a stale one).
 */
export async function stoppedRecord(
	ctx: Pick<DaemonContext, "options" | "log">,
	row: TaskRow,
	record: TaskLandRecord,
	reason: string,
	git: GitRunner = defaultGit,
	judged?: string,
): Promise<TaskLandRecord> {
	const { sha: _stale, ...rest } = record;
	const sha = judged ?? (await tipOf(ctx, row, git));
	if (sha === undefined) ctx.log.warn("task_pr_land_stopped_no_sha", { task: row.taskId });
	return { ...rest, state: "blocked", reason, ...(sha === undefined ? {} : { sha }) };
}

/** The tip a stopped landing was judged at: the local worktree through `git`; a task on a host over its host ops (never local git). */
async function tipOf(ctx: Pick<DaemonContext, "options">, row: TaskRow, git: GitRunner): Promise<string | undefined> {
	try {
		const { config, herdrRun } = ctx.options;
		if (row.host !== null) return (await hostOpsOf(config, row.host, herdrRun).headOf(row.worktree)).sha;
		const head = await git(["-C", row.worktree, "rev-parse", "HEAD"]);
		const sha = head.stdout.trim();
		return head.code === 0 && FULL_HASH.test(sha) ? sha : undefined;
	} catch {
		return undefined;
	}
}
