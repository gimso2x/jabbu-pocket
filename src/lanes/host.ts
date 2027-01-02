import { existsSync } from "node:fs";
import { dispatchEnv, realProcessRunner } from "../dispatch/omp";
import { NO_REPLACE_ENV } from "../git-safe";
import type { Logger } from "../log";
import type { ProcessRunner } from "../omp/process-runner-types";
import { redactThenClip } from "../redact";
import { SHELL_SAFE_PATH } from "../ref-safety";
import { createBasedWorktree } from "./base-ref";
import { assertBranchSafe } from "./branch";
import { isFullTestArgv } from "./full-test";
import { hiddenOnHost } from "./host-hidden";
import type { LaneRemoval, ShippedWork } from "./lane-tree";
import { hashRegularFile, isFileGuardRejection, readRegularFile } from "./read-regular-file";

/** `deterministic`: a file guard refused the path for good (`isFileGuardRejection`), as opposed to a transient I/O failure. */
type HostResult<T> = { ok: true; value: T } | { ok: false; error: string; deterministic?: true };

const GIT_TIMEOUT_MS = 60_000;
/** A full object name (sha1 or sha256) as `rev-parse` and `log --format=%H` print it. */
export const FULL_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** ssh's own failure code (connection, auth). */
export const SSH_FAILURE = 255;

/** File and git operations of a lane on the bot's own machine. */
export interface LaneHostOps {
	/** Forks `branch` into `worktree` from the repository's `HEAD`, `--no-track`; fails when the branch or path is unusable. */
	createWorktree(input: { repo: string; worktree: string; branch: string }): Promise<HostResult<null>>;
	/**
	 * Removal of a worktree and its branch (a failed registration, a landed or discarded lane); throws when a step fails,
	 * so the caller can say what survived. Resolves to why something was left on purpose (`keepChanges`), if it was.
	 */
	removeWorktree(input: LaneRemoval): Promise<string | undefined>;
	/**
	 * `readFile` as the file's bytes (a `sha256` file check hashes them). Only a regular file is read (a symlink, FIFO
	 * or device is a failure, never a wait) and `within` keeps the read inside that directory.
	 */
	readBytes(path: string, within?: string): Promise<HostResult<Uint8Array | undefined>>;
	/** The sha256 of a regular file, streamed instead of read whole (the evidence verifier's 10 MiB cap, not `readBytes`'s 64 KiB one); `maxBytes` refuses a larger file, never hashes part of it. */
	hashFile?(path: string, within: string, maxBytes?: number): Promise<HostResult<string | undefined>>;
	/**
	 * A `[check: command …]`: `argv` without a shell, cwd `worktree`,
	 * killed after `timeoutMs` or when `signal` aborts. `output` is stdout then stderr. Throws when the host cannot be
	 * reached.
	 */
	runCheck(input: { worktree: string; argv: string[]; timeoutMs: number; signal?: AbortSignal }): Promise<CheckRun>;
	/** The worktree's HEAD commit and whether it is clean (status empty, no flag-hidden edit); throws when git cannot answer. */
	headOf(worktree: string): Promise<{ sha: string; clean: boolean }>;
}

interface CheckRun {
	code: number | null;
	output: string;
	timedOut: boolean;
	/** The output reached the collection cap (`head-tail` keeps both ends; intermediate lines are lost). */
	truncated?: boolean;
}

/** stdout kept of one check: a test runner's summary comes last, so the cap is far above the 64KB default. */
const CHECK_STDOUT_CAP = 8_000_000;

interface LaneHostOptions {
	run?: ProcessRunner;
	/** Logs a step that failed without leaving the lane's tree behind. */
	warn?: Logger["warn"];
	inheritedEnv?: Record<string, string | undefined>;
}

/** Seconds a `[check:]` run may wait for the heavy-run lock beyond its own timeout: expiry then always ends as `timedOut`. */
const HEAVY_RUN_WAIT_SLACK_S = 60;
const HEAVY_RUN = "scripts/heavy-run";

export function sshCommand(sshTarget: string, remote: string[]): string[] {
	return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", sshTarget, ...remote];
}

function assertPath(...paths: string[]): void {
	for (const path of paths)
		if (!SHELL_SAFE_PATH.test(path) || path.includes("..")) throw new Error(`unsafe path: ${path}`);
}

const fail = (error: unknown): { ok: false; error: string } => ({
	ok: false,
	error: error instanceof Error ? error.message : String(error),
});

/** A file read's failure, marked `deterministic` when the file guard refused the path. */
const failRead = (error: unknown): { ok: false; error: string; deterministic?: true } => {
	const failed = fail(error);
	return isFileGuardRejection(failed.error) ? { ...failed, deterministic: true } : failed;
};

export function createLaneHostOps(options: LaneHostOptions = {}): LaneHostOps {
	const run = options.run ?? realProcessRunner;
	// The host's git and the `[check:]` commands judge the lane's commits: both read real objects.
	const env = { ...dispatchEnv(options.inheritedEnv ?? process.env), ...NO_REPLACE_ENV };

	/** One command, stderr folded into stdout so a git error reaches the report. */
	const exec = (argv: string[], timeoutMs: number, stdoutCap?: number) =>
		run(["sh", "-c", 'exec "$@" 2>&1', "sh", ...argv], { timeoutMs, env, stdoutCap });
	const unreachable = (result: { code: number | null; timedOut: boolean }): boolean =>
		result.timedOut || result.code === null;
	/** A removal step that fails throws unless the target is already gone: `there` says whether it still stands — a retry after the first attempt (lane-land (d)/(g)) leaves it gone. */
	const mustRemove = async (cmd: string[], what: string, there: () => Promise<boolean>, timeout = GIT_TIMEOUT_MS) => {
		const r = await exec(cmd, timeout);
		if ((r.timedOut || r.code !== 0) && (await there())) throw new Error(`${what} 제거 실패: ${unreachableReason(r)}`);
	};
	/** The command's own report: stderr when it has any, else stdout. */
	const unreachableReason = (result: { stdout: string; stderr?: string }): string =>
		redactThenClip(result.stderr?.trim() || result.stdout.trim(), 120);
	return {
		async createWorktree(input) {
			assertPath(input.repo, input.worktree);
			return createBasedWorktree((argv) => exec(argv, GIT_TIMEOUT_MS), input);
		},

		async removeWorktree({ repo, worktree, branch, keepChanges }) {
			assertPath(repo, worktree);
			assertBranchSafe(branch);
			// A read-only dir inside stops `worktree remove` halfway (`.git` gone, tree left): restore u+w first — best-effort, since a worktree already gone fails chmod and the git steps below report the real outcome.
			await exec(["chmod", "-R", "u+w", "--", worktree], GIT_TIMEOUT_MS);
			const git = (...args: string[]) => exec(["git", "-C", repo, ...args], GIT_TIMEOUT_MS);
			const listed = async () =>
				(await git("worktree", "list", "--porcelain")).stdout.includes(`worktree ${worktree}\n`);
			const branched = async () => (await git("rev-parse", "--verify", "-q", `refs/heads/${branch}`)).code === 0;
			/** The commit a ref or HEAD is at; `undefined`: there is none. Anything git could not answer throws. */
			const commitAt = async (dir: string, ref: string) => {
				const read = await exec(["git", "-C", dir, "rev-parse", "--verify", "-q", ref], GIT_TIMEOUT_MS);
				const sha = read.stdout.trim();
				if (read.code === 0 && FULL_HASH.test(sha)) return sha;
				if (read.code === 1 && sha === "") return undefined;
				throw new Error(`${ref} 읽기 실패: ${unreachableReason(read)}`);
			};
			/** Also a commit one of them was made on: a claim on a detached HEAD is past the lane's branch. */
			const isShipped = async (sha: string, { commits, baseBranch }: ShippedWork) => {
				if (commits.includes(sha)) return true;
				for (const into of baseBranch === undefined ? commits : [`refs/heads/${baseBranch}`, ...commits])
					if ((await git("merge-base", "--is-ancestor", sha, into)).code === 0) return true;
				return false;
			};
			const ref = `refs/heads/${branch}`;
			if (keepChanges) {
				const heads = [await commitAt(repo, ref)];
				if (existsSync(worktree) && (await listed())) heads.push(await commitAt(worktree, "HEAD"));
				for (const sha of heads)
					if (sha !== undefined && !(await isShipped(sha, keepChanges)))
						return `브랜치에 새 커밋이 있어 남겼습니다: ${sha.slice(0, 12)} (worktree ${worktree}, 브랜치 ${branch})`;
			}
			const force = ["git", "-C", repo, "worktree", "remove", "--force", worktree];
			// `LC_ALL=C` for the refusal read below; a repository's `status.showUntrackedFiles=no` must not hide a new file.
			const asking = ["env", "LC_ALL=C", "git", "-C", repo, "-c", "status.showUntrackedFiles=all"];
			const asked = keepChanges ? await exec([...asking, "worktree", "remove", worktree], GIT_TIMEOUT_MS) : undefined;
			// Git removes a worktree with submodules only by force, clean or not.
			if (asked === undefined || asked.stdout.includes("containing submodules"))
				await mustRemove(force, worktree, listed);
			else if (asked.code !== 0 && (await listed()))
				throw new Error(`${worktree} 제거 실패: ${unreachableReason(asked)}`);
			if (keepChanges === undefined) {
				await mustRemove(["git", "-C", repo, "branch", "-D", branch], branch, branched);
				return undefined;
			}
			// `branch -D` deletes whatever the branch is at by then: only the commit judged here goes.
			const tip = await commitAt(repo, ref);
			if (tip !== undefined) {
				const kept = `브랜치에 새 커밋이 있어 남겼습니다: 브랜치 ${branch}`;
				if (!(await isShipped(tip, keepChanges))) return kept;
				const worktrees = await git("worktree", "list", "--porcelain");
				if (worktrees.code !== 0) throw new Error(`worktree list 실패: ${unreachableReason(worktrees)}`);
				if (worktrees.stdout.split("\n").includes(`branch ${ref}`))
					return `다른 worktree가 쓰고 있어 남겼습니다: 브랜치 ${branch}`;
				const gone = await git("update-ref", "--no-deref", "-d", ref, tip);
				const now = gone.code === 0 ? undefined : await commitAt(repo, ref);
				if (now === tip) throw new Error(`${branch} 제거 실패: ${unreachableReason(gone)}`);
				if (now !== undefined) return kept;
			}
			// What `branch -D` also drops; a branch without settings has no such section.
			const section = [
				"env",
				"LC_ALL=C",
				"git",
				"-C",
				repo,
				"config",
				"--local",
				"--remove-section",
				`branch.${branch}`,
			];
			const cleared = await exec(section, GIT_TIMEOUT_MS);
			if (cleared.code !== 0 && !cleared.stdout.includes("no such section"))
				options.warn?.("lane_branch_config_left", { branch, error: unreachableReason(cleared) });
			return undefined;
		},

		async readBytes(path, within) {
			assertPath(path);
			return readRegularFile(path, within).then((bytes) => ({ ok: true as const, value: bytes }), failRead);
		},

		async hashFile(path, within, maxBytes) {
			assertPath(path);
			return hashRegularFile(path, within, maxBytes).then((value) => ({ ok: true as const, value }), fail);
		},

		async runCheck({ worktree, argv, timeoutMs, signal }) {
			assertPath(worktree);
			const stop = signal === undefined ? {} : { signal };
			// A whole-suite run queues on the host's heavy-run lock, but only where the worktree has the runner (a repository
			// without it, or an old commit such as proven-red's parent, runs as before). The wait ends after the check's own
			// timeout, so a spent wait is always `timedOut` (inconclusive), never an exit 75 cached as the check's result.
			const queued = isFullTestArgv(argv)
				? [HEAVY_RUN, "--max-wait", String(Math.ceil(timeoutMs / 1000) + HEAVY_RUN_WAIT_SLACK_S), "--", ...argv]
				: undefined;
			const result = await run(queued !== undefined && existsSync(`${worktree}/${HEAVY_RUN}`) ? queued : argv, {
				cwd: worktree,
				timeoutMs,
				env,
				stdoutCap: CHECK_STDOUT_CAP,
				stdoutMode: "head-tail",
				...stop,
			});
			const output = [result.stdout, result.stderr ?? ""].filter((part) => part.trim() !== "").join("\n");
			return {
				code: result.code,
				output,
				timedOut: result.timedOut,
				...(result.truncated === true || result.stdout.length >= CHECK_STDOUT_CAP ? { truncated: true as const } : {}),
			};
		},

		async headOf(worktree) {
			assertPath(worktree);
			const git = async (...args: string[]) => {
				const result = await exec(["git", "-C", worktree, ...args], GIT_TIMEOUT_MS);
				if (unreachable(result)) throw new Error(`cannot read HEAD of ${worktree}: host unreachable`);
				if (result.code !== 0)
					throw new Error(
						`cannot read HEAD of ${worktree}: git ${args[0]} failed: ${redactThenClip(result.stdout.trim(), 160)}`,
					);
				return result.stdout.trim();
			};
			// One call reads both: porcelain-v2 `--branch` heads the status with `# branch.oid <HEAD>`. An unborn HEAD,
			// or a host git without these options, takes the two reads below (their errors are the ones reported).
			const both = await exec(
				["git", "-C", worktree, "status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=all"],
				GIT_TIMEOUT_MS,
			);
			if (unreachable(both)) throw new Error(`cannot read HEAD of ${worktree}: host unreachable`);
			const lines = both.stdout.split("\n").filter((line) => line !== "");
			const oid = lines.find((line) => line.startsWith("# branch.oid "))?.slice("# branch.oid ".length);
			if (both.code === 0 && oid !== undefined && FULL_HASH.test(oid)) {
				// Anything but the `# branch.*` headers (a change, or a warning folded in from stderr) is not clean.
				const dirty = lines.some((line) => !line.startsWith("# branch."));
				return { sha: oid, clean: !dirty && !(await hiddenOnHost(exec, worktree, GIT_TIMEOUT_MS)) };
			}
			const sha = await git("rev-parse", "HEAD");
			if (!FULL_HASH.test(sha)) throw new Error(`cannot read HEAD of ${worktree}: ${redactThenClip(sha, 80)}`);
			const status = await git("status", "--porcelain", "--untracked-files=all");
			return { sha, clean: status === "" && !(await hiddenOnHost(exec, worktree, GIT_TIMEOUT_MS)) };
		},
	};
}
