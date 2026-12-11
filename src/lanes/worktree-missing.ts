// 열린 레인의 worktree가 디스크에서 사라진 채 턴이 실패했을 때(`cwdFor`의 `lane_worktree_missing`): 라이브 체크아웃으로
// 폴백하지 않고 레인을 not-done으로 돌려 오너에게 원인 경로와 한 가지 정리 방법을 한 번만 알린다.
import { isLaneOrigin } from "../core/origin-prefixes";
import type { LaneRow } from "../store/lane-rows";
import type { LaneManagerDeps } from "./manager-types";
import { syncLane } from "./sync";

/** A lane turn failed because its worktree is gone: `cwdFor` refused the live checkout as the child's cwd. */
export function isLaneWorktreeMissing(error: unknown): boolean {
	return error instanceof Error && error.message.startsWith("lane_worktree_missing:");
}

/** The one notice a lane's vanished worktree earns: the path, the transition it caused, and the way to clean it up. */
export function formatLaneWorktreeMissingNotice(lane: LaneRow): string {
	return [
		`⚠️ 레인 "${lane.name}"의 작업 폴더가 없습니다: ${lane.cwd}`,
		"폴더가 손으로 지워졌거나 옮겨져 턴을 시작할 수 없어, 이 레인을 not-done(미완료)으로 바꿨습니다. 새 턴은 시작되지 않습니다.",
		'정리하려면 이 스레드에 "폐기해"라고만 답해 주세요.',
	].join("\n");
}

export interface LaneWorktreeMissingInfo {
	originKey: string;
	threadRef: string;
	failure: unknown;
}

/** The history entry the transition leaves, so a later message recognizes the same damage and keeps quiet. */
const ENTRY = { event: "not-done", detail: "lane_worktree_missing" } as const;

/**
 * A dispatch failed with `lane_worktree_missing`: an open lane goes `not-done` (no claim) and its root/status are redrawn,
 * the owner hearing the notice once. A lane already `not-done` by that entry (the thread's next message finds the same
 * worktree still gone) is suppressed: no second transition, no second notice. A closed lane, another error, a non-lane
 * origin or an unknown lane returns `undefined` and the caller keeps its ordinary failure path.
 */
export async function handleLaneWorktreeMissing(
	deps: Pick<LaneManagerDeps, "store" | "channels" | "clock" | "log">,
	info: LaneWorktreeMissingInfo,
): Promise<{ notice?: string; suppressNotice?: boolean } | undefined> {
	if (!isLaneOrigin(info.originKey) || !isLaneWorktreeMissing(info.failure)) return undefined;
	const lane = deps.store.getLaneByOrigin(info.originKey);
	if (lane === undefined || lane.status === "closed") return undefined;
	const already = lane.history.some((entry) => entry.event === ENTRY.event && entry.detail === ENTRY.detail);
	if (lane.status === "not-done" && already) {
		deps.log.info("lane_worktree_missing_suppressed", { lane: lane.name, thread: info.threadRef });
		return { suppressNotice: true };
	}
	// Already `not-done` without the entry (a refused claim): only the history records why, the status stays.
	const updated =
		lane.status === "not-done"
			? deps.store.patchLane(lane.name, ENTRY, {})
			: deps.store.transitionLane(lane.name, "not-done", ENTRY);
	deps.log.warn("lane_worktree_missing", { lane: lane.name, cwd: lane.cwd, thread: info.threadRef });
	await syncLane(deps, new Set(), updated, "transition");
	return { notice: formatLaneWorktreeMissingNotice(updated) };
}
