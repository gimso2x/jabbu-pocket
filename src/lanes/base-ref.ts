import { redactThenClip } from "../redact";
import { COMMIT_ID } from "../ref-safety";
import { assertBranchSafe } from "./branch";

type GitRun = { code: number | null; stdout: string; timedOut: boolean };

const worktreeAdds = new Map<string, Promise<unknown>>();
const noop = (): void => {};

/**
 * Creates the lane worktree from the repository's current `HEAD`: resolves it to a commit and forks `branch` from that
 * commit with `--no-track`. Calls targeting the same `repo` run one at a time so concurrent `git worktree add` runs
 * cannot race on `.git/worktrees/<name>/commondir`.
 */
export async function createBasedWorktree(
	git: (argv: string[]) => Promise<GitRun>,
	input: { repo: string; worktree: string; branch: string },
): Promise<{ ok: true; value: null } | { ok: false; error: string }> {
	const { repo, worktree, branch } = input;
	assertBranchSafe(branch);
	const key = repo.replace(/\/+$/, "");
	const prev = worktreeAdds.get(key) ?? Promise.resolve();
	const run = prev.then(() => runCreateBasedWorktree(git, { repo, worktree, branch }));
	const tail = run.then(noop, noop);
	worktreeAdds.set(key, tail);
	void tail.then(() => worktreeAdds.get(key) === tail && worktreeAdds.delete(key));
	return run;
}

async function runCreateBasedWorktree(
	git: (argv: string[]) => Promise<GitRun>,
	input: { repo: string; worktree: string; branch: string },
): Promise<{ ok: true; value: null } | { ok: false; error: string }> {
	const { repo, worktree, branch } = input;
	const ok = (result: GitRun) => result.code === 0 && !result.timedOut;
	const resolved = await git(["git", "-C", repo, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	const sha = resolved.stdout.trim().split("\n").pop() ?? "";
	if (!ok(resolved) || !COMMIT_ID.test(sha)) {
		const detail = resolved.stdout.trim();
		const error = `기준 ref를 찾을 수 없습니다: HEAD${detail === "" ? "" : ` (${redactThenClip(detail, 200)})`}`;
		return { ok: false, error };
	}
	const added = await git(["git", "-C", repo, "worktree", "add", "--no-track", "-b", branch, worktree, sha]);
	return ok(added)
		? { ok: true, value: null }
		: { ok: false, error: `git worktree add failed: ${redactThenClip(added.stdout.trim(), 200)}` };
}
