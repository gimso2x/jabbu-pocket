// r70 F2: with the tree gone, the probe never throws on the fetch — the claim-vs-base check still runs, so a
// branch deleted by hand on the host cannot make the probe fail on every tick.
import { afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { probeLandedOutside } from "../src/lanes/land-outside";
import { defaultGit, type GitRunner } from "../src/lanes/verify";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";
import { assertAsyncProp } from "./helpers/prop";

let repos: string[] = [];
afterEach(() => {
	for (const repo of repos) removeRepoAndWorktrees(repo);
	repos = [];
});

/** `defaultGit` with a throwaway identity: the probe mints squash-probe commits (`commit-tree`). */
const gitRunner: GitRunner = (args) => defaultGit(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);

describe("probeLandedOutside tree-gone properties (r70 F2)", () => {
	test("a failing fetch never aborts the tree-gone probe: merged claims are found, unlanded ones are not", async () => {
		await assertAsyncProp(
			fc.asyncProperty(fc.boolean(), fc.boolean(), async (fetchThrows, merged) => {
				const repo = makeRepo(repos);
				const base = git(repo, "rev-parse", "HEAD");
				git(repo, "checkout", "-q", "-b", "lane/x");
				const claim = commitIn(repo, "work.txt");
				git(repo, "checkout", "-q", "main");
				if (merged) git(repo, "merge", "-q", "--no-ff", "lane/x", "-m", "merge lane");
				const remote = {
					fetchBranch: async (): Promise<string> => {
						if (fetchThrows) throw new Error("원격 브랜치 fetch 실패");
						return claim;
					},
					clean: async () => true,
				};
				const found = await probeLandedOutside(
					gitRunner,
					{ repo, worktree: repo, branch: "lane/x", baseBranch: "main", baseSha: base, claim },
					true,
					remote,
				);
				expect(found).toEqual(merged ? { sha: claim, pushed: false } : undefined);
			}),
			10,
		);
	}, 60000);
});
