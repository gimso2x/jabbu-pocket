import { redactThenClip } from "../redact";
import type { HostResult, TaskResumeOps } from "./host";

/** The host closures `progressLag` runs git through, plus the timeouts and id patterns it validates against. */
export interface ProgressLagDeps {
	exec: (
		argv: string[],
		timeoutMs: number,
		stdoutCap?: number,
	) => Promise<{
		code: number | null;
		stdout: string;
		stderr?: string;
		timedOut: boolean;
	}>;
	unreachable: (result: { code: number | null; timedOut: boolean }) => boolean;
	unreachableReason: (result: { stdout: string; stderr?: string }) => string;
	assertPath: (...paths: string[]) => void;
	gitTimeoutMs: number;
	ioTimeoutMs: number;
	taskIdPattern: RegExp;
	hexHashPattern: RegExp;
}

/**
 * `TaskResumeOps.progressLag` as a factory, so `host.ts` stays under its line budget: where PROGRESS.md was last
 * committed and what came after it (`git log -1`, commits since outside `docs/tasks/`, `git status`); records mode
 * measures its mtime instead. Any failure is `ok: false`.
 */
export function progressLagOf(deps: ProgressLagDeps): TaskResumeOps["progressLag"] {
	const { exec, unreachable, unreachableReason, assertPath, gitTimeoutMs, ioTimeoutMs, taskIdPattern, hexHashPattern } =
		deps;
	return async ({ worktree, taskId, progressFile }) => {
		assertPath(worktree);
		assertPath(progressFile);
		if (!taskIdPattern.test(taskId)) throw new Error(`unsafe task id: ${taskId}`);
		const progressPath = `docs/tasks/${taskId}/PROGRESS.md`;
		const inside = progressFile === `${worktree}/${progressPath}`;
		const git = async (...args: string[]): Promise<HostResult<string>> => {
			const result = await exec(["git", "-C", worktree, ...args], gitTimeoutMs);
			if (unreachable(result)) return { ok: false, error: `host unreachable: ${unreachableReason(result)}` };
			if (result.code !== 0)
				return { ok: false, error: `git ${args[0]} failed: ${redactThenClip(result.stdout.trim(), 160)}` };
			return { ok: true, value: result.stdout };
		};
		const log = inside ? await git("log", "-1", "--format=%h", "--", progressPath) : { ok: true as const, value: "" };
		if (!log.ok) return log;
		const progressCommit = log.value.trim();
		if (progressCommit !== "" && !hexHashPattern.test(progressCommit))
			return { ok: false, error: `git log: ${redactThenClip(progressCommit, 80)}` };
		let codeCommitsSince = 0;
		if (!inside) {
			// Records mode: PROGRESS.md lives outside the repository, so "since its last commit" is "since its mtime".
			const stat = await exec(["stat", "-c", "%Y", progressFile], ioTimeoutMs);
			if (unreachable(stat)) return { ok: false, error: `host unreachable: ${unreachableReason(stat)}` };
			const mtime = stat.stdout.trim();
			if (stat.code !== 0 || !/^\d+$/.test(mtime)) return { ok: false, error: `stat ${progressFile} failed` };
			const count = await git("rev-list", "--count", `--since=@${mtime}`, "HEAD");
			if (!count.ok) return count;
			codeCommitsSince = Number.parseInt(count.value.trim(), 10);
		} else if (progressCommit !== "") {
			// Every task's documents are left out, not only this one's: a docs-only commit is never a code commit.
			// `:!` rather than `:(exclude)`: no magic-pathspec parentheses for a remote shell to see.
			const count = await git("rev-list", "--count", `${progressCommit}..HEAD`, "--", ".", ":!docs/tasks");
			if (!count.ok) return count;
			codeCommitsSince = Number.parseInt(count.value.trim(), 10);
			if (!Number.isInteger(codeCommitsSince))
				return { ok: false, error: `git rev-list: ${redactThenClip(count.value.trim(), 80)}` };
		}
		const status = await git("status", "--porcelain", "--untracked-files=all");
		if (!status.ok) return status;
		const entries = status.value.split("\n").filter((line) => line.trim() !== "");
		const progressDirty = inside && entries.some((line) => line.slice(3) === progressPath);
		return {
			ok: true,
			value: {
				progressCommit,
				codeCommitsSince,
				progressDirty,
				otherDirty: entries.length - (progressDirty ? 1 : 0),
			},
		};
	};
}
