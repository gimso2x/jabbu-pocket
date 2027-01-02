import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { killTree } from "../core/terminate-tree";
import {
	extractGitStatusRepoDir,
	LOCAL_GIT_READ_ARGS,
	LOCAL_GIT_READ_ENV,
	NO_REPLACE_ENV,
	parseRepoFilterOverrides,
	STATUS_FILTER_CONFIG_PATTERN,
} from "../git-safe";
import { buildChildEnv, buildScrubbedChildEnv } from "../omp/env";
import { hiddenChanges } from "./hidden-changes";

export interface ClaimEvidence {
	repo: string;
	commit: string;
	summary: string;
}

export type VerifyResult = { ok: true; sha: string } | { ok: false; reasons: string[] };

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs `git <args>`; rejects only when git itself cannot run (missing binary, timeout). */
export type GitRunner = (args: string[]) => Promise<GitResult>;

/** The check could not be completed (git missing, timeout): the claim stays pending instead of being judged. */
export class VerifyUnavailableError extends Error {
	constructor(detail: string) {
		super(`verification unavailable: ${detail}`);
		this.name = "VerifyUnavailableError";
	}
}

const GIT_TIMEOUT_MS = 30_000;
/** Commit ids and refs only: never an option (`--upload-pack=...`) or a path. */
export const COMMIT_ARG = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const PLACEHOLDER_SUMMARY = /^(?:todo|tbd|wip|fixme|xxx|placeholder|n\/?a|none|null|undefined)$/i;

function checkClaimSummary(summary: string): string | undefined {
	const trimmed = summary.trim();
	const core = trimmed.replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "");
	if (!/[\p{L}\p{N}]/u.test(core) || PLACEHOLDER_SUMMARY.test(core)) {
		return "summary_placeholder: 완료 요약이 비어 있거나 자리표시자입니다 — 실제 결과·변경·증거를 적어 다시 주장하세요";
	}
	return undefined;
}

/** Parent env minus bot secrets (`buildChildEnv`, plus credentials for local read-only git) and any `GIT_*` that could redirect git to another repository. */
function gitEnv(localReadOnly = false): Record<string, string> {
	const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	const build = localReadOnly ? buildScrubbedChildEnv : buildChildEnv;
	return build(
		{
			...NO_REPLACE_ENV,
			GIT_OPTIONAL_LOCKS: "0",
			GIT_TERMINAL_PROMPT: "0",
			LC_ALL: "C",
			...(localReadOnly ? LOCAL_GIT_READ_ENV : {}),
		},
		inherited,
	);
}

/** Git printed more than the runner's `stdoutCap`: it is stopped and its output is not read further. */
export class GitOutputCapError extends VerifyUnavailableError {
	constructor(cap: number) {
		super(`git output is larger than ${cap} bytes`);
		this.name = "GitOutputCapError";
	}
}

export interface GitRunnerOptions {
	/** Block lazy remote fetches and repository-configured `git status` filter drivers. Do not set for push/fetch. */
	localReadOnly?: boolean;
}

async function spawnGit(
	argv: readonly string[],
	timeoutMs: number,
	stdoutCap: number,
	localReadOnly: boolean,
): Promise<GitResult> {
	let timer: Timer | undefined;
	let group: number | undefined;
	try {
		const proc = Bun.spawn(["git", ...LOCAL_GIT_READ_ARGS, ...argv], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			// Its own process group: a timeout ends git and what it started (an external diff, a textconv, a hook) too,
			// which would otherwise hold the pipes open past the deadline (qa-d M-3).
			detached: true,
			// `git status` must not rewrite the index of a repository somebody is working in.
			env: gitEnv(localReadOnly),
		});
		const out = proc.stdout.getReader();
		const err = proc.stderr.getReader();
		group = proc.pid;
		const timedOut = Promise.withResolvers<never>();
		timer = setTimeout(() => {
			killTree(proc.pid, "SIGKILL");
			for (const reader of [out, err]) reader.cancel().catch(() => undefined);
			timedOut.reject(new Error(`git timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		const [stdout, stderr, code] = await Promise.race([
			Promise.all([readText(out, stdoutCap), readText(err, stdoutCap), proc.exited]),
			timedOut.promise,
		]);
		if (proc.signalCode !== null) throw new Error(`git killed by ${proc.signalCode}`);
		return { code, stdout, stderr };
	} catch (error) {
		if (error instanceof GitOutputCapError) {
			if (group !== undefined) killTree(group, "SIGKILL");
			throw error;
		}
		throw new VerifyUnavailableError(error instanceof Error ? error.message : String(error));
	} finally {
		clearTimeout(timer);
	}
}

/**
 * A `GitRunner` that gives each git call `timeoutMs` (a push to a remote needs longer than a local query). With
 * `stdoutCap`, a call whose stdout or stderr grows past that many bytes is killed and rejects with `GitOutputCapError`.
 */
export const gitRunner =
	(timeoutMs: number, stdoutCap = Number.POSITIVE_INFINITY, options?: GitRunnerOptions): GitRunner =>
	async (args) => {
		const localReadOnly = options?.localReadOnly === true;
		let extraOverrides: string[] = [];
		if (localReadOnly) {
			const statusRepoDir = extractGitStatusRepoDir(args);
			if (statusRepoDir !== undefined) {
				const cfg = await spawnGit(
					["-C", statusRepoDir, "config", "--show-scope", "-z", "--get-regexp", STATUS_FILTER_CONFIG_PATTERN],
					timeoutMs,
					stdoutCap,
					true,
				);
				if (cfg.code === 0) {
					const parsed = parseRepoFilterOverrides(cfg.stdout);
					if ("error" in parsed) throw new VerifyUnavailableError(parsed.error);
					extraOverrides = parsed;
				} else if (cfg.code !== 1) {
					throw new VerifyUnavailableError(`git config for status failed: ${failureLine(cfg)}`);
				}
			}
		}
		return spawnGit([...extraOverrides, ...args], timeoutMs, stdoutCap, localReadOnly);
	};

/** All of a pipe as text; a cancelled reader ends it early with what was read; more than `cap` bytes throws. */
async function readText(
	reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
	cap = Number.POSITIVE_INFINITY,
): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		bytes += value?.byteLength ?? 0;
		if (bytes > cap) throw new GitOutputCapError(cap);
		text += decoder.decode(value, { stream: true });
	}
}

export const defaultGit: GitRunner = gitRunner(GIT_TIMEOUT_MS);
/** Local read-only runner: blocks lazy fetches and repository-configured `git status` filters. */
export const localReadGit: GitRunner = gitRunner(GIT_TIMEOUT_MS, Number.POSITIVE_INFINITY, { localReadOnly: true });

export const SHA_PATTERN = /^[0-9a-f]{40,64}$/;

/** A real directory path on the bot's own fs, `undefined` when missing or not a directory. */
function realDir(path: string): string | undefined {
	try {
		const real = realpathSync(path);
		return statSync(real).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
}

/** A claim names its repository by absolute path; only an existing directory is worth asking git about. */
export function checkRepoPath(repo: string): { real: string } | { problem: string } {
	if (!isAbsolute(repo)) return { problem: `repo must be an absolute path: ${repo}` };
	const real = realDir(repo);
	return real === undefined ? { problem: `repo does not exist: ${repo}` } : { real };
}

/** Real path of the repository top level containing `dir`; undefined when `dir` is not inside a work tree. */
export async function topLevel(dir: string, git: GitRunner): Promise<string | undefined> {
	const result = await git(["-C", dir, "rev-parse", "--show-toplevel"]);
	if (result.code !== 0) return undefined;
	return realDir(result.stdout.trim());
}

/** The most directories `nestedRepos` looks into; a tree bigger than this is read no further. */
const NESTED_SCAN_MAX_DIRS = 20_000;

/**
 * Directories under `top` that hold a `.git` of their own and are not a submodule the outer repository records (a
 * `160000` entry): a repository made inside the work tree hides its edits from the outer `status` and `diff`. The
 * walk never follows a symlink, skips `top`'s own `.git` and `node_modules`, and stops after `NESTED_SCAN_MAX_DIRS`
 * directories. Paths are relative to `top`; `{ failed }` when git cannot list the recorded submodules.
 */
export async function nestedRepos(top: string, git: GitRunner): Promise<string[] | { failed: string }> {
	const found: string[] = [];
	const pending = [""];
	let looked = 0;
	while (pending.length > 0 && looked < NESTED_SCAN_MAX_DIRS) {
		const rel = pending.pop() as string;
		looked += 1;
		let entries: string[];
		try {
			entries = readdirSync(join(top, rel));
		} catch {
			continue;
		}
		if (rel !== "" && entries.includes(".git")) {
			found.push(rel);
			continue;
		}
		for (const name of entries) {
			if (name === ".git" || name === "node_modules") continue;
			const path = join(rel, name);
			try {
				if (lstatSync(join(top, path)).isDirectory()) pending.push(path);
			} catch {
				// vanished while walking: nothing there to hide in
			}
		}
	}
	if (found.length === 0) return found;
	// Only the found paths, never the whole index of a large repository.
	const listed = await git(["-C", top, "--literal-pathspecs", "ls-files", "-s", "-z", "--", ...found]);
	if (listed.code !== 0) return { failed: `git ls-files failed in ${top}: ${failureLine(listed)}` };
	const submodules = new Set(
		listed.stdout
			.split("\0")
			.filter((entry) => entry.startsWith("160000 "))
			.map((entry) => entry.slice(entry.indexOf("\t") + 1)),
	);
	return found.filter((rel) => !submodules.has(rel)).sort();
}

/** What one `revParseBatch` call answered: the work tree top as `topLevel` gives it (when asked) and each name's full id. */
export interface RevParseBatch {
	top: string | undefined;
	ids: ReadonlyMap<string, string>;
}

/**
 * Several lookups in `dir` with one `git rev-parse [--show-toplevel] <revs…> --` (the `--` makes each a revision,
 * never a path). `undefined` unless every one resolves: the caller then asks git one name at a time as before, so a
 * name that does not resolve is reported exactly as it always was. A git that cannot run rejects, as a single call would.
 */
export async function revParseBatch(
	git: GitRunner,
	dir: string,
	revs: readonly string[],
	withTop: boolean,
): Promise<RevParseBatch | undefined> {
	const top = withTop ? ["--show-toplevel"] : [];
	const result = await git(["-C", dir, "rev-parse", ...top, ...revs, "--"]);
	if (result.code !== 0) return undefined;
	const lines = result.stdout.split("\n");
	const topDir = withTop ? realDir((lines.shift() ?? "").trim()) : undefined;
	const ids = new Map<string, string>();
	for (const [index, rev] of revs.entries()) {
		const id = lines[index] ?? "";
		if (!SHA_PATTERN.test(id)) return undefined;
		ids.set(rev, id);
	}
	return lines[revs.length] === "--" ? { top: topDir, ids } : undefined;
}

/** `git(args)`, the single lookup of `rev`, unless `batch` already resolved it: then what git prints for it alone. */
export async function batchedOr(
	batch: RevParseBatch | undefined,
	rev: string,
	git: GitRunner,
	args: string[],
): Promise<GitResult> {
	const id = batch?.ids.get(rev);
	return id === undefined ? git(args) : { code: 0, stdout: `${id}\n`, stderr: "" };
}

/**
 * `topLevel` of a claim's repository (`claimedReal`, a real path) next to the lane cwd's `laneTop`: a claim naming the
 * lane cwd's own directory has that top level, so git is asked only for another directory.
 */
export function claimedTopLevel(
	claimedReal: string,
	laneCwd: string,
	laneTop: string,
	git: GitRunner,
): Promise<string | undefined> {
	return realDir(laneCwd) === claimedReal ? Promise.resolve(laneTop) : topLevel(claimedReal, git);
}

/** `origin/<baseBranch>`'s commit as git answers: exit 1 when there is no such tracking ref. */
export const originTip = (git: GitRunner, repo: string, baseBranch: string): Promise<GitResult> =>
	git(["-C", repo, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}^{commit}`]);

/**
 * Where `tip` forked from `baseBranch`, what a lane's changes are read from: the merge-base of `tip` with the base's
 * local and `origin` tips (when tracked), whichever is further along. Lanes land by PR, so the local base lags; where
 * neither merge-base contains the other (the lane holds unpushed local commits and merged `origin`) it is `origin`'s,
 * what a pull request into it carries — `git merge-base <tip> <local> <origin>` would pick either. A git failure is
 * answered as git gave it.
 */
export async function forkPoint(git: GitRunner, repo: string, baseBranch: string, tip: string): Promise<GitResult> {
	const origin = await originTip(git, repo, baseBranch);
	if (origin.code !== 0 && origin.code !== 1) return origin;
	const near = await git(["-C", repo, "merge-base", `refs/heads/${baseBranch}`, tip]);
	if (origin.code !== 0 || near.code !== 0) return near;
	const far = await git(["-C", repo, "merge-base", origin.stdout.trim(), tip]);
	if (far.code !== 0 || far.stdout.trim() === near.stdout.trim()) return far;
	const older = await git(["-C", repo, "merge-base", "--is-ancestor", far.stdout.trim(), near.stdout.trim()]);
	if (older.code === 0) return near;
	return older.code === 1 ? far : older;
}

/** HEAD of the lane cwd's repository when the lane starts; undefined when there is no repository or no commit yet. */
export async function resolveBaseSha(laneCwd: string, git: GitRunner = localReadGit): Promise<string | undefined> {
	// One call: the work tree's top level (none: not inside a work tree) and its HEAD commit (none: no commit yet).
	const result = await git(["-C", laneCwd, "rev-parse", "--show-toplevel", "--verify", "HEAD^{commit}"]);
	const [top = "", sha = ""] = result.stdout.trim().split("\n");
	return result.code === 0 && realDir(top) !== undefined && SHA_PATTERN.test(sha) ? sha : undefined;
}

/**
 * Checks a done claim with git itself, never with the lane's word. Only the top-level repository of the lane cwd is
 * ever inspected: a claimed `repo` whose top level differs (a nested repository, a repository above a nested cwd, a
 * foreign path) is refused as `repo_mismatch`. On that top level the working tree must be clean
 * (`status --porcelain` prints nothing) and `commit` must exist, be reachable from HEAD and be new since the lane
 * started (`baseSha`): the starting commit itself, or one that does not descend from it, is `no_new_commit`.
 * With the lane's `baseBranch`, a commit already in that branch (no work on top of it) is `no_new_commit` too, and one
 * that does not descend from `baseSha` still passes when it has commits above its merge-base with the branch (the lane
 * rebased after `!reopen`, so the earlier claim it started from was rewritten).
 * Every failed check contributes one reason. Returns the full sha on success.
 */
export async function verifyClaim(
	evidence: ClaimEvidence,
	laneCwd: string,
	baseSha?: string,
	baseBranch?: string,
	git: GitRunner = localReadGit,
): Promise<VerifyResult> {
	const claimed = checkRepoPath(evidence.repo);
	if ("problem" in claimed) return { ok: false, reasons: [claimed.problem] };
	if (!COMMIT_ARG.test(evidence.commit))
		return { ok: false, reasons: [`commit is not a valid commit id: ${evidence.commit.slice(0, 80)}`] };
	const commitRev = `${evidence.commit}^{commit}`;
	const baseRev = baseSha !== undefined && baseBranch !== undefined ? `refs/heads/${baseBranch}^{commit}` : undefined;
	// The top level and every name resolved below in one call; when any of them does not resolve, each is asked alone.
	const batch = await revParseBatch(git, laneCwd, [commitRev, "HEAD^{commit}", ...(baseRev ? [baseRev] : [])], true);
	const top = batch === undefined ? await topLevel(laneCwd, git) : batch.top;
	if (top === undefined) return { ok: false, reasons: [`lane project ${laneCwd} is not inside a git repository`] };
	if ((await claimedTopLevel(claimed.real, laneCwd, top, git)) !== top)
		return { ok: false, reasons: [`repo_mismatch: ${evidence.repo} is not the lane project's repository (${top})`] };
	const reasons: string[] = [];

	const summaryProblem = checkClaimSummary(evidence.summary);
	if (summaryProblem !== undefined) reasons.push(summaryProblem);

	const nested = await nestedRepos(top, git);
	if ("failed" in nested) reasons.push(nested.failed);
	else if (nested.length > 0) {
		reasons.push(
			`nested_repo: ${nested.slice(0, 10).join("; ")}${nested.length > 10 ? "; ..." : ""} in ${top} has its own .git, so its changes are not in the lane project's status; remove it`,
		);
	}

	const status = await git(["-C", top, "status", "--porcelain", "--untracked-files=all"]);
	if (status.code !== 0) {
		reasons.push(`git status failed in ${top}: ${status.stderr.trim().split("\n")[0] || `exit ${status.code}`}`);
	} else if (status.stdout.trim() !== "") {
		const files = status.stdout.trim().split("\n");
		const shown = files.slice(0, 10).join("; ");
		reasons.push(
			`uncommitted changes in ${top} (${files.length} path${files.length === 1 ? "" : "s"}): ${shown}${files.length > 10 ? "; ..." : ""}`,
		);
	}
	const hidden = await hiddenChanges(git, top);
	if ("failed" in hidden) reasons.push(hidden.failed);
	else if (hidden.length > 0) {
		reasons.push(
			`status가 숨긴 변경(assume-unchanged/skip-worktree) in ${top} (${hidden.length} path${hidden.length === 1 ? "" : "s"}): ${hidden.slice(0, 10).join("; ")}`,
		);
	}

	// One call proves the commit exists and resolves it: peeling to `^{commit}` reads the object.
	const resolved = await batchedOr(batch, commitRev, git, ["-C", top, "rev-parse", "--verify", "--quiet", commitRev]);
	if (resolved.code !== 0) reasons.push(`commit ${evidence.commit} does not exist in ${top}`);

	if (reasons.length > 0) return { ok: false, reasons };
	const sha = resolved.stdout.trim();
	if (!SHA_PATTERN.test(sha)) return { ok: false, reasons: [`cannot resolve commit ${evidence.commit} in ${top}`] };

	const head = await batchedOr(batch, "HEAD^{commit}", git, ["-C", top, "rev-parse", "--verify", "HEAD^{commit}"]);
	const headSha = head.stdout.trim();
	const reachable = sha === headSha ? { code: 0 } : await git(["-C", top, "merge-base", "--is-ancestor", sha, "HEAD"]);
	if (reachable.code === 1) reasons.push(`no_new_commit: commit ${sha} is not reachable from HEAD of ${top}`);
	else if (reachable.code !== 0) reasons.push(`cannot check that commit ${sha} is reachable from HEAD of ${top}`);
	else {
		if (head.code !== 0 || !SHA_PATTERN.test(headSha)) reasons.push(`cannot resolve HEAD in ${top}`);
		else if (sha !== headSha)
			reasons.push(`HEAD가 클레임 커밋이 아님: worktree HEAD ${headSha}, 클레임 ${sha} — HEAD로 다시 주장하세요`);
		if (baseSha !== undefined) {
			const reason =
				sha === baseSha
					? `no_new_commit: commit ${sha} is the commit the lane started from; commit your work first`
					: await newWorkProblem(git, top, sha, baseSha, baseBranch, batch);
			if (reason !== undefined) reasons.push(reason);
		}
	}
	return reasons.length > 0 ? { ok: false, reasons } : { ok: true, sha };
}

interface FailureLineOptions {
	/** A line matching this names the failure (default: rejected/error/fatal/denied). */
	telling?: RegExp;
	/** Most characters kept (default 200). */
	max?: number;
	/** Rewrites stderr+stdout before it is split into lines (a redactor). */
	mask?: (text: string) => string;
}

/**
 * The line of a failed call worth showing: the first trimmed, non-empty line of stderr then stdout that matches
 * `telling`, else the first non-empty one, else `exit <code>` — the one helper every git/gh failure message uses.
 */
export function failureLine(
	result: GitResult,
	{ telling = /rejected|error|fatal|denied/i, max = 200, mask }: FailureLineOptions = {},
): string {
	const text = `${result.stderr}\n${result.stdout}`;
	const lines = (mask === undefined ? text : mask(text))
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	return (lines.find((line) => telling.test(line)) ?? lines[0] ?? `exit ${result.code}`).slice(0, max);
}

/** Why `sha` (not `baseSha` itself) is not new work of the lane; `undefined` = it is. */
async function newWorkProblem(
	git: GitRunner,
	top: string,
	sha: string,
	baseSha: string,
	baseBranch: string | undefined,
	batch: RevParseBatch | undefined,
): Promise<string | undefined> {
	const notDescending = `no_new_commit: commit ${sha} does not descend from the lane's starting commit ${baseSha}`;
	if (baseBranch === undefined) {
		return (await git(["-C", top, "merge-base", "--is-ancestor", baseSha, sha])).code === 1 ? notDescending : undefined;
	}
	const baseRef = `refs/heads/${baseBranch}`;
	const baseRev = `${baseRef}^{commit}`;
	const base = await batchedOr(batch, baseRev, git, ["-C", top, "rev-parse", "--verify", "-q", baseRev]);
	const baseRead = base.code === 0;
	if (baseRead && (await git(["-C", top, "merge-base", "--is-ancestor", sha, baseRef])).code === 0) {
		return `no_new_commit: commit ${sha} is already in ${baseBranch} (no new commit on top of it); commit your work first`;
	}
	if ((await git(["-C", top, "merge-base", "--is-ancestor", baseSha, sha])).code !== 1) return undefined;
	if (!baseRead) return `${notDescending}, and ${baseBranch} could not be read to judge a rebase`;
	const mergeBase = await git(["-C", top, "merge-base", baseRef, sha]);
	if (mergeBase.code !== 0) return `${notDescending} nor shares history with ${baseBranch}`;
	const count = await git(["-C", top, "rev-list", "--count", `${mergeBase.stdout.trim()}..${sha}`]);
	if (count.code !== 0) return `${notDescending}, and its commits above ${baseBranch} could not be counted`;
	return Number(count.stdout.trim()) >= 1 ? undefined : `${notDescending} and has no commit above ${baseBranch}`;
}
