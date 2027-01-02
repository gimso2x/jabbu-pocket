// 레인 worktree의 제거·시작 잔여물 정리와 파일 증거 보존의 묶음. manager.ts의 줄 수 래칫 안에서 이 주제를 나눠 둔다.
import { existsSync } from "node:fs";
import { worktreePathOf } from "./docs";
import type { LaneHostOps } from "./host";
import { type LaneArtifactDeps, preserveLaneArtifacts } from "./lane-artifacts";
import { type LaneRemoval, type LaneRemoved, laneTreeLeft } from "./lane-tree";
import { defaultGit } from "./verify";

export { archiveLaneProgress, type LaneArtifactDeps, preserveLaneArtifacts } from "./lane-artifacts";

/** A leftover worktree directory already occupies `laneId` on the local filesystem. */
export function laneWorktreeDirTaken(repo: string, laneId: string): boolean {
	return existsSync(worktreePathOf(repo, laneId));
}

/**
 * The one way a lane's worktree goes (landing, discard, a refused launch, a merge made outside): its recorded file
 * evidence is kept first (`preserveLaneArtifacts`), then the worktree and branch are removed. A removal that fails
 * is logged here and left to the caller, never thrown — the lane already landed or closed. Returns what is still
 * there and why, so the caller can say what survived.
 */
export async function removeLaneWorktreeOf(
	deps: LaneArtifactDeps,
	ops: LaneHostOps,
	name: string,
	input: LaneRemoval,
	preserve = true,
): Promise<LaneRemoved> {
	const { repo, worktree, branch } = input;
	const warn = (e: unknown) => {
		deps.log.warn("lane_worktree_cleanup_failed", { lane: name, repo, worktree, branch, error: String(e) });
		return undefined;
	};
	// `preserve` is false on a retry: the first attempt already kept (or reported) the evidence.
	if (preserve) await preserveLaneArtifacts(deps, name, input.worktree, ops);
	const kept = await ops.removeWorktree(input).catch(warn);
	return { left: await laneTreeLeft(defaultGit, input), kept };
}

/** Why a refused start left something behind: the removal is retried once after a worktree prune (a stale admin
 * entry can keep `branch -D` from deleting the branch), and what still stands is logged with the lane id. A failed
 * start leaves no row to carry `land.cleanup`, so this logs instead. */
export async function cleanupStartLeftovers(
	deps: LaneArtifactDeps,
	ops: LaneHostOps,
	input: { repo: string; worktree: string; branch: string; laneId: string },
): Promise<void> {
	const tree = { repo: input.repo, worktree: input.worktree, branch: input.branch };
	let { left } = await removeLaneWorktreeOf(deps, ops, input.laneId, tree);
	if (left.length === 0) return;
	try {
		await defaultGit(["-C", input.repo, "worktree", "prune"]);
	} catch {
		// The retry below reports what still stands.
	}
	({ left } = await removeLaneWorktreeOf(deps, ops, input.laneId, tree, false));
	if (left.length > 0) deps.log.warn("lane_worktree_cleanup_left", { lane: input.laneId, left: left.join(", ") });
}
