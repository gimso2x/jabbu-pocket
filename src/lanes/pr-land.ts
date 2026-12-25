import { CI_GRACE_MS, CI_TIMEOUT_MS } from "../config";
import type { PrLandOutcome, PrStep } from "../lane-meta-deps";
import type { LandingPr } from "../store/lane-meta";
import { AUTO_MERGE_HELD, AUTO_MERGE_OFF, cleanUp, worktreeDrift } from "./land";
import { githubRepoOfUrl } from "./pr";
import { type CiRead, readCi } from "./pr-ci";
import {
	advance,
	allowMergeOf,
	awaitHead,
	ciNeedsOf,
	conflictRework,
	createPr,
	failureOf,
	fetchBase,
	ghJson,
	headShown,
	headWaitOver,
	isFrozen,
	meetBase,
	mergeBaseRework,
	mergedRiskRise,
	mergedStep,
	mergeReadFailed,
	newRun,
	type PrLandDeps,
	type PrLandInput,
	type PrRun,
	type PrView,
	prTextOf,
	pullRequestCi,
	pushRefusal,
	rerunOrRework,
	shortSha,
	syncStep,
	tool,
	trackingRef,
	tryViewPr,
	viewPr,
} from "./pr-land-steps";
import { ghApiOf } from "./pr-watch";

/** Own-repository landing: leak check, push, PR, pinned squash merge after CI, base sync, cleanup; steps persist via deps.save and resume without duplicates. */
export const BOUNCES_MAX = 3;
const READ_FAILS_MAX = 3;
const HITS_SHOWN = 5;
const POLL_STEPS: ReadonlySet<PrStep | undefined> = new Set(["pr-created", "ci-green", "merging", "merged", "synced"]);

const blocked = (reason: string): PrLandOutcome => ({ kind: "blocked", reason });
const held = (reason: string): PrLandOutcome => ({ kind: "held", reason: `보류: ${reason}` });

/** Whether `prLand` is past the open (the PR exists): the next run polls instead of opening. */
export const isPollStep = (prLand: LandingPr | undefined): boolean => POLL_STEPS.has(prLand?.step);

/**
 * A base branch that moved ahead sends the lane back only when it must merge the base itself: a conflict, or no sure
 * `pull_request` CI to test the merged result. The merged tree says what GitHub will run, the claim's own tree what
 * `ciNeedsOf` will wait for: both have to say `pull_request`.
 */
async function staleBase(run: PrRun): Promise<PrLandOutcome | undefined> {
	const { sha } = run.input;
	const base = await meetBase(run, sha);
	if (base.kind === "contained") return undefined;
	if (base.kind === "conflict") return conflictRework(run, base.files);
	const ahead = `\`${trackingRef(run)}\`가 앞서 있습니다`;
	if (base.kind === "unknown") return mergeBaseRework(run, ahead, [`충돌 여부를 판정하지 못했습니다: ${base.why}`]);
	if ((await pullRequestCi(run, base.tree)) && (await pullRequestCi(run, sha))) return undefined;
	return mergeBaseRework(run, ahead, [
		"충돌은 없지만 필수 검사(`requiredChecks`)가 `pull_request`에서 돈다고 확인하지 못해, 합친 결과를 CI가 시험한다고 볼 수 없습니다.",
	]);
}

/** Gate: re-run checks on this commit, a clean worktree at the claim, the base (`staleBase`), the leak check. */
async function gate(run: PrRun): Promise<PrLandOutcome | undefined> {
	const { input, deps } = run;
	// No recorded checks (`meta.checks` is only written when `[check:]` requests ran): nothing to re-run or gate on.
	if (input.checksHead !== undefined && input.checksHead !== input.sha)
		return blocked("재실행 검사가 이 커밋에서 돌지 않았습니다 — 레인이 다시 완료를 주장해야 합니다.");
	const drift = await worktreeDrift(deps.git, input.worktree, input.sha);
	if (drift !== undefined) {
		if ("failed" in drift) return blocked(drift.failed);
		return blocked(
			"dirty" in drift
				? `worktree에 미커밋 변경 ${drift.dirty.length}건이 있습니다.`
				: `worktree HEAD(${shortSha(drift.head)})가 claim 커밋이 아닙니다.`,
		);
	}
	const stale = await staleBase(run);
	if (stale !== undefined) return stale;
	const texts = { "pr-title": prTextOf(input).title, "pr-body": prTextOf(input).body };
	const stop = await checkLeaksOf(run, `refs/remotes/${trackingRef(run)}`, input.sha, texts, "누출 검사 실패");
	if (stop !== undefined) return stop;
	deps.crash?.("leak-passed");
	advance(run, { step: "leak-checked" });
	return undefined;
}

/** Pushes the lane branch to the remote (never forced), unless the remote has the commit already. */
async function pushBranch(run: PrRun): Promise<PrLandOutcome | undefined> {
	const { input, remote } = run;
	const url = await run.deps.git(["-C", input.repo, "config", "--get", `remote.${remote}.url`]);
	const slug = url.code === 0 ? githubRepoOfUrl(url.stdout.trim()) : undefined;
	if (slug === undefined) return blocked(`원격 ${remote}가 GitHub 저장소 주소가 아닙니다.`);
	const ref = `refs/heads/${input.branch}`;
	const listed = await tool(run, "git", ["-C", input.repo, "ls-remote", remote, ref]);
	if (listed.code !== 0) throw new Error(`git ls-remote ${remote} 실패: ${failureOf(listed)}`);
	if (listed.stdout.trim().split(/\s+/)[0] !== input.sha) {
		const pushed = await tool(run, "git", ["-C", input.repo, "push", remote, `${input.sha}:${ref}`]);
		if (pushed.code !== 0) {
			const refused = pushRefusal(pushed, remote, input.branch);
			if (refused !== undefined) return blocked(refused);
			throw new Error(`git push ${remote} 실패: ${failureOf(pushed)}`);
		}
	}
	const before = run.state.pushedSha;
	const replaced =
		before === undefined || before === input.sha ? {} : { oldHeads: [...(run.state.oldHeads ?? []), before] };
	advance(run, { pushedSha: input.sha, pushedAt: run.deps.now(), slug, ...replaced }, "push-done");
	advance(run, { step: "pushed" });
	return undefined;
}

/** The lane's PR: the number kept from before, an open PR of the branch, or a new one; an outcome while GitHub lags behind the push. */
async function ensurePr(run: PrRun): Promise<PrLandOutcome | undefined> {
	const { input } = run;
	const slug = String(run.state.slug);
	if (run.state.number !== undefined) {
		advance(run, { step: "pr-created" });
		return undefined;
	}
	const listed = await ghJson(run, [
		"pr",
		"list",
		"--repo",
		slug,
		"--head",
		input.branch,
		"--state",
		"open",
		"--limit",
		"100",
		"--json",
		"number,url,headRefOid,headRepositoryOwner,baseRefName,isDraft",
	]);
	// `--head` matches across forks too: go on only with this repository's own PR (a foreign PR wedges `held`).
	const pushed = run.state.pushedSha ?? input.sha;
	const slugOwner = slug.split("/")[0] ?? "";
	const own = (Array.isArray(listed) ? listed : []).filter((entry) => {
		if (typeof entry !== "object" || entry === null) return false;
		const pr = entry as {
			number?: unknown;
			url?: unknown;
			headRefOid?: unknown;
			headRepositoryOwner?: { login?: unknown };
			baseRefName?: unknown;
			isDraft?: unknown;
		};
		return (
			typeof pr.number === "number" &&
			typeof pr.url === "string" &&
			typeof pr.headRefOid === "string" &&
			typeof pr.headRepositoryOwner?.login === "string" &&
			pr.headRepositoryOwner.login.toLowerCase() === slugOwner.toLowerCase() &&
			pr.baseRefName === input.baseBranch &&
			pr.isDraft !== true
		);
	}) as { number: number; url: string; headRefOid: string }[];
	const open = own.find((pr) => pr.headRefOid === pushed);
	if (open !== undefined) {
		headShown(run);
		advance(run, { number: open.number, url: open.url, createdAt: run.deps.now(), step: "pr-created" });
		return undefined;
	}
	// Its own PR is open at another head: GitHub has not taken the push in yet, and would refuse a second PR.
	if (own[0] !== undefined) return awaitHead(run, own[0].headRefOid);
	// A PR was there (or `gh pr create` said so) and is not listed: past the wait nothing new is opened either.
	if (headWaitOver(run)) return awaitHead(run, undefined);
	const url = await createPr(run, slug, prTextOf(input));
	if (url === undefined) return awaitHead(run, undefined);
	advance(
		run,
		{ number: Number(/\/(\d+)$/.exec(url)?.[1]), url, createdAt: run.deps.now(), step: "pr-created" },
		"create-done",
	);
	return undefined;
}

/** Opens the landing: gate, push, PR; ends with `pr-open` (CI to be waited for) or why it stopped. */
export async function openPrLanding(input: PrLandInput, deps: PrLandDeps): Promise<PrLandOutcome> {
	const run = newRun(input, deps);
	if (run.state.step === undefined) {
		const stop = await gate(run);
		if (stop !== undefined) return stop;
	}
	if (run.state.step === "leak-checked") {
		const stop = await pushBranch(run);
		if (stop !== undefined) return stop;
	}
	if (run.state.step === "pushed") {
		const stop = await ensurePr(run);
		if (stop !== undefined) return stop;
	}
	return { kind: "pr-open", prLand: run.state, autoMerge: allowMergeOf(input) !== false };
}

/** Which jobs failed, by stable identity: the name and conclusion. A GitHub check-run id is per run, so it must not be part of the signature — every re-run would look like a new failure. */
const failureSig = (ci: CiRead): string =>
	Array.from(ci.failed, (job) => `${job.name}#${job.conclusion}`)
		.sort()
		.join("|");

/** What a CI read means for a PR that is still waiting for it. */
function judgeCi(run: PrRun, ci: CiRead): PrLandOutcome | Promise<PrLandOutcome> | undefined {
	const { state, deps, input } = run;
	const now = deps.now();
	const waited = now - (state.pushedAt ?? 0);
	const keep = (): PrLandOutcome => {
		deps.save({ ...state, lastPolledAt: now, ci: { verdict: ci.verdict, sha: ci.sha }, readFails: 0 });
		return { kind: "waiting" };
	};
	switch (ci.verdict) {
		case "success":
			advance(run, { lastPolledAt: now, ci: { verdict: "success", sha: ci.sha }, step: "ci-green", readFails: 0 });
			return undefined;
		case "none":
			return waited < (input.config.ciGraceMs ?? CI_GRACE_MS)
				? keep()
				: held("CI가 돌지 않음 — 이 커밋에 체크가 하나도 없습니다.");
		case "pending":
			return waited >= (input.config.ciTimeoutMs ?? CI_TIMEOUT_MS) ? held("CI 시간 초과") : keep();
		case "failure": {
			const sig = failureSig(ci);
			const bounces = (state.bounces ?? 0) + 1;
			if (sig === state.failedSig && ci.sha === state.failedSha)
				return blocked("같은 CI 실패가 고쳐지지 않음 — 레인이 새 커밋 없이 다시 완료를 주장했습니다.");
			if (bounces > BOUNCES_MAX) return blocked(`CI가 ${BOUNCES_MAX}번 반송된 뒤에도 빨강입니다.`);
			return rerunOrRework(run, ci, { failedSig: sig, bounces });
		}
	}
}

/** A GitHub rate-limit / abuse-detection failure: it heals on its own, so it must not consume the read-failure budget. */
const isRateLimit = (error: unknown): boolean =>
	/rate limit|abuse detection|HTTP 429/i.test(error instanceof Error ? error.message : String(error));

/** A PR closed by hand without a merge: forget number, URL and step together, so the next resume opens a new PR. */
function closedPr(run: PrRun): PrLandOutcome {
	advance(run, { number: undefined, url: undefined, step: undefined });
	return held("PR이 머지 없이 닫혔습니다. 다음 재개 때 새 PR을 만듭니다.");
}

/** `pr-created`: the PR's state and head, then the CI of the pushed commit. */
async function watchCi(run: PrRun): Promise<PrLandOutcome | undefined> {
	const { deps, input } = run;
	let ci: CiRead;
	try {
		const view = await viewPr(run);
		if (view.state === "MERGED") return mergedStep(run, view);
		if (view.state === "CLOSED") return closedPr(run);
		if (view.headRefOid !== run.state.pushedSha) {
			if (run.state.oldHeads?.includes(view.headRefOid)) return awaitHead(run, view.headRefOid);
			return held(`PR head가 바뀜(${shortSha(view.headRefOid)}) — 검사한 커밋이 아닙니다.`);
		}
		headShown(run);
		const { state } = run;
		const allowMerge = allowMergeOf(input);
		if (allowMerge !== "auto" && input.config.requiredChecks?.length === 0) {
			if (allowMerge === false)
				return held(
					`PR 생성 완료 — ${AUTO_MERGE_OFF}(머지 후 '머지해'/버튼으로 정리)하거나 '머지해'/버튼으로 진행하세요: ${state.url ?? ""}`,
				);
			advance(run, { lastPolledAt: deps.now(), step: "ci-green", readFails: 0 });
			return undefined;
		}
		const api = ghApiOf(deps.tools, { cwd: input.repo, signal: deps.signal });
		const needs = await ciNeedsOf(run, String(state.pushedSha));
		ci = await readCi(api, String(state.slug), String(state.pushedSha), needs);
		// GitHub starts no CI for a PR that conflicts with its base: waiting for it would only end in a timeout.
		if (ci.verdict === "none" || ci.verdict === "pending") {
			const base = await meetBase(run, String(state.pushedSha));
			if (base.kind === "conflict") return conflictRework(run, base.files);
		}
	} catch (error) {
		const warn = String(error).slice(0, 300);
		if (isRateLimit(error)) {
			deps.save({ ...run.state, lastPolledAt: deps.now(), readFails: 0 });
			return { kind: "waiting", warn };
		}
		const readFails = (run.state.readFails ?? 0) + 1;
		deps.save({ ...run.state, lastPolledAt: deps.now(), readFails });
		if (readFails >= READ_FAILS_MAX) return held(`PR 상태를 ${READ_FAILS_MAX}번 연속 읽지 못했습니다: ${warn}`);
		return { kind: "waiting", warn };
	}
	return judgeCi(run, ci);
}

/** The leak check on `sha` with `texts` as the PR title/body; the blocked outcome, or undefined when clean. */
async function checkLeaksOf(
	run: PrRun,
	base: string,
	sha: string,
	texts: { "pr-title": string; "pr-body": string },
	label: string,
): Promise<PrLandOutcome | undefined> {
	if (run.input.denylistFile === undefined) return blocked("recordsRepo가 없어 누출 검사를 할 수 없습니다.");
	const leaks = await run.deps.checkLeaks({
		repo: run.input.repo,
		base,
		sha,
		denylistFile: run.input.denylistFile,
		gitleaks: run.deps.gitleaks,
		texts,
	});
	if (leaks.ok) return undefined;
	const shown = leaks.hits.slice(0, HITS_SHOWN).join(", ");
	return blocked(
		`${label} ${leaks.hits.length}건${shown === "" ? "" : `: ${shown}`}${leaks.reason === undefined ? "" : ` (${leaks.reason})`}`,
	);
}

/** The head and leak checks before the squash merge, on `ci-green` and on a `merging` re-entry: a resume after a failed merge must not merge a title/body edited in the meantime (including a pasted secret) unchecked. */
async function checkBeforeMerge(run: PrRun, view: PrView, pinned: string): Promise<PrLandOutcome | undefined> {
	if (view.headRefOid !== pinned) return held(`PR head가 바뀜(${shortSha(view.headRefOid)}) — 검사한 커밋이 아닙니다.`);
	await fetchBase(run);
	const texts = { "pr-title": view.title, "pr-body": view.body };
	return checkLeaksOf(run, `refs/remotes/${trackingRef(run)}`, pinned, texts, "머지 직전 누출 검사 실패");
}

/** `ci-green` and `merging`: the leak check once more, then the squash merge pinned to the checked commit. */
async function mergePr(run: PrRun): Promise<PrLandOutcome | undefined> {
	const { input, deps } = run;
	const pinned = String(run.state.pushedSha);
	// Read again after each await. A `merging` re-entry finishes the merge it began, so a pause no longer stops it.
	const stopped = (): boolean => isFrozen(input) || (run.state.step === "ci-green" && input.withdrawn?.() === true);
	if (stopped()) return { kind: "waiting" };
	const first = await tryViewPr(run);
	if (!first.ok) return mergeReadFailed(run, first.warn);
	const { view } = first;
	if (view.state === "MERGED") return mergedStep(run, view);
	if (view.state === "CLOSED") return closedPr(run);
	// Only `ci-green` waits for the owner's go: a `merging` re-entry is a crash recovery and must finish the merge.
	if (run.state.step === "ci-green" && allowMergeOf(input) === false)
		return held(
			`CI 통과 — ${AUTO_MERGE_OFF}(머지 후 '머지해'/버튼으로 정리)하거나 '머지해'/버튼으로 진행하세요: ${run.state.url ?? ""}`,
		);
	if (run.state.step === "ci-green" || run.state.step === "merging") {
		const stop = await checkBeforeMerge(run, view, pinned);
		if (stop !== undefined) return stop;
		// The PR stays open; only a new request goes on, and that one is the owner's.
		const autoStop =
			run.state.step === "ci-green" ? ((await input.autoStop?.(() => mergedRiskRise(run, pinned))) ?? []) : [];
		if (autoStop.length > 0) return held(`${AUTO_MERGE_HELD}: ${autoStop.join(" · ")}`);
		if (stopped()) return { kind: "waiting" }; // stopped during the checks: no `merging`, no `gh pr merge`
		if (run.state.step === "ci-green") advance(run, { step: "merging", mergeReadFails: 0 });
	}
	const merged = await tool(run, "gh", [
		"pr",
		"merge",
		String(run.state.number),
		"--repo",
		String(run.state.slug),
		"--squash",
		"--delete-branch",
		"--match-head-commit",
		pinned,
	]);
	deps.crash?.("merge-done");
	// Exit code is not trusted (`--delete-branch` may fail after merge); a read error waits for the next poll.
	const afterRead = await tryViewPr(run);
	if (!afterRead.ok) return mergeReadFailed(run, afterRead.warn);
	const after = afterRead.view;
	if (after.state !== "MERGED") return held(`머지 실패: ${failureOf(merged)}`);
	// The bot's own merge exited 0: the `--match-head-commit` pin guarantees the judged head; else the foreign-head check applies.
	if (merged.code === 0) {
		advance(run, { ...(after.mergeCommit === undefined ? {} : { mergedSha: after.mergeCommit }), step: "merged" });
		return undefined;
	}
	return mergedStep(run, after);
}

/** Continues a landing whose PR exists, step by step, up to `landed` or the point it has to wait or stop. */
export async function pollPrLanding(input: PrLandInput, deps: PrLandDeps): Promise<PrLandOutcome> {
	const run = newRun(input, deps);
	if (run.state.number === undefined || run.state.slug === undefined || run.state.pushedSha === undefined)
		return blocked("PR 반영 기록에 번호·저장소·커밋이 없습니다.");
	for (;;) {
		let stop: PrLandOutcome | undefined;
		switch (run.state.step) {
			case "pr-created":
				stop = await watchCi(run);
				break;
			case "ci-green":
			case "merging":
				stop = await mergePr(run);
				break;
			case "merged":
				stop = await syncStep(run);
				break;
			case "synced":
				return await finish(run);
			default:
				return blocked(`PR 반영 단계를 알 수 없습니다: ${String(run.state.step)}`);
		}
		if (stop !== undefined) return stop;
	}
}

/** `synced`: the lane's worktree and branch go; what could not be done is told to the owner next to the sync note. */
async function finish(run: PrRun): Promise<PrLandOutcome> {
	const { input, deps, state } = run;
	const left = await cleanUp(
		deps.git,
		{
			repo: input.repo,
			baseBranch: input.baseBranch,
			branch: input.branch,
			worktree: input.worktree,
			sha: String(state.pushedSha),
			push: false,
		},
		{ removeWorktree: deps.removeWorktree },
		{
			beforeCleanup: deps.beforeCleanup,
			preserveEvidence: deps.beforeCleanup,
			archiveProgress: deps.archiveProgress,
		},
	);
	const cleanup = [state.syncNote, left].filter((part): part is string => part !== undefined).join(" · ");
	return {
		kind: "landed",
		mergedSha: state.mergedSha ?? "unknown",
		pushed: trackingRef(run),
		preSha: state.preSha ?? "unknown",
		...(cleanup === "" ? {} : { cleanup }),
	};
}

/** The one entry the lane manager calls: continues the landing from its saved step. */
export const runPrLanding = (input: PrLandInput, deps: PrLandDeps): Promise<PrLandOutcome> =>
	isPollStep(input.prLand) ? pollPrLanding(input, deps) : openPrLanding(input, deps);
