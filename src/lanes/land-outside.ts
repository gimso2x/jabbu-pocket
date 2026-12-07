import { ancestorOf, CLAIM_SHA, type ExternalLandInput, externallyLanded, statusOf } from "./land";
import type { GitResult, GitRunner } from "./verify";

/** `git -C <repo> <args>` that throws unless the exit code is allowed. */
type RepoGit = (args: string[], ok?: readonly number[]) => Promise<GitResult>;
const runIn =
	(git: GitRunner, repo: string): RepoGit =>
	async (args, ok = [0]) => {
		const result = await git(["-C", repo, ...args]);
		if (!ok.includes(result.code)) throw new Error(`git ${args.join(" ")} failed (${result.code})`);
		return result;
	};

/**
 * Whether the claim commit alone reached the base branch outside the lane (merged, then the lane tree removed by
 * hand): the claim as it is or by an equal patch. The branch is not read, so this still works after it is gone.
 * `pushed`: `origin/<baseBranch>` has it too. Throws when git fails (nothing may change then).
 */
export async function claimInBase(
	git: GitRunner,
	input: { repo: string; baseBranch: string; claim: string },
): Promise<{ sha: string; pushed: boolean } | undefined> {
	const run = runIn(git, input.repo);
	if (!CLAIM_SHA.test(input.claim)) return undefined;
	const claimed = await run(["rev-parse", "--verify", "-q", `${input.claim}^{commit}`], [0, 1]);
	if (claimed.code !== 0) return undefined;
	const sha = claimed.stdout.trim();
	const base = `refs/heads/${input.baseBranch}`;
	// Only the claim's own line counts: an unpushed ancestor must not veto a claim that is there by an equal patch.
	const patched = async (ref: string): Promise<boolean> => {
		const cherry = await run(["cherry", ref, sha]);
		return cherry.stdout.split("\n").some((line) => line.slice(2) === sha && line.startsWith("-"));
	};
	const inBase =
		(await run(["merge-base", "--is-ancestor", sha, base], [0, 1])).code === 0 ||
		(await patched(base)) ||
		(await squashedIn(run, base, sha));
	if (!inBase) return undefined;
	const pushed =
		(await pushedOutside(git, { repo: input.repo, baseBranch: input.baseBranch, sha })) ||
		(await squashedIn(run, `refs/remotes/origin/${input.baseBranch}`, sha));
	return { sha, pushed };
}

/**
 * Whether the work of a `merged-not-pushed` lane reached `origin/<baseBranch>` later (pushed by hand, or after a
 * rebase onto a base branch someone else pushed): `sha` is in the live remote tip as it is or by an equal patch.
 * The live tip is read with `ls-remote`, not the tracking ref: no tick fetches this repository, so the tracking ref
 * can lag a hand push forever. Only `merged-not-pushed` lanes are checked, so the network cost stays on those lanes.
 * A tip that cannot be read (no `origin`, the remote unreachable) is "not seen pushed", not an error — the old
 * tracking-ref read answered the same way when the ref was absent. Other git failures throw.
 */
export async function pushedOutside(
	git: GitRunner,
	input: { repo: string; baseBranch: string; sha: string },
): Promise<boolean> {
	const run = runIn(git, input.repo);
	const listed = await git(["-C", input.repo, "ls-remote", "origin", `refs/heads/${input.baseBranch}`]);
	if (listed.code !== 0) return false;
	const remoteSha = listed.stdout.trim().split(/\s+/)[0] ?? "";
	if (remoteSha === "") return false;
	if (remoteSha === input.sha) return true;
	if ((await run(["cat-file", "-e", `${input.sha}^{commit}`], [0, 1, 128])).code !== 0) return false;
	if (await ancestorOf(git, input.repo, input.baseBranch, input.sha, remoteSha)) return true;
	// Only the claim's own line counts (a merge claim has no cherry line): an unpushed ancestor cannot veto an equal patch.
	const cherry = (await run(["cherry", remoteSha, input.sha])).stdout.split("\n");
	return cherry.some((line) => line.slice(2) === input.sha && line.startsWith("-"));
}

/**
 * Whether `commit`'s work reached `ref` as one squashed commit (a PR squash merge): its tree laid on its merge base
 * with `ref` as a single commit is an equal patch of a commit in `ref`. The probe commit is written but never referenced.
 */
async function squashedIn(run: RepoGit, ref: string, commit: string): Promise<boolean> {
	if ((await run(["rev-parse", "--verify", "-q", `${ref}^{commit}`], [0, 1])).code !== 0) return false;
	const base = await run(["merge-base", ref, commit], [0, 1]);
	if (base.code !== 0) return false;
	const from = base.stdout.trim();
	// Nothing beyond the merge base: no work to find (an ancestor of `ref` is found by the other checks).
	if ((await run(["diff", "--quiet", from, commit], [0, 1])).code === 0) return false;
	const identity = ["-c", "user.name=jabbu", "-c", "user.email=jabbu@localhost"];
	const tree = `${commit}^{tree}`;
	const probe = (await run([...identity, "commit-tree", tree, "-p", from, "-m", "squash probe"])).stdout.trim();
	const cherry = await run(["cherry", ref, probe]);
	return cherry.stdout.split("\n").some((line) => line === `- ${probe}`);
}

/**
 * `externallyLanded`, or else the branch squash-merged: the claim is on the branch, the worktree is clean and the
 * branch tip's work is one commit of the base branch. `pushed`: `origin/<baseBranch>` has that commit too.
 */
export async function landedOutside(
	git: GitRunner,
	input: ExternalLandInput,
): Promise<{ sha: string; pushed: boolean } | undefined> {
	const found = await externallyLanded(git, input);
	if (found !== undefined || !CLAIM_SHA.test(input.claim)) return found;
	const run = runIn(git, input.repo);
	const claimed = await run(["rev-parse", "--verify", "-q", `${input.claim}^{commit}`], [0, 1]);
	const tip = await run(["rev-parse", "--verify", "-q", `refs/heads/${input.branch}^{commit}`], [0, 1]);
	if (claimed.code !== 0 || tip.code !== 0) return undefined;
	const [sha, head] = [claimed.stdout.trim(), tip.stdout.trim()];
	if ((await run(["merge-base", "--is-ancestor", sha, head], [0, 1])).code !== 0) return undefined;
	if (!(await squashedIn(run, `refs/heads/${input.baseBranch}`, head))) return undefined;
	const status = await statusOf(git, input.worktree);
	if ("failed" in status) throw new Error(status.failed);
	if (status.dirty.length > 0) return undefined;
	return { sha, pushed: await squashedIn(run, `refs/remotes/origin/${input.baseBranch}`, head) };
}
