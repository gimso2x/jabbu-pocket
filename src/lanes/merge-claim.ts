import type { GitResult, GitRunner } from "./verify";

/** `git -C <repo> <args>` that throws unless the exit code is allowed. */
type RepoGit = (args: string[], ok?: readonly number[]) => Promise<GitResult>;

/** The `RepoGit` of `repo` over `git`. */
function runIn(git: GitRunner, repo: string): RepoGit {
	return async (args, ok = [0]) => {
		const result = await git(["-C", repo, ...args]);
		if (!ok.includes(result.code)) throw new Error(`git ${args.join(" ")} failed (${result.code})`);
		return result;
	};
}

const IDENTITY = ["-c", "user.name=jabbu", "-c", "user.email=jabbu@localhost"];

/**
 * Whether a merge commit's own work reached `ref` by an equal patch (a cherry-pick `-m 1`, or an equivalent
 * single commit): a probe commit carrying the merge's tree on its first parent has its patch in `ref`.
 * `git cherry` never lists a merge commit itself, so the claim's own cherry line cannot say this — and a
 * merge claim must never count through the cherry test alone. A non-merge commit never counts here. A merge
 * that changed nothing adds no work of its own: it counts when its first parent is in `ref` (as-is, by an
 * equal patch, or itself a merge claim patched). The probe commit is written but never referenced.
 * Throws when git fails.
 */
async function mergeClaimPatched(git: GitRunner, repo: string, ref: string, sha: string): Promise<boolean> {
	const run = runIn(git, repo);
	const parents = await run(["rev-list", "--parents", "-n", "1", sha]);
	const parts = parents.stdout.trim().split(/\s+/);
	if (parts.length < 3) return false;
	const first = parts[1] ?? "";
	if ((await run(["diff", "--quiet", first, sha], [0, 1])).code === 0) {
		if ((await run(["merge-base", "--is-ancestor", first, ref], [0, 1])).code === 0) return true;
		const cherry = await run(["cherry", ref, first]);
		if (cherry.stdout.split("\n").some((line) => line.slice(2) === first && line.startsWith("-"))) return true;
		return mergeClaimPatched(git, repo, ref, first);
	}
	const probe = (
		await run([...IDENTITY, "commit-tree", `${sha}^{tree}`, "-p", first, "-m", "merge probe"])
	).stdout.trim();
	const cherry = await run(["cherry", ref, probe]);
	return cherry.stdout.split("\n").some((line) => line === `- ${probe}`);
}

/**
 * Whether a merge commit adds nothing beyond its parents that `ref` does not already have: its second parent is
 * in `ref`, and redoing the merge of its parents produces the merge's own tree — a clean merge of the base branch,
 * whose own patch (the whole second-parent side at once) no single commit in `ref` carries. A merge with a
 * conflict resolution fails the tree comparison and falls through to the probe instead. Throws when git fails.
 */
async function mergeCleanFromBase(git: GitRunner, repo: string, ref: string, sha: string): Promise<boolean> {
	const run = runIn(git, repo);
	const parts = (await run(["rev-list", "--parents", "-n", "1", sha])).stdout.trim().split(/\s+/);
	if (parts.length < 3) return false;
	const first = parts[1] ?? "";
	const second = parts[2] ?? "";
	if ((await run(["merge-base", "--is-ancestor", second, ref], [0, 1])).code !== 0) return false;
	const merged = await git(["-C", repo, "merge-tree", "--write-tree", first, second]);
	if (merged.code !== 0) return false;
	const tree = merged.stdout.split("\n")[0]?.trim();
	if (tree === undefined || tree === "") return false;
	return tree === (await run(["rev-parse", `${sha}^{tree}`])).stdout.trim();
}

/** One commit's author and author time (a rebase, an amend and a cherry-pick keep both; the committer's change). */
const AUTHORED = "--format=%H%x00%an%x00%ae%x00%at";

/**
 * Whether the branch tip carries the lane's work of its claim `sha`: each commit of the claim that is neither under
 * `tip` nor in `ref` has its own counterpart among the commits the tip has instead — one with an equal patch, or
 * else one with the same author and author time (a rebase or an amend that changed the patch). A counterpart counts
 * once, so a dropped commit is not covered by a sibling made in the same second. The claim's merge commits must be
 * accounted for in `ref` (`mergesAccounted`). Throws when git fails.
 */
export async function claimPairedInTip(
	git: GitRunner,
	input: { repo: string; ref: string; sha: string; tip: string; start: string },
): Promise<boolean> {
	const { repo, ref, sha, tip, start } = input;
	const run = runIn(git, repo);
	const lines = async (args: string[]) => (await run(args)).stdout.split("\n").filter((line) => line !== "");
	/** The commits of `of` that are not under `excluded`, by sha, with their author and author time. */
	const authored = async (of: string, ...excluded: string[]): Promise<Map<string, string>> => {
		const log = await lines(["log", "--no-merges", AUTHORED, of, ...[...excluded, start].map((c) => `^${c}`)]);
		return new Map(log.map((line) => [line.slice(0, line.indexOf("\0")), line.slice(line.indexOf("\0") + 1)]));
	};
	const owed = await authored(sha, tip, ref);
	const offered = await authored(tip, sha);
	if (owed.size > offered.size) return false;
	/** Gives each commit still owed an unused counterpart with the same key. */
	const pair = (owedKeys: ReadonlyMap<string, string>, offeredKeys: ReadonlyMap<string, string>): void => {
		for (const [commit, key] of owedKeys) {
			const match = [...offeredKeys].find(([other, otherKey]) => offered.has(other) && otherKey === key)?.[0];
			if (match === undefined) continue;
			owed.delete(commit);
			offered.delete(match);
		}
	};
	if (owed.size > 0) {
		/** The commits of `of` whose patch the other side has too (`git cherry`), by sha, with that patch. */
		const patches = async (of: string, other: string, among: ReadonlyMap<string, string>) => {
			const equal = (await lines(["cherry", other, of, start])).filter((line) => line.startsWith("- "));
			const found = new Map<string, string>();
			for (const commit of equal.map((line) => line.slice(2)).filter((c) => among.has(c))) {
				const shown = await run(["show", "--format=", "--binary", "--no-ext-diff", "--no-textconv", commit]);
				// Where the change sits is not part of it, as in a patch id.
				found.set(commit, shown.stdout.replace(/^index .*\n/gm, "").replace(/^@@ .*$/gm, "@@"));
			}
			return found;
		};
		pair(await patches(sha, tip, owed), await patches(tip, sha, offered));
		pair(new Map(owed), new Map(offered));
	}
	return owed.size === 0 && (await mergesAccounted(git, repo, ref, sha, start));
}

/**
 * Whether every merge commit in `ref..c` is accounted for in `ref`: an ancestor of it, a clean merge of the
 * base branch (`mergeCleanFromBase`), or its own work there by an equal patch (`mergeClaimPatched`). A merge
 * commit never shows in `git cherry`, so a bare cherry test passes vacuously once the merge's non-merge
 * commits are in — the merge's own content (e.g. a conflict resolution) may still be missing. Merges up to `start`
 * are not the lane's and are left out. Throws when git fails.
 */
export async function mergesAccounted(
	git: GitRunner,
	repo: string,
	ref: string,
	c: string,
	start: string | undefined,
): Promise<boolean> {
	const run = runIn(git, repo);
	const merges = await run(["rev-list", "--merges", `${ref}..${c}`, ...(start === undefined ? [] : [`^${start}`])]);
	for (const m of merges.stdout.split("\n").filter((line) => line !== "")) {
		if ((await run(["merge-base", "--is-ancestor", m, ref], [0, 1])).code === 0) continue;
		if (await mergeCleanFromBase(git, repo, ref, m)) continue;
		if (await mergeClaimPatched(git, repo, ref, m)) continue;
		return false;
	}
	return true;
}
