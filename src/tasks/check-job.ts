import type { CheckJobEnd } from "./check-runner";
import { type TaskChecksRun, taskChecksOf } from "./checker";
import { type ExtraDenyCommands, runTaskChecks, type TaskCheckCache } from "./evaluate";
import type { TaskHostOps } from "./host";
import type { TaskRow } from "./ledger";

/**
 * The runner's job for one task (`TaskCheckRunner.execute`): its checks at the HEAD of the moment, stored in `cache`.
 * `stale`: HEAD moved while they ran; `unsettled`: no verdict can be cached (timed out, dirty or changed worktree).
 * A `stale` end carries the run's HEAD, so the runner settles a twice-stale job under the HEAD the job reached
 * instead of the requested one and the retry window holds there. A job that throws carries the HEAD it reached on
 * the error (the run's when one exists, else the HEAD the job started at) for the same settle.
 */
export async function runCheckJob(
	row: TaskRow,
	ops: TaskHostOps,
	cache: TaskCheckCache,
	signal: AbortSignal,
	extraDenyCommands?: ExtraDenyCommands,
): Promise<CheckJobEnd> {
	const before = await ops.headOf(row.worktree);
	let run: TaskChecksRun | undefined;
	try {
		run = await runTaskChecks(row, ops, cache, taskChecksOf(row.acceptance), signal, undefined, extraDenyCommands);
		// Whatever the run came to, a HEAD that is not the one it started at (a worker commit) makes it no verdict.
		if ((await ops.headOf(row.worktree)).sha !== before.sha)
			return { kind: "stale", ...("head" in run ? { head: run.head } : {}), run };
		if ("deferred" in run || run.results.some((result) => result.inconclusive)) {
			return { kind: "unsettled", ...("head" in run ? { head: run.head } : {}), run };
		}
		return { kind: "done", head: run.head, ok: run.results.every((result) => result.ok) };
	} catch (error) {
		if (error instanceof Error) Object.assign(error, { head: run?.head ?? before.sha });
		throw error;
	}
}
