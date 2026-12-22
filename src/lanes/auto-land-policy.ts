import type { LaneCheckResult, LaneReviewConfident, LaneRisk } from "../lane-meta-deps";

/** `taskAutoLand` as the lane auto-merge applies it: the repositories it covers and the highest risk it merges unasked. */
export interface AutoLandPolicy {
	repos: string[];
	maxRisk: LaneRisk;
	/**
	 * The independent review a lane's claim commit needs a `CLEAR` receipt from before it merges unasked.
	 */
	review?: { model: string; timeoutMs: number; confident?: LaneReviewConfident };
}

/** The auto-merge blockers of re-run checks: failed (a violation) and inconclusive (timed out) counted apart. */
export function checkBlockers(checks: readonly LaneCheckResult[]): string[] {
	const failed = checks.filter((check) => !check.ok && !check.inconclusive).length;
	const inconclusive = checks.filter((check) => check.inconclusive === true).length;
	return [
		...(failed > 0 ? [`재실행 검사 실패 ${failed}/${checks.length}`] : []),
		...(inconclusive > 0 ? [`재실행 검사 확인 불가 ${inconclusive}/${checks.length}`] : []),
	];
}
