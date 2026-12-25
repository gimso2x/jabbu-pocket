import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LaneLandRepoConfig } from "../config";
import { LANE_RISKS, type PrAllowMerge, type PrLandOutcome, type PrStep } from "../lane-meta-deps";
import { redact } from "../redact";
import type { LeakCheckInput, LeakCheckResult } from "../release/leak-check";
import type { LandingPr } from "../store/lane-meta";
import { checkoutOf, type LanderDeps, type LandHooks, overwriteRefusal, statusOf } from "./land";
import { workLanded } from "./land-outside";
import type { ProcResult, PrTools } from "./pr";
import { type CiRead, requiredOnPullRequest } from "./pr-ci";
import { pathRiskFloor, shownHits } from "./protected-paths";
import { failureLine, type GitRunner, SHA_PATTERN } from "./verify";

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

const REWORK_KEEPS = [
	"number",
	"url",
	"slug",
	"pushedSha",
	"oldHeads",
	"failedSig",
	"failedSha",
	"rerunSha",
	"bounces",
] as const;

/** What a lane sent back for a new commit keeps: the PR, the heads it may still show and the failure it was sent back for, no step. */
export function reworkedPrLand(prLand: LandingPr): LandingPr {
	const kept: LandingPr = { branch: prLand.branch };
	for (const key of REWORK_KEEPS) {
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
	/** Awaited right before the lane's worktree is removed. */
	beforeCleanup?: () => Promise<void>;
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
export interface PrLandSeams {
	git?: GitRunner;
	checkLeaks?: PrLandDeps["checkLeaks"];
	gitleaks?: string | undefined;
	crash?: PrLandDeps["crash"];
}

export interface PrRun {
	input: PrLandInput;
	deps: PrLandDeps;
	remote: string;
	state: LandingPr;
}

export const PR_LAND_POLL_MS = 60_000;
/** How long GitHub may take to show a pushed commit as the PR's head (it takes seconds). */
const HEAD_WAIT_MS = 180_000;
const BODY_MAX = 20_000;
const TITLE_MAX = 200;
const REASON_MAX = 300;

export const shortSha = (sha: string): string => sha.slice(0, 12);

/** `failureLine` of a failed call, kept to a landing reason's length. */
export const failureOf = (result: ProcResult): string => failureLine(result, { max: REASON_MAX });

export function newRun(input: PrLandInput, deps: PrLandDeps): PrRun {
	return {
		input,
		deps,
		remote: input.config.remote ?? "origin",
		state: input.prLand ?? { branch: input.branch },
	};
}

/** Saves `patch` onto the state; `before` is a crash point between the side effect and this record. */
export function advance(run: PrRun, patch: Partial<LandingPr>, before?: PrLandCrashPoint): void {
	if (before !== undefined) run.deps.crash?.(before);
	run.state = { ...run.state, ...patch };
	run.deps.save(run.state);
	if (patch.step !== undefined) run.deps.crash?.(patch.step);
}

/** Whether the landing has waited `HEAD_WAIT_MS` for the PR to show the pushed commit. */
export const headWaitOver = ({ state, deps }: PrRun): boolean =>
	state.headWaitSince !== undefined && deps.now() - state.headWaitSince >= HEAD_WAIT_MS;

/**
 * GitHub does not show the pushed commit as the PR's head yet (`seen`: the head it shows; undefined: no PR to go on
 * with): waits for the next poll, and past `HEAD_WAIT_MS` since the first look holds the landing for the owner.
 */
export function awaitHead(run: PrRun, seen: string | undefined): PrLandOutcome {
	const now = run.deps.now();
	const oldHeads = new Set(run.state.oldHeads);
	if (seen !== undefined) oldHeads.add(seen);
	advance(run, {
		headWaitSince: run.state.headWaitSince ?? now,
		oldHeads: [...oldHeads],
		lastPolledAt: now,
		readFails: 0,
	});
	if (!headWaitOver(run)) return { kind: "waiting" };
	const shown = seen === undefined ? "이어 쓸 열린 PR을 보지 못함" : `PR head ${shortSha(seen)}`;
	return {
		kind: "held",
		reason: `보류: PR이 ${HEAD_WAIT_MS / 60_000}분 안에 올린 커밋을 보여 주지 않음 — 기대한 커밋 ${shortSha(String(run.state.pushedSha))}, ${shown}`,
	};
}

/** The PR shows the pushed commit: the wait is over. */
export function headShown(run: PrRun): void {
	if (run.state.headWaitSince !== undefined) advance(run, { headWaitSince: undefined });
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
	const waiting = (patch: Partial<LandingPr>): PrLandOutcome => {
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

/** How the base branch meets a claim: already in it, mergeable into `tree`, conflicting in `files`, or not judged. */
export type BaseMeeting =
	| { kind: "contained" }
	| { kind: "clean"; tree: string }
	| { kind: "conflict"; files: string[] }
	| { kind: "unknown"; why: string };

/** Fetches the base branch and tries the merge with `sha` without a worktree (`git merge-tree --write-tree`: 0 clean, 1 conflict). */
export async function meetBase(run: PrRun, sha: string): Promise<BaseMeeting> {
	await fetchBase(run);
	const { git } = run.deps;
	const { repo } = run.input;
	const tracking = trackingRef(run);
	const ancestor = await git(["-C", repo, "merge-base", "--is-ancestor", tracking, sha]);
	if (ancestor.code === 0) return { kind: "contained" };
	if (ancestor.code !== 1) throw new Error(`git merge-base 실패: ${failureOf(ancestor)}`);
	const flags = ["--write-tree", "--name-only", "--no-messages", "-z"];
	const merged = await git(["-C", repo, "merge-tree", ...flags, tracking, sha]);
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
		const argv = ["-C", run.input.repo, "diff", "--name-only", "--no-renames", "-z", ...range];
		const changed = await run.deps.git(argv);
		if (changed.code !== 0) throw new Error(`합친 결과의 파일을 읽지 못했습니다: ${failureOf(changed)}`);
		return pathRiskFloor(changed.stdout.split("\0").filter((file) => file !== ""));
	};
	const claimed = await floorOf(`${trackingRef(run)}...${sha}`);
	const merged = await floorOf(trackingRef(run), base.tree);
	if (LANE_RISKS.indexOf(merged.floor) <= LANE_RISKS.indexOf(claimed.floor)) return [];
	return [`기준 브랜치와 합치면 보호 파일이 바뀌어 위험 하한이 ${merged.floor}로 오름: ${shownHits(merged.hits)}`];
}

/** Sends the lane back to merge the base itself; `why` are the notice lines above the instruction. */
export function mergeBaseRework(run: PrRun, reason: string, why: string[]): PrLandOutcome {
	return {
		kind: "rework",
		reason,
		notice: [
			`${reason}.`,
			...why,
			`같은 브랜치에서 \`git merge ${trackingRef(run)}\`로 합친 뒤(rebase·amend·force push 금지) 다시 완료를 주장하세요.`,
		].join("\n"),
		prLand: run.state,
	};
}

/** `mergeBaseRework` for a conflict: every conflicting file is named. */
export const conflictRework = (run: PrRun, files: readonly string[]): PrLandOutcome =>
	mergeBaseRework(
		run,
		`\`${trackingRef(run)}\`와 충돌합니다(파일 ${files.length}개)`,
		files.map((file) => `• \`${file}\``),
	);

/** `requiredOnPullRequest` of the workflow files in `tree` (a commit or a tree); an unread file throws. */
export async function pullRequestCi(
	run: { input: Pick<PrLandInput, "config" | "repo" | "baseBranch">; deps: Pick<PrLandDeps, "git"> },
	tree: string,
): Promise<boolean> {
	const { config, repo, baseBranch } = run.input;
	const required = config.requiredChecks ?? [];
	if (required.length === 0) return false;
	const read = async (argv: string[]): Promise<string> => {
		const result = await run.deps.git(["-C", repo, ...argv]);
		if (result.code !== 0) throw new Error(`워크플로를 읽지 못했습니다: ${failureOf(result)}`);
		return result.stdout;
	};
	const listed = await read(["ls-tree", "--full-tree", "--name-only", "-z", tree, "--", ".github/workflows/"]);
	const files = listed.split("\0").filter((file) => /\.ya?ml$/.test(file));
	const workflows = await Promise.all(files.map((file) => read(["show", `${tree}:${file}`])));
	return requiredOnPullRequest(workflows, required, baseBranch);
}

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
export function prTextOf(input: PrLandInput): { title: string; body: string } {
	const title = input.title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
	const body = `${input.summary.trim().slice(0, BODY_MAX)}\n\n---\n레인 \`${input.branch}\` · 커밋 \`${shortSha(input.sha)}\``;
	return { title: title === "" ? input.branch : title, body };
}

/**
 * The `gh pr create` call: the body goes through a private temporary file that is removed afterwards. Returns the URL, or
 * undefined when GitHub says the branch has its PR already (the list read just before did not show it).
 */
export async function createPr(
	run: PrRun,
	slug: string,
	text: { title: string; body: string },
): Promise<string | undefined> {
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
		if (result.code !== 0 && /\balready exists\b/.test(result.stderr)) return undefined;
		if (result.code !== 0 || url === undefined) throw new Error(`gh pr create 실패: ${failureOf(result)}`);
		return url;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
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
export async function ciNeedsOf(run: Parameters<typeof pullRequestCi>[0], sha: string): Promise<CiNeeds> {
	const configured = run.input.config.requiredChecks;
	if (configured !== undefined && configured.length > 0)
		return { required: configured, wholeCi: false, pullRequest: await pullRequestCi(run, sha) };
	const file = ".github/workflows/ci.yml";
	const shown = await run.deps.git(["-C", run.input.repo, "show", `${sha}:${file}`]);
	if (shown.code !== 0) {
		const listed = await run.deps.git(["-C", run.input.repo, "ls-tree", "--full-tree", "--name-only", sha, "--", file]);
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

async function revParse(git: GitRunner, repo: string, ref: string): Promise<string | undefined> {
	const result = await git(["-C", repo, "rev-parse", "--verify", "-q", `${ref}^{commit}`]);
	return result.code === 0 ? result.stdout.trim() : undefined;
}

const notSynced = (run: PrRun, why: string): string =>
	`merged-not-synced: 로컬 ${run.input.baseBranch} 갱신 필요 — ${why}`;

/** Sync runs in a row that could not read git or the remote before the landing ends without the sync. */
const SYNC_FAILS_MAX = 3;

/**
 * `merged`: the local base branch follows, then `synced`. The PR is merged already, so a fetch or git that fails here
 * is never the landing's failure: the next polls try again, then the landing ends with the reason as its `syncNote`.
 */
export async function syncStep(run: PrRun): Promise<PrLandOutcome | undefined> {
	let syncNote: string | undefined;
	try {
		await fetchBase(run);
		syncNote = await syncLocalBase(run);
	} catch (error) {
		const warn = String(error).slice(0, REASON_MAX);
		const readFails = (run.state.readFails ?? 0) + 1;
		if (readFails < SYNC_FAILS_MAX) {
			run.deps.save({ ...run.state, lastPolledAt: run.deps.now(), readFails });
			return { kind: "waiting", warn };
		}
		syncNote = notSynced(run, warn);
	}
	run.deps.crash?.("ff-done");
	advance(run, { ...(syncNote === undefined ? {} : { syncNote }), step: "synced" });
	return undefined;
}

/**
 * Brings the local base branch up to the fetched remote one after the merge (a checkout of it: `merge --ff-only`; none:
 * `update-ref`). The merge stands whatever happens here: what could not be done is the returned `syncNote`.
 */
async function syncLocalBase(run: PrRun): Promise<string | undefined> {
	const { git } = run.deps;
	const { repo, baseBranch } = run.input;
	const tracking = trackingRef(run);
	// The base before the sync is saved first: a run cut off after the ff would otherwise read the moved one.
	if (run.state.preSha === undefined) {
		advance(run, { preSha: (await revParse(git, repo, `refs/heads/${baseBranch}`)) ?? "unknown" });
	}
	const note = (why: string) => notSynced(run, why);
	const checkout = await checkoutOf(git, repo, baseBranch);
	if (checkout !== undefined) {
		const status = await statusOf(git, checkout);
		if ("failed" in status) return note(status.failed);
		if (status.dirty.length > 0) return note(`${checkout}에 미커밋 변경 ${status.dirty.length}건`);
		const merged = await git(["-C", checkout, "merge", "--ff-only", "--no-overwrite-ignore", tracking]);
		return merged.code === 0 ? undefined : note(overwriteRefusal(merged) ?? failureOf(merged));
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

/** Whether the lane's work at the judged commit reached the base branch through the merged PR (`workLanded`); a git
 * failure throws so the poll retries. */
async function claimMerged(run: PrRun): Promise<boolean> {
	const { input, deps, state } = run;
	await fetchBase(run);
	return workLanded(deps.git, {
		repo: input.repo,
		ref: trackingRef(run),
		sha: String(state.pushedSha),
		start: input.start,
	});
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
		readFails: 0,
		mergeReadFails: 0,
	});
	return undefined;
}
