import { existsSync, readFileSync } from "node:fs";
import { type CrashPoint, crashHook } from "../daemon/crash";
import { cardReason } from "../redact";
import { type AutoLandPolicy, checkBlockers, type LaneReviewConfident } from "../tasks/auto-land-policy";
import { TASK_RISKS, type TaskRisk } from "../tasks/docs";
import { keptIgnoredNote } from "../tasks/host-sync";
import { claimCoveredByTip, hiddenChanges, hiddenResetNote, liveCheckoutRefusal } from "./hidden-changes";
import { laneTreeLeft, leftoverCleanup } from "./lane-tree";
import { mergeClaimPatched, mergesAccounted } from "./merge-claim";
import { formatConfidence, REVIEW_OVERLAY_YAML } from "./review";
import { currentRuntime, gateChangedOf, overlayHash, receiptStale } from "./runtime";
import {
	INCONCLUSIVE_APPROVED,
	INTEGRITY_APPROVED,
	type LaneQa,
	type LaneReview,
	type LaneRow,
	OWNER_ACCEPTED,
	type RuntimeIdentity,
} from "./status";
import { defaultGit, type GitResult, type GitRunner, gitRunner } from "./verify";
import { DEFAULT_LANE_RISK } from "./worktree";

/**
 * Landing a closed work lane: fixed-sha fast-forward of the base branch, one push, then worktree and branch go; the core
 * does it with git itself and returns `not-ff` for a moved base. A landing cut off anywhere runs again from the top.
 */

const PUSH_TIMEOUT_MS = 120_000; // a push to a remote may take far longer than a local query
const REASON_MAX = 300;
const DIRTY_SHOWN = 5;

/** One landing: a closed work lane's, or a reached local [TASK]'s (`landTask`). */
export interface LandRequest {
	/** The repository the lane or task started from (any of its worktrees). */
	repo: string;
	baseBranch: string;
	/** `lane/<laneId>` or `task/<taskId>`. */
	branch: string;
	worktree: string;
	/** The verified commit (a lane's claim, a task's re-judged tip): the base branch ends exactly there. */
	sha: string;
	/** Whether this landing may push `origin/<baseBranch>` (an owner request always; an auto-merge inside `repos`). */
	push: boolean;
}

export type LandResult =
	/**
	 * Merged and pushed to `pushed` (absent: no push was asked for, or the repository has no `origin`). `cleanup` says
	 * what of the worktree and branch is left (absent: both are gone).
	 */
	| { state: "landed"; preSha: string; pushed?: string; cleanup?: string }
	/** Merged; `origin` refused the push. `cleanup` as for `landed`. */
	| { state: "merged-not-pushed"; preSha: string; reason: string; cleanup?: string }
	/** Nothing changed; the owner has to look. */
	| { state: "blocked"; reason: string }
	/** Nothing changed; the base branch is no ancestor of the claim any more. */
	| { state: "not-ff"; reason: string };

export interface LandHooks {
	/** Called right after the base branch moved, with what it pointed to before (durable undo information). */
	onMerged?(preSha: string): void;
	/** Awaited right before the worktree is removed (not when the cleanup is refused); must not throw. */
	beforeCleanup?(): Promise<void>;
}

export type LandLane = (request: LandRequest, hooks?: LandHooks) => Promise<LandResult>;

export interface LanderDeps {
	git?: GitRunner;
	/** Runs `ls-remote` and `push` (default: git with a longer timeout). */
	pushGit?: GitRunner;
	/** Removes the lane's worktree and branch; one that is already gone is not an error. */
	removeWorktree(input: { repo: string; worktree: string; branch: string }): Promise<void>;
	/**
	 * Test-only crash points between steps (default: `crashHook()` over the environment, inert unless
	 * `JABBU_TEST_HOOKS=1`): a test kills the process mid-landing and proves the re-run finishes it.
	 */
	crash?: (point: CrashPoint) => void;
}

const blocked = (reason: string): LandResult => ({ state: "blocked", reason: reason.slice(0, REASON_MAX) });

/** The line of a failed git call worth showing: the one that says rejected/error/fatal, else the first. */
function failureLine(result: GitResult): string {
	const lines = `${result.stderr}\n${result.stdout}`
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	const telling = lines.find((line) => /rejected|error|fatal|denied/i.test(line));
	return (telling ?? lines[0] ?? `exit ${result.code}`).slice(0, 200);
}

/** The `git status --porcelain` lines of `dir` plus edits the index flags hide from it, or why git could not tell. */
export async function statusOf(git: GitRunner, dir: string): Promise<{ dirty: string[] } | { failed: string }> {
	// `--untracked-files=all`: a repository's `status.showUntrackedFiles=no` must not hide what the cleanup would delete.
	const status = await git(["-C", dir, "status", "--porcelain", "--untracked-files=all"]);
	if (status.code !== 0) return { failed: `git status 실패(${dir}): ${failureLine(status)}` };
	const dirty = status.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	const hidden = await hiddenChanges(git, dir);
	if ("failed" in hidden) return { failed: hidden.failed };
	return { dirty: [...dirty, ...hidden.map((path) => `${path} (status가 숨긴 변경)`)] };
}

const shownOf = (dirty: string[]): string =>
	`${dirty.slice(0, DIRTY_SHOWN).join("; ")}${dirty.length > DIRTY_SHOWN ? "; …" : ""}`;

/**
 * What in the lane's worktree is not the claim: uncommitted changes, or a HEAD that moved (a commit on a detached
 * HEAD leaves the branch tip alone). `undefined` = clean at the claim, or no worktree at that path.
 */
export async function worktreeDrift(
	git: GitRunner,
	worktree: string,
	sha: string,
): Promise<{ dirty: string[] } | { head: string } | { failed: string } | undefined> {
	if (!existsSync(worktree)) return undefined;
	const status = await statusOf(git, worktree);
	if ("failed" in status || status.dirty.length > 0) return status;
	const head = await git(["-C", worktree, "rev-parse", "HEAD"]);
	if (head.code !== 0) return { failed: `git rev-parse HEAD 실패(${worktree}): ${failureLine(head)}` };
	const headSha = head.stdout.trim();
	return headSha === sha ? undefined : { head: headSha };
}

/**
 * Removes the merged lane's worktree and branch unless the worktree holds work the claim does not (only a landing
 * cut off after its merge can find that: the merge refuses it). `undefined` = both are gone; else what is left.
 */
export async function cleanUp(
	git: GitRunner,
	request: LandRequest,
	deps: LanderDeps,
	hooks: LandHooks,
): Promise<string | undefined> {
	const { repo, worktree, branch, sha } = request;
	const drift = await worktreeDrift(git, worktree, sha);
	if (drift !== undefined) {
		if ("failed" in drift)
			return `${drift.failed} — worktree를 지우지 않았습니다: ${worktree}. 확인 뒤 손으로 지우세요`;
		const what = "dirty" in drift ? `미커밋 변경 ${drift.dirty.length}건` : `HEAD ${drift.head.slice(0, 12)}`;
		return `${what}이 있어 worktree를 지우지 않았습니다: ${worktree} — 확인 뒤 손으로 지우세요`;
	}
	const kept = await keptIgnoredNote(git, worktree);
	if (kept !== undefined) return kept;
	await hooks.beforeCleanup?.();
	await deps.removeWorktree({ repo, worktree, branch });
	const left = await laneTreeLeft(git, { repo, worktree, branch });
	return left.length === 0 ? undefined : leftoverCleanup(left);
}

/** The worktree of `repo` (itself included) that has `baseBranch` checked out; `undefined` when none has. */
export async function checkoutOf(git: GitRunner, repo: string, baseBranch: string): Promise<string | undefined> {
	const listed = await git(["-C", repo, "worktree", "list", "--porcelain"]);
	if (listed.code !== 0) throw new Error(`git worktree list failed in ${repo}: ${failureLine(listed)}`);
	for (const entry of listed.stdout.split("\n\n")) {
		const lines = entry.split("\n");
		if (lines.includes(`branch refs/heads/${baseBranch}`))
			return lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
	}
	return undefined;
}

/**
 * Whether `sha` is an ancestor of `remoteSha`: a 128 from `merge-base` means an object is missing locally (the remote
 * moved since the last fetch), so the base ref is fetched once and the check is asked again. 128 is "unknown", never
 * "not an ancestor"; a fetch that fails leaves it unknown (`false` — the caller falls back to its push attempt).
 */
export async function ancestorOf(
	git: GitRunner,
	repo: string,
	baseBranch: string,
	sha: string,
	remoteSha: string,
): Promise<boolean> {
	const first = await git(["-C", repo, "merge-base", "--is-ancestor", sha, remoteSha]);
	if (first.code === 0) return true;
	if (first.code !== 128 || (await git(["-C", repo, "fetch", "origin", baseBranch])).code !== 0) return false;
	return (await git(["-C", repo, "merge-base", "--is-ancestor", sha, `refs/remotes/origin/${baseBranch}`])).code === 0;
}

/**
 * One push of the claim to `origin/<baseBranch>`, skipped when `origin` already has it. `undefined` = the repository
 * has no `origin` (nothing to push to); `{ refused }` = `origin` could not be read or refused the push.
 */
async function pushOnce(
	git: GitRunner,
	pushGit: GitRunner,
	request: LandRequest,
): Promise<{ pushed: string } | { refused: string } | undefined> {
	const { repo, baseBranch, sha } = request;
	if ((await git(["-C", repo, "remote", "get-url", "origin"])).code !== 0) return undefined;
	const pushed = `origin/${baseBranch}`;
	const listed = await pushGit(["-C", repo, "ls-remote", "origin", `refs/heads/${baseBranch}`]);
	if (listed.code !== 0) return { refused: `origin을 읽지 못함: ${failureLine(listed)}` };
	const remoteSha = listed.stdout.trim().split(/\s+/)[0] ?? "";
	if (remoteSha === sha) return { pushed };
	// `origin` already past the claim (a landing that pushed and was cut off, then more work landed): nothing to push.
	if (remoteSha !== "" && (await ancestorOf(pushGit, repo, baseBranch, sha, remoteSha))) return { pushed };
	const result = await pushGit(["-C", repo, "push", "origin", `${sha}:refs/heads/${baseBranch}`]);
	return result.code === 0 ? { pushed } : { refused: failureLine(result) };
}

/**
 * Lands one lane (callers serialize per repository: `createLaneLander`). Rejects only when git or the host cannot
 * run; the caller keeps the landing pending and runs it again.
 */
export async function landLane(request: LandRequest, deps: LanderDeps, hooks: LandHooks = {}): Promise<LandResult> {
	const git = deps.git ?? defaultGit;
	// `JABBU_TEST_HOOKS=1` + `JABBU_TEST_CRASH_AT` kill this process at a point; production never sets them.
	const crash = deps.crash ?? crashHook();
	const { repo, baseBranch, sha } = request;
	const baseRef = `refs/heads/${baseBranch}`;
	if ((await git(["-C", repo, "cat-file", "-e", sha])).code !== 0)
		return blocked(`클레임 커밋 ${sha.slice(0, 12)}이 ${repo}에 없습니다`);
	const base = await git(["-C", repo, "rev-parse", "--verify", "-q", `${baseRef}^{commit}`]);
	if (base.code !== 0) return blocked(`기준 브랜치 ${baseBranch}가 ${repo}에 없습니다`);
	const oldSha = base.stdout.trim();
	const live = request.push ? await liveCheckoutRefusal(git, repo, baseBranch) : undefined;
	if (live !== undefined) return blocked(live);

	// The cleanup force-deletes the lane branch: commits made on it after the claim would be lost with it.
	const tip = await git(["-C", repo, "rev-parse", "--verify", "--quiet", `refs/heads/${request.branch}^{commit}`]);
	const tipSha = tip.stdout.trim();
	if (tip.code === 0 && tipSha !== sha) {
		// A landing cut off after its merge may find the branch moved: say that the claim is already in.
		const merged = (await git(["-C", repo, "merge-base", "--is-ancestor", sha, baseRef])).code === 0;
		return blocked(
			`레인 브랜치 ${request.branch}(${tipSha.slice(0, 12)})가 클레임 커밋 ${sha.slice(0, 12)}과 다릅니다 — ${
				merged
					? `클레임 커밋은 이미 ${baseBranch}에 머지됐고 push·정리만 멈췄습니다. `
					: `${baseBranch}는 바뀌지 않았습니다. `
			}클레임 뒤 커밋을 살리려면 \`!reopen\`으로 다시 클레임하게 하세요`,
		);
	}

	let preSha = "unknown";
	const already = await git(["-C", repo, "merge-base", "--is-ancestor", sha, baseRef]);
	if (already.code !== 0 && already.code !== 1) return blocked(`머지 여부를 확인하지 못함: ${failureLine(already)}`);
	// Already an ancestor: an earlier run of this landing merged and was cut off — go on with the push.
	if (already.code === 1) {
		const checkout = await checkoutOf(git, repo, baseBranch);
		if (checkout !== undefined) {
			const status = await statusOf(git, checkout);
			if ("failed" in status) return blocked(status.failed);
			if (status.dirty.length > 0) {
				return blocked(
					`${baseBranch}가 체크아웃된 ${checkout}에 커밋되지 않은 변경 ${status.dirty.length}건: ${shownOf(status.dirty)}`,
				);
			}
		}
		// The cleanup removes the worktree: changes not in the claim (uncommitted, or a commit on a detached HEAD) would go with it while the merge never had them.
		const drift = await worktreeDrift(git, request.worktree, sha);
		if (drift !== undefined) {
			if ("failed" in drift) return blocked(drift.failed);
			if ("dirty" in drift) {
				return blocked(
					`레인 worktree ${request.worktree}에 커밋되지 않은 변경 ${drift.dirty.length}건: ${shownOf(drift.dirty)} — ${baseBranch}는 바뀌지 않았습니다. 커밋해 다시 클레임하거나 지운 뒤 다시 머지하세요`,
				);
			}
			return blocked(
				`레인 worktree HEAD(${drift.head.slice(0, 12)})가 클레임 커밋 ${sha.slice(0, 12)}과 다릅니다 — ${baseBranch}는 바뀌지 않았습니다. 클레임 뒤 커밋을 살리려면 \`!reopen\`으로 다시 클레임하게 하세요`,
			);
		}
		const ff = await git(["-C", repo, "merge-base", "--is-ancestor", baseRef, sha]);
		if (ff.code === 1) {
			return { state: "not-ff", reason: `${baseBranch}(${oldSha.slice(0, 12)})가 레인 커밋보다 앞서 있어 ff 불가` };
		}
		if (ff.code !== 0) return blocked(`ff 가능 여부를 확인하지 못함: ${failureLine(ff)}`);
		// A checked-out base branch follows with its index and working tree; any other is moved as a bare ref.
		const moved =
			checkout !== undefined
				? await git(["-C", checkout, "merge", "--ff-only", sha])
				: await git(["-C", repo, "update-ref", baseRef, sha, oldSha]);
		if (moved.code !== 0) return blocked(`머지 실패: ${failureLine(moved)}`);
		preSha = oldSha;
		hooks.onMerged?.(preSha);
	}
	// Nothing is pushed or removed unless the claim is in the base branch now.
	if ((await git(["-C", repo, "merge-base", "--is-ancestor", sha, baseRef])).code !== 0)
		return blocked(`머지 뒤 ${baseBranch}에 ${sha.slice(0, 12)}이 없습니다`);
	// The merge is durable from here (main moved); the push and the cleanup still have to happen.
	crash("land_after_merge_before_push");
	const push = request.push ? await pushOnce(git, deps.pushGit ?? gitRunner(PUSH_TIMEOUT_MS), request) : undefined;
	crash("land_after_push_before_cleanup");
	const cleanup = await cleanUp(git, request, deps, hooks);
	const left = cleanup === undefined ? {} : { cleanup: cleanup.slice(0, REASON_MAX) };
	if (push !== undefined && "refused" in push) {
		return { state: "merged-not-pushed", preSha, reason: push.refused.slice(0, REASON_MAX), ...left };
	}
	return { state: "landed", preSha, ...(push === undefined ? {} : { pushed: push.pushed }), ...left };
}

export interface CoreRebaseRequest {
	worktree: string;
	/** `lane/<laneId>` or `task/<taskId>`: the branch the worktree must have checked out. */
	branch: string;
	baseBranch: string;
}

/** Why the core left a not-ff lane's rebase to the lane; the owner reads the word on the card. */
export type CoreRebaseMiss = "레인 턴 진행 중" | "detached HEAD" | "충돌" | "빈 rebase" | "git 오류";

export type CoreRebaseResult =
	| { state: "rebased"; oldSha: string; newSha: string }
	/**
	 * Nothing was rebased; the worktree is back at `oldSha` (when it was read), unless `note` says the reset was skipped
	 * for a hidden change. `abortFailed`: a stopped rebase could not be aborted — the worktree may still be in the middle of it.
	 */
	| { state: "missed"; why: CoreRebaseMiss; detail: string; abortFailed?: string; note?: string };

const gitError = (error: unknown): string => String(error).slice(0, 200);

/**
 * Rebases a not-ff lane's branch onto its base branch in the lane's worktree (`landLane` found it clean at the claim).
 * Only a worktree on `refs/heads/<branch>` is touched; a stopped or thrown rebase is aborted, and a rebase that left
 * nothing of the lane on top of the base (every commit already there) is reset back to `oldSha` — unless a hidden change would be destroyed by the reset, in which case the branch stays at the rebased tip and the lane is told. Never rejects.
 */
export async function coreRebase(git: GitRunner, request: CoreRebaseRequest): Promise<CoreRebaseResult> {
	const { worktree, branch, baseBranch } = request;
	const baseRef = `refs/heads/${baseBranch}`;
	let oldSha: string;
	try {
		const ref = await git(["-C", worktree, "symbolic-ref", "-q", "HEAD"]);
		if (ref.code !== 0 || ref.stdout.trim() !== `refs/heads/${branch}`) {
			return {
				state: "missed",
				why: "detached HEAD",
				detail: `HEAD가 ${branch}가 아님(${ref.stdout.trim() || "detached"})`,
			};
		}
		const head = await git(["-C", worktree, "rev-parse", "--verify", "HEAD^{commit}"]);
		if (head.code !== 0) return { state: "missed", why: "git 오류", detail: `rev-parse HEAD: ${failureLine(head)}` };
		oldSha = head.stdout.trim();
	} catch (error) {
		return { state: "missed", why: "git 오류", detail: gitError(error) };
	}
	let miss: { why: CoreRebaseMiss; detail: string };
	try {
		const rebased = await git(["-C", worktree, "-c", "commit.gpgsign=false", "rebase", baseRef, branch]);
		miss = { why: "충돌", detail: failureLine(rebased) };
		if (rebased.code === 0) {
			const head = await git(["-C", worktree, "rev-parse", "--verify", "HEAD^{commit}"]);
			const newSha = head.stdout.trim();
			const onBase = await git(["-C", worktree, "merge-base", "--is-ancestor", newSha, baseRef]);
			if (head.code === 0 && onBase.code === 1) return { state: "rebased", oldSha, newSha };
			// Every lane commit was already in the base branch (or git could not tell): the lane's work is the judge's.
			miss =
				head.code === 0 && onBase.code === 0
					? { why: "빈 rebase", detail: `rebase 뒤 HEAD ${newSha.slice(0, 12)}가 ${baseBranch}의 조상` }
					: { why: "git 오류", detail: `rebase 뒤 확인 실패: ${failureLine(head.code === 0 ? onBase : head)}` };
			const note = miss.why === "빈 rebase" ? await hiddenResetNote(git, worktree) : undefined;
			if (note !== undefined) return { state: "missed", ...miss, note };
			const reset = await git(["-C", worktree, "reset", "-q", "--hard", oldSha]);
			if (reset.code !== 0) return { state: "missed", ...miss, abortFailed: `reset --hard: ${failureLine(reset)}` };
			return { state: "missed", ...miss };
		}
	} catch (error) {
		miss = { why: "git 오류", detail: gitError(error) };
	}
	const abortFailed = await abortRebase(git, worktree, branch, oldSha);
	return { state: "missed", ...miss, ...(abortFailed === undefined ? {} : { abortFailed }) };
}

/**
 * `git rebase --abort`; `undefined` once the worktree is clean on `branch` at `oldSha` again (an abort with no rebase
 * to abort fails harmlessly), else what went wrong.
 */
async function abortRebase(
	git: GitRunner,
	worktree: string,
	branch: string,
	oldSha: string,
): Promise<string | undefined> {
	let aborted: string | undefined;
	try {
		const abort = await git(["-C", worktree, "rebase", "--abort"]);
		if (abort.code !== 0) aborted = failureLine(abort);
	} catch (error) {
		aborted = gitError(error);
	}
	if (aborted === undefined) return undefined;
	try {
		const ref = await git(["-C", worktree, "symbolic-ref", "-q", "HEAD"]);
		const head = await git(["-C", worktree, "rev-parse", "HEAD"]);
		const status = await statusOf(git, worktree);
		// statusOf marks hidden edits (assume-unchanged/skip-worktree); those predate the rebase, so they are fine.
		const restored =
			ref.stdout.trim() === `refs/heads/${branch}` &&
			head.stdout.trim() === oldSha &&
			"dirty" in status &&
			status.dirty.every((line) => line.endsWith(" (status가 숨긴 변경)"));
		return restored ? undefined : `rebase --abort: ${aborted}`;
	} catch {
		return `rebase --abort: ${aborted}`;
	}
}

/** Branch reflog subjects of a commit made on that branch (not a reset, pull or the branch's creation). A merge commit counts — `merge <branch>: …` — since merging the base in to catch up is ordinary branch work; it is still gated by the later checks (every branch commit in the base branch as-is or by equal patch). */
const MADE_ON_BRANCH = /^(commit|commit \(amend\)|merge[^:]*|rebase( -i)? \(finish\)|cherry-pick):/;
export const CLAIM_SHA = /^[0-9a-f]{7,64}$/;

export interface ExternalLandInput {
	repo: string;
	worktree: string;
	branch: string;
	baseBranch: string;
	/** The commit the lane's current working period started from (`meta.baseSha`). */
	baseSha: string;
	/** The last claim's commit as the lane named it. */
	claim: string;
}

/**
 * Whether a lane's work reached its base branch outside the lane: the claim carries work (commits beyond `baseSha`,
 * made on the lane branch per its reflog — or, for a claim on a detached HEAD, in the base branch as it is or by an
 * equal patch); the claim is in the base branch as it is or by an equal patch (A), or the branch tip, made on the
 * branch, is in it as it is (B — a rebase that changed the claim's patch, then the tip merged, touching the claim's
 * files) or by equal patches (C — the same, cherry-picked or rebased onto a moved base); and nothing on the branch is
 * missing from it, the worktree clean. Returns the claim sha and whether `origin/<baseBranch>` has the work too.
 */
export async function externallyLanded(
	git: GitRunner,
	input: ExternalLandInput,
): Promise<{ sha: string; pushed: boolean } | undefined> {
	const { repo, worktree, branch, baseBranch, baseSha } = input;
	const run = async (args: string[], ok: readonly number[] = [0]): Promise<GitResult> => {
		const result = await git(["-C", repo, ...args]);
		if (!ok.includes(result.code)) throw new Error(`git ${args.join(" ")}: ${failureLine(result)}`);
		return result;
	};
	if (!CLAIM_SHA.test(input.claim)) return undefined;
	const claimed = await run(["rev-parse", "--verify", "-q", `${input.claim}^{commit}`], [0, 1]);
	if (claimed.code !== 0) return undefined;
	const sha = claimed.stdout.trim();
	const tip = (await run(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`])).stdout.trim();
	const reflog = (await run(["reflog", "show", "--format=%H %gs", `refs/heads/${branch}`])).stdout.split("\n");
	const madeOnBranch = (commit: string): boolean =>
		MADE_ON_BRANCH.test(reflog.find((line) => line.startsWith(`${commit} `))?.slice(commit.length + 1) ?? "");
	// A claim made on a detached HEAD is in no branch reflog: judge the claim itself (as it is or by an equal patch),
	// like `claimInBase` does for a gone tree. The `landedIn`/`allIn` checks below still gate on the branch tip; a
	// cherry that cannot run (no merge base) counts as "not in the base".
	const cherryInBase = await run(["cherry", `refs/heads/${baseBranch}`, sha], [0, 1, 128]);
	const inBase = cherryInBase.code === 0 && !cherryInBase.stdout.split("\n").some((l) => l.startsWith("+"));
	if (!madeOnBranch(sha) && !inBase) return undefined;
	if (Number((await run(["rev-list", "--count", `${baseSha}..${sha}`])).stdout.trim()) < 1) return undefined;
	const isAncestor = async (c: string, ref: string) =>
		(await run(["merge-base", "--is-ancestor", c, ref], [0, 1])).code === 0;
	const allIn = async (ref: string, c: string) =>
		!(await run(["cherry", ref, c])).stdout.split("\n").some((l) => l.startsWith("+")) &&
		(await mergesAccounted(git, repo, ref, c));
	const tipStandsIn = madeOnBranch(tip) && (await claimCoveredByTip(git, repo, baseSha, sha, tip));
	const landedIn = async (ref: string): Promise<boolean> =>
		((await isAncestor(sha, ref)) || (await allIn(ref, sha)) || tipStandsIn) && (await allIn(ref, tip));
	if (!(await landedIn(`refs/heads/${baseBranch}`))) return undefined;
	if (existsSync(worktree)) {
		const status = await statusOf(git, worktree);
		if ("failed" in status) throw new Error(status.failed);
		if (status.dirty.length > 0) return undefined;
	}
	const origin = `refs/remotes/origin/${baseBranch}`;
	const tracked = (await run(["rev-parse", "--verify", "-q", `${origin}^{commit}`], [0, 1])).code === 0;
	return { sha, pushed: tracked && (await landedIn(origin)) };
}

/**
 * Whether the work of a `merged-not-pushed` lane reached `origin/<baseBranch>` later (pushed by hand, or after a
 * rebase onto a base branch someone else pushed): `sha` is in the live remote tip as it is or by an equal patch.
 * The live tip is read with `ls-remote`, not the tracking ref: no tick fetches this repository, so the tracking ref
 * can lag a hand push forever. Only `merged-not-pushed` lanes are checked, so the network cost stays on those lanes.
 * A tip that cannot be read (no `origin`, the remote unreachable) is "not seen pushed", not an error — the old
 * tracking-ref read answered the same way when the ref was absent. Other git failures throw.
 */
export async function pushedOutside(
	git: GitRunner,
	input: { repo: string; baseBranch: string; sha: string },
): Promise<boolean> {
	const run = async (args: string[], ok: readonly number[] = [0]): Promise<GitResult> => {
		const result = await git(["-C", input.repo, ...args]);
		if (!ok.includes(result.code)) throw new Error(`git ${args.join(" ")}: ${failureLine(result)}`);
		return result;
	};
	if ((await run(["cat-file", "-e", `${input.sha}^{commit}`], [0, 1, 128])).code !== 0) return false;
	const listed = await git(["-C", input.repo, "ls-remote", "origin", `refs/heads/${input.baseBranch}`]);
	if (listed.code !== 0) return false;
	let tip = listed.stdout.trim().split(/\s+/)[0] ?? "";
	if (tip === "") return false;
	if (tip === input.sha) return true;
	// The tip's objects are not held locally when nothing fetched since it moved: the base is fetched once, and the
	// tracking ref stands in for the tip. A failed fetch leaves the tip as it is (the reads below answer "no").
	if ((await run(["cat-file", "-e", `${tip}^{commit}`], [0, 1, 128])).code !== 0) {
		await git(["-C", input.repo, "fetch", "-q", "origin", input.baseBranch]);
		tip = `refs/remotes/origin/${input.baseBranch}`;
		if ((await run(["rev-parse", "--verify", "-q", `${tip}^{commit}`], [0, 1])).code !== 0) return false;
	}
	if ((await run(["merge-base", "--is-ancestor", input.sha, tip], [0, 1])).code === 0) return true;
	// Only the claim's own line counts (a merge claim has no cherry line): a merge claim counts by its own equal patch instead.
	const cherry = (await run(["cherry", tip, input.sha])).stdout.split("\n");
	if (cherry.some((line) => line.slice(2) === input.sha && line.startsWith("-"))) return true;
	return mergeClaimPatched(git, input.repo, tip, input.sha);
}

/**
 * `landLane` with the landings of one repository run one after the other: two lanes, or a lane and a [TASK] sharing
 * the daemon's one lander, never race for a base branch.
 */
export function createLaneLander(deps: LanderDeps): LandLane {
	const tails = new Map<string, Promise<void>>();
	return (request, hooks) => {
		const run = (tails.get(request.repo) ?? Promise.resolve()).then(() => landLane(request, deps, hooks));
		const tail = run.then(
			() => undefined,
			() => undefined,
		);
		tails.set(request.repo, tail);
		void tail.then(() => {
			if (tails.get(request.repo) === tail) tails.delete(request.repo);
		});
		return run;
	};
}

/** `laneLandBlockers` reason of a lane whose work goes out as a GitHub PR (`meta.externalPr`). */
export const EXTERNAL_PR_LANE = "외부 PR 레인";

/** `laneLandBlockers` reasons of the independent review (`taskAutoLand.review`); all start with `독립 리뷰`. */
export const REVIEW_MISSING = "독립 리뷰 없음";
export const REVIEW_BLOCK = "독립 리뷰 BLOCK";
export const REVIEW_INCONCLUSIVE = "독립 리뷰 확인 불가";
/** A receipt made on another runtime (`receiptStale`); the reason follows in parentheses. */
export const REVIEW_STALE = "독립 리뷰 영수증 오래됨";
/** A `CLEAR` receipt of a lane in the confident band whose confidence is missing or under `minConfidence`. */
export const reviewUnsure = (confidence: number | undefined, minConfidence: number, risk: string): string =>
	`독립 리뷰 CLEAR(${confidence === undefined ? "확신도 없음" : `확신도 ${formatConfidence(confidence)} < ${formatConfidence(minConfidence)}`}, 위험 ${risk})`;

/** `laneLandBlockers` reasons of the run QA (`taskAutoLand.qa`); all start with `실행 QA`. */
export const QA_MISSING = "실행 QA 없음";
export const QA_FAIL = "실행 QA FAIL";
export const QA_INCONCLUSIVE = "실행 QA 확인 불가";
export const QA_STALE = "실행 QA 영수증 오래됨";

/** What a receipt is compared against: this process's runtime and the model and overlay the policy asks for now. */
export interface ReceiptNow {
	identity: RuntimeIdentity;
	review?: { model: string; overlay: string };
	/** `overlay` is `undefined` when `qa.overlay` cannot be read now (nothing to compare). */
	qa?: { model: string; overlay: string | undefined };
}

/** `ReceiptNow` of `policy` (reads `qa.overlay`'s content: a receipt's overlay hash covers it). */
export function receiptNowOf(policy: AutoLandPolicy): ReceiptNow {
	let qaOverlay: string | undefined;
	if (policy.qa !== undefined) {
		try {
			qaOverlay = overlayHash(REVIEW_OVERLAY_YAML, readFileSync(policy.qa.overlay, "utf8"));
		} catch {
			qaOverlay = undefined;
		}
	}
	return {
		identity: currentRuntime(),
		...(policy.review === undefined
			? {}
			: { review: { model: policy.review.model, overlay: overlayHash(REVIEW_OVERLAY_YAML) } }),
		...(policy.qa === undefined ? {} : { qa: { model: policy.qa.model, overlay: qaOverlay } }),
	};
}

/**
 * Why `receipt` was made on a runtime that no longer counts (`undefined`: it counts, or there is none). The gate-source
 * part reads what `primeGateChanges` cached: callers prime the receipts first.
 */
export function receiptStaleOf(
	kind: "review" | "qa",
	receipt: LaneReview | LaneQa | undefined,
	now: ReceiptNow,
): string | undefined {
	if (receipt === undefined) return undefined;
	const expected = kind === "review" ? now.review : now.qa;
	return receiptStale(kind, receipt, now.identity, {
		model: expected?.model,
		overlay: expected?.overlay,
		gateSourceChanged: gateChangedOf(receipt.runtime?.source),
	});
}

/**
 * Whether `taskAutoLand.qa` is set and `risk` (a lane's `DEFAULT_LANE_RISK` without one, a task's own) is at its
 * `minRisk` or above.
 */
export function laneQaRisk(risk: TaskRisk, policy: AutoLandPolicy): boolean {
	const qa = policy.qa;
	if (qa === undefined) return false;
	return TASK_RISKS.indexOf(risk) >= TASK_RISKS.indexOf(qa.minRisk);
}

/**
 * `taskAutoLand.review.confident` when the lane is in its band: an explicit risk (never `DEFAULT_LANE_RISK` of a lane
 * without one) above `policy.maxRisk` and at most `confident.maxRisk`. Such a lane is reviewed, and merges unasked on
 * a `CLEAR` receipt of at least `minConfidence`.
 */
export function confidentBand(risk: TaskRisk | undefined, policy: AutoLandPolicy): LaneReviewConfident | undefined {
	const confident = policy.review?.confident;
	if (confident === undefined || risk === undefined) return undefined;
	const rank = TASK_RISKS.indexOf(risk);
	return rank > TASK_RISKS.indexOf(policy.maxRisk) && rank <= TASK_RISKS.indexOf(confident.maxRisk)
		? confident
		: undefined;
}

/**
 * The review and QA reasons of a reviewable change at `sha` (a lane's claim, a task's tip): with `policy.review` only a `CLEAR` receipt for `sha` lets it through, and in the `confidentBand` of `risk` only one of at least `minConfidence`; with `policy.qa` and `risk` at its `minRisk` or above it needs a `PASS` receipt for `sha` too.
 */
export function receiptBlockers(
	receipts: { review?: LaneReview | undefined; qa?: LaneQa | undefined },
	sha: string | undefined,
	risk: TaskRisk,
	policy: AutoLandPolicy,
	now: ReceiptNow = receiptNowOf(policy),
): string[] {
	const blockers: string[] = [];
	const band = confidentBand(risk, policy);
	if (policy.review !== undefined) {
		const { review } = receipts;
		const stale = receiptStaleOf("review", review, now);
		if (review === undefined || review.sha !== sha) blockers.push(REVIEW_MISSING);
		else if (stale !== undefined) blockers.push(`${REVIEW_STALE}(${stale})`);
		else if (review.verdict === "BLOCK") blockers.push(REVIEW_BLOCK);
		else if (review.verdict === "inconclusive") blockers.push(`${REVIEW_INCONCLUSIVE}(${cardReason(review.reason)})`);
		else if (band !== undefined && !(review.confidence !== undefined && review.confidence >= band.minConfidence)) {
			blockers.push(reviewUnsure(review.confidence, band.minConfidence, risk));
		}
	}
	if (laneQaRisk(risk, policy)) {
		const { qa } = receipts;
		const stale = receiptStaleOf("qa", qa, now);
		if (qa === undefined || qa.sha !== sha) blockers.push(QA_MISSING);
		else if (stale !== undefined) blockers.push(`${QA_STALE}(${stale})`);
		else if (qa.verdict === "FAIL") blockers.push(QA_FAIL);
		else if (qa.verdict === "inconclusive") blockers.push(`${QA_INCONCLUSIVE}(${cardReason(qa.reason)})`);
	}
	return blockers;
}

/**
 * Why a closed lane is not merged without asking; `[]` = merge it. The rules are `autoLandBlockers`' (tasks), as far
 * as they apply to a lane: `repoMatched` is the git common-directory comparison against `taskAutoLand.repos`, the
 * checks are the ones the core re-ran at the claim commit (a timed-out one is counted apart from a failed one, and holds
 * the merge too), and a lane the owner let through an integrity refusal or timed-out checks is never merged unasked. `frozen`: auto-merge is autonomous, so a freeze holds it. With `policy.review` only a `CLEAR` receipt for
 * the claim commit (`meta.review.sha === meta.sha`) lets the lane through; a lane in the `confidentBand` has no risk
 * reason and needs that receipt's confidence to reach `minConfidence`. A lane above `maxRisk` outside the band gets the
 * risk reason only: it is never reviewed, so a missing review is no reason of its own. Files of the claim outside the
 * lane's `scope`, a scope check that failed, and leftovers the claim marked `blocking` hold the merge too. With
 * `policy.qa` a reviewable lane at its `minRisk` or above needs the claim commit's `PASS` QA receipt; an unreviewable
 * one gets no QA reason (it is never run). Without `policy.qa` nothing here changes. A receipt made on another runtime
 * (`receiptStale`) holds the merge until it is re-made.
 */
export function laneLandBlockers(
	lane: LaneRow,
	policy: AutoLandPolicy,
	repoMatched: boolean,
	frozen: boolean,
	now: ReceiptNow = receiptNowOf(policy),
): string[] {
	const blockers: string[] = [];
	// An external PR lane is published as a PR, never merged into its base branch.
	if (lane.meta.externalPr !== undefined) blockers.push(EXTERNAL_PR_LANE);
	if (!repoMatched) blockers.push("저장소가 taskAutoLand.repos 밖");
	const risk = lane.meta.risk ?? DEFAULT_LANE_RISK;
	const band = confidentBand(lane.meta.risk, policy);
	// Above `maxRisk` and outside the confident band: the risk alone holds it, and no review is expected.
	const unreviewable = band === undefined && TASK_RISKS.indexOf(risk) > TASK_RISKS.indexOf(policy.maxRisk);
	if (unreviewable) blockers.push(`위험 ${risk} > ${policy.maxRisk}`);
	const recorded = lane.meta.checks;
	const checks = recorded !== undefined && recorded.head === lane.meta.sha ? recorded.results : [];
	if (checks.length === 0) blockers.push("재실행 검사 없음");
	else blockers.push(...checkBlockers(checks));
	const held = lane.meta.land?.autoLandHeld;
	if (held !== undefined) {
		blockers.push(
			held === INTEGRITY_APPROVED || held === INCONCLUSIVE_APPROVED || held === OWNER_ACCEPTED
				? `${held}으로 통과`
				: held,
		);
	}
	// The close's scope check (`checkLaneScope`): a check that could not list the files is no pass.
	const { scopeError, scopeViolations, leftovers } = lane.meta;
	if (scopeError !== undefined) blockers.push(`범위 검사 실패(${scopeError})`);
	else if (scopeViolations !== undefined && scopeViolations.length > 0) {
		blockers.push(`범위 밖 파일 ${scopeViolations.length}개`);
	}
	const blocking = (leftovers ?? []).filter((item) => item.blocking).length;
	if (blocking > 0) blockers.push(`막는 남은 일 ${blocking}개`);
	if (!unreviewable) {
		const receipts = { review: lane.meta.review, qa: lane.meta.qa };
		blockers.push(...receiptBlockers(receipts, lane.meta.sha, risk, policy, now));
	}
	if (frozen) blockers.push("동결 중");
	return blockers;
}
