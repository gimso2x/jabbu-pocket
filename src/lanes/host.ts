import { existsSync } from "node:fs";
import { sep } from "node:path";
import { dispatchEnv, isSshErrorText, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import type { ProcessRunner } from "../omp/process-runner-types";
import { redactThenClip } from "../redact";
import { TASK_PATH_PATTERN } from "../ref-safety";
import { createBasedWorktree } from "./base-ref";
import { assertBranchSafe } from "./branch";
import { isFullTestArgv } from "./full-test";
import { hashFileOf } from "./host-hash";
import { hiddenOnHost } from "./host-hidden";
import { isFileGuardRejection, readRegularFile } from "./read-regular-file";
import { parseRemoteRead, remoteReadArgv } from "./remote-file-io";

/** `deterministic`: a file guard refused the path for good (`isFileGuardRejection`), as opposed to a transient I/O or ssh failure. */
type HostResult<T> = { ok: true; value: T } | { ok: false; error: string; deterministic?: true };

const GIT_TIMEOUT_MS = 60_000;
const IO_TIMEOUT_MS = 20_000;
/** A full object name (sha1 or sha256) as `rev-parse` and `log --format=%H` print it. */
export const FULL_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** ssh's own failure code (connection, auth). A remote command can also exit 255, so `runCheck` and the simple
 * offload only read a 255 as an ssh failure when the stderr carries ssh's own error text (`isSshErrorText`). */
export const SSH_FAILURE = 255;

/** File and git operations of a lane on one machine (the bot's own, or a `dispatchHosts` entry over ssh). */
export interface TaskHostOps {
	/** Forks `branch` into `worktree` from the repository's `HEAD`, `--no-track`; fails when the branch or path is unusable. */
	createWorktree(input: { repo: string; worktree: string; branch: string }): Promise<HostResult<null>>;
	/** Removal of a worktree and its branch (a failed registration, a landed or discarded lane); throws when a step fails, so the caller can say what survived. */
	removeWorktree(input: { repo: string; worktree: string; branch: string }): Promise<void>;
	/**
	 * `readFile` as the file's bytes (a `sha256` file check hashes them); over ssh they travel as base64. On the local host only
	 * a regular file is read (a symlink, FIFO or device is a failure, never a wait) and `within` keeps the read inside
	 * that directory (over ssh it is checked textually: `..` is refused by the path check).
	 */
	readBytes(path: string, within?: string): Promise<HostResult<Uint8Array | undefined>>;
	/** The sha256 of a regular file, hashed where it lives instead of pulled over ssh (see `hashFileOf`). */
	hashFile?(path: string, within: string, maxBytes?: number): Promise<HostResult<string | undefined>>;
	/**
	 * A `[check: command …]`: `argv` without a shell, cwd `worktree` (ssh: `cd` then each argument single-quoted),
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
	/** The output reached the collection cap: what follows the kept head is lost. */
	truncated?: boolean;
}

/** stdout kept of one check: a test runner's summary comes last, so the cap is far above the 64KB default. */
const CHECK_STDOUT_CAP = 8_000_000;

interface TaskHostOptions {
	/** ssh target; absent = the bot's own machine. */
	sshTarget?: string;
	run?: ProcessRunner;
	inheritedEnv?: Record<string, string | undefined>;
}

/** Seconds a `[check:]` run may wait for the heavy-run lock beyond its own timeout: expiry then always ends as `timedOut`. */
const HEAVY_RUN_WAIT_SLACK_S = 60;
const HEAVY_RUN = "scripts/heavy-run";
/** PATH a remote `[check:]` line exports first; double quotes so the remote shell expands `$HOME`/`$PATH`. */
const REMOTE_CHECK_PATH = 'PATH="$HOME/.local/bin:$PATH"';

export function sshCommand(sshTarget: string, remote: string[]): string[] {
	return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", sshTarget, ...remote];
}

function assertPath(...paths: string[]): void {
	for (const path of paths)
		if (!TASK_PATH_PATTERN.test(path) || path.includes("..")) throw new Error(`unsafe path: ${path}`);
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

export function createTaskHostOps(options: TaskHostOptions = {}): TaskHostOps {
	const run = options.run ?? realProcessRunner;
	const { sshTarget } = options;
	const env = dispatchEnv(options.inheritedEnv ?? process.env);

	/** One command on the host, stderr folded into stdout so a git error reaches the report. */
	const exec = (argv: string[], timeoutMs: number, stdoutCap?: number) =>
		sshTarget === undefined
			? run(["sh", "-c", 'exec "$@" 2>&1', "sh", ...argv], { timeoutMs, env, stdoutCap })
			: run(sshCommand(sshTarget, [...argv.map(remoteShellQuote), "2>&1"]), { timeoutMs, stdoutCap });
	const unreachable = (result: { code: number | null; timedOut: boolean }): boolean =>
		result.timedOut || result.code === null || (sshTarget !== undefined && result.code === SSH_FAILURE);
	/** A removal step that fails throws unless the target is already gone: `there` says whether it still stands — a retry after the first attempt (lane-land (d)/(g)) leaves it gone. */
	const mustRemove = async (cmd: string[], what: string, there: () => Promise<boolean>, timeout = GIT_TIMEOUT_MS) => {
		const r = await exec(cmd, timeout);
		if ((r.timedOut || r.code !== 0) && (await there())) throw new Error(`${what} 제거 실패: ${unreachableReason(r)}`);
	};
	/** ssh writes its own connection errors to stderr; the remote command's output is on stdout. */
	const unreachableReason = (result: { stdout: string; stderr?: string }): string =>
		redactThenClip(result.stderr?.trim() || result.stdout.trim(), 120);
	/** One ssh step that reads a remote file without following links (guard + open are atomic: `REMOTE_READ_PROGRAM`). */
	const remoteRead = async (target: string, path: string, argv: string[]): Promise<HostResult<Buffer | undefined>> => {
		const result = await run(sshCommand(target, argv), { timeoutMs: IO_TIMEOUT_MS });
		if (unreachable(result)) return { ok: false, error: `host unreachable: ${unreachableReason(result)}` };
		const parsed = parseRemoteRead(path, result);
		if (parsed.kind === "error") return failRead(parsed.message);
		return { ok: true, value: parsed.kind === "missing" ? undefined : parsed.value };
	};
	return {
		async createWorktree(input) {
			assertPath(input.repo, input.worktree);
			return createBasedWorktree((argv) => exec(argv, GIT_TIMEOUT_MS), input);
		},

		async removeWorktree({ repo, worktree, branch }) {
			assertPath(repo, worktree);
			assertBranchSafe(branch);
			// A read-only dir inside stops `worktree remove` halfway (`.git` gone, tree left): restore u+w first — best-effort, since a worktree already gone fails chmod and the git steps below report the real outcome.
			await exec(["chmod", "-R", "u+w", "--", worktree], GIT_TIMEOUT_MS);
			const git = (...args: string[]) => exec(["git", "-C", repo, ...args], GIT_TIMEOUT_MS);
			const listed = async () =>
				(await git("worktree", "list", "--porcelain")).stdout.includes(`worktree ${worktree}\n`);
			const branched = async () => (await git("rev-parse", "--verify", "-q", `refs/heads/${branch}`)).code === 0;
			await mustRemove(["git", "-C", repo, "worktree", "remove", "--force", worktree], worktree, listed);
			await mustRemove(["git", "-C", repo, "branch", "-D", branch], branch, branched);
		},

		async readBytes(path, within) {
			assertPath(path);
			if (sshTarget === undefined)
				return readRegularFile(path, within).then((bytes) => ({ ok: true as const, value: bytes }), failRead);
			// `within` is checked textually here (`..` is already refused); the program re-checks it by realpath.
			if (within !== undefined && path !== within && !path.startsWith(`${within}${sep}`))
				return { ok: false, error: `${path} is outside ${within}`, deterministic: true };
			return remoteRead(sshTarget, path, remoteReadArgv(path, within));
		},
		hashFile: hashFileOf({ run, sshTarget, sshCommand, timeoutMs: IO_TIMEOUT_MS }),

		async runCheck({ worktree, argv, timeoutMs, signal }) {
			assertPath(worktree);
			const stop = signal === undefined ? {} : { signal };
			// A whole-suite run queues on the host's heavy-run lock, but only where the worktree has the runner (a repository
			// without it, or an old commit such as proven-red's parent, runs as before). The wait ends after the check's own
			// timeout, so a spent wait is always `timedOut` (inconclusive), never an exit 75 cached as the check's result.
			const queued = isFullTestArgv(argv)
				? [HEAVY_RUN, "--max-wait", String(Math.ceil(timeoutMs / 1000) + HEAVY_RUN_WAIT_SLACK_S), "--", ...argv]
				: undefined;
			// Locally the argv is the process itself; ssh joins its arguments into one remote shell line, so every
			// argument is single-quoted there and the shell only sees `cd <worktree> && <argv>` (a queued run picks the
			// runner or the bare argv with an `if` on the remote worktree). A non-interactive ssh
			// shell skips the profile that puts `~/.local/bin` (npm, node, bun shims) on PATH, so the line adds it first.
			const result =
				sshTarget === undefined
					? await run(queued !== undefined && existsSync(`${worktree}/${HEAVY_RUN}`) ? queued : argv, {
							cwd: worktree,
							timeoutMs,
							env,
							stdoutCap: CHECK_STDOUT_CAP,
							...stop,
						})
					: await run(
							sshCommand(sshTarget, [
								"export",
								REMOTE_CHECK_PATH,
								"&&",
								"cd",
								remoteShellQuote(worktree),
								"&&",
								...(queued === undefined
									? argv.map(remoteShellQuote)
									: [
											"if",
											"[",
											"-x",
											HEAVY_RUN,
											"];",
											"then",
											...queued.map(remoteShellQuote),
											";",
											"else",
											...argv.map(remoteShellQuote),
											";",
											"fi",
										]),
							]),
							{ timeoutMs, stdoutCap: CHECK_STDOUT_CAP, ...stop },
						);
			// A 255 is ssh's own failure only when the stderr carries ssh's own error text: a `[check:]` command may
			// legitimately exit 255, and that is a failed check, not an outage. A caller abort (`code: null` with the
			// signal aborted) propagates as the abort instead of being reported as unreachable.
			if (sshTarget !== undefined && !result.timedOut) {
				if (result.code === null) signal?.throwIfAborted();
				if ((result.code === null || result.code === SSH_FAILURE) && isSshErrorText(result.stderr))
					throw new Error(`cannot run check: host unreachable: ${unreachableReason(result)}`);
			}
			const output = [result.stdout, result.stderr ?? ""].filter((part) => part.trim() !== "").join("\n");
			return {
				code: result.code,
				output,
				timedOut: result.timedOut,
				...(result.stdout.length >= CHECK_STDOUT_CAP ? { truncated: true as const } : {}),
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

/** Host ops for a lane's `host` (null = local); an unknown host name is an error, not a fallback to local. */
export function resolveTaskHost(
	host: string | null,
	dispatchHosts: Record<string, { ssh: string }> | undefined,
	options: Omit<TaskHostOptions, "sshTarget"> = {},
): TaskHostOps {
	if (host === null) return createTaskHostOps(options);
	// Own keys only: `constructor`/`__proto__` are not configured hosts.
	const entry = dispatchHosts !== undefined && Object.hasOwn(dispatchHosts, host) ? dispatchHosts[host] : undefined;
	if (entry === undefined) throw new Error(`알 수 없는 호스트: ${host}`);
	return createTaskHostOps({ ...options, sshTarget: entry.ssh });
}
