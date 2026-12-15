import type { JabbuConfig } from "../config";
import type { LaneLandRepoConfig } from "../config-validate";
import type { LanePrLand, PrAllowMerge, PrLandOutcome } from "../lane-meta-deps";
import { landModeOf } from "../lanes/manager-pr-land";
import { defaultPrTools, type ProcRunner, type PrTools } from "../lanes/pr";
import { isPollStep } from "../lanes/pr-land";
import type { RemoteLandMode } from "../lanes/pr-land-remote";
import {
	failureOf,
	type LaneLandMode,
	type PrLandInput,
	requiredChecksOf,
	reworkedPrLand,
} from "../lanes/pr-land-steps";
import { defaultGit, type GitRunner } from "../lanes/verify";
import type { Logger } from "../log";
import { redact } from "../redact";
import { rewriteOntoBase } from "./base-rewrite";
import { baseBranchOf, clip, isAncestor, precondition, rejudge, type TaskLandDeps, type TaskLandResult } from "./land";
import {
	dropTempRef,
	fetchTaskBranch,
	isRemoteMode,
	landModeOfRow,
	localRepoOf,
	type Prepared,
	prepareRemote,
	type RemoteLandEnv,
	remoteIntegrityBase,
} from "./land-remote";
import { bunRunner, refreshTlaCovered } from "./land-tla-covered";
import type { TaskRow } from "./ledger";
import type { TaskLandRecord } from "./ledger-schema";
import { taskLandNote } from "./notify";

/** Steered into a worker sent back to work: it stacks new commits on the same branch. */
export const reworkPrompt = (branch: string, reason: string, notice: string): string =>
	[
		`[jabbu] PR 반영을 마치지 못했습니다: ${reason}. TASK를 다시 working으로 돌렸습니다.`,
		notice,
		`- 같은 브랜치 \`${branch}\`에 새 커밋을 쌓으세요. rebase·amend·force push는 하지 마세요(이미 올라간 커밋을 고쳐 쓰면 push가 거절됩니다).`,
		"- push·머지는 코어가 합니다. 끝나면 PROGRESS.md를 갱신하고 평소대로 Outcome을 선언하세요. 코어가 재판정과 누출 검사를 다시 돌린 뒤 같은 PR에 올립니다.",
	].join("\n");

/** The PR body's source: the acceptance criteria and that the re-judgement passed them (no outcome.md, no worktree file). */
const summaryOf = (row: TaskRow): string =>
	redact(
		[
			`수락기준 ${row.acceptance.length}/${row.acceptance.length} 재판정 통과`,
			...row.acceptance.map((item) => `- ${item.id} ${item.text}`),
		].join("\n"),
	);

/** The landing input every pass over one TASK shares: its branch, title and summary and the repository's land config. */
export function prLandInputOf(
	row: TaskRow,
	landMode: Pick<LaneLandMode, "config" | "denylistFile">,
	at: Pick<PrLandInput, "repo" | "baseBranch" | "sha" | "frozen" | "prLand" | "allowMerge">,
): PrLandInput {
	return {
		...at,
		worktree: row.worktree,
		branch: row.branch,
		checksHead: at.sha,
		title: row.title,
		summary: summaryOf(row),
		config: landMode.config,
		denylistFile: landMode.denylistFile,
	};
}

/** Whether the task's repository lands through a PR (`lanes.land` pr; for a task of a `dispatchHosts` host, the entry that names its path there). */
export async function landsViaPr(
	config: Pick<JabbuConfig, "lanes" | "recordsRepo" | "dispatchHosts">,
	row: TaskRow,
): Promise<boolean> {
	return (await landModeOfRow(config, row))?.config.mode === "pr";
}

/** The URL of the PR an `active` landing already opened for the task branch's current tip (`undefined`: land again). Another card's button on it runs and tells nothing again: the CI poll owns it. */
export async function openPrAtTip(
	row: TaskRow,
	record: TaskLandRecord | undefined,
	git: GitRunner,
): Promise<string | undefined> {
	const open = record?.state === "active" ? record.prLand : undefined;
	if (open?.url === undefined) return undefined;
	const tip = (await git(["-C", row.repo, "rev-parse", "--verify", "-q", `refs/heads/${row.branch}^{commit}`])).stdout;
	const known = open.pushedSha ?? record?.sha;
	return known !== undefined && tip.trim() === known ? open.url : undefined;
}

/**
 * Whether the task branch's tip is `sha`: a local branch read from git, a branch on a host fetched into the temporary
 * ref (and dropped again). The owner's button at the saved PR tip resumes its poll step without preparing it again.
 */
async function branchAtTip(
	row: TaskRow,
	landMode: LaneLandMode | RemoteLandMode,
	sha: string,
	env: RemoteLandEnv,
	git: GitRunner = defaultGit,
): Promise<boolean> {
	if (!isRemoteMode(landMode)) {
		const tip = await git(["-C", row.repo, "rev-parse", "--verify", "-q", `refs/heads/${row.branch}^{commit}`]);
		return tip.code === 0 && tip.stdout.trim() === sha;
	}
	try {
		return (await fetchTaskBranch(env, row, landMode)) === sha;
	} finally {
		await dropTempRef(env, landMode, row);
	}
}

/** What a task PR landing starts from: prepared values, or why it stopped or went back to the worker. */
type TaskLandPlan =
	| { kind: "stop"; reason: string }
	| {
			kind: "rework";
			sha: string;
			baseBranch: string;
			rework: { reason: string; notice: string; prLand: LanePrLand };
	  }
	| {
			kind: "land";
			resume: boolean;
			sha: string;
			baseBranch: string;
			repo: string;
			prLand: LanePrLand | undefined;
			allowMerge?: PrAllowMerge;
	  };

/** Prepares a task's PR landing: the owner's button at the saved PR tip resumes its poll step, else prepare and judge. */
export async function planTaskPrLand(input: {
	row: TaskRow;
	landMode: LaneLandMode | RemoteLandMode;
	mode: "auto" | "button";
	record: TaskLandRecord | undefined;
	deps: TaskLandDeps;
	env: RemoteLandEnv;
	tools: PrTools;
	git: GitRunner;
	log: Pick<Logger, "info">;
	now: number;
}): Promise<TaskLandPlan> {
	const { row, landMode, mode, record, deps, env, tools, git, log, now } = input;
	const saved = record?.prLand;
	const known = saved?.pushedSha ?? record?.sha;
	const resume =
		mode === "button" &&
		saved !== undefined &&
		isPollStep(saved) &&
		known !== undefined &&
		record?.baseBranch !== undefined &&
		(await branchAtTip(row, landMode, known, env, git));
	if (resume && saved !== undefined && known !== undefined && record?.baseBranch !== undefined) {
		// The owner's button at the saved PR tip continues its poll step instead of preparing and judging again.
		return {
			kind: "land",
			resume: true,
			sha: known,
			baseBranch: record.baseBranch,
			repo: localRepoOf(row, landMode),
			prLand: { ...saved, mergeApproved: true, pushedAt: now, readFails: 0, bounces: 0, mergeReadFails: 0 },
			allowMerge: "owner",
		};
	}
	const prepared = isRemoteMode(landMode)
		? await prepareRemote(env, row, landMode, deps)
		: await prepareLocal(row, deps, tools, landMode.config, saved, log);
	if ("stop" in prepared) return { kind: "stop", reason: prepared.stop };
	if ("rework" in prepared)
		return { kind: "rework", sha: prepared.sha, baseBranch: prepared.baseBranch, rework: prepared.rework };
	let prLand = saved;
	// A new commit: the saved step is dropped and the landing starts at the gate again (the PR stays).
	const baseTip = prLand?.pushedSha ?? record?.sha;
	if (prLand !== undefined && baseTip !== undefined && baseTip !== prepared.sha) prLand = reworkedPrLand(prLand);
	// The owner's resume starts its CI wait afresh: the clock and the failure budgets start over.
	if (mode === "button" && prLand !== undefined && isPollStep(prLand))
		prLand = { ...prLand, pushedAt: now, readFails: 0, bounces: 0, mergeReadFails: 0 };
	return {
		kind: "land",
		resume: false,
		sha: prepared.sha,
		baseBranch: prepared.baseBranch,
		repo: prepared.repo,
		prLand,
	};
}

/** Ends a merged PR landing: the task is `done`, its worker and note are closed out and the thread told once. */
export async function finishTaskPrLand(input: {
	row: TaskRow;
	at: { baseBranch: string };
	outcome: Extract<PrLandOutcome, { kind: "landed" }>;
	prLand: LanePrLand;
	transition: (reason: string) => void;
	afterDone: () => Promise<string[]>;
	noteWiki: boolean;
	wikiDone: (lines: string[]) => Promise<void>;
	log: Pick<Logger, "info">;
	tell: (text: string) => void;
}): Promise<TaskLandResult> {
	const { row, at, outcome, prLand, transition, afterDone, noteWiki, wikiDone, log, tell } = input;
	const notes = outcome.cleanup === undefined ? [] : [outcome.cleanup];
	try {
		transition(`코어 반영 ${at.baseBranch} ${outcome.mergedSha.slice(0, 12)} (PR)`);
	} catch (error) {
		notes.push(clip(`원장 done 전이 실패: ${error instanceof Error ? error.message : String(error)}`));
	}
	notes.push(...(await afterDone()));
	if (noteWiki)
		await wikiDone([`${at.baseBranch}에 PR squash 머지 (${outcome.mergedSha.slice(0, 12)})`, `PR ${prLand.url ?? ""}`]);
	const landed: TaskLandResult = {
		state: "landed",
		baseBranch: at.baseBranch,
		sha: outcome.mergedSha,
		pushed: outcome.pushed,
		notes,
	};
	log.info("task_land_landed", { task: row.taskId, mode: "pr", ...landed });
	tell(`${taskLandNote(landed)}${prLand.url === undefined ? "" : ` · ${prLand.url}`}`);
	return landed;
}

/** An `active` task land record at the landing's identity. */
export function activePrLandRecord(
	at: { requestedBy: TaskLandRecord["requestedBy"]; sha: string; baseBranch: string },
	prLand: LanePrLand,
): TaskLandRecord {
	return { mode: "pr", state: "active", requestedBy: at.requestedBy, sha: at.sha, baseBranch: at.baseBranch, prLand };
}

/** A `blocked`/`held` task land record at the landing's identity. */
export function settledPrLandRecord(
	at: { requestedBy: TaskLandRecord["requestedBy"]; sha: string; baseBranch: string },
	state: "blocked" | "held",
	reason: string,
	prLand: LanePrLand,
): TaskLandRecord {
	return { mode: "pr", state, requestedBy: at.requestedBy, sha: at.sha, baseBranch: at.baseBranch, reason, prLand };
}

/** How a TASK PR landing treats merging: owner resume, the repository's autoMerge false, else auto. */
export function allowMergeOf(prLand: LanePrLand | undefined, config: LaneLandRepoConfig): PrAllowMerge {
	return prLand?.mergeApproved ? "owner" : config.autoMerge === false ? false : "auto";
}

/** How many times a base branch that moved on during the re-judgement is merged in again before the gate sends the worker back. */
const REMERGE_MAX = 2;

type Merged = { merged: true } | { conflict: true } | { stop: string } | { tlaNotice: string };

/** `git merge <tracking>` in the worktree (never a rebase); a conflict is aborted, a merged TLA+-covered file re-recorded. */
async function mergeTracking(row: TaskRow, git: GitRunner, tracking: string, run: ProcRunner): Promise<Merged> {
	const merged = await git(["-C", row.worktree, "-c", "commit.gpgsign=false", "merge", "--no-edit", tracking]);
	if (merged.code !== 0) {
		const abort = await git(["-C", row.worktree, "merge", "--abort"]);
		return abort.code === 0 ? { conflict: true } : { stop: `merge --abort 실패: ${failureOf(abort)}` };
	}
	// The base's own change to a TLA+-covered file stales the gate record, not the task's work: re-record when the model holds.
	const refreshed = await refreshTlaCovered(row.worktree, git, run);
	if (refreshed.kind === "stop") return { stop: refreshed.reason };
	return refreshed.kind === "rework" ? { tlaNotice: refreshed.notice } : { merged: true };
}

/** Whether the base commits after the merge-base touch none of the task's files (`docs/tasks` aside); unreadable = they may. */
async function disjoint(git: GitRunner, repo: string, trackingRef: string, sha: string): Promise<boolean> {
	const base = await git(["-C", repo, "merge-base", trackingRef, sha]);
	if (base.code !== 0) return false;
	const names = async (to: string, ...spec: string[]) => {
		const diff = await git(["-C", repo, "diff", "--name-only", base.stdout.trim(), to, "--", ...spec]);
		return diff.code === 0 ? diff.stdout.split("\n").filter((name) => name !== "") : undefined;
	};
	const theirs = await names(trackingRef);
	const ours = await names(sha, ".", ":!docs/tasks");
	return theirs !== undefined && ours !== undefined && !ours.some((name) => theirs.includes(name));
}

/**
 * The first half of a local task's landing: a rewritten base branch's history moved under the task first
 * (`rewriteOntoBase`), then the base branch fetched and merged into the task branch in its worktree (never a rebase; a
 * conflict goes back to the worker), the fixed tip judged again with the diff base of the merge, and a base branch that
 * moved on during that judgement merged in again when it may (설계 A) — else the gate sends the worker back.
 */
export async function prepareLocal(
	task: TaskRow,
	deps: TaskLandDeps,
	tools: PrTools,
	config: LaneLandRepoConfig,
	saved: LanePrLand | undefined,
	log: Pick<Logger, "info">,
	run: ProcRunner = bunRunner,
): Promise<Prepared> {
	let row = task;
	const git = deps.git ?? defaultGit;
	const baseBranch = await baseBranchOf(git, row.repo);
	const refused = await precondition(git, row, baseBranch);
	if (refused !== undefined) return { stop: refused };
	if (baseBranch === undefined) return { stop: "기준 브랜치(origin/HEAD·main·master)가 없음" };
	const remote = config.remote ?? "origin";
	const tracking = `${remote}/${baseBranch}`;
	const trackingRef = `refs/remotes/${tracking}`;
	const fetch = async () => {
		const fetched = await tools.git(["-C", row.repo, "fetch", remote, baseBranch], {
			cwd: row.repo,
			signal: new AbortController().signal,
		});
		if (fetched.code !== 0) throw new Error(`git fetch ${remote} ${baseBranch} 실패: ${failureOf(fetched)}`);
	};
	await fetch();
	const rewrite = await rewriteOntoBase({ row, git, tools, remote, trackingRef, saved, run });
	if (rewrite.kind === "stop") return { stop: rewrite.reason };
	if (rewrite.kind === "rewritten") {
		const { oldBase, newBase, picked } = rewrite;
		deps.ledger.setBaseSha(row.taskId, newBase);
		row = { ...row, baseSha: newBase };
		log.info("task_base_rewritten", { task: row.taskId, oldBase, newBase, picked });
	}
	const tipOf = async () =>
		(await git(["-C", row.repo, "rev-parse", "--verify", "-q", `refs/heads/${row.branch}^{commit}`])).stdout.trim();
	const bounced = (reason: string, notice: string, at: string): Prepared => {
		const prev = saved ?? { branch: row.branch };
		return { rework: { reason, notice, prLand: { ...prev, bounces: (prev.bounces ?? 0) + 1 } }, sha: at, baseBranch };
	};
	const tlaFailed = "기준 브랜치 병합 뒤 TLA+ 모델 검사 실패";
	let sha = await tipOf();
	// The base branch moved on: merged into the task branch in its worktree (never a rebase); a conflict goes back to the worker.
	if (!(await isAncestor(git, row.repo, trackingRef, sha))) {
		const merged = await mergeTracking(row, git, tracking, run);
		if ("stop" in merged) return merged;
		if ("conflict" in merged) {
			const notice = `\`${tracking}\`와 merge 충돌: 같은 브랜치에서 \`git merge ${tracking}\`로 합치고 충돌을 해소한 뒤(rebase·amend·force push 금지) 다시 완료를 알리세요.`;
			return bounced(`\`${tracking}\` merge 충돌`, notice, sha);
		}
		if ("tlaNotice" in merged) return bounced(tlaFailed, merged.tlaNotice, await tipOf());
		sha = await tipOf();
	}
	const base = (await git(["-C", row.repo, "merge-base", trackingRef, sha])).stdout.trim();
	const judged = await rejudge(row, sha, deps, tipOf, base === "" ? undefined : base);
	if (judged !== undefined) return { stop: judged };
	// The base moved on during the judgement: merged in again only when the PR CI's required checks will judge the merged
	// result (the full re-judgement is not run again). Overlap, conflict, no required checks or too many rounds: the
	// judged tip goes to the gate as it is, and the gate sends the worker back as before.
	const from = sha;
	let rounds = 0;
	for (; rounds < REMERGE_MAX; rounds++) {
		await fetch();
		if (await isAncestor(git, row.repo, trackingRef, sha)) break;
		if (!(await disjoint(git, row.repo, trackingRef, sha))) break;
		if ((await requiredChecksOf({ input: { config, repo: row.repo }, deps: { git } }, sha)).length === 0) break;
		const merged = await mergeTracking(row, git, tracking, run);
		if ("stop" in merged) return merged;
		if ("conflict" in merged) break;
		if ("tlaNotice" in merged) return bounced(tlaFailed, merged.tlaNotice, await tipOf());
		sha = await tipOf();
	}
	if (sha !== from) log.info("task_pr_land_remerged", { task: row.taskId, from, to: sha, rounds });
	return { sha, baseBranch, repo: row.repo };
}

/**
 * The commit the integrity read of a task diffs from when the branch carries commits of the base branch (설계 3): the
 * merge-base of the fetched base branch and the branch tip, so the base's own changes are not read as the task's.
 * `undefined` = the task's `baseSha` stands (no pr mode, a branch not built on `baseSha`, nothing of the base in it and
 * no landing yet, or a git that could not answer). Handed to the judgement lazily: one with problems never fetches.
 */
export async function integrityBaseOf(
	config: Pick<JabbuConfig, "lanes" | "recordsRepo" | "dispatchHosts">,
	row: TaskRow,
	tools: PrTools = defaultPrTools,
	address?: RemoteLandEnv["address"],
): Promise<string | undefined> {
	if (row.host !== null) return remoteIntegrityBase({ config, run: undefined, tools, git: defaultGit, address }, row);
	if (row.baseSha === null) return undefined;
	const mode = await landModeOf(config, row.repo);
	const base = mode?.config.mode === "pr" ? await baseBranchOf(defaultGit, row.repo) : undefined;
	if (mode === undefined || base === undefined) return undefined;
	const remote = mode.config.remote ?? "origin";
	const tracking = `refs/remotes/${remote}/${base}`;
	const read = async (...args: string[]) => (await defaultGit(["-C", row.repo, ...args])).stdout.trim();
	const tip = await read("rev-parse", "--verify", "-q", `refs/heads/${row.branch}^{commit}`);
	if (tip === "" || !(await isAncestor(defaultGit, row.repo, row.baseSha, tip).catch(() => false))) return undefined;
	const known = await read("merge-base", tracking, tip);
	if (row.land === null && (known === "" || known === row.baseSha)) return undefined;
	const fetched = await tools.git(["-C", row.repo, "fetch", remote, base], {
		cwd: row.repo,
		signal: new AbortController().signal,
	});
	if (fetched.code !== 0) return undefined;
	return (await read("merge-base", tracking, tip)) || undefined;
}
