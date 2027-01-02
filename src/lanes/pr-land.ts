import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_GRACE_MS, CI_TIMEOUT_MS } from "../config";
import type { PrLandOutcome, PrStep } from "../lane-meta-deps";
import type { LandingPr } from "../store/lane-meta";
import { ghApiOf, rec } from "./gh-read";
import {
	AUTO_MERGE_HELD,
	AUTO_MERGE_OFF,
	checkoutOf,
	cleanUp,
	dirtyReason,
	driftText,
	moveBase,
	overwriteRefusal,
	worktreeDrift,
} from "./land";
import { workLanded } from "./land-outside";
import { githubRepoOfUrl } from "./pr";
import { type CiRead, readCi } from "./pr-ci";
import {
	allowMergeOf,
	blocked,
	ciNeedsOf,
	conflictRework,
	failureOf,
	fetchBase,
	gh,
	git,
	held,
	isFrozen,
	meetBase,
	mergeBaseRework,
	mergedRiskRise,
	must,
	netGit,
	newRun,
	type PrLandCrashPoint,
	type PrLandDeps,
	type PrLandInput,
	type PrRun,
	type PrView,
	prJson,
	prTextOf,
	pullRequestCi,
	pushRefusal,
	REASON_MAX,
	rework,
	Stop,
	shortSha,
	trackingRef,
	viewPr,
} from "./pr-land-steps";

/**
 * Own-repository landing: leak check, push, PR, pinned squash merge after CI, base sync, cleanup. Every step is a row of
 * `OPEN` or `POLL`: it does its work and `advance`s the saved record to the next step, or ends the run with a `Stop`. A
 * run starts at the saved step, so one cut off anywhere continues without duplicates.
 */

export const BOUNCES_MAX = 3;
/** Reads in a row that may fail before the landing ends (`readFails`: CI polls and base syncs, `mergeReadFails`: the PR at the merge). */
const FAILS_MAX = { readFails: 3, mergeReadFails: 10 };
const HITS_SHOWN = 5;
/** How long GitHub may take to show a pushed commit as the PR's head (it takes seconds). */
const HEAD_WAIT_MS = 180_000;
/** After asking for a re-run, the old failed runs may still be the latest for a moment: they are not judged yet. */
const RERUN_GRACE_MS = 120_000;
/** The workflow run a failed job belongs to, from its `…/actions/runs/<id>/job/<id>` URL. */
const RUN_ID = /\/actions\/runs\/(\d+)\//;

/** Saves `patch` onto the state; `before` is a crash point between the side effect and this record. */
function advance(run: PrRun, patch: Partial<LandingPr>, before?: PrLandCrashPoint): void {
	if (before !== undefined) run.deps.crash?.(before);
	run.state = { ...run.state, ...patch };
	run.deps.save(run.state);
	if (patch.step !== undefined) run.deps.crash?.(patch.step);
}

/** Records the poll and ends the run: the next one asks again. */
function wait(run: PrRun, patch: Partial<LandingPr>, warn?: string): never {
	run.deps.save({ ...run.state, lastPolledAt: run.deps.now(), ...patch });
	throw new Stop({ kind: "waiting", ...(warn === undefined ? {} : { warn }) });
}

/** A GitHub rate-limit / abuse-detection failure: it heals on its own, so it must not consume the read-failure budget. */
const RATE_LIMIT = /rate limit|abuse detection|HTTP 429/i;

/** A read whose failure waits for the next poll; the failures in a row are counted under `key`, and `spent` answers once they reach the bound. */
async function reading<T>(
	run: PrRun,
	key: keyof typeof FAILS_MAX,
	work: () => Promise<T>,
	spent: (warn: string, fails: number) => T,
): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof Stop) throw error;
		const warn = String(error).slice(0, REASON_MAX);
		if (run.state.step === "pr-created" && RATE_LIMIT.test(String(error))) return wait(run, { readFails: 0 }, warn);
		const fails = (run.state[key] ?? 0) + 1;
		return fails < FAILS_MAX[key] ? wait(run, { [key]: fails }, warn) : spent(warn, fails);
	}
}

/** `spent` of a poll: the last failure is counted too and the landing is held. */
const heldAfter =
	(run: PrRun, key: keyof typeof FAILS_MAX, what: string) =>
	(warn: string, fails: number): never => {
		run.deps.save({ ...run.state, lastPolledAt: run.deps.now(), [key]: fails });
		return held(`${what}: ${warn}`);
	};

/** Whether the landing has waited `HEAD_WAIT_MS` for the PR to show the pushed commit. */
const headWaitOver = ({ state, deps }: PrRun): boolean =>
	state.headWaitSince !== undefined && deps.now() - state.headWaitSince >= HEAD_WAIT_MS;

/**
 * GitHub does not show the pushed commit as the PR's head yet (`seen`: the head it shows; undefined: no PR to go on
 * with): waits for the next poll, and past `HEAD_WAIT_MS` since the first look holds the landing for the owner.
 */
function awaitHead(run: PrRun, seen: string | undefined): never {
	const now = run.deps.now();
	const oldHeads = new Set(run.state.oldHeads);
	if (seen !== undefined) oldHeads.add(seen);
	const headWaitSince = run.state.headWaitSince ?? now;
	advance(run, { headWaitSince, oldHeads: [...oldHeads], lastPolledAt: now, readFails: 0 });
	if (!headWaitOver(run)) throw new Stop({ kind: "waiting" });
	const expected = shortSha(String(run.state.pushedSha));
	const shown = seen === undefined ? "이어 쓸 열린 PR을 보지 못함" : `PR head ${shortSha(seen)}`;
	held(`PR이 ${HEAD_WAIT_MS / 60_000}분 안에 올린 커밋을 보여 주지 않음 — 기대한 커밋 ${expected}, ${shown}`);
}

/** The PR shows the pushed commit: the wait is over. */
function headShown(run: PrRun): void {
	if (run.state.headWaitSince !== undefined) advance(run, { headWaitSince: undefined });
}

/** Checks what `sha` adds to the fetched base, with the PR's `title` and `body`; a hit ends the run. */
async function checkLeaks(run: PrRun, sha: string, pr: { title: string; body: string }, label: string): Promise<void> {
	const { repo, denylistFile } = run.input;
	if (denylistFile === undefined) blocked("recordsRepo가 없어 누출 검사를 할 수 없습니다.");
	const base = `refs/remotes/${trackingRef(run)}`;
	const texts = { "pr-title": pr.title, "pr-body": pr.body };
	const leaks = await run.deps.checkLeaks({ repo, base, sha, denylistFile, gitleaks: run.deps.gitleaks, texts });
	if (leaks.ok) return;
	const shown = leaks.hits.slice(0, HITS_SHOWN).join(", ");
	const why = leaks.reason === undefined ? "" : ` (${leaks.reason})`;
	blocked(`${label} ${leaks.hits.length}건${shown === "" ? "" : `: ${shown}`}${why}`);
}

/**
 * A base branch that moved ahead sends the lane back only when it must merge the base itself: a conflict, or no sure
 * `pull_request` CI to test the merged result. The merged tree says what GitHub will run, the claim's own tree what
 * `ciNeedsOf` will wait for: both have to say `pull_request`.
 */
async function checkBase(run: PrRun): Promise<void> {
	const { sha } = run.input;
	const base = await meetBase(run, sha);
	if (base.kind === "contained") return;
	if (base.kind === "conflict") conflictRework(run, base.files);
	const ahead = `\`${trackingRef(run)}\`가 앞서 있습니다`;
	if (base.kind === "unknown") mergeBaseRework(run, ahead, [`충돌 여부를 판정하지 못했습니다: ${base.why}`]);
	if ((await pullRequestCi(run, base.tree)) && (await pullRequestCi(run, sha))) return;
	mergeBaseRework(run, ahead, [
		"충돌은 없지만 필수 검사(`requiredChecks`)가 `pull_request`에서 돈다고 확인하지 못해, 합친 결과를 CI가 시험한다고 볼 수 없습니다.",
	]);
}

/** Gate: re-run checks on this commit, a clean worktree at the claim, the base (`checkBase`), the leak check. */
async function gate(run: PrRun): Promise<void> {
	const { input, deps } = run;
	// No recorded checks (`meta.checks` is only written when `[check:]` requests ran): nothing to re-run or gate on.
	if (input.checksHead !== undefined && input.checksHead !== input.sha)
		blocked("재실행 검사가 이 커밋에서 돌지 않았습니다 — 레인이 다시 완료를 주장해야 합니다.");
	const drift = driftText(await worktreeDrift(deps.git, input.worktree, input.sha), {
		dirty: (files) => `worktree에 미커밋 변경 ${files.length}건이 있습니다.`,
		head: (sha) => `worktree HEAD(${sha})가 claim 커밋이 아닙니다.`,
	});
	if (drift !== undefined) blocked(drift);
	await checkBase(run);
	await checkLeaks(run, input.sha, prTextOf(input), "누출 검사 실패");
	advance(run, { step: "leak-checked" }, "leak-passed");
}

/** Pushes the lane branch to the remote (never forced), unless the remote has the commit already. */
async function pushBranch(run: PrRun): Promise<void> {
	const { input, remote, state } = run;
	const url = await git(run, "config", "--get", `remote.${remote}.url`);
	const slug = url.code === 0 ? githubRepoOfUrl(url.stdout.trim()) : undefined;
	if (slug === undefined) blocked(`원격 ${remote}가 GitHub 저장소 주소가 아닙니다.`);
	const ref = `refs/heads/${input.branch}`;
	const listed = must(await netGit(run, "ls-remote", remote, ref), `git ls-remote ${remote} 실패`);
	if (listed.trim().split(/\s+/)[0] !== input.sha) {
		const pushed = await netGit(run, "push", remote, `${input.sha}:${ref}`);
		const refused = pushed.code === 0 ? undefined : pushRefusal(pushed, remote, input.branch);
		if (refused !== undefined) blocked(refused);
		must(pushed, `git push ${remote} 실패`);
	}
	const { pushedSha: before, oldHeads = [] } = state;
	const replaced = before === undefined || before === input.sha ? {} : { oldHeads: [...oldHeads, before] };
	advance(run, { pushedSha: input.sha, pushedAt: run.deps.now(), slug, ...replaced }, "push-done");
	advance(run, { step: "pushed" });
}

type OwnPr = { number: number; url: string; headRefOid: string };

/** The branch's open PRs. `--head` matches across forks too: only this repository's own ones count (a foreign PR wedges `held`). */
async function ownPrsOf(run: PrRun): Promise<OwnPr[]> {
	const { branch, baseBranch } = run.input;
	const json = "number,url,headRefOid,headRepositoryOwner,baseRefName,isDraft";
	const listed = await prJson(run, ["list"], { head: branch, state: "open", limit: "100", json });
	const own = String(run.state.slug).split("/")[0]?.toLowerCase();
	return (Array.isArray(listed) ? listed : []).flatMap((entry) => {
		const { number, url, headRefOid, headRepositoryOwner, baseRefName, isDraft } = rec(entry) ?? {};
		const owner = rec(headRepositoryOwner)?.login;
		if (typeof number !== "number" || typeof url !== "string" || typeof headRefOid !== "string") return [];
		if (typeof owner !== "string" || owner.toLowerCase() !== own) return [];
		return baseRefName === baseBranch && isDraft !== true ? [{ number, url, headRefOid }] : [];
	});
}

/**
 * The `gh pr create` call: the body goes through a private temporary file that is removed afterwards. Returns the URL, or
 * undefined when GitHub says the branch has its PR already (the list read just before did not show it).
 */
async function createPr(run: PrRun): Promise<string | undefined> {
	const { title, body } = prTextOf(run.input);
	const { baseBranch: base, branch: head } = run.input;
	const dir = mkdtempSync(join(tmpdir(), "jabbu-prland-"));
	try {
		const file = join(dir, "body.md");
		writeFileSync(file, body, { mode: 0o600 });
		const flags = { repo: String(run.state.slug), base, head, title, "body-file": file };
		const result = await gh(run, ["pr", "create"], flags);
		if (result.code !== 0 && /\balready exists\b/.test(result.stderr)) return undefined;
		const url = /https:\/\/[^\s]+\/pull\/\d+/.exec(result.stdout)?.[0];
		if (result.code !== 0 || url === undefined) throw new Error(`gh pr create 실패: ${failureOf(result)}`);
		return url;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The lane's PR: the number kept from before, an open PR of the branch, or a new one; waits while GitHub lags behind the push. */
async function ensurePr(run: PrRun): Promise<void> {
	if (run.state.number !== undefined) return advance(run, { step: "pr-created" });
	const own = await ownPrsOf(run);
	const open = own.find((pr) => pr.headRefOid === (run.state.pushedSha ?? run.input.sha));
	if (open !== undefined) {
		headShown(run);
		const { number, url } = open;
		return advance(run, { number, url, createdAt: run.deps.now(), step: "pr-created" });
	}
	// Its own PR is open at another head: GitHub has not taken the push in yet, and would refuse a second PR.
	if (own[0] !== undefined) awaitHead(run, own[0].headRefOid);
	// A PR was there (or `gh pr create` said so) and is not listed: past the wait nothing new is opened either.
	const url = headWaitOver(run) ? undefined : await createPr(run);
	if (url === undefined) awaitHead(run, undefined);
	const number = Number(/\/(\d+)$/.exec(url)?.[1]);
	advance(run, { number, url, createdAt: run.deps.now(), step: "pr-created" }, "create-done");
}

/** A PR closed by hand without a merge: number, URL and step are forgotten together, so the next resume opens a new PR. */
function closedPr(run: PrRun): never {
	advance(run, { number: undefined, url: undefined, step: undefined });
	held("PR이 머지 없이 닫혔습니다. 다음 재개 때 새 PR을 만듭니다.");
}

const checkHead = ({ state }: PrRun, { headRefOid }: PrView): void => {
	if (headRefOid !== state.pushedSha) held(`PR head가 바뀜(${shortSha(headRefOid)}) — 검사한 커밋이 아닙니다.`);
};

/**
 * A `MERGED` PR is the landing's success only when the judged commit is what was merged: a foreign head means the PR
 * was merged on other commits — force-pushed, or a fix commit pushed after the CI run — which the `--match-head-commit`
 * pin on the landing's own merge (`ours`: it exited 0) never sees. The lane's work must then be in the base
 * (`workLanded`); a git failure throws, so the poll retries.
 */
async function mergedPr(run: PrRun, view: PrView, ours = false): Promise<void> {
	const sha = String(run.state.pushedSha);
	if (!ours && view.headRefOid !== sha) {
		await fetchBase(run);
		const { repo, start } = run.input;
		if (!(await workLanded(run.deps.git, { repo, ref: trackingRef(run), sha, start })))
			held("PR이 다른 커밋으로 머지됨 — 검사한 커밋이 아닙니다.");
	}
	const mergedSha = view.mergeCommit === undefined ? {} : { mergedSha: view.mergeCommit };
	advance(run, { ...mergedSha, step: "merged", ...(ours ? {} : { readFails: 0, mergeReadFails: 0 }) });
}

/** The end of a green PR the core may not merge: only the owner's go is missing, nothing in the lane. */
const ownersGo = (run: PrRun, done: string): never =>
	held(
		`${done} — ${AUTO_MERGE_OFF}(머지 후 '머지해'/버튼으로 정리)하거나 '머지해'/버튼으로 진행하세요: ${run.state.url ?? ""}`,
	);

/** `pr-created`: the PR's state and head, then the CI of the pushed commit. One failed read of any of them is one failed poll. */
async function watchCi(run: PrRun): Promise<void> {
	const { deps, input } = run;
	const read = async (): Promise<PrView | CiRead | undefined> => {
		const view = await viewPr(run);
		if (view.state === "MERGED") return view;
		if (view.state === "CLOSED") closedPr(run);
		if (run.state.oldHeads?.includes(view.headRefOid) && view.headRefOid !== run.state.pushedSha)
			awaitHead(run, view.headRefOid);
		checkHead(run, view);
		headShown(run);
		const allowMerge = allowMergeOf(input);
		if (allowMerge !== "auto" && input.config.requiredChecks?.length === 0) {
			if (allowMerge === false) ownersGo(run, "PR 생성 완료");
			advance(run, { lastPolledAt: deps.now(), step: "ci-green", readFails: 0 });
			return undefined;
		}
		const sha = String(run.state.pushedSha);
		const api = ghApiOf(deps.tools, { cwd: input.repo, signal: deps.signal });
		const needs = await ciNeedsOf(run, sha);
		const ci = await readCi(api, String(run.state.slug), sha, needs);
		// GitHub starts no CI for a PR that conflicts with its base: waiting for it would only end in a timeout.
		if (ci.verdict === "none" || ci.verdict === "pending") {
			const base = await meetBase(run, sha);
			if (base.kind === "conflict") conflictRework(run, base.files);
		}
		return ci;
	};
	const what = `PR 상태를 ${FAILS_MAX.readFails}번 연속 읽지 못했습니다`;
	const seen = await reading(run, "readFails", read, heldAfter(run, "readFails", what));
	if (seen !== undefined) await ("verdict" in seen ? judgeCi(run, seen) : mergedPr(run, seen));
}

/** What a CI read means for a PR that is still waiting for it. */
async function judgeCi(run: PrRun, ci: CiRead): Promise<void> {
	const { state, deps, input } = run;
	const now = deps.now();
	const waited = now - (state.pushedAt ?? 0);
	const read = { lastPolledAt: now, ci: { verdict: ci.verdict, sha: ci.sha }, readFails: 0 };
	if (ci.verdict === "success") return advance(run, { ...read, step: "ci-green" });
	if (ci.verdict === "none" && waited >= (input.config.ciGraceMs ?? CI_GRACE_MS))
		held("CI가 돌지 않음 — 이 커밋에 체크가 하나도 없습니다.");
	if (ci.verdict === "pending" && waited >= (input.config.ciTimeoutMs ?? CI_TIMEOUT_MS)) held("CI 시간 초과");
	if (ci.verdict !== "failure") wait(run, read);

	// Which jobs failed, by stable identity: a GitHub check-run id is per run, so with it every re-run would look like a new failure.
	const failedSig = Array.from(ci.failed, (job) => `${job.name}#${job.conclusion}`)
		.sort()
		.join("|");
	const bounces = (state.bounces ?? 0) + 1;
	if (failedSig === state.failedSig && ci.sha === state.failedSha)
		blocked("같은 CI 실패가 고쳐지지 않음 — 레인이 새 커밋 없이 다시 완료를 주장했습니다.");
	if (bounces > BOUNCES_MAX) blocked(`CI가 ${BOUNCES_MAX}번 반송된 뒤에도 빨강입니다.`);
	// Failed jobs are re-run once per commit so a flaky job goes green without a bounce; red again after the grace, or a
	// re-run GitHub refused, sends the lane back.
	if (state.rerunSha !== ci.sha) {
		if (await rerunFailedJobs(run, ci)) {
			run.state = { ...state, rerunSha: ci.sha, rerunAt: now };
			wait(run, read);
		}
	} else if (now - (state.rerunAt ?? 0) < RERUN_GRACE_MS) wait(run, read);
	const lines = ci.failed.map((job) => `• ${job.name} (${job.conclusion})${job.url === "" ? "" : ` ${job.url}`}`);
	rework(`CI 실패: ${ci.failed.map((job) => job.name).join(", ")}`, ["🔴 CI가 실패했습니다:", ...lines], {
		...state,
		failedSig,
		bounces,
		failedSha: ci.sha,
		readFails: 0,
	});
}

/** Asks GitHub to re-run the failed jobs of `ci`; false when no run could be asked. */
async function rerunFailedJobs(run: PrRun, ci: CiRead): Promise<boolean> {
	let asked = false;
	for (const id of new Set(ci.failed.flatMap((job) => RUN_ID.exec(job.url)?.[1] ?? []))) {
		const path = `repos/${String(run.state.slug)}/actions/runs/${id}/rerun-failed-jobs`;
		if ((await gh(run, ["api", "--method", "POST", path])).code === 0) asked = true;
	}
	return asked;
}

/**
 * `ci-green` and `merging`: the head and leak checks once more — also on a `merging` re-entry, so a resume never merges
 * a title or body edited meanwhile (a pasted secret) unchecked — then the squash merge pinned to the checked commit.
 * Only `ci-green` waits for `멈춰`, the owner's go and `autoStop`: `merging` is a crash recovery and finishes the merge it began.
 */
async function mergePr(run: PrRun): Promise<void> {
	const { input, deps, state } = run;
	const begun = state.step === "merging";
	const pinned = String(state.pushedSha);
	// Asked again after the awaits: a freeze or `멈춰` during the checks means no `merging` and no `gh pr merge`.
	const pause = (): void => {
		if (isFrozen(input) || (!begun && input.withdrawn?.() === true)) throw new Stop({ kind: "waiting" });
	};
	// The count resets on step progress, so it counts merge polls that never confirmed the PR: a good read before the
	// merge and a failed one after it is still a poll without progress.
	const what = `머지 단계에서 PR 상태를 ${FAILS_MAX.mergeReadFails}번 연속 확인하지 못했습니다`;
	const look = (): Promise<PrView> =>
		reading(run, "mergeReadFails", () => viewPr(run), heldAfter(run, "mergeReadFails", what));
	pause();
	const view = await look();
	if (view.state === "MERGED") return mergedPr(run, view);
	if (view.state === "CLOSED") closedPr(run);
	if (!begun && allowMergeOf(input) === false) ownersGo(run, "CI 통과");
	checkHead(run, view);
	await fetchBase(run);
	await checkLeaks(run, pinned, view, "머지 직전 누출 검사 실패");
	// The PR stays open; only a new request goes on, and that one is the owner's.
	const autoStop = begun ? [] : ((await input.autoStop?.(() => mergedRiskRise(run, pinned))) ?? []);
	if (autoStop.length > 0) held(`${AUTO_MERGE_HELD}: ${autoStop.join(" · ")}`);
	pause();
	if (!begun) advance(run, { step: "merging", mergeReadFails: 0 });
	const merged = await gh(run, ["pr", "merge", String(state.number)], {
		repo: String(state.slug),
		squash: true,
		"delete-branch": true,
		"match-head-commit": pinned,
	});
	deps.crash?.("merge-done");
	// Exit code is not trusted (`--delete-branch` may fail after merge); a read error waits for the next poll.
	const after = await look();
	if (after.state !== "MERGED") held(`머지 실패: ${failureOf(merged)}`);
	return mergedPr(run, after, merged.code === 0);
}

/**
 * `merged`: the local base branch follows, then `synced`. The PR is merged already, so a fetch or git that fails here
 * is never the landing's failure: the next polls try again, then the landing ends with the reason as its `syncNote`.
 */
async function syncBase(run: PrRun): Promise<void> {
	const follow = async (): Promise<string | undefined> => {
		await fetchBase(run);
		return syncLocalBase(run);
	};
	const why = await reading(run, "readFails", follow, (warn) => warn);
	const syncNote = `merged-not-synced: 로컬 ${run.input.baseBranch} 갱신 필요 — ${why}`;
	advance(run, { ...(why === undefined ? {} : { syncNote }), step: "synced" }, "ff-done");
}

/** Moves the local base branch to the fetched remote one; the merge stands whatever happens here: the answer says what could not be done. */
async function syncLocalBase(run: PrRun): Promise<string | undefined> {
	const { repo, baseBranch } = run.input;
	const tracking = trackingRef(run);
	const tip = async (ref: string): Promise<string | undefined> => {
		const found = await git(run, "rev-parse", "--verify", "-q", `${ref}^{commit}`);
		return found.code === 0 ? found.stdout.trim() : undefined;
	};
	const local = `refs/heads/${baseBranch}`;
	// The base before the sync is saved first: a run cut off after the ff would otherwise read the moved one.
	if (run.state.preSha === undefined) advance(run, { preSha: (await tip(local)) ?? "unknown" });
	const checkout = await checkoutOf(run.deps.git, repo, baseBranch);
	let move = { to: tracking, old: "" };
	if (checkout === undefined) {
		const old = await tip(local);
		const to = await tip(tracking);
		if (old === undefined || to === undefined || old === to) return undefined;
		if ((await git(run, "merge-base", "--is-ancestor", old, to)).code !== 0)
			return `로컬 ${baseBranch}가 ${tracking}의 조상이 아님`;
		move = { to, old };
	} else {
		const told = (files: string[]): string => `${checkout}에 미커밋 변경 ${files.length}건`;
		const dirty = await dirtyReason(run.deps.git, checkout, told);
		if (dirty !== undefined) return dirty;
	}
	const moved = await moveBase(run.deps.git, { repo, baseBranch, checkout, ...move });
	return moved.code === 0 ? undefined : (overwriteRefusal(moved) ?? failureOf(moved));
}

/** `synced`: the lane's worktree and branch go; what could not be done is told to the owner next to the sync note. */
async function finish(run: PrRun): Promise<void> {
	const { input, deps, state } = run;
	const { beforeCleanup, archiveProgress } = deps;
	const request = { ...input, sha: String(state.pushedSha), push: false };
	const hooks = { beforeCleanup, preserveEvidence: async () => void (await beforeCleanup?.()), archiveProgress };
	const left = await cleanUp(deps.git, request, deps, hooks);
	const cleanup = [state.syncNote, left].filter((part) => part !== undefined).join(" · ");
	throw new Stop({
		kind: "landed",
		mergedSha: state.mergedSha ?? "unknown",
		pushed: trackingRef(run),
		preSha: state.preSha ?? "unknown",
		...(cleanup === "" ? {} : { cleanup }),
	});
}

type Steps = Partial<Record<PrStep | "start", (run: PrRun) => Promise<void>>>;
const OPEN: Steps = { start: gate, "leak-checked": pushBranch, pushed: ensurePr };
const POLL: Steps = {
	"pr-created": watchCi,
	"ci-green": mergePr,
	merging: mergePr,
	merged: syncBase,
	synced: finish,
};

/** Runs the steps of `table` from the saved one on, until one stops the run or the record is past the table (`pr-open`). */
async function drive(run: PrRun, table: Steps): Promise<PrLandOutcome> {
	try {
		for (;;) {
			const step = table[run.state.step ?? "start"];
			if (step === undefined)
				return { kind: "pr-open", prLand: run.state, autoMerge: allowMergeOf(run.input) !== false };
			await step(run);
		}
	} catch (error) {
		if (error instanceof Stop) return error.outcome;
		throw error;
	}
}

/** Whether `prLand` is past the open (the PR exists): the next run polls instead of opening. */
export const isPollStep = (prLand: LandingPr | undefined): boolean => POLL[prLand?.step ?? "start"] !== undefined;

/** Opens the landing: gate, push, PR; ends with `pr-open` (CI to be waited for) or why it stopped. */
export const openPrLanding = (input: PrLandInput, deps: PrLandDeps): Promise<PrLandOutcome> =>
	drive(newRun(input, deps), OPEN);

/** Continues a landing whose PR exists, step by step, up to `landed` or the point it has to wait or stop. */
export async function pollPrLanding(input: PrLandInput, deps: PrLandDeps): Promise<PrLandOutcome> {
	const run = newRun(input, deps);
	const { number, slug, pushedSha, step } = run.state;
	if (number === undefined || slug === undefined || pushedSha === undefined)
		return { kind: "blocked", reason: "PR 반영 기록에 번호·저장소·커밋이 없습니다." };
	if (!isPollStep(run.state)) return { kind: "blocked", reason: `PR 반영 단계를 알 수 없습니다: ${String(step)}` };
	return drive(run, POLL);
}

/** The one entry the lane manager calls: continues the landing from its saved step. */
export const runPrLanding = (input: PrLandInput, deps: PrLandDeps): Promise<PrLandOutcome> =>
	isPollStep(input.prLand) ? pollPrLanding(input, deps) : openPrLanding(input, deps);
