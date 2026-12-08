import { CI_GRACE_MS, CI_TIMEOUT_MS } from "../config-validate";
import { cleanUp, worktreeDrift } from "./land";
import { githubRepoOfUrl } from "./pr";
import { type CiRead, readCi } from "./pr-ci";
import {
	advance,
	createPr,
	failureOf,
	fetchBase,
	ghJson,
	mergedStep,
	mergeReadFailed,
	newRun,
	type PrLandDeps,
	type PrLandInput,
	type PrRun,
	type PrView,
	prTextOf,
	requiredChecksOf,
	rerunOrRework,
	shortSha,
	syncLocalBase,
	tool,
	trackingRef,
	tryViewPr,
	viewPr,
} from "./pr-land-steps";
import type { LanePrLand, PrLandOutcome, PrStep } from "./pr-land-types";
import { ghApiOf } from "./pr-watch";

/** Own-repository landing: leak check, push, PR, pinned squash merge after CI, local base sync, cleanup.
 * Injected git/gh steps persist via deps.save and resume after interruption without duplicate pushes, PRs or merges. */
export const BOUNCES_MAX = 3;
/** Consecutive PR/CI read failures while polling before the landing is held. */
const READ_FAILS_MAX = 3;
const HITS_SHOWN = 5;
const POLL_STEPS: ReadonlySet<PrStep | undefined> = new Set(["pr-created", "ci-green", "merging", "merged", "synced"]);

const blocked = (reason: string): PrLandOutcome => ({ kind: "blocked", reason });
const held = (reason: string): PrLandOutcome => ({ kind: "held", reason: `보류: ${reason}` });

/** What a lane sent back for a new commit keeps: the PR and the failure it was sent back for, no step. */
export function reworkedPrLand(prLand: LanePrLand): LanePrLand {
	const { number, url, branch, slug, pushedSha, failedSig, failedSha, rerunSha, bounces } = prLand;
	return {
		...(rerunSha === undefined ? {} : { rerunSha }),
		branch,
		...(number === undefined ? {} : { number }),
		...(url === undefined ? {} : { url }),
		...(slug === undefined ? {} : { slug }),
		...(pushedSha === undefined ? {} : { pushedSha }),
		...(failedSig === undefined ? {} : { failedSig }),
		...(failedSha === undefined ? {} : { failedSha }),
		...(bounces === undefined ? {} : { bounces }),
	};
}

/** Whether `prLand` is past the open (the PR exists): the next run polls instead of opening. */
export const isPollStep = (prLand: LanePrLand | undefined): boolean => POLL_STEPS.has(prLand?.step);

/** Gate: re-run checks on this commit, a clean worktree at the claim, the base not ahead, the leak check. */
async function gate(run: PrRun): Promise<PrLandOutcome | undefined> {
	const { input, deps } = run;
	// No recorded checks (`meta.checks` is only written when `[check:]` requests ran): the lane has no acceptance
	// checks to re-run, so there is nothing to gate on — as in the direct landing, which has no such gate.
	if (input.checksHead !== undefined && input.checksHead !== input.sha)
		return blocked("재실행 검사가 이 커밋에서 돌지 않았습니다 — 레인이 다시 완료를 주장해야 합니다.");
	const drift = await (deps.worktree === undefined
		? worktreeDrift(deps.git, input.worktree, input.sha)
		: deps.worktree.drift());
	if (drift !== undefined) {
		if ("failed" in drift) return blocked(drift.failed);
		return blocked(
			"dirty" in drift
				? `worktree에 미커밋 변경 ${drift.dirty.length}건이 있습니다.`
				: `worktree HEAD(${shortSha(drift.head)})가 claim 커밋이 아닙니다.`,
		);
	}
	await fetchBase(run);
	const tracking = trackingRef(run);
	const ancestor = await deps.git(["-C", input.repo, "merge-base", "--is-ancestor", tracking, input.sha]);
	if (ancestor.code === 1) {
		return {
			kind: "rework",
			reason: `\`${tracking}\`가 앞서 있습니다`,
			notice: `\`${tracking}\`가 앞서 있음: 같은 브랜치에서 \`git merge ${tracking}\`로 합친 뒤(rebase·amend·force push 금지) 다시 완료를 주장하세요.`,
			prLand: run.state,
		};
	}
	if (ancestor.code !== 0) throw new Error(`git merge-base 실패: ${failureOf(ancestor)}`);
	const texts = { "pr-title": prTextOf(input).title, "pr-body": prTextOf(input).body };
	const stop = await checkLeaksOf(run, `refs/remotes/${tracking}`, input.sha, texts, "누출 검사 실패");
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
			if (/rejected|non-fast-forward|fetch first/i.test(`${pushed.stderr}${pushed.stdout}`)) {
				return blocked(
					"원격 브랜치가 앞서 있음(비-ff): 레인 브랜치를 force push하지 않습니다. `!reopen`으로 새 커밋을 쌓거나 폐기하세요.",
				);
			}
			throw new Error(`git push ${remote} 실패: ${failureOf(pushed)}`);
		}
	}
	advance(run, { pushedSha: input.sha, pushedAt: run.deps.now(), slug }, "push-done");
	advance(run, { step: "pushed" });
	return undefined;
}

/** The lane's PR: the number kept from before, an open PR of the branch, or a new one. */
async function ensurePr(run: PrRun): Promise<void> {
	const { input } = run;
	const slug = String(run.state.slug);
	if (run.state.number !== undefined) {
		advance(run, { step: "pr-created" });
		return;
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
	// `--head` matches the branch name across forks too: adopt only this repository's own PR whose head is the
	// pushed commit — a foreign PR of the same name would wedge the landing in `held` ("PR head가 바뀜") forever.
	const pushed = run.state.pushedSha ?? input.sha;
	const slugOwner = slug.split("/")[0] ?? "";
	const open = (Array.isArray(listed) ? listed : []).find((entry) => {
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
			pr.headRefOid === pushed &&
			typeof pr.headRepositoryOwner?.login === "string" &&
			pr.headRepositoryOwner.login.toLowerCase() === slugOwner.toLowerCase() &&
			pr.baseRefName === input.baseBranch &&
			pr.isDraft !== true
		);
	}) as { number: number; url: string } | undefined;
	if (open !== undefined) {
		advance(run, { number: open.number, url: open.url, createdAt: run.deps.now(), step: "pr-created" });
		return;
	}
	const url = await createPr(run, slug, prTextOf(input));
	advance(
		run,
		{ number: Number(/\/(\d+)$/.exec(url)?.[1]), url, createdAt: run.deps.now(), step: "pr-created" },
		"create-done",
	);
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
	if (run.state.step === "pushed") await ensurePr(run);
	return { kind: "pr-open", prLand: run.state };
}

/** Which jobs failed, by stable identity: the name and conclusion. A GitHub check-run id is per run, so it must not be part of the signature — every re-run would look like a new failure. */
const failureSig = (ci: CiRead): string =>
	ci.failed
		.map((job) => `${job.name}#${job.conclusion}`)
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

/** A PR closed by hand without a merge: forget its number, URL and step together, so the next resume opens a new PR
 * instead of polling the dead one (clearing only the number strands it in `pollPrLanding`'s entry guard). */
function closedPr(run: PrRun): PrLandOutcome {
	advance(run, { number: undefined, url: undefined, step: undefined });
	return held("PR이 머지 없이 닫혔습니다. 다음 재개 때 새 PR을 만듭니다.");
}

/** `pr-created`: the PR's state and head, then the CI of the pushed commit. */
async function watchCi(run: PrRun): Promise<PrLandOutcome | undefined> {
	const { state, deps, input } = run;
	let ci: CiRead;
	try {
		const view = await viewPr(run);
		if (view.state === "MERGED") return mergedStep(run, view);
		if (view.state === "CLOSED") return closedPr(run);
		if (view.headRefOid !== state.pushedSha)
			return held(`PR head가 바뀜(${shortSha(view.headRefOid)}) — 검사한 커밋이 아닙니다.`);
		const api = ghApiOf(deps.tools, { cwd: input.repo, signal: deps.signal });
		ci = await readCi(api, String(state.slug), String(state.pushedSha), {
			required: await requiredChecksOf(run, String(state.pushedSha)),
		});
	} catch (error) {
		const warn = String(error).slice(0, 300);
		if (isRateLimit(error)) {
			deps.save({ ...state, lastPolledAt: deps.now(), readFails: 0 });
			return { kind: "waiting", warn };
		}
		const readFails = (state.readFails ?? 0) + 1;
		deps.save({ ...state, lastPolledAt: deps.now(), readFails });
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
	if (input.frozen) return { kind: "waiting" };
	const first = await tryViewPr(run);
	if (!first.ok) return mergeReadFailed(run, first.warn);
	const { view } = first;
	if (view.state === "MERGED") return mergedStep(run, view);
	if (view.state === "CLOSED") return closedPr(run);
	if (run.state.step === "ci-green" || run.state.step === "merging") {
		const stop = await checkBeforeMerge(run, view, pinned);
		if (stop !== undefined) return stop;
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
	// The bot's own merge exited 0, so the `--match-head-commit` pin guarantees the merged head is the judged
	// commit. Otherwise the merge may have happened by hand on other commits: the foreign-head check applies.
	if (merged.code === 0) {
		advance(run, { ...(after.mergeCommit === undefined ? {} : { mergedSha: after.mergeCommit }), step: "merged" });
		return undefined;
	}
	return mergedStep(run, after);
}

/** Continues a landing whose PR exists, step by step, up to `landed` or the point it has to wait or stop. */
export async function pollPrLanding(input: PrLandInput, deps: PrLandDeps): Promise<PrLandOutcome> {
	const run = newRun(input, deps);
	if (run.state.number === undefined || run.state.slug === undefined || run.state.pushedSha === undefined) {
		return blocked("PR 착지 기록에 번호·저장소·커밋이 없습니다.");
	}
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
			case "merged": {
				const syncNote = await syncLocalBase(run);
				deps.crash?.("ff-done");
				advance(run, { ...(syncNote === undefined ? {} : { syncNote }), step: "synced" });
				break;
			}
			case "synced":
				return await finish(run);
			default:
				return blocked(`PR 착지 단계를 알 수 없습니다: ${String(run.state.step)}`);
		}
		if (stop !== undefined) return stop;
	}
}

/** `synced`: the lane's worktree and branch go; what could not be done is told to the owner next to the sync note. */
async function finish(run: PrRun): Promise<PrLandOutcome> {
	const { input, deps, state } = run;
	const left = await (deps.worktree === undefined
		? cleanUp(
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
				deps.beforeCleanup === undefined ? {} : { beforeCleanup: deps.beforeCleanup },
			)
		: deps.worktree.cleanUp());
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
