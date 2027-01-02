import type { AcceptanceItem, LaneCheckResult, LanePrLand, LaneProgressEvidence, LaneRisk } from "../lane-meta-deps";
import type { LaneModelTier } from "../model-tiers";
import type { WorkflowChoice } from "../workflow-names";
import type { LaneLandState, LaneStatus } from "./lane-rows";

export interface LaneClaim {
	repo: string;
	commit: string;
	summary: string;
	claimedAt: number;
}

/** The landing's PR, with the wait for GitHub to show the pushed commit as the PR's head. */
export interface LandingPr extends LanePrLand {
	/** When that wait began (survives a restart); absent = not waiting. */
	headWaitSince?: number;
	/** Older heads the PR may still show: commits this landing pushed before, or saw while waiting. */
	oldHeads?: string[];
}

export interface LaneLand {
	state: LaneLandState;
	/** Landings refused because the base branch had moved ahead (not fast-forward); the second one is `blocked`. */
	attempts: number;
	/** The base branch before the merge (how to undo it); `"unknown"` when a restart lost it. */
	preSha?: string;
	/** Why the landing is `blocked` or `merged-not-pushed`. */
	reason?: string;
	/** Why auto-merge leaves this lane to the owner: `INTEGRITY_APPROVED`, `INCONCLUSIVE_APPROVED`, `OWNER_ACCEPTED` or `OWNER_PAUSE_HELD`. */
	autoLandHeld?: string;
	/** A landing has begun and not finished: the tick resumes it (each step is idempotent). */
	requestedBy?: "auto" | "owner";
	/** `origin/<baseBranch>` once the merge was pushed there. */
	pushed?: string;
	/** What of the worktree and branch a `landed`/`merged-not-pushed` landing left behind; absent = both are gone. */
	cleanup?: string;
	/** The Outcome card in the lane thread (edited in place as the landing moves on). */
	cardTs?: string;
	/** Landings that threw (git or host unavailable) in a row; the third is `blocked`. */
	errors?: number;
	/** `lanes.land` mode when the landing began; `pr`: `prLand` is its pull request (state `pr-open` waits for its CI). */
	mode?: "ff" | "pr";
	/** Whether the core merges the green PR by itself (`lanes.land` `autoMerge`), as last read: for the cards only; absent = not read yet. */
	autoMerge?: boolean;
	prLand?: LandingPr;
}

/** Judgements at `head` that ended with timed-out checks only, and when the last one ran. */
export interface LaneChecksInconclusive {
	head: string;
	runs: number;
	lastAt: number;
}

/** What this process is: the `omp` version, the source checkout commit (`+dirty`, `unknown`), OS and arch. */
export interface RuntimeIdentity {
	omp: string;
	source: string;
	os: string;
	arch: string;
}

/**
 * What a review or check run observed (src/lanes/runtime.ts): `head` is the checked worktree's HEAD, `base`
 * the base branch tip at the time, `overlay` the content hash of the `--config` overlay, `argv` the `omp -p` arguments
 * without the prompt (review only). Recorded on receipts and checks; only receipts are judged by it.
 */
export interface ReceiptRuntime extends RuntimeIdentity {
	head: string;
	base?: string;
	overlay?: string;
	argv?: string[];
}

/**
 * The independent review of a closed lane's claim commit (`taskAutoLand.review`): a receipt for `sha` only — a lane
 * whose `meta.sha` moved on has no receipt. Auto-merge needs `CLEAR`; `BLOCK` and `inconclusive` go to the owner, but
 * an `inconclusive` made only by a malformed verdict line is run once more (`isRetryableReviewFormatFailure`).
 */
export interface LaneReview {
	/** The commit reviewed (`meta.sha` at the time). */
	sha: string;
	verdict: "CLEAR" | "BLOCK" | "inconclusive";
	model: string;
	at: number;
	/** What the reviewer wrote before its `VERDICT` line (redacted, at most 1500 characters). */
	notes: string;
	/** Why the review is `inconclusive` (timed out, exit code, no or several VERDICT lines, no diff). */
	reason?: string;
	/** The reviewer's `CONFIDENCE` (0–1) in its verdict; absent when it wrote none or a malformed one (older receipts). */
	confidence?: number;
	/** Why the review model is a weak second opinion on the worker's (`reviewModelWarning`); absent when it is not. */
	modelWarning?: string;
	/** What the review ran on; absent on receipts made before it was recorded (they count as current). */
	runtime?: ReceiptRuntime;
	/** Which run on this `sha` wrote the receipt (absent = 1): the format-violation retry is the second, never a third. */
	attempts?: number;
}

/** Whether `review` is a `sha` receipt whose only fault was a malformed verdict line and has not been run a second time. */
export function isRetryableReviewFormatFailure(review: LaneReview | undefined, sha: string | undefined): boolean {
	return (
		review !== undefined &&
		review.sha === sha &&
		review.verdict === "inconclusive" &&
		(review.attempts ?? 1) < 2 &&
		(review.reason === "VERDICT 없음" || review.reason === "VERDICT 여러 줄")
	);
}

/**
 * What the claim commit changed against the base branch (`computeLaneChanges`), shown on the Outcome card only: never
 * read by the auto-merge. Bound to `sha`: a lane whose `meta.sha` moved on shows none. Overlaps are a snapshot of the
 * moment the card went up (branch commits only, not uncommitted work in other worktrees).
 */
export interface LaneChanges {
	/** The claim commit these numbers are for (ignored when `meta.sha` differs). */
	sha: string;
	files: number;
	insertions: number;
	deletions: number;
	/** Text files with the most changed lines (added + deleted), at most 5. */
	top: { path: string; added: number; deleted: number }[];
	/** Other open lanes of the same repository that changed the same files (at most 3 lanes, 5 files each). */
	overlaps: { lane: string; files: string[] }[];
	/** Files the base branch changed after the merge-base that this lane changed too (at most 5). */
	baseDrift: string[];
	/** Why this lane's own diff could not be read (then the numbers are 0 and the lists empty). */
	error?: string;
	/** Why the base drift or another lane's diff could not be read (that part only is missing). */
	overlapError?: string;
}

/** One item of work a lane's claim left undone: a `blocking` one holds the auto-merge, the rest go to `followups.jsonl`. */
export interface LaneLeftover {
	/** Redacted, at most 200 characters. */
	text: string;
	blocking: boolean;
}

/** A lane whose work goes out as a GitHub pull request instead of a merge into its base branch: its Outcome card offers `PR 게시`·`보류`·`폐기`, and `requestLand` refuses it. */
export interface LaneExternalPr {
	/** The GitHub `owner/name` that receives the PR. */
	repo: string;
	/** The PR's base branch. */
	base: string;
	/** The PR body file, relative to the repository top level. */
	bodyFile: string;
	title: string;
	/** The git remote to push to; absent = chosen at publish (the remote of the gh login's fork, else a new fork). */
	pushRemote?: string;
	/** The branch the push creates on the remote (`pr/<laneId>`), or the head branch of the PR it continues. */
	branch: string;
	/** An open PR this lane continues (`!pr <PR 주소|번호>`); absent = picked at publish (or a new PR). */
	prNumber?: number;
}

/**
 * Where publishing an external PR stands: `asking` waits for the approval card, `held` is the owner's (or a
 * restart's) hold, `failed` names why, `published` has the PR. `url`·`branch`·`remote`·`sha`·`at` of the last
 * publish are kept across `!reopen` (a later publish updates the same PR).
 */
export interface LanePr {
	state: "asking" | "held" | "failed" | "published";
	reason?: string;
	url?: string;
	branch?: string;
	/** The remote (name or URL) the branch was pushed to. */
	remote?: string;
	/** The commit the PR branch points at. */
	sha?: string;
	at?: number;
	/** The pr-watch cursor: what the last pass saw (absent: baseline next); merged/closed = ended. */
	watch?: LanePrWatch;
	/** The owner stopped watching this PR (`!prwatch off <레인>`); a new publish clears it. */
	watchOff?: boolean;
}

/**
 * What one pr-watch pass saw of a published PR (`LanePr.watch`): the head and commits to tell new pushes by, the
 * feedback and check keys already reported (so nothing repeats), and the PR's state — a merged or closed PR is no
 * longer watched. The lane's meta JSON column keeps it, so no schema change is involved.
 */
export interface LanePrWatch {
	/** The PR head sha of the last read. */
	head: string;
	/** The PR's commit shas as of the last read (GitHub caps the list at 250). */
	commits: readonly string[];
	/** Feedback and check keys already reported, at most 400 (the oldest drop off). */
	seen: readonly string[];
	state: "open" | "merged" | "closed";
	/** Whether the open PR was a draft on the last detailed read (absent on closed PRs and older cursors). */
	draft?: boolean;
	/** ISO time of the last read (a probe that found nothing new counts as a read). */
	polledAt: string;
	/** ISO time of the last detailed read; absent on a cursor written before the GraphQL probe. */
	fullAt?: string;
	/**
	 * What the last GraphQL probe saw (`updatedAt`·CI rollup `checks`·`draft`): the same mark again means nothing changed,
	 * so the detailed REST read is skipped. Absent = the next pass reads in detail and records it.
	 */
	probe?: { readonly updatedAt: string; readonly checks: string; readonly draft?: boolean };
	/** ISO time the merged or closed state was first read. */
	closedAt?: string;
}

/** Runtime facts of a lane that are not registry columns (kept as one JSON column). */
export interface LaneMeta {
	/** `⏳ title · mm:ss` message in the lane thread. */
	statusTs?: string;
	/** Start of the current working period (reset when a closed lane is reopened). */
	startedAt: number;
	/** Last time the status message was edited. */
	lastProgressAt: number;
	/** HEAD of the lane cwd's repository when the lane started (or was reopened); a claim must be a newer commit. */
	baseSha?: string;
	milestone?: string;
	ownerQuestion?: { recommend: string; askedAt: number; fallbackAt?: number };
	/** The file the latest milestone report named as evidence (path relative to the worktree) and its sha256. */
	milestoneEvidence?: LaneProgressEvidence;
	/** Every evidence the lane's progress reports recorded (newest last, capped); the files in it are kept at close. */
	evidence?: LaneProgressEvidence[];
	claim?: LaneClaim;
	/** The latest `claimedAt` any claim of this lane got (kept after the claim is dropped): the next one is later, so it names one claim. */
	lastClaimedAt?: number;
	/**
	 * The integrity verdict the owner approved last. `evidence` counts the lines the card asked about (hash → times); a
	 * later claim that shows nothing beyond them is not asked again. Without it (a diff that was not read whole, or a
	 * record of an older release) only the same commit with the same refusals is covered.
	 */
	integrityApproval?: { sha: string; fingerprint: string; at: number; evidence?: Record<string, number> };
	/** Full sha recorded when the claim was verified and the lane closed. */
	sha?: string;
	/** What the root / status messages currently show (reconciled on every tick); a borrowed thread has no root. */
	renderedRoot?: string;
	/** The lane runs in the conversation thread it was started from (no root of its own, never archived; given back at close). */
	borrowedThread?: true;
	/** Rows of the removed forum lanes only: the thread is a forum post, so there is no root message to draw. */
	forumPost?: true;
	renderedStatus?: string;
	/** The state word the thread name was last given (`working`·`waiting`·`done`); the same word is not set again. */
	renderedThreadWord?: "working" | "waiting" | "done";
	threadStatusRetryAt?: number; // a rate-limited setThreadStatus is not asked again until then (Discord's Retry-After)
	renderRetryAt?: number; // a rate-limited root/status edit is not asked again until then (Discord's Retry-After)
	boardWakeAt?: number; // when a board mention last woke this lane (`board-mentions.ts`)
	/** Counter for synthetic inbound ids of messages the core steers into the lane. */
	steerSeq: number;
	guard?: { runSeq: number; stoppedRunSeq?: number; retiredCardTs?: string[]; landRunSeq?: number }; // RM-04 proof-card & one-shot Stop state.
	/** Worktree lanes (absent on lanes that worked in `cwd` directly): `L-YYYYMMDD-NN`, the repository top level,
	 * its own worktree, branch `lane/<laneId>`, and the branch checked out in `repo` at the start. */
	laneId?: string;
	repo?: string;
	worktree?: string;
	branch?: string;
	baseBranch?: string;
	/** Sha256 of the normalized title before `MAX_TITLE_CHARS` truncation; absent when not truncated. */
	titleHash?: string;
	/** The conversation (origin key) that started the lane; absent on lanes started before it was recorded (no backfill). */
	parentOrigin?: string;
	/** The start's `cwd` after realpath: with `parentOrigin` and the title, the key a repeated start is matched on. */
	requestedCwd?: string;
	/** The risk the starter named (or a keyword floor raised it to); absent = unrated, compared as `DEFAULT_LANE_RISK`. */
	risk?: LaneRisk;
	/** Protected files (src/lanes/protected-paths.ts) whose change at a close raised `risk`; kept with the raised risk. */
	riskRaisedBy?: string[];
	/** The worker tier the start chose, its reason and the exact `lanes.models` value; absent on a lane started before tiers. */
	tier?: LaneModelTier;
	tierReason?: string;
	/** The judge's confidence in `tier` (0..1) when the starter gave one. */
	tierConfidence?: number;
	/** The workflow the head chose at the start (`jabbu_work_start` `workflow`); absent = none, no keyword line. */
	workflow?: WorkflowChoice;
	/** Why the lane never began: the chosen workflow's command is not loaded in its omp (closed, worktree removed). */
	launchFailed?: string;
	/** `lanes.models[tier]` at the start; absent = the bot's default model (tier not configured). */
	workerModel?: string;
	/** Acceptance criteria as given at the start; a trailing `[check: …]` is re-run by the core before closing. */
	acceptance?: AcceptanceItem[];
	/** The start's brief (redacted, at most 16000 characters): the spec the independent review reads. */
	brief?: string;
	/** Repository-relative globs the lane's changes must stay inside (`jabbu_work_start` `scope`); absent = no check. */
	scope?: string[];
	/** Claim-commit files outside `scope` (at most `SCOPE_VIOLATIONS_MAX`); set at close, dropped by `!reopen` and a new claim. */
	scopeViolations?: string[];
	/** Why the close could not list the claim's changed files (one line): the scope check failed, not passed. */
	scopeError?: string;
	/** What the lane left undone (`jabbu_claim_done` `leftovers`) at its last claim; `!reopen` drops it. */
	leftovers?: LaneLeftover[];
	/** The independent review of the claim commit (`taskAutoLand.review`); `!reopen` drops it. */
	review?: LaneReview;
	/** What the claim commit changed, computed once per claim commit when its card goes up; `!reopen` drops it. */
	changes?: LaneChanges;
	/**
	 * The last `[check: …]` run, at worktree HEAD `head`; the same HEAD is never checked again, except its timed-out
	 * (inconclusive) results — `inconclusive` counts those judgements at one HEAD (absent when the run had none).
	 */
	checks?: {
		head: string;
		results: LaneCheckResult[];
		inconclusive?: LaneChecksInconclusive;
		/** Where the run happened; observed only — the checks are judged by `head` alone. */
		runtime?: RuntimeIdentity & { head: string; base?: string };
	};
	/** The merge of a closed worktree lane (absent without a worktree or before the first close); kept while sent back to work; `!reopen` drops it. */
	land?: LaneLand;
	/** This lane's work goes out as a GitHub PR (`jabbu_work_start` `externalPr`, or `!pr` on the closed lane). */
	externalPr?: LaneExternalPr;
	/** Publishing that PR (`LaneManager.requestPublish`); `!reopen` keeps only a published one. */
	pr?: LanePr;
	/** The state the lane was in when the owner paused it; `paused` only, cleared at resume. */
	pausedFrom?: Exclude<LaneStatus, "paused" | "closed">;
	/** When the pause began; the key that keeps the held-work warning and the held-message notice to one each. */
	pausedAt?: number;
	/** How the pause was asked: an owner message, the ⏸ button, a terminal attach, or the code (unanswered integrity card). */
	pausedBy?: "owner-message" | "button" | "attach" | "integrity-unanswered";
	/** The lane's session is handed to a terminal omp (`jabbu-pocket lanes attach`); absent otherwise. */
	attach?: LaneAttach;
	/** Terminal hand-back session files the owner picks one from (index 0 = the attached file, pinned) and whether the pick resumes. */
	sessionChoices?: { files: string[]; resume: boolean };
}

/** A lane session handed to a terminal omp: `pid` holds it (`pidStartedAt`: its start from `/proc`, absent when unreadable), `at` is the hand-over; a gone pid is taken back (`LaneManager.tick`). */
export interface LaneAttach {
	pid: number;
	at: number;
	pidStartedAt?: number;
	/** The file the lane's child had open (else the one it would resume): the terminal omp resumes exactly this. */
	sessionFile: string;
	/** Its size at the hand-over: what the terminal appended starts here. */
	size: number;
	/** The worktree HEAD at the hand-over (absent when git could not say): the summary counts files changed since. */
	head?: string;
	/** The lane was paused already: the hand-back leaves it paused. */
	wasPaused: boolean;
	/** `--keep-paused`: the hand-back leaves the lane paused. */
	keepPaused: boolean;
}
