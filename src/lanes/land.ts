import { existsSync } from "node:fs";
import { type CrashPoint, crashHook } from "../crash";
import { LANE_RISKS, type LaneReviewConfident, type LaneRisk } from "../lane-meta-deps";
import { cardReason } from "../redact";
import type { LaneReview, RuntimeIdentity } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { type AutoLandPolicy, checkBlockers } from "./auto-land-policy";
import { hiddenChanges, hiddenResetNote, liveCheckoutRefusal } from "./hidden-changes";
import { keptIgnoredRefusal } from "./host-sync";
import type { ProgressArchiveResult } from "./lane-artifacts";
import { type LaneRemoval, laneTreeLeft, leftoverCleanup } from "./lane-tree";
import { formatConfidence, REVIEW_OVERLAY_YAML } from "./review";
import { currentRuntime, gateChangedOf, overlayHash, receiptStale } from "./runtime";
import { INCONCLUSIVE_APPROVED, INTEGRITY_APPROVED, OWNER_ACCEPTED } from "./status";
import { batchedOr, defaultGit, failureLine, type GitResult, type GitRunner, gitRunner, revParseBatch } from "./verify";
import { DEFAULT_LANE_RISK } from "./worktree";

/**
 * Landing a closed work lane: fixed-sha fast-forward of the base branch, one push, then worktree and branch go; the core
 * does it with git itself and returns `not-ff` for a moved base. A landing cut off anywhere runs again from the top.
 */

const PUSH_TIMEOUT_MS = 120_000; // a push to a remote may take far longer than a local query
const REASON_MAX = 300;
const DIRTY_SHOWN = 5;

/** One landing: a closed work lane's. */
export interface LandRequest {
	/** The repository the lane started from (any of its worktrees). */
	repo: string;
	baseBranch: string;
	/** `lane/<laneId>`. */
	branch: string;
	worktree: string;
	/** The verified commit (the lane's claim): the base branch ends exactly there. */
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
	/** Awaited right before the worktree is removed (not when the cleanup is refused); must not throw. `false`: a lane turn runs in the worktree, so it stays. `preserveEvidence` is the refused-cleanup twin: awaited before a refused cleanup returns (drift, kept ignored files), so the lane's recorded evidence is preserved even when the worktree is left. */
	beforeCleanup?(): Promise<boolean | undefined>;
	preserveEvidence?(): Promise<void>;
	/**
	 * Keeps a lone root `PROGRESS.md` before the worktree goes; a failure refuses the cleanup with its reason. Absent:
	 * the ignored file refuses the cleanup.
	 */
	archiveProgress?(): Promise<ProgressArchiveResult>;
}

export type LandLane = (request: LandRequest, hooks?: LandHooks) => Promise<LandResult>;

export interface LanderDeps {
	git?: GitRunner;
	/** Runs `ls-remote` and `push` (default: git with a longer timeout). */
	pushGit?: GitRunner;
	/** Removes the lane's worktree and branch; one that is already gone is not an error. Resolves to why something was kept. */
	removeWorktree(input: LaneRemoval): Promise<string | undefined>;
	/**
	 * Test-only crash points between steps (default: `crashHook()` over the environment, inert unless
	 * `JABBU_TEST_HOOKS=1`): a test kills the process mid-landing and proves the re-run finishes it.
	 */
	crash?: (point: CrashPoint) => void;
}

const blocked = (reason: string): LandResult => ({ state: "blocked", reason: reason.slice(0, REASON_MAX) });

const short = (sha: string): string => sha.slice(0, 12);
const HIDDEN_MARK = " (status가 숨긴 변경)";

/** The `git status --porcelain` lines of `dir` plus edits the index flags hide from it, or why git could not tell. */
export async function statusOf(git: GitRunner, dir: string): Promise<{ dirty: string[] } | { failed: string }> {
	// `--untracked-files=all`: a repository's `status.showUntrackedFiles=no` must not hide what the cleanup would delete.
	const status = await git(["-C", dir, "status", "--porcelain", "--untracked-files=all"]);
	if (status.code !== 0) return { failed: `git status 실패(${dir}): ${failureLine(status)}` };
	const lines = status.stdout.split("\n").map((line) => line.trim());
	const hidden = await hiddenChanges(git, dir);
	if ("failed" in hidden) return { failed: hidden.failed };
	return { dirty: [...lines.filter((line) => line !== ""), ...hidden.map((path) => `${path}${HIDDEN_MARK}`)] };
}

/** Why `dir` is not clean (`told` words its changes), or `undefined`: it is. */
export async function dirtyReason(
	git: GitRunner,
	dir: string,
	told: (files: string[]) => string,
): Promise<string | undefined> {
	const status = await statusOf(git, dir);
	if ("failed" in status) return status.failed;
	return status.dirty.length > 0 ? told(status.dirty) : undefined;
}

const shownOf = (dirty: string[]): string =>
	`${dirty.slice(0, DIRTY_SHOWN).join("; ")}${dirty.length > DIRTY_SHOWN ? "; …" : ""}`;

/**
 * Why `git merge --no-overwrite-ignore` refused: the untracked (ignored) files of the checkout the merge would have
 * replaced, which git lists tab-indented under its error. `undefined` = it failed for something else.
 */
export function overwriteRefusal(result: GitResult): string | undefined {
	const text = `${result.stderr}\n${result.stdout}`;
	if (!/untracked (?:working tree )?files (?:would be overwritten|in them)/.test(text)) return undefined;
	const files = [...text.matchAll(/^\t(.+)$/gm)].map((match) => String(match[1]));
	return `체크아웃의 추적 안 되는(무시된) 파일을 덮어쓰게 됩니다: ${shownOf(files)} — 옮기거나 지운 뒤 다시 하세요`;
}

type Drift = { dirty: string[] } | { head: string } | { failed: string };

/**
 * What in the lane's worktree is not the claim: uncommitted changes, or a HEAD that moved (a commit on a detached
 * HEAD leaves the branch tip alone; not asked without a `sha`). `undefined` = clean at the claim, or no worktree at that path.
 */
export async function worktreeDrift(git: GitRunner, worktree: string, sha?: string): Promise<Drift | undefined> {
	if (!existsSync(worktree)) return undefined;
	const status = await statusOf(git, worktree);
	if ("failed" in status || status.dirty.length > 0) return status;
	if (sha === undefined) return undefined;
	const head = await git(["-C", worktree, "rev-parse", "HEAD"]);
	if (head.code !== 0) return { failed: `git rev-parse HEAD 실패(${worktree}): ${failureLine(head)}` };
	return head.stdout.trim() === sha ? undefined : { head: head.stdout.trim() };
}

/** `drift` as the caller words it (`head` gets the short commit id); a git failure tells itself. */
export function driftText(
	drift: Drift | undefined,
	told: { dirty(files: string[]): string; head(sha: string): string },
): string | undefined {
	if (drift === undefined) return undefined;
	if ("failed" in drift) return drift.failed;
	return "dirty" in drift ? told.dirty(drift.dirty) : told.head(short(drift.head));
}

/** `git` whose rejection is a failed result: a cleanup no later tick retries must record why it stopped. */
export const neverRejects =
	(git: GitRunner): GitRunner =>
	(args) =>
		git(args).catch((error: unknown) => ({ code: -1, stdout: "", stderr: String(error) }));

/**
 * Why a cleanup must leave `worktree`: work that is not in `sha` (uncommitted files only, without one) or ignored
 * files worth keeping. `undefined` = nothing is lost with it. A refusal preserves the lane's evidence first.
 */
export async function removalRefusal(
	git: GitRunner,
	worktree: string,
	sha: string | undefined,
	hooks: Pick<LandHooks, "preserveEvidence" | "archiveProgress">,
): Promise<string | undefined> {
	const drift = await worktreeDrift(git, worktree, sha);
	if (drift === undefined) return keptIgnoredRefusal(git, worktree, hooks);
	await hooks.preserveEvidence?.();
	if ("failed" in drift) return `${drift.failed} — worktree를 지우지 않았습니다: ${worktree}. 확인 뒤 손으로 지우세요`;
	const what = "dirty" in drift ? `미커밋 변경 ${drift.dirty.length}건` : `HEAD ${short(drift.head)}`;
	return `${what}이 있어 worktree를 지우지 않았습니다: ${worktree} — 확인 뒤 손으로 지우세요`;
}

/**
 * Removes the merged lane's worktree and branch unless the worktree holds work the claim does not.
 * `undefined` = both are gone; else what is left.
 */
export async function cleanUp(
	git: GitRunner,
	{ repo, worktree, branch, baseBranch, sha }: LandRequest,
	deps: Pick<LanderDeps, "removeWorktree">,
	hooks: LandHooks,
): Promise<string | undefined> {
	const refused = await removalRefusal(git, worktree, sha, hooks);
	if (refused !== undefined) return refused;
	if ((await hooks.beforeCleanup?.()) === false) {
		const standing = await laneTreeLeft(git, { repo, worktree, branch });
		return standing.length === 0 ? undefined : leftoverCleanup(standing);
	}
	// Asked again: the lane's child ran until `beforeCleanup` stopped it and may have written since.
	const late = await removalRefusal(git, worktree, sha, hooks);
	if (late !== undefined) return late;
	const keepChanges = { commits: [sha], baseBranch };
	const kept = await deps.removeWorktree({ repo, worktree, branch, keepChanges });
	const left = await laneTreeLeft(git, { repo, worktree, branch });
	return left.length === 0 ? undefined : leftoverCleanup(left, kept);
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

/** Fast-forwards the base branch to `to`: one checked out follows with its index and working tree, any other is moved as a bare ref from `old`. */
export const moveBase = (
	git: GitRunner,
	at: { repo: string; baseBranch: string; checkout: string | undefined; to: string; old: string },
): Promise<GitResult> =>
	at.checkout === undefined
		? git(["-C", at.repo, "update-ref", `refs/heads/${at.baseBranch}`, at.to, at.old])
		: git(["-C", at.checkout, "merge", "--ff-only", "--no-overwrite-ignore", at.to]);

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
	const isIn = async (ref: string) => (await git(["-C", repo, "merge-base", "--is-ancestor", sha, ref])).code;
	const first = await isIn(remoteSha);
	if (first !== 128) return first === 0;
	if ((await git(["-C", repo, "fetch", "origin", baseBranch])).code !== 0) return false;
	return (await isIn(`refs/remotes/origin/${baseBranch}`)) === 0;
}

/**
 * One push of the claim to `origin/<baseBranch>`, skipped when `origin` already has it. `undefined` = the repository
 * has no `origin` (nothing to push to); `{ refused }` = `origin` could not be read or refused the push.
 */
async function pushOnce(
	git: GitRunner,
	pushGit: GitRunner,
	{ repo, baseBranch, sha }: LandRequest,
): Promise<{ pushed: string } | { refused: string } | undefined> {
	if ((await git(["-C", repo, "remote", "get-url", "origin"])).code !== 0) return undefined;
	const pushed = `origin/${baseBranch}`;
	const listed = await pushGit(["-C", repo, "ls-remote", "origin", `refs/heads/${baseBranch}`]);
	if (listed.code !== 0) return { refused: `origin을 읽지 못함: ${failureLine(listed)}` };
	const remoteSha = listed.stdout.trim().split(/\s+/)[0] ?? "";
	// `origin` already past the claim (a landing that pushed and was cut off, then more work landed): nothing to push.
	if (remoteSha === sha || (remoteSha !== "" && (await ancestorOf(pushGit, repo, baseBranch, sha, remoteSha))))
		return { pushed };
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
	const { repo, baseBranch, sha, branch, worktree } = request;
	const baseRef = `refs/heads/${baseBranch}`;
	const isIn = (commit: string, ref: string) => git(["-C", repo, "merge-base", "--is-ancestor", commit, ref]);
	const untouched = `${baseBranch}는 바뀌지 않았습니다. `;
	const reclaim = "클레임 뒤 커밋을 살리려면 `!reopen`으로 다시 클레임하게 하세요";

	const [baseRev, branchRev] = [`${baseRef}^{commit}`, `refs/heads/${branch}^{commit}`];
	// The claim, the base tip and the lane branch tip in one call when all three resolve; else each alone as below.
	const batch = await revParseBatch(git, repo, [`${sha}^{commit}`, baseRev, branchRev], false);
	const tipOf = (rev: string) => batchedOr(batch, rev, git, ["-C", repo, "rev-parse", "--verify", "-q", rev]);
	if (batch === undefined && (await git(["-C", repo, "cat-file", "-e", sha])).code !== 0)
		return blocked(`클레임 커밋 ${short(sha)}이 ${repo}에 없습니다`);
	const base = await tipOf(baseRev);
	if (base.code !== 0) return blocked(`기준 브랜치 ${baseBranch}가 ${repo}에 없습니다`);
	const oldSha = base.stdout.trim();
	const live = request.push ? await liveCheckoutRefusal(git, repo, baseBranch) : undefined;
	if (live !== undefined) return blocked(live);

	// The cleanup force-deletes the lane branch: commits made on it after the claim would be lost with it.
	const tip = await tipOf(branchRev);
	const tipSha = tip.stdout.trim();
	if (tip.code === 0 && tipSha !== sha) {
		// A landing cut off after its merge may find the branch moved: say that the claim is already in.
		const merged = (await isIn(sha, baseRef)).code === 0;
		return blocked(
			`레인 브랜치 ${branch}(${short(tipSha)})가 클레임 커밋 ${short(sha)}과 다릅니다 — ${
				merged ? `클레임 커밋은 이미 ${baseBranch}에 머지됐고 push·정리만 멈췄습니다. ` : untouched
			}${reclaim}`,
		);
	}

	let preSha = "unknown";
	const already = await isIn(sha, baseRef);
	if (already.code !== 0 && already.code !== 1) return blocked(`머지 여부를 확인하지 못함: ${failureLine(already)}`);
	// Already an ancestor: an earlier run of this landing merged and was cut off — go on with the push.
	if (already.code === 1) {
		const checkout = await checkoutOf(git, repo, baseBranch);
		const changes = (files: string[]): string => `커밋되지 않은 변경 ${files.length}건: ${shownOf(files)}`;
		const unsafe =
			(checkout !== undefined &&
				(await dirtyReason(git, checkout, (files) => `${baseBranch}가 체크아웃된 ${checkout}에 ${changes(files)}`))) ||
			// The cleanup removes the worktree: changes not in the claim (uncommitted, or a commit on a detached HEAD) would go with it while the merge never had them.
			driftText(await worktreeDrift(git, worktree, sha), {
				dirty: (files) =>
					`레인 worktree ${worktree}에 ${changes(files)} — ${untouched}커밋해 다시 클레임하거나 지운 뒤 다시 머지하세요`,
				head: (at) => `레인 worktree HEAD(${at})가 클레임 커밋 ${short(sha)}과 다릅니다 — ${untouched}${reclaim}`,
			});
		if (unsafe) return blocked(unsafe);
		const ff = await isIn(baseRef, sha);
		if (ff.code === 1)
			return { state: "not-ff", reason: `${baseBranch}(${short(oldSha)})가 레인 커밋보다 앞서 있어 ff 불가` };
		if (ff.code !== 0) return blocked(`ff 가능 여부를 확인하지 못함: ${failureLine(ff)}`);
		const moved = await moveBase(git, { repo, baseBranch, checkout, to: sha, old: oldSha });
		if (moved.code !== 0) return blocked(`머지 실패: ${overwriteRefusal(moved) ?? failureLine(moved)}`);
		preSha = oldSha;
		hooks.onMerged?.(preSha);
	}
	// Nothing is pushed or removed unless the claim is in the base branch now.
	if ((await isIn(sha, baseRef)).code !== 0) return blocked(`머지 뒤 ${baseBranch}에 ${short(sha)}이 없습니다`);
	// The merge is durable from here (main moved); the push and the cleanup still have to happen.
	crash("land_after_merge_before_push");
	const push = request.push ? await pushOnce(git, deps.pushGit ?? gitRunner(PUSH_TIMEOUT_MS), request) : undefined;
	crash("land_after_push_before_cleanup");
	const cleanup = await cleanUp(git, request, deps, hooks);
	const left = cleanup === undefined ? {} : { cleanup: cleanup.slice(0, REASON_MAX) };
	if (push !== undefined && "refused" in push)
		return { state: "merged-not-pushed", preSha, reason: push.refused.slice(0, REASON_MAX), ...left };
	return { state: "landed", preSha, ...push, ...left };
}

export interface CoreRebaseRequest {
	worktree: string;
	/** `lane/<laneId>`: the branch the worktree must have checked out. */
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
	const at = async (...args: string[]): Promise<GitResult> => git(["-C", worktree, ...args]);
	const missed = (why: CoreRebaseMiss, detail: string, more = {}): CoreRebaseResult => ({
		state: "missed",
		why,
		detail,
		...more,
	});
	/** Set once the worktree is known to be ours to rebase: a failure after that is undone. */
	let oldSha: string | undefined;
	let miss: [CoreRebaseMiss, string];
	try {
		const ref = await at("symbolic-ref", "-q", "HEAD");
		if (ref.code !== 0 || ref.stdout.trim() !== `refs/heads/${branch}`)
			return missed("detached HEAD", `HEAD가 ${branch}가 아님(${ref.stdout.trim() || "detached"})`);
		const before = await at("rev-parse", "--verify", "HEAD^{commit}");
		if (before.code !== 0) return missed("git 오류", `rev-parse HEAD: ${failureLine(before)}`);
		oldSha = before.stdout.trim();
		const rebased = await at("-c", "commit.gpgsign=false", "rebase", baseRef, branch);
		miss = ["충돌", failureLine(rebased)];
		if (rebased.code === 0) {
			const head = await at("rev-parse", "--verify", "HEAD^{commit}");
			const newSha = head.stdout.trim();
			const onBase = await at("merge-base", "--is-ancestor", newSha, baseRef);
			if (head.code === 0 && onBase.code === 1) return { state: "rebased", oldSha, newSha };
			// Every lane commit was already in the base branch (or git could not tell): the lane's work is the judge's.
			const empty = head.code === 0 && onBase.code === 0;
			miss = empty
				? ["빈 rebase", `rebase 뒤 HEAD ${short(newSha)}가 ${baseBranch}의 조상`]
				: ["git 오류", `rebase 뒤 확인 실패: ${failureLine(head.code === 0 ? onBase : head)}`];
			const note = empty ? await hiddenResetNote(git, worktree) : undefined;
			if (note !== undefined) return missed(...miss, { note });
			const reset = await at("reset", "-q", "--hard", oldSha);
			return missed(...miss, reset.code === 0 ? {} : { abortFailed: `reset --hard: ${failureLine(reset)}` });
		}
	} catch (error) {
		miss = ["git 오류", gitError(error)];
	}
	const abortFailed = oldSha === undefined ? undefined : await abortRebase(git, worktree, branch, oldSha);
	return missed(...miss, abortFailed === undefined ? {} : { abortFailed });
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
	const at = async (...args: string[]): Promise<GitResult> => git(["-C", worktree, ...args]);
	const aborted = await at("rebase", "--abort").then(
		(abort) => (abort.code === 0 ? undefined : failureLine(abort)),
		gitError,
	);
	if (aborted === undefined) return undefined;
	const restored = async (): Promise<boolean> => {
		if ((await at("symbolic-ref", "-q", "HEAD")).stdout.trim() !== `refs/heads/${branch}`) return false;
		if ((await at("rev-parse", "HEAD")).stdout.trim() !== oldSha) return false;
		const status = await statusOf(git, worktree);
		// Hidden edits (assume-unchanged/skip-worktree) predate the rebase, so they are fine.
		return "dirty" in status && status.dirty.every((line) => line.endsWith(HIDDEN_MARK));
	};
	return (await restored().catch(() => false)) ? undefined : `rebase --abort: ${aborted}`;
}

/**
 * `landLane` with the landings of one repository run one after the other: two lanes sharing the daemon's one lander
 * never race for a base branch.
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

/** In the reason of a PR landing held only for the owner's go (`autoMerge: false`): nothing in the lane needs fixing. */
export const AUTO_MERGE_OFF = "자동 머지 꺼짐. 확인 후 직접 머지";
/** Reason of a green PR an auto-merge no longer may take (`autoland.hold`, `taskAutoLand`): it waits for the owner. */
export const AUTO_MERGE_HELD = "자동 머지 보류(PR은 열어 둠, `머지해`로 진행)";

/** `laneLandBlockers` reasons of the independent review (`taskAutoLand.review`); all start with `독립 리뷰`. */
export const REVIEW_MISSING = "독립 리뷰 없음";
export const REVIEW_BLOCK = "독립 리뷰 BLOCK";
export const REVIEW_INCONCLUSIVE = "독립 리뷰 확인 불가";
/** A receipt made on another runtime (`receiptStale`); the reason follows in parentheses. */
export const REVIEW_STALE = "독립 리뷰 영수증 오래됨";
/** A `CLEAR` receipt of a lane in the confident band whose confidence is missing or under `minConfidence`. */
export const reviewUnsure = (confidence: number | undefined, minConfidence: number, risk: string): string =>
	`독립 리뷰 CLEAR(${confidence === undefined ? "확신도 없음" : `확신도 ${formatConfidence(confidence)} < ${formatConfidence(minConfidence)}`}, 위험 ${risk})`;

/** What a receipt is compared against: this process's runtime and the model and overlay the policy asks for now. */
export interface ReceiptNow {
	identity: RuntimeIdentity;
	review?: { model: string; overlay: string };
}

/** `ReceiptNow` of `policy`. */
export function receiptNowOf(policy: AutoLandPolicy): ReceiptNow {
	return {
		identity: currentRuntime(),
		...(policy.review === undefined
			? {}
			: { review: { model: policy.review.model, overlay: overlayHash(REVIEW_OVERLAY_YAML) } }),
	};
}

/**
 * Why `receipt` was made on a runtime that no longer counts (`undefined`: it counts, or there is none). The gate-source
 * part reads what `primeGateChanges` cached: callers prime the receipts first.
 */
export function receiptStaleOf(receipt: LaneReview | undefined, now: ReceiptNow): string | undefined {
	if (receipt === undefined) return undefined;
	return receiptStale(receipt, now.identity, {
		model: now.review?.model,
		overlay: now.review?.overlay,
		gateSourceChanged: gateChangedOf(receipt.runtime?.source),
	});
}

/**
 * `taskAutoLand.review.confident` when the lane is in its band: an explicit risk (never `DEFAULT_LANE_RISK` of a lane
 * without one) above `policy.maxRisk` and at most `confident.maxRisk`. Such a lane is reviewed, and merges unasked on
 * a `CLEAR` receipt of at least `minConfidence`.
 */
export function confidentBand(risk: LaneRisk | undefined, policy: AutoLandPolicy): LaneReviewConfident | undefined {
	const confident = policy.review?.confident;
	if (confident === undefined || risk === undefined) return undefined;
	const rank = LANE_RISKS.indexOf(risk);
	if (rank <= LANE_RISKS.indexOf(policy.maxRisk) || rank > LANE_RISKS.indexOf(confident.maxRisk)) return undefined;
	return confident;
}

/**
 * The review reasons of a reviewable change at `sha` (a lane's claim): with `policy.review` only a `CLEAR` receipt for `sha` lets it through, and in the `confidentBand` of `risk` only one of at least `minConfidence`.
 */
export function receiptBlockers(
	review: LaneReview | undefined,
	sha: string | undefined,
	risk: LaneRisk,
	policy: AutoLandPolicy,
	now: ReceiptNow = receiptNowOf(policy),
): string[] {
	if (policy.review === undefined) return [];
	if (review === undefined || review.sha !== sha) return [REVIEW_MISSING];
	const stale = receiptStaleOf(review, now);
	if (stale !== undefined) return [`${REVIEW_STALE}(${stale})`];
	if (review.verdict === "BLOCK") return [REVIEW_BLOCK];
	if (review.verdict === "inconclusive") return [`${REVIEW_INCONCLUSIVE}(${cardReason(review.reason)})`];
	const least = confidentBand(risk, policy)?.minConfidence;
	if (least === undefined || (review.confidence !== undefined && review.confidence >= least)) return [];
	return [reviewUnsure(review.confidence, least, risk)];
}

/**
 * Why a closed lane is not merged without asking; `[]` = merge it. `repoMatched` is the git common-directory
 * comparison against `taskAutoLand.repos`, the
 * checks are the ones the core re-ran at the claim commit (a timed-out one is counted apart from a failed one, and holds
 * the merge too), and a lane the owner let through an integrity refusal or timed-out checks is never merged unasked. `frozen`: auto-merge is autonomous, so a freeze holds it. With `policy.review` only a `CLEAR` receipt for
 * the claim commit (`meta.review.sha === meta.sha`) lets the lane through; a lane in the `confidentBand` has no risk
 * reason and needs that receipt's confidence to reach `minConfidence`. A lane above `maxRisk` outside the band gets the
 * risk reason only: it is never reviewed, so a missing review is no reason of its own. Files of the claim outside the
 * lane's `scope`, a scope check that failed, and leftovers the claim marked `blocking` hold the merge too.
 * A receipt made on another runtime (`receiptStale`) holds the merge until it is re-made.
 */
export function laneLandBlockers(
	lane: LaneRow,
	policy: AutoLandPolicy,
	repoMatched: boolean,
	frozen: boolean,
	now: ReceiptNow = receiptNowOf(policy),
	prMode = false,
): string[] {
	const blockers: string[] = [];
	// An external PR lane is published as a PR, never merged into its base branch.
	if (lane.meta.externalPr !== undefined) blockers.push(EXTERNAL_PR_LANE);
	if (!repoMatched) blockers.push("저장소가 taskAutoLand.repos 밖");
	const risk = lane.meta.risk ?? DEFAULT_LANE_RISK;
	const band = confidentBand(lane.meta.risk, policy);
	// Above `maxRisk` and outside the confident band: the risk alone holds it, and no review is expected.
	const unreviewable = band === undefined && LANE_RISKS.indexOf(risk) > LANE_RISKS.indexOf(policy.maxRisk);
	if (unreviewable) blockers.push(`위험 ${risk} > ${policy.maxRisk}`);
	const held = lane.meta.land?.autoLandHeld;
	const ownerApprovedHeld = held === INTEGRITY_APPROVED || held === INCONCLUSIVE_APPROVED || held === OWNER_ACCEPTED;
	const recorded = lane.meta.checks;
	const checks = recorded !== undefined && recorded.head === lane.meta.sha ? recorded.results : [];
	if (checks.length === 0) blockers.push("재실행 검사 없음");
	else if (!(prMode && held === OWNER_ACCEPTED)) {
		const cb = checkBlockers(checks);
		blockers.push(
			...(prMode && held === INCONCLUSIVE_APPROVED ? cb.filter((b) => !b.startsWith("재실행 검사 확인 불가")) : cb),
		);
	}
	if (held !== undefined && !(prMode && ownerApprovedHeld)) {
		blockers.push(ownerApprovedHeld ? `${held}으로 통과` : held);
	}
	// The close's scope check (`checkLaneScope`): a check that could not list the files is no pass.
	const { scopeError, scopeViolations, leftovers } = lane.meta;
	if (!prMode) {
		if (scopeError !== undefined) blockers.push(`범위 검사 실패(${scopeError})`);
		else if (scopeViolations !== undefined && scopeViolations.length > 0) {
			blockers.push(`범위 밖 파일 ${scopeViolations.length}개`);
		}
	}
	const blocking = (leftovers ?? []).filter((item) => item.blocking).length;
	if (blocking > 0) blockers.push(`막는 남은 일 ${blocking}개`);
	if (!unreviewable) blockers.push(...receiptBlockers(lane.meta.review, lane.meta.sha, risk, policy, now));
	if (frozen) blockers.push("동결 중");
	return blockers;
}
