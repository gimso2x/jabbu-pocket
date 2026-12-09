import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { dispatchEnv } from "../dispatch/omp";
import type { ProcessRunner } from "../omp/process-runner-types";

/** A task's own docs never count as a file overlap: every task writes its own `docs/tasks/<ID>/`. */
export const TASK_DOCS_PREFIX = "docs/tasks/";
/** `git -C <worktree> …` for the sweep's read-only questions: stdout, or `undefined` on a failure or timeout. */
const worktreeGit =
	(worktree: string, run: ProcessRunner) =>
	async (...args: string[]): Promise<string | undefined> => {
		const result = await run(["git", "-C", worktree, ...args], {
			timeoutMs: 10_000,
			stdoutCap: 1_000_000,
			// Read-only probes: `git status` must not rewrite the index (its stat refresh would move the cache key).
			env: { ...dispatchEnv(process.env), GIT_OPTIONAL_LOCKS: "0" },
		});
		// A capped read is a prefix of the real output: hashing or parsing it as complete would freeze the
		// evidence key (or invent partial paths), so it counts as unreadable like any other git failure.
		return result.code === 0 && !result.timedOut && result.truncated !== true ? result.stdout : undefined;
	};

/**
 * Files a local task worktree changes against its base: the branch diff since the merge base plus uncommitted and
 * untracked files, `docs/tasks/**` left out, sorted. The base is `origin/HEAD`, else `main`, else `master`.
 */
export async function taskChangedPaths(
	worktree: string,
	run: ProcessRunner,
): Promise<{ ok: true; paths: string[] } | { ok: false; reason: string }> {
	const git = worktreeGit(worktree, run);
	let base = (await git("symbolic-ref", "--short", "refs/remotes/origin/HEAD"))?.trim();
	for (const candidate of ["main", "master"]) {
		if (base !== undefined) break;
		if ((await git("rev-parse", "--verify", "--quiet", `${candidate}^{commit}`)) !== undefined) base = candidate;
	}
	if (base === undefined) return { ok: false, reason: "no_base_branch" };
	const mergeBase = (await git("merge-base", base, "HEAD"))?.trim();
	if (mergeBase === undefined) return { ok: false, reason: "merge_base_failed" };
	const diff = await git("diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", mergeBase);
	if (diff === undefined) return { ok: false, reason: "diff_failed" };
	const status = await git("status", "--porcelain", "-z", "--untracked-files=all");
	if (status === undefined) return { ok: false, reason: "status_failed" };
	const paths = new Set(diff.split("\0").filter((path) => path !== ""));
	// `XY path` records; a rename or copy is followed by its source path as its own record.
	const records = status.split("\0");
	for (let i = 0; i < records.length; i++) {
		const record = records[i] ?? "";
		if (record === "") continue;
		paths.add(record.slice(3));
		if (/^(?:[RC]|.[RC])/.test(record)) {
			i += 1;
			const source = records[i];
			if (source) paths.add(source);
		}
	}
	return { ok: true, paths: [...paths].filter((path) => !path.startsWith(TASK_DOCS_PREFIX)).sort() };
}

/** A cached `changedPaths` answer is re-read at most this often: a first edit to a clean file, or a new untracked file, moves neither HEAD nor the index, so the key alone would miss it forever. */
export const CHANGED_PATHS_BACKSTOP_MS = 10 * 60_000;

/**
 * A `changedPaths` dep with a per-task cache keyed on (HEAD sha, index mtime): while the key stands the last paths
 * are reused, so a sweep pays one `rev-parse HEAD` + an index stat per task instead of the full 4–5 git spawns.
 * A failure is not cached. `onSkip` answers a failed read (the daemon logs it once); `now` is the backstop clock.
 */
export function cachedChangedPaths<Row extends { taskId: string; worktree: string }>(
	run: ProcessRunner,
	onSkip: (row: Row, reason: string) => string[] | undefined,
	now: () => number = () => Date.now(),
): (row: Row) => Promise<string[] | undefined> {
	const cache = new Map<string, { key: string; at: number; paths: string[] }>();
	return async (row) => {
		const key = await changedPathsKey(row.worktree, run);
		const hit = key === undefined ? undefined : cache.get(row.taskId);
		if (hit !== undefined && hit.key === key && now() - hit.at < CHANGED_PATHS_BACKSTOP_MS) return hit.paths;
		const changed = await taskChangedPaths(row.worktree, run);
		if (!changed.ok) return onSkip(row, changed.reason);
		if (key !== undefined) cache.set(row.taskId, { key, at: now(), paths: changed.paths });
		return changed.paths;
	};
}

/** `<HEAD sha>:<index stamp>` of a worktree, or `undefined` when HEAD cannot be read (then nothing is cached). */
async function changedPathsKey(worktree: string, run: ProcessRunner): Promise<string | undefined> {
	const head = (await worktreeGit(worktree, run)("rev-parse", "HEAD"))?.trim();
	if (head === undefined) return undefined;
	return `${head}:${worktreeIndexStamp(worktree)}`;
}

/** `<index mtime>:<index size>` of the worktree's index (`gone` when the worktree or its `.git` is not there). */
function worktreeIndexStamp(worktree: string): string {
	try {
		const dotGit = join(worktree, ".git");
		const gitDir = statSync(dotGit).isDirectory()
			? dotGit
			: resolve(
					worktree,
					readFileSync(dotGit, "utf8")
						.trim()
						.replace(/^gitdir: /, ""),
				);
		const index = statSync(join(gitDir, "index"));
		return `${index.mtimeMs}:${index.size}`;
	} catch {
		return "gone";
	}
}
export function progressWithoutUpdated(text: string): string {
	return text
		.split("\n")
		.filter((line) => !/^\s*updated:/.test(line))
		.join("\n");
}

/**
 * A local task's progress evidence: one hash over what moved in its worktree since the last sweep - `HEAD`, the
 * uncommitted diff, the untracked files' paths·sizes·mtimes, and PROGRESS.md without its `updated` line. A worker
 * that rewrites only `updated` leaves the key unchanged, so the stale clock is not pushed back by it
 *. `ok: false` when the worktree cannot be read (remote task, no worktree, a
 * git failure): the caller then keeps the old time-based behavior. Its PROGRESS.md (under `docsDir`) is left out of the
 * diff only when it is inside the worktree (records mode keeps it outside).
 */
export async function taskProgressEvidence(
	{ worktree, docsDir }: { worktree: string; docsDir: string },
	run: ProcessRunner,
): Promise<{ ok: true; key: string } | { ok: false; reason: string }> {
	const progressFile = `${docsDir}/PROGRESS.md`;
	const inside = progressFile.startsWith(`${worktree}/`);
	const progressPath = relative(worktree, progressFile);
	const git = worktreeGit(worktree, run);
	const head = (await git("rev-parse", "HEAD"))?.trim();
	if (head === undefined) return { ok: false, reason: "no_head" };
	// The whole diff, so that a change to a file's content alone moves the key even with the path unchanged.
	const diff = await git(
		"diff",
		"HEAD",
		"--no-ext-diff",
		"--no-textconv",
		"--",
		".",
		...(inside ? [`:(exclude)${progressPath}`] : []),
	);
	if (diff === undefined) return { ok: false, reason: "diff_failed" };
	const untracked = await git("ls-files", "--others", "--exclude-standard", "-z");
	if (untracked === undefined) return { ok: false, reason: "untracked_failed" };
	// PROGRESS.md is left out here (its mtime moves with every write), counted through its content below instead.
	const files = untracked
		.split("\0")
		.filter((path) => path !== "" && path !== progressPath)
		.sort()
		.map((path) => {
			try {
				const stat = statSync(join(worktree, path));
				return `${path}\t${stat.size}\t${Math.floor(stat.mtimeMs)}`;
			} catch {
				return path;
			}
		});
	let body: string;
	try {
		body = progressWithoutUpdated(readFileSync(progressFile, "utf8"));
	} catch {
		// No PROGRESS.md yet: HEAD, the diff and the untracked files are all the evidence there is.
		body = "";
	}
	const key = createHash("sha256")
		.update([head, diff, files.join("\n"), body].join("\0"))
		.digest("hex");
	return { ok: true, key };
}

/**
 * Effective staleness age (ms) of a task: a running (`working`) single turn that recently finished a tool call,
 * model turn, or host tool (`turnWorkAt`) is not treated as silent/stale until that work also stops.
 * Clamps future timestamps to `now` and leaves `progressAt` and notice dedup keys untouched.
 */
export function effectiveStalenessAge(
	base: number,
	now: number,
	working: boolean,
	turnWorkAt: number | undefined,
): number {
	const workAt = working && turnWorkAt !== undefined && Number.isFinite(turnWorkAt) ? Math.min(turnWorkAt, now) : 0;
	return Math.max(0, now - Math.max(base, workAt));
}
