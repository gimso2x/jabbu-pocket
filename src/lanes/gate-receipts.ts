import type { LaneReview } from "../store/lane-meta";

/** The receipt when no reviewer runner is configured: inconclusive, never a throw. */
export function noReviewerReceipt(sha: string, model: string, at: number): LaneReview {
	return { sha, verdict: "inconclusive", model, at, notes: "", reason: "리뷰 실행기 없음" };
}
