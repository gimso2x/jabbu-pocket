import type { LaneQa, LaneReview } from "./status";

/** The receipt when no reviewer runner is configured: inconclusive, never a throw. `reason` names another cause (a host gone). */
export function noReviewerReceipt(sha: string, model: string, at: number, reason?: string): LaneReview {
	return { sha, verdict: "inconclusive", model, at, notes: "", reason: reason ?? "리뷰 실행기 없음" };
}

/** The receipt when no QA runner (or QA worktrees dir) is configured: inconclusive, never a throw. */
export function noQaReceipt(sha: string, model: string, at: number): LaneQa {
	return { sha, verdict: "inconclusive", findings: [], model, at, reason: "QA 실행기 없음" };
}
