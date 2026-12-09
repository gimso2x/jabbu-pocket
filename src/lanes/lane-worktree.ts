// 작업 레인의 worktree 시작: 새 worktree의 HEAD(baseSha)와 레인 cwd를 host ops로 만든다.
import { join } from "node:path";
import type { TaskHostOps } from "../tasks/host";
import { LaneInputError } from "./manager-constants";
import { resolveBaseSha } from "./verify";

/** Creates an untracked sub directory of a fresh worktree (`mkdirSync`'s host-ops twin; a lane at the top
 * level needs nothing). Throws when it could not be made: the lane would start in a missing cwd. */
export async function ensureLaneDir(ops: TaskHostOps, worktree: string, dir: string): Promise<void> {
	if (dir === worktree) return;
	const run = await ops.runCheck({ worktree, argv: ["mkdir", "-p", dir], timeoutMs: 20_000 });
	if (run.timedOut || (run.code ?? 1) !== 0)
		throw new Error(`worktree 하위 디렉터를 만들지 못했습니다: ${dir}${run.timedOut ? " (시간 초과)" : ""}`);
}

/** Creates the lane's worktree. Throws when git refuses: the start never inserts a row for that, and the caller has
 * nothing to clean up yet. */
export async function makeLaneWorktree(
	ops: TaskHostOps,
	repo: string,
	worktree: string,
	branch: string,
): Promise<void> {
	const made = await ops.createWorktree({ repo, worktree, branch });
	if (!made.ok) throw new LaneInputError(`레인 worktree를 만들지 못했습니다: ${made.error}`);
}

/** Reads where the lane works once the worktree exists: its HEAD is the lane's `baseSha`, and an untracked sub
 * directory of the repository is made in the worktree (an empty one changes no git status). Throws when the cwd or
 * HEAD cannot be read: the caller must clean the worktree up (it exists already). */
export async function laneHeadOf(
	ops: TaskHostOps,
	worktree: string,
	sub: string,
): Promise<{ baseSha: string; laneCwd: string }> {
	const baseSha = await resolveBaseSha(worktree);
	if (baseSha === undefined) throw new Error(`cannot read HEAD of the new worktree ${worktree}`);
	const laneCwd = sub === "" ? worktree : join(worktree, sub);
	await ensureLaneDir(ops, worktree, laneCwd);
	return { baseSha, laneCwd };
}
