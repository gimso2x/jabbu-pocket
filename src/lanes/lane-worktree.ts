// 원격 작업 레인(3단계)의 worktree 시작: 새 worktree의 HEAD(baseSha)와 레인 cwd를 host ops로 만든다.
// 로컬 레인도 같은 경로(createWorktree·mkdir의 host twin)를 거쳐 로컬 동작을 보존한다.
import { join } from "node:path";
import type { TaskHostOps } from "../tasks/host";
import { LaneInputError } from "./manager-constants";
import type { LaneHostPlan, LaneRemoteLaneSeams } from "./manager-host";
import { laneGitOf, lanePathOpsOf } from "./manager-host";
import { defaultGit, resolveBaseSha } from "./verify";

/** Creates an untracked sub directory of a fresh worktree on its host (`mkdirSync`'s host twin; a lane at the top
 * level needs nothing). Throws when the host could not make it: the lane would start in a missing cwd. */
export async function ensureLaneDir(ops: TaskHostOps, worktree: string, dir: string): Promise<void> {
	if (dir === worktree) return;
	const run = await ops.runCheck({ worktree, argv: ["mkdir", "-p", dir], timeoutMs: 20_000 });
	if (run.timedOut || (run.code ?? 1) !== 0)
		throw new Error(`worktree 하위 디렉터를 만들지 못했습니다: ${dir}${run.timedOut ? " (시간 초과)" : ""}`);
}

/** Creates the lane's worktree on its host (`plan.repo(repo)` is the host checkout for a remote lane). Throws when
 * the host refuses: the start never inserts a row for that, and the caller has nothing to clean up yet. */
export async function makeLaneWorktree(
	ops: TaskHostOps,
	plan: LaneHostPlan,
	repo: string,
	worktree: string,
	branch: string,
): Promise<void> {
	const made = await ops.createWorktree({ repo: plan.repo(repo), worktree, branch });
	if (!made.ok) throw new LaneInputError(`레인 worktree를 만들지 못했습니다: ${made.error}`);
}

/** Reads where the lane works once the worktree exists: its HEAD is the lane's `baseSha`, and an untracked sub
 * directory of the repository is made in the worktree (an empty one changes no git status). Throws when the cwd or
 * HEAD cannot be read: the caller must clean the worktree up (it exists already). */
export async function laneHeadOf(
	ops: TaskHostOps,
	plan: LaneHostPlan,
	worktree: string,
	sub: string,
	seams: LaneRemoteLaneSeams | undefined,
): Promise<{ baseSha: string; laneCwd: string }> {
	const baseSha = await resolveBaseSha(
		worktree,
		laneGitOf(seams, plan.host, defaultGit, plan.entry),
		lanePathOpsOf(plan.host),
	);
	if (baseSha === undefined) throw new Error(`cannot read HEAD of the new worktree ${worktree}`);
	const laneCwd = sub === "" ? worktree : join(worktree, sub);
	await ensureLaneDir(ops, worktree, laneCwd);
	return { baseSha, laneCwd };
}
