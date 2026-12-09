import type { BranchRule } from "../config";
import { redact, redactThenClip } from "../redact";
import { assertBranchSafe, branchProblem, branchRuleFor, parseBranchArg } from "./branch";
import { TaskSpecError } from "./spec-error";

/** The base a task's worktree forks from when neither `taskSpec.base` nor a branch rule names one. */
export const DEFAULT_BASE = "HEAD";

/** The base a task's worktree forked from: the ref as given and the commit it resolved to. */
export interface BaseInfo {
	ref: string;
	sha: string;
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Why `base` must not reach git, `undefined` when it may: a commit id, or a ref under the branch-name safety rules. */
export function baseProblem(base: string): string | undefined {
	// `HEAD` is a ref, not a branch name: the default base (`DEFAULT_BASE`) and a valid `taskSpec.base`.
	if (COMMIT_ID.test(base) || base === "HEAD") return undefined;
	return branchProblem(base)?.replace("브랜치 이름", "기준 ref");
}

/** `taskSpec.branch` and `taskSpec.base` as given (new registrations only), each trimmed; absent ones are left out. A secret-shaped one is refused: both reach git and the task documents verbatim. Ref safety is judged by {@link resolveTaskBase}. */
export function parseBranchBase(record: Record<string, unknown>): { branch?: string; base?: string } {
	const branch = parseBranchArg(record.branch);
	const { base } = record;
	if (base !== undefined && (typeof base !== "string" || base.trim() === ""))
		throw new TaskSpecError("taskSpec.base는 비어 있지 않은 문자열이어야 합니다");
	for (const [field, value] of [
		["branch", branch],
		["base", base],
	] as const)
		if (typeof value === "string" && redact(value.trim()) !== value.trim())
			throw new TaskSpecError(`taskSpec.${field}에 비밀값 모양의 문자열이 있어 등록할 수 없습니다`);
	return {
		...(branch === undefined ? {} : { branch }),
		...(base === undefined ? {} : { base: (base as string).trim() }),
	};
}

/** The base a new task forks from: `taskSpec.base`, else the covering rule's `base`, else `HEAD`; throws when it is unsafe. */
export function resolveTaskBase(
	rules: readonly BranchRule[] | undefined,
	repo: string,
	base: string | undefined,
): string {
	const ref = base ?? branchRuleFor(rules, repo)?.base ?? DEFAULT_BASE;
	const problem = baseProblem(ref);
	if (problem !== undefined) throw new Error(`taskSpec.base를 쓸 수 없습니다: ${ref} (${problem})`);
	return ref;
}

/** `기준: <ref> (<sha7>)`, the line context.md, the accepted card and the owner read. */
export const baseLine = (base: BaseInfo): string => `기준: ${base.ref} (${base.sha.slice(0, 7)})`;

/** spec.md frontmatter lines for the base (flat YAML keys); none without one. */
export const baseFrontmatter = (base: BaseInfo | undefined): string[] =>
	base === undefined ? [] : [`base: ${base.ref}`, `baseSha: ${base.sha}`];

type GitRun = { code: number | null; stdout: string; timedOut: boolean };

const worktreeAdds = new Map<string, Promise<unknown>>();
const noop = (): void => {};

/**
 * Creates the task worktree from `base` (`HEAD` when absent): fetches a remote-tracking base first, resolves it to a
 * commit and forks `branch` from that commit with `--no-track`. Calls targeting the same `repo` run one at a time so
 * concurrent `git worktree add` runs cannot race on `.git/worktrees/<name>/commondir`. A failed fetch or an
 * unresolvable base is an error, never a silent fallback to an older local ref.
 */
export async function createBasedWorktree(
	git: (argv: string[]) => Promise<GitRun>,
	input: { repo: string; worktree: string; branch: string; base?: string },
): Promise<{ ok: true; value: null } | { ok: false; error: string }> {
	const { repo, worktree, branch } = input;
	const base = input.base ?? DEFAULT_BASE;
	assertBranchSafe(branch);
	const problem = baseProblem(base);
	if (problem !== undefined) throw new Error(`unsafe base: ${base} (${problem})`);
	const key = repo.replace(/\/+$/, "");
	const prev = worktreeAdds.get(key) ?? Promise.resolve();
	const run = prev.then(() => runCreateBasedWorktree(git, { repo, worktree, branch, base }));
	const tail = run.then(noop, noop);
	worktreeAdds.set(key, tail);
	void tail.then(() => worktreeAdds.get(key) === tail && worktreeAdds.delete(key));
	return run;
}

async function runCreateBasedWorktree(
	git: (argv: string[]) => Promise<GitRun>,
	input: { repo: string; worktree: string; branch: string; base: string },
): Promise<{ ok: true; value: null } | { ok: false; error: string }> {
	const { repo, worktree, branch, base } = input;
	const failure = (what: string, result: GitRun) => ({
		ok: false as const,
		error: `${what} failed: ${redactThenClip(result.stdout.trim(), 200)}`,
	});
	const ok = (result: GitRun) => result.code === 0 && !result.timedOut;
	const remotes = base.includes("/") ? await git(["git", "-C", repo, "remote"]) : undefined;
	if (remotes !== undefined) {
		if (!ok(remotes)) return failure("git remote", remotes);
		const names = remotes.stdout
			.split("\n")
			.map((line) => line.trim())
			.filter((name) => name !== "");
		const remote = names.filter((name) => base.startsWith(`${name}/`)).sort((a, b) => b.length - a.length)[0];
		if (remote !== undefined) {
			// A local branch named <remote>/<name> shadows the tracking ref: fetching would overwrite refs/remotes/<base> while rev-parse still resolves the local branch — skip the fetch then.
			const full = await git(["git", "-C", repo, "rev-parse", "--symbolic-full-name", base]);
			if (full.code !== 0 || full.stdout.trim() !== `refs/heads/${base}`) {
				const name = base.slice(remote.length + 1);
				const fetched = await git([
					"git",
					"-C",
					repo,
					"fetch",
					"--quiet",
					remote,
					`+refs/heads/${name}:refs/remotes/${remote}/${name}`,
				]);
				if (!ok(fetched)) return failure(`git fetch ${remote}`, fetched);
			}
		}
	}
	const resolved = await git(["git", "-C", repo, "rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
	const sha = resolved.stdout.trim().split("\n").pop() ?? "";
	if (!ok(resolved) || !COMMIT_ID.test(sha)) {
		const detail = resolved.stdout.trim();
		const error = `기준 ref를 찾을 수 없습니다: ${base}${detail === "" ? "" : ` (${redactThenClip(detail, 200)})`}`;
		return { ok: false, error };
	}
	// A base whose first segment names no configured remote may still resolve through a leftover tracking ref (a
	// hand-edited config leaves it behind, unlike `git remote remove`): refuse that stale ref. A local branch of the
	// same name is what resolved then (rev-parse prefers it); an ambiguous name yields no full name here, so it is
	// allowed too.
	if (remotes !== undefined) {
		const first = base.split("/")[0] ?? "";
		const configured = remotes.stdout.split("\n").some((name) => name.trim() === first);
		if (!configured) {
			const full = await git(["git", "-C", repo, "rev-parse", "--symbolic-full-name", base]);
			if (full.code === 0 && full.stdout.trim() === `refs/remotes/${base}`) {
				const error = `기준 ref의 원격이 없습니다: ${first} — refs/remotes/${base}가 오래된 추적 ref일 수 있어 기준으로 삼지 않습니다`;
				return { ok: false, error };
			}
		}
	}
	const added = await git(["git", "-C", repo, "worktree", "add", "--no-track", "-b", branch, worktree, sha]);
	return ok(added) ? { ok: true, value: null } : failure("git worktree add", added);
}
