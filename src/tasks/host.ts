import { existsSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { listSavedSessions, readSessionHead } from "../core/sessions";
import { dispatchEnv, isSshErrorText, type ProcessRunner, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import { redactThenClip } from "../redact";
import { createBasedWorktree } from "./base-ref";
import { assertBranchSafe } from "./branch";
import type { CommitCheck } from "./checker";
import { TASK_PATH_PATTERN, taskDocsCommitTitle } from "./docs";
import { isFullTestArgv } from "./full-test";
import { hashFileOf } from "./host-hash";
import { hiddenOnHost } from "./host-hidden";
import { progressLagOf } from "./host-progress-lag";
import { readRegularFile } from "./read-regular-file";
import {
	type ListedSessionFile,
	listRemoteSessionFileStats,
	listRemoteSessionFiles,
	parseRemoteRead,
	remoteReadArgv,
	remoteWriteArgv,
	remoteWriteError,
	type SessionFileStat,
	statRemote,
} from "./remote-file-io";

export type HostResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** Task-branch diffs are collected whole (`--unified=0`, without `docs/tasks`; a real branch measured ~150 KB); past this a task keeps the commit-unit review hand-off. */
const DIFF_STDOUT_CAP = 512_000;
const GIT_TIMEOUT_MS = 60_000;
const IO_TIMEOUT_MS = 20_000;
const HEX_HASH = /^[0-9a-f]{7,40}$/;
/** A full object name (sha1 or sha256) as `rev-parse` and `log --format=%H` print it. */
export const FULL_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TASK_ID = /^T-\d{8}-\d{2,}$/;

/** ssh's own failure code (connection, auth). A remote command can also exit 255, so `runCheck` and the simple
 * offload only read a 255 as an ssh failure when the stderr carries ssh's own error text (`isSshErrorText`). */
export const SSH_FAILURE = 255;

/** File and git operations of a task on one machine (the bot's own, or a `dispatchHosts` entry over ssh). */
export interface TaskHostOps {
	pathExists(path: string): Promise<HostResult<boolean>>;
	/** Forks `branch` into `worktree` from `base` (default `HEAD`; a remote-tracking base is fetched first), `--no-track`; fails when the base, branch or path is unusable. */
	createWorktree(input: { repo: string; worktree: string; branch: string; base?: string }): Promise<HostResult<null>>;
	/** Removal of a worktree and its branch (a failed registration, a landed or discarded lane); throws when a step fails, so the caller can say what survived. */
	removeWorktree(input: { repo: string; worktree: string; branch: string }): Promise<void>;
	/** Removal of a failed start's records directory (a `…/docs/tasks/<id>` path only); throws when `rm` fails, so the caller can say which side survived. */
	removeRecords(dir: string): Promise<void>;
	/** Removal of a remote lane's session dir (a `<laneSessionRoot>/<originKey>/e1` path only); throws when `rm` fails, so the caller can say what survived. Absent on ops that cannot remove one — their callers report the dir as left. */
	removeSessionDir?(dir: string): Promise<void>;
	/** Creates parent directories; refuses to overwrite an existing file. */
	writeFile(path: string, content: string): Promise<HostResult<null>>;
	/** `value: undefined` = the file does not exist; an unreachable host, or a file that exists but cannot be read, is a failure, never "missing". */
	readFile(path: string): Promise<HostResult<string | undefined>>;
	/** `(size, mtimeMs)` of each path in one host round-trip (`undefined` = absent); a host failure is `ok: false`. Absent on readers that cannot stat — their callers read instead. */
	statFiles?(paths: readonly string[]): Promise<HostResult<readonly ({ size: number; mtimeMs: number } | undefined)[]>>;
	/**
	 * Session files under `<originDir>/e<N>/`, newest first, with the first 64 KiB of the newest ten (older entries
	 * carry an empty head); an absent origin dir is `[]`, a host failure is `ok: false` (the caller falls back to the
	 * local listing). Absent on readers that cannot list — their callers list locally instead.
	 */
	listSessionFiles?(originDir: string): Promise<HostResult<readonly ListedSessionFile[]>>;
	/**
	 * Session files under `<originDir>/e<N>/` with mtimes (no heads; the gc pass decides by mtime only); a missing
	 * origin dir is `[]`, a host failure is `ok: false` (the caller skips the lane for this gc). Absent on readers
	 * that cannot list — their callers skip the lane instead.
	 */
	listRemoteSessionFileStats?(originDir: string): Promise<HostResult<readonly SessionFileStat[]>>;
	/**
	 * Removal of one session file (`<origin>/e<N>/*.jsonl`) or epoch directory (`<origin>/e<N>`); a failure is
	 * `ok: false` (the gc pass skips it), never a throw. Absent on readers that cannot remove — their callers skip
	 * the lane instead. One op for both shapes (#1488's close-time dir removal is the dir case).
	 */
	removeSession?(path: string): Promise<HostResult<null>>;
	/**
	 * `readFile` as the file's bytes (a `sha256` file check hashes them); over ssh they travel as base64. On the local host only
	 * a regular file is read (a symlink, FIFO or device is a failure, never a wait) and `within` keeps the read inside
	 * that directory (over ssh it is checked textually: `..` is refused by the path check).
	 */
	readBytes(path: string, within?: string): Promise<HostResult<Uint8Array | undefined>>;
	/** The sha256 of a regular file, hashed where it lives instead of pulled over ssh (see `hashFileOf`). */
	hashFile?(path: string, within: string, maxBytes?: number): Promise<HostResult<string | undefined>>;
	/**
	 * Whether `hash` is a commit in `baseSha..branch` (the task row's base, never the base itself); throws when the host
	 * cannot be asked or git fails unexpectedly (never answers "no" for "unknown").
	 */
	commitOnTaskBranch(input: { worktree: string; branch: string; baseSha: string; hash: string }): Promise<CommitCheck>;
	/**
	 * `git diff <baseSha>..<branch> --unified=0` (the range `commitOnTaskBranch` measures). `diff too large` at its own
	 * (raised) stdout cap, any git or host failure as its error — never an empty diff for "unknown".
	 */
	branchDiff(input: { worktree: string; branch: string; baseSha: string }): Promise<HostResult<string>>;
	/** `git show <baseSha>:<path>`: a file at the task's base (optional: a reader without it judges the diff line by line); `file too large` at the diff's stdout cap. */
	fileAtBase?(input: { worktree: string; baseSha: string; path: string }): Promise<HostResult<string>>;
	/** Commits `docs/tasks/<taskId>` on the worktree's branch as its first commit (`taskDocsCommitTitle`); the value is the hash. */
	commitDocs(input: { worktree: string; taskId: string; branch?: string }): Promise<HostResult<string>>;
	/** A `doc/plans/<name>.md` a task names: a regular file inside `recordsRepo` when set, else `<worktree>/<path>` on its host. */
	readPlan(path: string, worktree: string): Promise<HostResult<string | undefined>>;
	/**
	 * A `[check: command …]`: `argv` without a shell, cwd `worktree` (ssh: `cd` then each argument single-quoted),
	 * killed after `timeoutMs` or when `signal` aborts. `output` is stdout then stderr. Throws when the host cannot be
	 * reached.
	 */
	runCheck(input: { worktree: string; argv: string[]; timeoutMs: number; signal?: AbortSignal }): Promise<CheckRun>;
	/** The worktree's HEAD commit and whether it is clean (status empty, no flag-hidden edit); throws when git cannot answer. */
	headOf(worktree: string): Promise<{ sha: string; clean: boolean }>;
}

/** Resume-time reads of a task worktree (`resumeTask` only), apart from `TaskHostOps` so the dashboard's read-only fakes need not answer them. */
export interface TaskResumeOps {
	/** Where PROGRESS.md was last committed and what came after it (`git log -1`, commits since outside `docs/tasks/`, `git status`); records mode measures its mtime instead. Any failure is `ok: false`. */
	progressLag(input: { worktree: string; taskId: string; progressFile: string }): Promise<HostResult<ProgressLag>>;
}

/** How far PROGRESS.md trails the worktree, measured from its last commit (`progressLag`). */
export interface ProgressLag {
	/** Short hash of the last commit touching `docs/tasks/<id>/PROGRESS.md`; `""` when never committed or outside the worktree. */
	progressCommit: string;
	/** Commits in `progressCommit..HEAD` outside `docs/tasks/` (records mode: commits since PROGRESS.md's mtime). */
	codeCommitsSince: number;
	/** PROGRESS.md has uncommitted changes. */
	progressDirty: boolean;
	/** Other uncommitted paths (`git status --porcelain` entries besides PROGRESS.md). */
	otherDirty: number;
}

export interface CheckRun {
	code: number | null;
	output: string;
	timedOut: boolean;
	/** The output reached the collection cap: what follows the kept head is lost. */
	truncated?: boolean;
}

/** stdout kept of one check: a test runner's summary comes last, so the cap is far above the 64KB default. */
const CHECK_STDOUT_CAP = 8_000_000;

export interface TaskHostOptions {
	/** ssh target; absent = the bot's own machine. */
	sshTarget?: string;
	/** Config `recordsRepo`: `readPlan` reads `doc/plans` from this local checkout. */
	recordsRepo?: string | undefined;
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

/** A task row's `baseSha`: a full object name, never an option or a range. */
function assertSha(sha: string): void {
	if (!FULL_HASH.test(sha)) throw new Error(`unsafe base sha: ${sha}`);
}

const fail = (error: unknown): { ok: false; error: string } => ({
	ok: false,
	error: error instanceof Error ? error.message : String(error),
});

/** `(size, mtimeMs)` of a regular local file; `undefined` when absent or not a file (a stat failure throws). */
const statOrUndefined = (path: string): { size: number; mtimeMs: number } | undefined => {
	const stat = statSync(path, { throwIfNoEntry: false });
	return stat?.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : undefined;
};

export function createTaskHostOps(options: TaskHostOptions = {}): TaskHostOps & TaskResumeOps {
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
	/** A removal step that fails throws unless the target is already gone: `there` says whether it still stands — a retry after the first attempt (lane-land (d)/(g)) leaves it gone; pass `() => true` when there is nothing to re-check, like `rm -rf`. */
	const mustRemove = async (cmd: string[], what: string, there: () => Promise<boolean>, timeout = GIT_TIMEOUT_MS) => {
		const r = await exec(cmd, timeout);
		if ((r.timedOut || r.code !== 0) && (await there())) throw new Error(`${what} 제거 실패: ${unreachableReason(r)}`);
	};
	/** ssh writes its own connection errors to stderr; the remote command's output is on stdout. */
	const unreachableReason = (result: { stdout: string; stderr?: string }): string =>
		redactThenClip(result.stderr?.trim() || result.stdout.trim(), 120);
	/** One ssh step that reads a remote file without following links (guard + open are atomic: `REMOTE_READ_PROGRAM`). */
	const remoteRead = async (target: string, path: string): Promise<HostResult<Buffer | undefined>> => {
		const result = await run(sshCommand(target, remoteReadArgv(path)), { timeoutMs: IO_TIMEOUT_MS });
		if (unreachable(result)) return { ok: false, error: `host unreachable: ${unreachableReason(result)}` };
		const parsed = parseRemoteRead(path, result);
		if (parsed.kind === "error") return fail(parsed.message);
		return { ok: true, value: parsed.kind === "missing" ? undefined : parsed.value };
	};
	return {
		async pathExists(path) {
			assertPath(path);
			if (sshTarget === undefined) return { ok: true, value: existsSync(path) };
			const result = await run(sshCommand(sshTarget, ["test", "-e", path]), { timeoutMs: IO_TIMEOUT_MS });
			if (unreachable(result)) return { ok: false, error: `host unreachable: ${unreachableReason(result)}` };
			return { ok: true, value: result.code === 0 };
		},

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

		async removeRecords(dir) {
			assertPath(dir);
			if (!/\/docs\/tasks\/T-\d{8}-\d{2,}$/.test(dir)) throw new Error(`unsafe records dir: ${dir}`);
			await mustRemove(["rm", "-rf", "--", dir], `records ${dir}`, async () => true, IO_TIMEOUT_MS);
		},

		async removeSessionDir(dir) {
			assertPath(dir);
			if (!/\/e1$/.test(dir)) throw new Error(`unsafe session dir: ${dir}`);
			await mustRemove(["rm", "-rf", "--", dir], `session dir ${dir}`, async () => true, IO_TIMEOUT_MS);
		},

		async removeSession(path) {
			assertPath(path);
			if (!/\/e\d+(\/[^/]+\.jsonl)?$/.test(path)) return { ok: false, error: `unsafe session path: ${path}` };
			const result = await exec(["rm", "-rf", "--", path], IO_TIMEOUT_MS);
			if (result.timedOut || result.code !== 0)
				return { ok: false, error: `remove ${path} failed: ${redactThenClip(result.stdout.trim(), 120)}` };
			return { ok: true, value: null };
		},

		async listRemoteSessionFileStats(originDir) {
			assertPath(originDir);
			if (sshTarget === undefined) return { ok: false, error: "local gc lists the session dir itself" };
			return listRemoteSessionFileStats(run, (remote) => sshCommand(sshTarget, remote), originDir, IO_TIMEOUT_MS);
		},

		async writeFile(path, content) {
			assertPath(path);
			if (sshTarget === undefined)
				return mkdir(dirname(path), { recursive: true })
					.then(() => writeFile(path, content, { flag: "wx" }))
					.then(() => ({ ok: true as const, value: null }), fail);
			const encoded = Buffer.from(content, "utf8").toString("base64");
			// One ssh step: the program opens with O_EXCL|O_NOFOLLOW, so an existing file or a symlink in its place
			// is refused atomically (the old shell line's `test ! -L` was a separate check inside the same line).
			const result = await run(sshCommand(sshTarget, remoteWriteArgv(path, encoded)), { timeoutMs: IO_TIMEOUT_MS });
			if (result.code === 0 && !result.timedOut) return { ok: true, value: null };
			return { ok: false, error: remoteWriteError(path, result) };
		},

		async readFile(path) {
			assertPath(path);
			if (sshTarget === undefined)
				return readRegularFile(path).then((bytes) => ({ ok: true as const, value: bytes?.toString("utf8") }), fail);
			const read = await remoteRead(sshTarget, path);
			return read.ok ? { ok: true, value: read.value?.toString("utf8") } : read;
		},

		async statFiles(paths) {
			assertPath(...paths);
			if (sshTarget === undefined) return { ok: true, value: paths.map(statOrUndefined) };
			return statRemote(run, (remote) => sshCommand(sshTarget, remote), paths, IO_TIMEOUT_MS);
		},

		async listSessionFiles(originDir) {
			assertPath(originDir);
			if (sshTarget === undefined)
				// The local listing already walks the epoch dirs with the same guards; the head is re-read for the
				// newest ten so the caller can describe the session without a second round-trip.
				return {
					ok: true,
					value: listSavedSessions(originDir).map((session, i) => ({
						epochDir: session.epochDir,
						path: session.file,
						mtimeMs: session.modifiedAt,
						head: i < 10 ? readSessionHead(session.file) : "",
					})),
				};
			return listRemoteSessionFiles(run, (remote) => sshCommand(sshTarget, remote), originDir, IO_TIMEOUT_MS);
		},

		async readBytes(path, within) {
			assertPath(path);
			if (sshTarget === undefined)
				return readRegularFile(path, within).then((bytes) => ({ ok: true as const, value: bytes }), fail);
			// The remote host cannot `realpath` the path, so `within` is checked textually here (`..` is already refused).
			if (within !== undefined && path !== within && !path.startsWith(`${within}${sep}`))
				return { ok: false, error: `${path} is outside ${within}` };
			return remoteRead(sshTarget, path);
		},
		hashFile: hashFileOf({ run, sshTarget, sshCommand, timeoutMs: IO_TIMEOUT_MS }),

		async commitOnTaskBranch({ worktree, branch, baseSha: base, hash }) {
			assertPath(worktree);
			assertBranchSafe(branch);
			assertSha(base);
			if (!HEX_HASH.test(hash)) return "missing";
			const git = async (...args: string[]) => {
				const result = await exec(["git", "-C", worktree, ...args], GIT_TIMEOUT_MS);
				if (unreachable(result)) throw new Error(`cannot check commit ${hash}: host unreachable`);
				return result;
			};
			const failed = (step: string, result: { stdout: string }) =>
				new Error(`cannot check commit ${hash}: git ${step} failed: ${redactThenClip(result.stdout.trim(), 160)}`);
			/** `merge-base --is-ancestor`: 0 yes, 1 no, anything else is git failing, not an answer. */
			const ancestor = async (older: string, newer: string): Promise<boolean> => {
				const result = await git("merge-base", "--is-ancestor", older, newer);
				if (result.code !== 0 && result.code !== 1) throw failed("merge-base", result);
				return result.code === 0;
			};

			if ((await git("cat-file", "-e", `${hash}^{commit}`)).code !== 0) return "missing";
			const parsed = await git("rev-parse", `${hash}^{commit}`);
			const full = parsed.stdout.trim();
			if (parsed.code !== 0 || !FULL_HASH.test(full)) throw failed("rev-parse", parsed);
			if (full === base) return "not_on_branch";
			return (await ancestor(base, full)) && (await ancestor(full, branch)) ? "ok" : "not_on_branch";
		},

		async branchDiff({ worktree, branch, baseSha }) {
			assertPath(worktree);
			assertBranchSafe(branch);
			assertSha(baseSha);
			const diff = await exec(
				[
					"git",
					"-C",
					worktree,
					"-c",
					"core.quotepath=false",
					"diff",
					"--no-ext-diff",
					"--no-textconv",
					`${baseSha}..${branch}`,
					"--no-color",
					"--unified=0",
					// The worker's own status documents are not judged and only eat into the runner's stdout cap.
					// `:!` rather than `:(exclude)`: no magic-pathspec parentheses for a remote shell to see.
					"--",
					".",
					":!docs/tasks",
				],
				GIT_TIMEOUT_MS,
				DIFF_STDOUT_CAP,
			);
			if (unreachable(diff)) return { ok: false, error: `host unreachable: ${unreachableReason(diff)}` };
			if (diff.code !== 0) return { ok: false, error: `git diff failed: ${redactThenClip(diff.stdout.trim(), 160)}` };
			if (diff.stdout.length >= DIFF_STDOUT_CAP) return { ok: false, error: "diff too large" };
			return { ok: true, value: diff.stdout };
		},

		async fileAtBase({ worktree, baseSha, path }) {
			assertPath(worktree);
			assertSha(baseSha);
			const shown = await exec(["git", "-C", worktree, "show", `${baseSha}:${path}`], GIT_TIMEOUT_MS, DIFF_STDOUT_CAP);
			if (unreachable(shown)) return { ok: false, error: `host unreachable: ${unreachableReason(shown)}` };
			if (shown.code !== 0) return { ok: false, error: `git show failed: ${redactThenClip(shown.stdout.trim(), 160)}` };
			if (shown.stdout.length >= DIFF_STDOUT_CAP) return { ok: false, error: "file too large" };
			return { ok: true, value: shown.stdout };
		},

		async commitDocs({ worktree, taskId, branch }) {
			assertPath(worktree);
			if (branch !== undefined) assertBranchSafe(branch);
			if (!TASK_ID.test(taskId)) throw new Error(`unsafe task id: ${taskId}`);
			const dir = `docs/tasks/${taskId}`;
			const message = taskDocsCommitTitle(taskId);
			const add = ["git", "-C", worktree, "add", "--", dir];
			const commit = (text: string) => ["git", "-C", worktree, "commit", "-q", "-m", text, "--", dir];
			const added = await exec(add, GIT_TIMEOUT_MS);
			if (added.code !== 0 || added.timedOut)
				return { ok: false, error: `git add failed: ${redactThenClip(added.stdout.trim(), 200)}` };
			let committed = await exec(commit(message), GIT_TIMEOUT_MS);
			// A repository's commit-msg hook may demand a `[<branch>]` head: the second try carries it.
			if ((committed.code !== 0 || committed.timedOut) && !unreachable(committed) && branch !== undefined)
				committed = await exec(commit(`[${branch}] ${message}`), GIT_TIMEOUT_MS);
			if (committed.code !== 0 || committed.timedOut)
				return { ok: false, error: `git commit failed: ${redactThenClip(committed.stdout.trim(), 200)}` };
			const head = await exec(["git", "-C", worktree, "rev-parse", "HEAD"], GIT_TIMEOUT_MS);
			const hash = head.stdout.trim();
			if (head.code !== 0 || head.timedOut || !HEX_HASH.test(hash))
				return { ok: false, error: `git rev-parse failed: ${redactThenClip(hash, 200)}` };
			return { ok: true, value: hash };
		},

		async readPlan(path, worktree) {
			const { recordsRepo } = options;
			if (recordsRepo === undefined) return await this.readFile(`${worktree}/${path}`);
			return readRegularFile(join(recordsRepo, path), recordsRepo).then(
				(bytes) => ({ ok: true as const, value: bytes?.toString("utf8") }),
				fail,
			);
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
			const sha = await git("rev-parse", "HEAD");
			if (!FULL_HASH.test(sha)) throw new Error(`cannot read HEAD of ${worktree}: ${redactThenClip(sha, 80)}`);
			const status = await git("status", "--porcelain", "--untracked-files=all");
			return { sha, clean: status === "" && !(await hiddenOnHost(exec, worktree, GIT_TIMEOUT_MS)) };
		},

		progressLag: progressLagOf({
			exec,
			unreachable,
			unreachableReason,
			assertPath,
			gitTimeoutMs: GIT_TIMEOUT_MS,
			ioTimeoutMs: IO_TIMEOUT_MS,
			taskIdPattern: TASK_ID,
			hexHashPattern: HEX_HASH,
		}),
	};
}

/** Host ops for a task row's `host` (null = local); an unknown host name is an error, not a fallback to local. */
export function resolveTaskHost(
	host: string | null,
	dispatchHosts: Record<string, { ssh: string }> | undefined,
	options: Omit<TaskHostOptions, "sshTarget"> = {},
): TaskHostOps & TaskResumeOps {
	if (host === null) return createTaskHostOps(options);
	// Own keys only: `constructor`/`__proto__` are not configured hosts.
	const entry = dispatchHosts !== undefined && Object.hasOwn(dispatchHosts, host) ? dispatchHosts[host] : undefined;
	if (entry === undefined) throw new Error(`알 수 없는 호스트: ${host}`);
	return createTaskHostOps({ ...options, sshTarget: entry.ssh });
}
