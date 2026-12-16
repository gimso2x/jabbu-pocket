import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LaneLandRepoConfig } from "../config-validate";
import type { LanePrLand, PrAllowMerge, PrLandOutcome, PrStep } from "../lane-meta-deps";
import type { LeakCheckInput, LeakCheckResult } from "../release/leak-check";
import { checkoutOf, type LanderDeps, statusOf, type worktreeDrift } from "./land";
import { mergeClaimPatched } from "./merge-claim";
import type { ProcResult, PrTools } from "./pr";
import type { CiRead } from "./pr-ci";
import type { GitRunner } from "./verify";

/** What a PR landing is given (a lane's `meta` and the repository's `lanes.land` entry) and what it may use. */
export interface PrLandInput {
	repo: string;
	worktree: string;
	branch: string;
	baseBranch: string;
	/** The lane's claim commit. */
	sha: string;
	/** `meta.checks.head`: the commit the re-run checks passed on. */
	checksHead: string | undefined;
	title: string;
	/** The claim's summary (redacted by the caller): the PR body is made of it, never of a file of the lane. */
	summary: string;
	config: LaneLandRepoConfig;
	/** `<recordsRepo>/release/denylist.txt`; absent = no leak check is possible. */
	denylistFile: string | undefined;
	frozen: boolean | (() => boolean);
	/** `auto`/`owner`/`false`; absent falls back to `prLand.mergeApproved` and `config.autoMerge`. */
	allowMerge?: PrAllowMerge;
	prLand?: LanePrLand | undefined;
}

/** `frozen` may be a getter: the merge step asks again after its awaits, so a freeze that came meanwhile still holds it. */
export const isFrozen = (input: Pick<PrLandInput, "frozen">): boolean =>
	typeof input.frozen === "function" ? input.frozen() : input.frozen;

/** What a lane sent back for a new commit keeps: the PR and the failure it was sent back for, no step. */
export function reworkedPrLand(prLand: LanePrLand): LanePrLand {
	const kept: LanePrLand = { branch: prLand.branch };
	for (const key of ["number", "url", "slug", "pushedSha", "failedSig", "failedSha", "rerunSha", "bounces"] as const) {
		const value = prLand[key];
		if (value !== undefined) Object.assign(kept, { [key]: value });
	}
	return kept;
}

/** Whether the core merges a green PR, from the run's input or the repository's `lanes.land` entry. */
export function allowMergeOf(input: Pick<PrLandInput, "allowMerge" | "prLand" | "config">): PrAllowMerge {
	return (
		input.allowMerge ?? (input.prLand?.mergeApproved ? "owner" : input.config.autoMerge === false ? false : "auto")
	);
}

/** The owner-facing line after a PR is opened: whether the core will merge it or the owner must confirm. */
export function prOpenedText(url: string | undefined, autoMerge: boolean): string {
	return autoMerge === false
		? `🔄 PR을 열었습니다 — 자동 머지 꺼짐(확인 후 머지 대기): ${url ?? ""}`
		: `🔄 PR을 열었습니다 — CI가 초록이면 코어가 squash 머지합니다: ${url ?? ""}`;
}

/** Test-only crash points: a step's own name right after it was saved, else after a side effect and before its record (`leak-passed`, `push-done`, `create-done`, `merge-done`, `ff-done`). */
export type PrLandCrashPoint = PrStep | "leak-passed" | "push-done" | "create-done" | "merge-done" | "ff-done";

export interface PrLandDeps {
	git: GitRunner;
	/** fetch, push and gh (`signal` cuts reads; the write steps are re-entered through the saved step). */
	tools: PrTools;
	signal: AbortSignal;
	checkLeaks(input: LeakCheckInput): Promise<LeakCheckResult>;
	gitleaks: string | undefined;
	removeWorktree: LanderDeps["removeWorktree"];
	/** The worktree the landing is about when it is not a local directory (a task on a `dispatchHosts` host); absent = the local one. */
	worktree?: {
		/** `worktreeDrift` of that worktree at the claim commit. */
		drift(): Promise<Awaited<ReturnType<typeof worktreeDrift>>>;
		/** `cleanUp` of it after the merge (`beforeCleanup` is the caller's to run inside); `undefined` = gone. */
		cleanUp(): Promise<string | undefined>;
	};
	/** Awaited right before the lane's worktree is removed. */
	beforeCleanup?: () => Promise<void>;
	now(): number;
	save(prLand: LanePrLand): void;
	crash?: (point: PrLandCrashPoint) => void;
}

/** How one repository's lanes land (`lanes.land`) and where its leak-check denylist is (`recordsRepo`). */
export interface LaneLandMode {
	config: LaneLandRepoConfig;
	denylistFile?: string;
}

/** Test seams of the PR landing: the local git, the leak check, the gitleaks binary, the crash hook and the `fetch` address of a host repository. */
export interface PrLandSeams {
	git?: GitRunner;
	/** The address `git fetch` takes a task branch of a `dispatchHosts` host from (default `<ssh>:<path>`). */
	address?: (ssh: string, repo: string) => string;
	checkLeaks?: PrLandDeps["checkLeaks"];
	gitleaks?: string | undefined;
	crash?: PrLandDeps["crash"];
}

export interface PrRun {
	input: PrLandInput;
	deps: PrLandDeps;
	remote: string;
	state: LanePrLand;
}

export const PR_LAND_POLL_MS = 60_000;
const BODY_MAX = 20_000;
const TITLE_MAX = 200;
const REASON_MAX = 300;

export const shortSha = (sha: string): string => sha.slice(0, 12);

/** The line of a failed call worth showing: the one that says rejected/error/fatal, else the first. */
export function failureOf(result: ProcResult): string {
	const lines = `${result.stderr}\n${result.stdout}`
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	const telling = lines.find((line) => /rejected|error|fatal|denied/i.test(line));
	return (telling ?? lines[0] ?? `exit ${result.code}`).slice(0, REASON_MAX);
}

export function newRun(input: PrLandInput, deps: PrLandDeps): PrRun {
	return {
		input,
		deps,
		remote: input.config.remote ?? "origin",
		state: input.prLand ?? { branch: input.branch },
	};
}

/** Saves `patch` onto the state; `before` is a crash point between the side effect and this record. */
export function advance(run: PrRun, patch: Partial<LanePrLand>, before?: PrLandCrashPoint): void {
	if (before !== undefined) run.deps.crash?.(before);
	run.state = { ...run.state, ...patch };
	run.deps.save(run.state);
	if (patch.step !== undefined) run.deps.crash?.(patch.step);
}

/** git (network: fetch, push, ls-remote) or gh in the repository; a program that cannot run rejects. */
export const tool = (run: PrRun, program: keyof PrTools, argv: string[]): Promise<ProcResult> =>
	run.deps.tools[program](argv, { cwd: run.input.repo, signal: run.deps.signal });

/** After asking for a re-run, the old failed runs may still be the latest for a moment: they are not judged yet. */
const RERUN_GRACE_MS = 120_000;
/** The workflow run a failed job belongs to, from its `…/actions/runs/<id>/job/<id>` URL. */
const RUN_ID = /\/actions\/runs\/(\d+)\//;

/** Asks GitHub to re-run the failed jobs of `ci`; false when no run could be asked. */
async function rerunFailedJobs(run: PrRun, ci: CiRead): Promise<boolean> {
	const runIds = new Set(ci.failed.flatMap((job) => RUN_ID.exec(job.url)?.[1] ?? []));
	let asked = false;
	for (const id of runIds) {
		const path = `repos/${String(run.state.slug)}/actions/runs/${id}/rerun-failed-jobs`;
		if ((await tool(run, "gh", ["api", "--method", "POST", path])).code === 0) asked = true;
	}
	return asked;
}

/**
 * A red CI the lane is sent back for: failed jobs are re-run once per commit so a flaky job goes green without a bounce;
 * red again after the grace, or a re-run GitHub refused, sends the lane back.
 */
export async function rerunOrRework(
	run: PrRun,
	ci: CiRead,
	failure: { failedSig: string; bounces: number },
): Promise<PrLandOutcome> {
	const { state, deps } = run;
	const now = deps.now();
	const waiting = (patch: Partial<LanePrLand>): PrLandOutcome => {
		deps.save({ ...state, ...patch, lastPolledAt: now, ci: { verdict: "failure", sha: ci.sha }, readFails: 0 });
		return { kind: "waiting" };
	};
	if (state.rerunSha === ci.sha && now - (state.rerunAt ?? 0) < RERUN_GRACE_MS) return waiting({});
	if (state.rerunSha !== ci.sha && (await rerunFailedJobs(run, ci))) return waiting({ rerunSha: ci.sha, rerunAt: now });
	const lines = ci.failed.map((job) => `• ${job.name} (${job.conclusion})${job.url === "" ? "" : ` ${job.url}`}`);
	return {
		kind: "rework",
		reason: `CI 실패: ${ci.failed.map((job) => job.name).join(", ")}`,
		notice: ["🔴 CI가 실패했습니다:", ...lines].join("\n"),
		prLand: { ...state, ...failure, failedSha: ci.sha, readFails: 0 },
	};
}

/** `git fetch <remote> <base>`; a failure rejects (the caller runs the step again). */
export async function fetchBase(run: PrRun): Promise<void> {
	const result = await tool(run, "git", ["-C", run.input.repo, "fetch", run.remote, run.input.baseBranch]);
	if (result.code !== 0) throw new Error(`git fetch ${run.remote} ${run.input.baseBranch} 실패: ${failureOf(result)}`);
}

export const trackingRef = (run: PrRun): string => `${run.remote}/${run.input.baseBranch}`;

/** `gh <argv> --json` read as JSON; a failure or a non-JSON answer rejects. */
export async function ghJson(run: PrRun, argv: string[]): Promise<unknown> {
	const result = await tool(run, "gh", argv);
	if (result.code !== 0) throw new Error(`gh ${argv.slice(0, 2).join(" ")} 실패: ${failureOf(result)}`);
	try {
		return JSON.parse(result.stdout) as unknown;
	} catch {
		throw new Error(`gh ${argv.slice(0, 2).join(" ")}: JSON이 아님`);
	}
}

export interface PrView {
	state: string;
	headRefOid: string;
	mergeCommit: string | undefined;
	title: string;
	body: string;
}

/** `gh pr view` of the landing's PR; rejects when gh fails or answers something else. */
export async function viewPr(run: PrRun): Promise<PrView> {
	const { number, slug } = run.state;
	const raw = await ghJson(run, [
		"pr",
		"view",
		String(number),
		"--repo",
		String(slug),
		"--json",
		"state,headRefOid,mergeCommit,title,body",
	]);
	const view = (raw ?? {}) as Record<string, unknown>;
	if (typeof view.state !== "string") throw new Error("gh pr view: state 없음");
	// A missing key is a malformed answer, not an empty value: it fails the read (the caller waits and retries)
	// instead of holding the landing on a false "head changed" or checking an empty title/body for leaks. `null`
	// is gh's own representation of an absent value — an empty body, or a deleted head branch — so it reads as "".
	if (view.headRefOid !== null && (typeof view.headRefOid !== "string" || view.headRefOid === ""))
		throw new Error("gh pr view: headRefOid 없음");
	if (typeof view.title !== "string") throw new Error("gh pr view: title 없음");
	if (typeof view.body !== "string" && view.body !== null) throw new Error("gh pr view: body 없음");
	const oid = (view.mergeCommit as { oid?: unknown } | null | undefined)?.oid;
	return {
		state: view.state,
		headRefOid: typeof view.headRefOid === "string" ? view.headRefOid : "",
		mergeCommit: typeof oid === "string" && oid !== "" ? oid : undefined,
		title: view.title,
		body: typeof view.body === "string" ? view.body : "",
	};
}

/** `viewPr` as a read: a transient failure waits for the next poll instead of consuming the merge error budget. */
export async function tryViewPr(run: PrRun): Promise<{ ok: true; view: PrView } | { ok: false; warn: string }> {
	try {
		return { ok: true, view: await viewPr(run) };
	} catch (error) {
		return { ok: false, warn: String(error).slice(0, 300) };
	}
}

/** Consecutive merge-step PR read failures before the landing is held (the r25 F5 pin needs 3 failures to wait). */
export const MERGE_READ_FAILS_MAX = 10;

/**
 * A merge-step `viewPr` failure: counted, then held past the bound. The count resets on step progress (the
 * `merging` advance and `mergedStep` carry `mergeReadFails: 0`), so it counts merge-step polls that never confirmed
 * the PR — a successful pre-merge read followed by a failed post-merge read still counts as a poll without progress.
 * The bot's own direct `merged` advance does not reset it: that record is terminal (landed) and no later step reads it.
 */
export function mergeReadFailed(run: PrRun, warn: string): PrLandOutcome {
	const mergeReadFails = (run.state.mergeReadFails ?? 0) + 1;
	run.deps.save({ ...run.state, lastPolledAt: run.deps.now(), mergeReadFails });
	if (mergeReadFails >= MERGE_READ_FAILS_MAX)
		return {
			kind: "held",
			reason: `보류: 머지 단계에서 PR 상태를 ${MERGE_READ_FAILS_MAX}번 연속 확인하지 못했습니다: ${warn}`,
		};
	return { kind: "waiting", warn };
}

/** The PR's title and body: made of the lane's title and the claim's summary, no file path and no lane file. */
export function prTextOf(input: PrLandInput): { title: string; body: string } {
	const title = input.title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
	const body = `${input.summary.trim().slice(0, BODY_MAX)}\n\n---\n레인 \`${input.branch}\` · 커밋 \`${shortSha(input.sha)}\``;
	return { title: title === "" ? input.branch : title, body };
}

/** The `gh pr create` call: the body goes through a private temporary file that is removed afterwards. */
export async function createPr(run: PrRun, slug: string, text: { title: string; body: string }): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-prland-"));
	try {
		const file = join(dir, "body.md");
		writeFileSync(file, text.body, { mode: 0o600 });
		const result = await tool(run, "gh", [
			"pr",
			"create",
			"--repo",
			slug,
			"--base",
			run.input.baseBranch,
			"--head",
			run.input.branch,
			"--title",
			text.title,
			"--body-file",
			file,
		]);
		const url = /https:\/\/[^\s]+\/pull\/\d+/.exec(result.stdout)?.[0];
		if (result.code !== 0 || url === undefined) throw new Error(`gh pr create 실패: ${failureOf(result)}`);
		return url;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The check names a green CI must have: `requiredChecks`, else the jobs of the pushed commit's `ci.yml`. */
export async function requiredChecksOf(
	run: { input: Pick<PrLandInput, "config" | "repo">; deps: Pick<PrLandDeps, "git"> },
	sha: string,
): Promise<string[]> {
	const configured = run.input.config.requiredChecks;
	if (configured !== undefined && configured.length > 0) return configured;
	const shown = await run.deps.git(["-C", run.input.repo, "show", `${sha}:.github/workflows/ci.yml`]);
	if (shown.code !== 0) return [];
	try {
		const jobs = (Bun.YAML.parse(shown.stdout) as { jobs?: Record<string, { name?: unknown } | null> } | null)?.jobs;
		const names = Object.entries(jobs ?? {}).map(([key, job]) => (typeof job?.name === "string" ? job.name : key));
		// A name that is built at run time (a matrix) cannot be waited for by name.
		return names.filter((name) => !name.includes("${{"));
	} catch {
		return [];
	}
}

async function revParse(git: GitRunner, repo: string, ref: string): Promise<string | undefined> {
	const result = await git(["-C", repo, "rev-parse", "--verify", "-q", `${ref}^{commit}`]);
	return result.code === 0 ? result.stdout.trim() : undefined;
}

/**
 * Brings the local base branch up to the remote one after the merge (a checkout of it: `merge --ff-only`; none:
 * `update-ref`). The merge stands whatever happens here: what could not be done is the returned `syncNote`.
 */
export async function syncLocalBase(run: PrRun): Promise<string | undefined> {
	const { git } = run.deps;
	const { repo, baseBranch } = run.input;
	await fetchBase(run);
	const tracking = trackingRef(run);
	// The base before the sync is saved first: a run cut off after the ff would otherwise read the moved one.
	if (run.state.preSha === undefined) {
		advance(run, { preSha: (await revParse(git, repo, `refs/heads/${baseBranch}`)) ?? "unknown" });
	}
	const note = (why: string) => `merged-not-synced: 로컬 ${baseBranch} 갱신 필요 — ${why}`;
	const checkout = await checkoutOf(git, repo, baseBranch);
	if (checkout !== undefined) {
		const status = await statusOf(git, checkout);
		if ("failed" in status) return note(status.failed);
		if (status.dirty.length > 0) return note(`${checkout}에 미커밋 변경 ${status.dirty.length}건`);
		const merged = await git(["-C", checkout, "merge", "--ff-only", tracking]);
		return merged.code === 0 ? undefined : note(failureOf(merged));
	}
	const current = await revParse(git, repo, `refs/heads/${baseBranch}`);
	const target = await revParse(git, repo, tracking);
	if (current === undefined || target === undefined || current === target) return undefined;
	if ((await git(["-C", repo, "merge-base", "--is-ancestor", current, target])).code !== 0) {
		return note(`로컬 ${baseBranch}가 ${tracking}의 조상이 아님`);
	}
	const moved = await git(["-C", repo, "update-ref", `refs/heads/${baseBranch}`, target, current]);
	return moved.code === 0 ? undefined : note(failureOf(moved));
}

/** Whether the judged commit reached the base branch through the merged PR (as it is or by an equal patch); a git
 * failure throws so the poll retries. */
async function claimMerged(run: PrRun): Promise<boolean> {
	const { input, deps } = run;
	const pushed = String(run.state.pushedSha);
	await fetchBase(run);
	const tracking = trackingRef(run);
	const ancestor = await deps.git(["-C", input.repo, "merge-base", "--is-ancestor", pushed, tracking]);
	if (ancestor.code === 0) return true;
	if (ancestor.code !== 1) throw new Error(`git merge-base 실패: ${failureOf(ancestor)}`);
	const cherry = await deps.git(["-C", input.repo, "cherry", tracking, pushed]);
	if (cherry.code !== 0) throw new Error(`git cherry 실패: ${failureOf(cherry)}`);
	if (cherry.stdout.split("\n").some((line) => line.slice(2) === pushed && line.startsWith("-"))) return true;
	return mergeClaimPatched(deps.git, input.repo, tracking, pushed);
}

/**
 * A `MERGED` PR is the landing's success only when the judged commit is what was merged: a foreign head means the PR
 * was merged on other commits — force-pushed, or a fix commit pushed after the CI run — which the `--match-head-commit`
 * pin on the landing's own merge never sees. The equal-head fast path reads nothing. (The `보류: ` prefix mirrors
 * `pr-land.ts`'s `held`.)
 */
export async function mergedStep(run: PrRun, view: PrView): Promise<PrLandOutcome | undefined> {
	if (view.headRefOid !== run.state.pushedSha && !(await claimMerged(run)))
		return { kind: "held", reason: "보류: PR이 다른 커밋으로 머지됨 — 검사한 커밋이 아닙니다." };
	advance(run, {
		...(view.mergeCommit === undefined ? {} : { mergedSha: view.mergeCommit }),
		step: "merged",
		mergeReadFails: 0,
	});
	return undefined;
}
