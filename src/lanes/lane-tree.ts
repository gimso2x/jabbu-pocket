import { existsSync } from "node:fs";
import type { Store } from "../store/db";
import type { LaneLand } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import type { GitRunner } from "./verify";

/** A lane's repository, worktree and branch — the three paths a lane-tree operation needs. */
export type LaneTree = { repo: string; worktree: string; branch: string };

/** What a removal may drop without losing work: these commits, and whatever `refs/heads/<baseBranch>` already has. */
export type ShippedWork = { commits: readonly string[]; baseBranch: string | undefined };

/**
 * A lane tree to remove. `keepChanges`: git itself refuses when an uncommitted or untracked file turned up since the
 * caller looked, and a commit it does not name keeps the branch (and the worktree that has it); absent (a discard the
 * owner asked for), the worktree and the branch go with whatever is in them.
 */
export type LaneRemoval = LaneTree & { keepChanges?: ShippedWork };

/** What a removal left on disk, and why (`kept`) when it was left on purpose. */
export type LaneRemoved = { left: string[]; kept: string | undefined };

/** Where the lane's work is; `undefined` for a lane without a worktree of its own (an older row). */
export function treeOf(lane: LaneRow | undefined): LaneTree | undefined {
	const { repo, worktree, branch } = lane?.meta ?? {};
	if (repo === undefined || worktree === undefined || branch === undefined) return undefined;
	return { repo, worktree, branch };
}

/** Whether the lane's worktree directory and branch ref still exist (each checked once). */
export async function laneTreeState(
	git: GitRunner,
	{ repo, worktree, branch }: LaneTree,
): Promise<{ worktree: boolean; branch: boolean }> {
	return {
		worktree: existsSync(worktree),
		branch: (await git(["-C", repo, "rev-parse", "--verify", "-q", `refs/heads/${branch}`])).code === 0,
	};
}

/** What is still on disk of a lane: its worktree and its branch, each named for a cleanup message. */
export async function laneTreeLeft(git: GitRunner, tree: LaneTree): Promise<string[]> {
	const left: string[] = [];
	const state = await laneTreeState(git, tree);
	if (state.worktree) left.push(`worktree ${tree.worktree}`);
	if (state.branch) left.push(`브랜치 ${tree.branch}`);
	return left;
}

/** `land.cleanup` for a worktree/branch removal that left things behind; what was `kept` on purpose is not to be deleted by hand. */
export function leftoverCleanup(left: readonly string[], kept?: string): string {
	return kept ?? `worktree·브랜치 정리 실패: ${left.join(", ")} — 손으로 지우세요`;
}

/**
 * A `not-done` or unlanded lane whose worktree and branch someone already removed: nothing is left to land or accept,
 * so it closes as `discarded` instead of failing every external-land check.
 */
export function closeLaneTreeGone(store: Store, lane: LaneRow): LaneRow {
	const entry = { event: "discarded", detail: "worktree와 브랜치가 이미 없음 — 머지할 것 없이 폐기" };
	const land: LaneLand = {
		...lane.meta.land,
		state: "discarded",
		attempts: lane.meta.land?.attempts ?? 0,
		reason: entry.detail,
		requestedBy: undefined,
	};
	return lane.status === "closed"
		? store.patchLane(lane.name, entry, { land })
		: store.transitionLane(lane.name, "closed", entry, { land });
}
