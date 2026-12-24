/** One signal of one criterion's `[check: …]`, as registered. */
export interface LaneCheckRequest {
	id: string;
	signal: string;
}

export interface LaneCheckResult extends LaneCheckRequest {
	ok: boolean;
	detail: string;
	/** Timed out (`SignalCheck.inconclusive`): not ok, but no violation either. */
	inconclusive?: true;
	/** Exit 127 (`SignalCheck.toolMissing`): a violation, but never reused at the same HEAD (the tool may be installed later). */
	toolMissing?: true;
}

export const LANE_RISKS = ["L0", "L1", "L2", "L3", "L4"] as const;
export type LaneRisk = (typeof LANE_RISKS)[number];

/**
 * `taskAutoLand.review.confident`: a lane whose explicit risk is above `maxRisk` (policy) and at most this `maxRisk`
 * merges unasked on a `CLEAR` receipt whose confidence is at least `minConfidence`.
 */
export interface LaneReviewConfident {
	maxRisk: LaneRisk;
	minConfidence: number;
}

export interface AcceptanceItem {
	id: string;
	text: string;
}

/** Where a PR landing stands; each step is saved right after it is done and a re-run continues from it. */
export type PrStep = "leak-checked" | "pushed" | "pr-created" | "ci-green" | "merging" | "merged" | "synced";

/** Whether the core merges a green PR: `auto` by config, `owner` after the owner approved, `false` waits for a manual merge. */
export type PrAllowMerge = "auto" | "owner" | false;

/** What `meta.land.prLand` keeps of a lane's own-repository PR landing. */
export interface LanePrLand {
	number?: number;
	url?: string;
	/** `lane/<laneId>`: one PR per lane. */
	branch: string;
	/** `owner/name` of the remote the PR lives in. */
	slug?: string;
	/** The commit on the remote branch: the one that was leak-checked and the only one that may be merged. */
	pushedSha?: string;
	/** The base commit the pushed one was behind when the gate passed it (they merged cleanly): GitHub checks the two merged. */
	behindBase?: string;
	/** When the CI wait began (the push, or the owner's resume of a held landing). */
	pushedAt?: number;
	createdAt?: number;
	lastPolledAt?: number;
	ci?: { verdict: "success" | "failure" | "pending" | "none"; sha: string };
	/** Failed jobs (name and conclusion) the lane was last sent back for: the same failure is not sent twice. */
	failedSig?: string;
	/** The commit that failure was read on: a new commit with the same failure is a new bounce, not a repeat. */
	failedSha?: string;
	/** The commit whose failed jobs the core already asked GitHub to re-run once, and when (`rerunAt`). */
	rerunSha?: string;
	rerunAt?: number;
	/** Times the lane was sent back for a red CI. */
	bounces?: number;
	/** Consecutive PR/CI read failures while polling; a successful read resets it, a rework drops it. */
	readFails?: number;
	/** Consecutive merge-step PR read failures (`mergePr`); held past `MERGE_READ_FAILS_MAX`, reset on step progress. */
	mergeReadFails?: number;
	/** The squash commit on the remote base branch. */
	mergedSha?: string;
	/** The local base branch before the sync (how to undo it); saved before the sync so a re-run keeps it. */
	preSha?: string;
	/** Why the local base branch was not brought up to date (the merge itself stands). */
	syncNote?: string;
	/** The owner approved this landing's merge: a waiting/restarted poll keeps merging (`allowMerge: "owner"`). */
	mergeApproved?: boolean;
	step?: PrStep;
}

/** Evidence of a lane's progress report: a worktree file and its content hash (`preserved`: copied to the artifacts). */
export interface LaneFileEvidence {
	file: string;
	sha256: string;
	preserved?: boolean;
}

/** Evidence of a progress report: a successful tool call of the lane session and the hash of its result text. */
export interface LaneToolEvidence {
	toolCallId: string;
	tool: string;
	sha256: string;
}

export type LaneProgressEvidence = LaneFileEvidence | LaneToolEvidence;

/** What one run of the PR landing ended with (`openPrLanding`, `pollPrLanding`). */
export type PrLandOutcome =
	/** PR open, CI to be waited for; `autoMerge` is whether the core will merge it when CI is green. */
	| { kind: "pr-open"; prLand: LanePrLand; autoMerge?: boolean }
	/** Nothing was done; the owner has to look (`reason` in Korean). */
	| { kind: "blocked"; reason: string }
	/** The PR stays open and the core lets go of it; the owner decides. */
	| { kind: "held"; reason: string }
	/** The lane has to change something: `notice` goes to its thread; `prLand` is what was saved so far. */
	| { kind: "rework"; reason: string; notice: string; prLand: LanePrLand }
	/** Merged on the remote and the local base branch synced; `cleanup` = what is left to do by hand. */
	| { kind: "landed"; mergedSha: string; pushed: string; preSha: string; cleanup?: string }
	/** Nothing to do now (CI running, freeze, a failed read: `warn` says why, once per reason). */
	| { kind: "waiting"; warn?: string };
