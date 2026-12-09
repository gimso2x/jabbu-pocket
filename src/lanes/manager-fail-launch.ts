// A refused lane launch: the lane closes as failed. Split out of `manager.ts` (line ratchet): the manager keeps
// the public `failLaunch` wrapper, the body lives here.
import { parseThreadRef } from "../core/normalize";
import type { LaneLand } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { type LaneTree, leftoverCleanup } from "./lane-tree";
import { archiveThreadOf, postInThread } from "./manager-thread-io";
import type { LaneManagerDeps } from "./manager-types";
import { closedDrawn } from "./sync";

/** What `failLaneLaunch` needs beyond the manager deps: the worktree removal and the status sync. */
export interface FailLaunchSeams {
	removeWorktree: (name: string, input: LaneTree) => Promise<string[]>;
	sync: (lane: LaneRow, reason: "transition" | "milestone" | "tick") => Promise<LaneRow>;
}

/**
 * The first prompt was refused (`launchRefusal`) and its child stopped: the lane closes as failed — ❌ root, the
 * reason in the thread, its worktree and branch removed. The registry has no direct working → closed edge, so the
 * row goes through `done-claimed` with the failure on both history entries; no claim, review or landing follows.
 */
export async function failLaneLaunch(
	deps: LaneManagerDeps,
	seams: FailLaunchSeams,
	originKey: string,
	reason: string,
): Promise<void> {
	const { store, log } = deps;
	const lane = store.getLaneByOrigin(originKey);
	if (lane === undefined || lane.status !== "working") return;
	const { repo, worktree, branch } = lane.meta;
	let left: string[] = [];
	if (repo !== undefined && worktree !== undefined && branch !== undefined)
		left = await seams.removeWorktree(lane.name, { repo, worktree, branch });
	const land: LaneLand = { state: "discarded", attempts: 0, reason };
	if (left.length > 0) land.cleanup = leftoverCleanup(left);
	store.transitionLane(lane.name, "done-claimed", { event: "launch_failed", detail: reason });
	const closed = store.transitionLane(
		lane.name,
		"closed",
		{ event: "closed", detail: `시작 실패: ${reason}` },
		{ launchFailed: reason, land },
	);
	log.warn("lane_launch_failed", { lane: lane.name, reason });
	if (left.length > 0) log.warn("lane_launch_cleanup_left", { lane: lane.name, left: left.join(", ") });
	const notice = `❌ 레인을 시작하지 못했습니다: ${reason}. 첫 프롬프트를 보내지 않았${left.length === 0 ? "고 worktree와 브랜치를 지웠습니다." : `지만 정리하지 못했습니다: ${left.join(", ")} — 손으로 지우세요.`}`;
	const noticed = await postInThread(deps, closed, notice);
	const synced = await seams.sync(closed, "transition");
	// Archive only a thread whose ❌ root and status were drawn; a borrowed thread (the origin chat) stays open. A forum post has no root to carry the ❌, so the notice is its only marker: archive it once the notice was attempted, whatever the status draw did.
	const parsed = parseThreadRef(synced.threadRef);
	const forum = synced.meta.forumPost === true;
	if (parsed !== undefined && synced.meta.borrowedThread !== true && (closedDrawn(synced) || forum)) {
		const platform = deps.channels.portFor(parsed.channel).platform;
		await archiveThreadOf(deps, { platform, conversationId: parsed.channel, messageId: parsed.threadTs }, lane.name);
		// Both markers failed: the post carries no visible failure sign, so leave where to find it.
		if (forum && !noticed && !closedDrawn(synced))
			log.warn("lane_forum_post_unarchived", { lane: lane.name, forum: parsed.channel, thread: parsed.threadTs });
	}
}
