import type { LaneLandRepoConfig } from "../config";
import { LANE_RISKS, type PrAllowMerge, type PrLandOutcome, type PrStep } from "../lane-meta-deps";
import { redact } from "../redact";
import type { LeakCheckInput, LeakCheckResult } from "../release/leak-check";
import type { LandingPr } from "../store/lane-meta";
import { rec } from "./gh-read";
import type { LanderDeps, LandHooks } from "./land";
import type { ProcResult, PrTools } from "./pr";
import { requiredOnPullRequest } from "./pr-ci";
import { pathRiskFloor, shownHits } from "./protected-paths";
import { failureLine, type GitResult, type GitRunner, SHA_PATTERN } from "./verify";

/** What a PR landing is given (a lane's `meta` and the repository's `lanes.land` entry) and what it may use. */
export interface PrLandInput {
	repo: string;
	worktree: string;
	branch: string;
	baseBranch: string;
	/** The lane's claim commit. */
	sha: string;
	/** The commit the lane started from (`laneStartOf`): the commits up to it are not the lane's. */
	start?: string | undefined;
	/** `meta.checks.head`: the commit the re-run checks passed on. */
	checksHead: string | undefined;
	title: string;
	/** The claim's summary (redacted by the caller): the PR body is made of it, never of a file of the lane. */
	summary: string;
	config: LaneLandRepoConfig;
	/** `<recordsRepo>/release/denylist.txt`; absent = no leak check is possible. */
	denylistFile: string | undefined;
	frozen: boolean | (() => boolean);
	/** Whether the owner withdrew this landing meanwhile (`멈춰`): asked again right before the merge, like `frozen`. */
	withdrawn?: () => boolean;
	/**
	 * Why an auto-merge nobody asked for may not go on now (`autoland.hold`, `taskAutoLand`); asked right before the
	 * merge, with `merged` for what only the merged result shows (`mergedRiskRise`; not asked for the owner's request).
	 * Absent: the owner asked.
	 */
	autoStop?: ((merged: () => Promise<string[]>) => Promise<string[]>) | undefined;
	/** `auto`/`owner`/`false`; absent falls back to `prLand.mergeApproved` and `config.autoMerge`. */
	allowMerge?: PrAllowMerge;
	prLand?: LandingPr | undefined;
}

/** `frozen` may be a getter: the merge step asks again after its awaits, so a freeze that came meanwhile still holds it. */
export const isFrozen = (input: Pick<PrLandInput, "frozen">): boolean =>
	typeof input.frozen === "function" ? input.frozen() : input.frozen;

/** What a lane sent back for a new commit keeps: the PR, the heads it may still show and the failure it was sent back for, no step. */
export function reworkedPrLand(prLand: LandingPr): LandingPr {
	const { branch, number, url, slug, pushedSha, oldHeads, failedSig, failedSha, rerunSha, bounces } = prLand;
	const kept = { number, url, slug, pushedSha, oldHeads, failedSig, failedSha, rerunSha, bounces };
	return { branch, ...Object.fromEntries(Object.entries(kept).filter(([, value]) => value !== undefined)) };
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
	/** Awaited right before the lane's worktree is removed; `false` leaves it (`LandHooks.beforeCleanup`). */
	beforeCleanup?: () => Promise<boolean | undefined>;
	/** Lane PR landings keep a lone root `PROGRESS.md` before the worktree goes (see `LandHooks`). */
	archiveProgress?: LandHooks["archiveProgress"];
	now(): number;
	save(prLand: LandingPr): void;
	crash?: (point: PrLandCrashPoint) => void;
}

/** How one repository's lanes land (`lanes.land`) and where its leak-check denylist is (`recordsRepo`). */
export interface LaneLandMode {
	config: LaneLandRepoConfig;
	denylistFile?: string;
}

/** Test seams of the PR landing: the local git, the leak check, the gitleaks binary, and the crash hook. */
export type PrLandSeams = Partial<Pick<PrLandDeps, "git" | "checkLeaks" | "gitleaks" | "crash">>;

/** One run of a landing: `state` is the record its steps go by. */
export interface PrRun {
	input: PrLandInput;
	deps: PrLandDeps;
	remote: string;
	state: LandingPr;
}

export const newRun = (input: PrLandInput, deps: PrLandDeps): PrRun => ({
	input,
	deps,
	remote: input.config.remote ?? "origin",
	state: input.prLand ?? { branch: input.branch },
});

export const PR_LAND_POLL_MS = 60_000;
const BODY_MAX = 20_000;
const TITLE_MAX = 200;
export const REASON_MAX = 300;

export const shortSha = (sha: string): string => sha.slice(0, 12);

/** A step ends the run by throwing its outcome; anything else thrown is a git or gh that could not run. */
export class Stop extends Error {
	constructor(readonly outcome: PrLandOutcome) {
		super(outcome.kind);
	}
}
export function blocked(reason: string): never {
	throw new Stop({ kind: "blocked", reason });
}
export function held(reason: string): never {
	throw new Stop({ kind: "held", reason: `보류: ${reason}` });
}
/** Sends the lane back to work; `notice` goes to its thread. */
export function rework(reason: string, notice: string[], prLand: LandingPr): never {
	throw new Stop({ kind: "rework", reason, notice: notice.join("\n"), prLand });
}

/** `failureLine` of a failed call, kept to a landing reason's length. */
export const failureOf = (result: ProcResult): string => failureLine(result, { max: REASON_MAX });

/** The stdout of a call that has to work: a failure rejects, and the caller runs the step again. */
export function must(result: ProcResult, failed: string): string {
	if (result.code !== 0) throw new Error(`${failed}: ${failureOf(result)}`);
	return result.stdout;
}

type GitAsk = { input: Pick<PrLandInput, "config" | "repo" | "baseBranch">; deps: Pick<PrLandDeps, "git"> };
/** Local git in the repository. */
export const git = ({ input, deps }: GitAsk, ...args: string[]): Promise<GitResult> =>
	deps.git(["-C", input.repo, ...args]);
/** Network git (fetch, push, ls-remote) in the repository; a program that cannot run rejects. */
export const netGit = ({ input, deps }: PrRun, ...args: string[]): Promise<ProcResult> =>
	deps.tools.git(["-C", input.repo, ...args], { cwd: input.repo, signal: deps.signal });
/** gh with `flags` as `--key value` (`true`: the bare flag). */
export function gh(run: PrRun, args: string[], flags: Record<string, string | true> = {}): Promise<ProcResult> {
	const options = Object.entries(flags).flatMap(([key, value]) => [`--${key}`, ...(value === true ? [] : [value])]);
	return run.deps.tools.gh([...args, ...options], { cwd: run.input.repo, signal: run.deps.signal });
}

/** `gh pr <verb> --json` in the landing's repository; a failure or a non-JSON answer rejects. */
export async function prJson(run: PrRun, args: string[], flags: Record<string, string>): Promise<unknown> {
	const what = `gh pr ${args[0]}`;
	const listed = must(await gh(run, ["pr", ...args], { repo: String(run.state.slug), ...flags }), `${what} 실패`);
	try {
		return JSON.parse(listed) as unknown;
	} catch {
		throw new Error(`${what}: JSON이 아님`);
	}
}

export const trackingRef = ({ remote, input }: PrRun): string => `${remote}/${input.baseBranch}`;

/** `git fetch <remote> <base>`; a failure rejects (the caller runs the step again). */
export async function fetchBase(run: PrRun): Promise<void> {
	const { remote, input } = run;
	must(await netGit(run, "fetch", remote, input.baseBranch), `git fetch ${remote} ${input.baseBranch} 실패`);
}

/** How the base branch meets a claim: already in it, mergeable into `tree`, conflicting in `files`, or not judged. */
export type BaseMeeting =
	| { kind: "contained" }
	| { kind: "clean"; tree: string }
	| { kind: "conflict"; files: string[] }
	| { kind: "unknown"; why: string };

/** Fetches the base branch and tries the merge with `sha` without a worktree (`git merge-tree --write-tree`: 0 clean, 1 conflict). */
export async function meetBase(run: PrRun, sha: string): Promise<BaseMeeting> {
	await fetchBase(run);
	const tracking = trackingRef(run);
	const ancestor = await git(run, "merge-base", "--is-ancestor", tracking, sha);
	if (ancestor.code === 0) return { kind: "contained" };
	if (ancestor.code !== 1) throw new Error(`git merge-base 실패: ${failureOf(ancestor)}`);
	const flags = ["--write-tree", "--name-only", "--no-messages", "-z"];
	const merged = await git(run, "merge-tree", ...flags, tracking, sha);
	const [tree = "", ...files] = merged.stdout.split("\0").filter((part) => part.trim() !== "");
	if (merged.code > 1 || !SHA_PATTERN.test(tree)) return { kind: "unknown", why: failureOf(merged) };
	return merged.code === 0 ? { kind: "clean", tree } : { kind: "conflict", files };
}

/**
 * Why merging `sha` into the base branch as it is now needs the owner: the files that change on the base branch carry a
 * higher path floor than the files the claim named, because the base renamed one into a protected zone and git put the
 * lane's edit there. The base's own tip is compared, not the merge base, so what others changed is not counted.
 */
export async function mergedRiskRise(run: PrRun, sha: string): Promise<string[]> {
	const base = await meetBase(run, sha);
	if (base.kind !== "clean") return [];
	const floorOf = async (...range: string[]) => {
		const diff = await git(run, "diff", "--name-only", "--no-renames", "-z", ...range);
		const changed = must(diff, "합친 결과의 파일을 읽지 못했습니다");
		return pathRiskFloor(changed.split("\0").filter((file) => file !== ""));
	};
	const claimed = await floorOf(`${trackingRef(run)}...${sha}`);
	const merged = await floorOf(trackingRef(run), base.tree);
	if (LANE_RISKS.indexOf(merged.floor) <= LANE_RISKS.indexOf(claimed.floor)) return [];
	return [`기준 브랜치와 합치면 보호 파일이 바뀌어 위험 하한이 ${merged.floor}로 오름: ${shownHits(merged.hits)}`];
}

/** Sends the lane back to merge the base itself; `why` are the notice lines above the instruction. */
export function mergeBaseRework(run: PrRun, reason: string, why: string[]): never {
	const how = `같은 브랜치에서 \`git merge ${trackingRef(run)}\`로 합친 뒤(rebase·amend·force push 금지) 다시 완료를 주장하세요.`;
	rework(reason, [`${reason}.`, ...why, how], run.state);
}

/** `mergeBaseRework` for a conflict: every conflicting file is named. */
export function conflictRework(run: PrRun, files: readonly string[]): never {
	const reason = `\`${trackingRef(run)}\`와 충돌합니다(파일 ${files.length}개)`;
	mergeBaseRework(
		run,
		reason,
		files.map((file) => `• \`${file}\``),
	);
}

/** `requiredOnPullRequest` of the workflow files in `tree` (a commit or a tree); an unread file throws. */
export async function pullRequestCi(run: GitAsk, tree: string): Promise<boolean> {
	const { config, baseBranch } = run.input;
	const required = config.requiredChecks ?? [];
	if (required.length === 0) return false;
	const read = async (...argv: string[]): Promise<string> =>
		must(await git(run, ...argv), "워크플로를 읽지 못했습니다");
	const listed = await read("ls-tree", "--full-tree", "--name-only", "-z", tree, "--", ".github/workflows/");
	const files = listed.split("\0").filter((file) => /\.ya?ml$/.test(file));
	const workflows = await Promise.all(files.map((file) => read("show", `${tree}:${file}`)));
	return requiredOnPullRequest(workflows, required, baseBranch);
}

export interface PrView {
	state: string;
	headRefOid: string;
	mergeCommit: string | undefined;
	title: string;
	body: string;
}

/**
 * `gh pr view` of the landing's PR; rejects when gh fails or answers something else. A missing key is a malformed
 * answer, not an empty value: it fails the read (the caller waits and retries) instead of holding the landing on a false
 * "head changed" or checking an empty title/body for leaks. `null` is gh's own representation of an absent value — an
 * empty body, or a deleted head branch — so it reads as "".
 */
export async function viewPr(run: PrRun): Promise<PrView> {
	const json = "state,headRefOid,mergeCommit,title,body";
	const view = rec(await prJson(run, ["view", String(run.state.number)], { json })) ?? {};
	const text = (key: string, absent: boolean): string => {
		const value = view[key];
		if (absent && value === null) return "";
		if (typeof value !== "string") throw new Error(`gh pr view: ${key} 없음`);
		return value;
	};
	const state = text("state", false);
	const headRefOid = text("headRefOid", true);
	if (view.headRefOid === "") throw new Error("gh pr view: headRefOid 없음");
	const oid = rec(view.mergeCommit)?.oid;
	const mergeCommit = typeof oid === "string" && oid !== "" ? oid : undefined;
	return { state, headRefOid, mergeCommit, title: text("title", false), body: text("body", true) };
}

/**
 * Why the remote refused the push of the lane branch, or `undefined` when it did not (the push could not run: the
 * caller tries again). Only `non-fast-forward` and `fetch first` mean the remote branch is ahead, which only a merge of
 * that branch into the lane's own resolves (new commits alone are refused again); any other refusal (a hook, a repository rule, a missing permission) is told in the server's own words, masked and shortened.
 */
export function pushRefusal(pushed: ProcResult, remote: string, branch: string): string | undefined {
	const text = redact(`${pushed.stderr}\n${pushed.stdout}`);
	const status = /^\s*!\s*\[(?:remote )?rejected\].*?(?:\(([^()]*)\))?\s*$/m.exec(text);
	if (status === null) return undefined;
	const why = status[1] ?? "";
	if (/^(?:non-fast-forward|fetch first)$/.test(why))
		return `원격 브랜치가 앞서 있음(비-ff): 레인 브랜치를 force push하지 않습니다. \`!reopen\`한 뒤 레인 worktree에서 \`git fetch ${remote} ${branch}\`, \`git merge FETCH_HEAD\`로 원격 브랜치를 합치고 다시 완료를 주장하게 하거나 폐기하세요.`;
	const said = [...text.matchAll(/^remote:[ \t]*(\S.*)$/gm)].map((match) => String(match[1]).trim());
	const message = [why, ...said].filter((part) => part !== "").join(" · ");
	return `원격이 push를 거절함: ${message === "" ? failureOf(pushed) : message.slice(0, REASON_MAX)}`;
}

/** The PR's title and body: made of the lane's title and the claim's summary, no file path and no lane file. */
export function prTextOf({ title, branch, summary, sha }: PrLandInput): { title: string; body: string } {
	return {
		title: title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX) || branch,
		body: `${summary.trim().slice(0, BODY_MAX)}\n\n---\n레인 \`${branch}\` · 커밋 \`${shortSha(sha)}\``,
	};
}

/** What a green CI must have: these check names and, with `wholeCi`, every job of the current `ci.yml` runs. */
export interface CiNeeds {
	required: string[];
	/** `ci.yml` has a job whose name is built at run time (a matrix): it cannot be waited for by name. */
	wholeCi: boolean;
	/** The commit's workflows run every required check on `pull_request`: only those runs make it green. */
	pullRequest?: boolean;
}

/**
 * What a green CI must have: `requiredChecks`, else the jobs of the pushed commit's `ci.yml` (none without
 * that file). Throws when git cannot read the file: an unread list is not an empty one.
 */
export async function ciNeedsOf(run: GitAsk, sha: string): Promise<CiNeeds> {
	const configured = run.input.config.requiredChecks ?? [];
	if (configured.length > 0)
		return { required: configured, wholeCi: false, pullRequest: await pullRequestCi(run, sha) };
	const file = ".github/workflows/ci.yml";
	const shown = await git(run, "show", `${sha}:${file}`);
	if (shown.code !== 0) {
		const listed = await git(run, "ls-tree", "--full-tree", "--name-only", sha, "--", file);
		if (listed.code === 0 && listed.stdout.trim() === "") return { required: [], wholeCi: false };
		throw new Error(`${file}을 읽지 못했습니다: ${failureOf(shown)}`);
	}
	try {
		const jobs = (Bun.YAML.parse(shown.stdout) as { jobs?: Record<string, { name?: unknown } | null> } | null)?.jobs;
		const names = Object.entries(jobs ?? {}).map(([key, job]) => (typeof job?.name === "string" ? job.name : key));
		const required = names.filter((name) => !name.includes("${{"));
		return { required, wholeCi: required.length < names.length };
	} catch {
		return { required: [], wholeCi: false };
	}
}
