import type { LaneChanges } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { chatText, codeText, quotedText } from "./chat-text";
import { isPollStep } from "./pr-land";

/** What a `land: "pr"` merge does, as the cards say it. */
const PR_MERGE_STEPS = "누출 검사 → PR → CI → squash 머지 → 로컬 ff";

/** Whether the next merge request only opens the PR: with `autoMerge` off the green PR waits for another `머지해`. */
export const stopsAtCi = ({ land }: LaneRow["meta"]): boolean =>
	land?.mode === "pr" && land.autoMerge === false && !isPollStep(land.prLand);

/** What the next merge request of a `land: "pr"` lane does. */
export const prMergeSteps = (meta: LaneRow["meta"]): string =>
	stopsAtCi(meta)
		? "누출 검사 → PR → CI까지, 초록 뒤 `머지해`에서 squash 머지 → 로컬 ff → worktree 정리"
		: `${PR_MERGE_STEPS} → worktree 정리`;

/** The `pr-open` card's lines: the PR, where its CI stands, and what happens next (no button: the core goes on alone). */
export function prOpenLines(lane: LaneRow): string[] {
	const { autoMerge, prLand } = lane.meta.land ?? {};
	const next =
		autoMerge === false && prLand?.mergeApproved !== true
			? "자동 머지 꺼짐 · CI가 초록이면 `머지해`를 기다립니다."
			: "CI 초록이면 코어가 squash 머지합니다.";
	const ci = { success: "초록", failure: "빨강", pending: "도는 중", none: "아직 시작 안 함" }[
		prLand?.ci?.verdict ?? "none"
	];
	return [
		`PR: ${chatText(prLand?.url ?? "?")} · 브랜치 \`${codeText(prLand?.branch ?? lane.meta.branch ?? "?")}\``,
		`CI: ${ci}${prLand?.bounces === undefined ? "" : ` · 반송 ${prLand.bounces}회`}`,
		`${next} 빨강이면 레인이 같은 브랜치를 고칩니다.`,
	];
}

/** `변경: path (+x −y), …` with the most changed files; none when the diff failed or changed only binaries. */
export function topLine(changes: LaneChanges): string[] {
	if (changes.error !== undefined || changes.top.length === 0) return [];
	const listed = changes.top.map((entry) => `${quotedText(entry.path)} (+${entry.added} −${entry.deleted})`).join(", ");
	const rest = changes.files - changes.top.length;
	return [`변경: ${listed}${rest > 0 ? ` 외 ${rest}개` : ""}`];
}

/** `⚠️ 겹침: …` naming other lanes and the base branch that changed the same files; none when nothing overlaps. */
export function overlapLine(changes: LaneChanges): string[] {
	const parts = [
		...changes.overlaps.map(
			(overlap) => `레인 \`${codeText(overlap.lane)}\` — ${quotedText(overlap.files.join(", "))}`,
		),
		...(changes.baseDrift.length === 0 ? [] : [`base가 그새 바꾼 파일 — ${quotedText(changes.baseDrift.join(", "))}`]),
	];
	if (parts.length > 0) {
		return [`⚠️ 겹침: ${parts.join(" · ")}${changes.overlapError === undefined ? "" : " (일부 확인 실패)"}`];
	}
	return changes.overlapError === undefined ? [] : ["⚠️ 겹침: 일부 확인 실패"];
}
