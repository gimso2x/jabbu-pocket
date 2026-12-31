import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { probeLandedOutside, workLanded } from "../src/lanes/land-outside";
import { defaultGit, type GitRunner } from "../src/lanes/verify";
import { git } from "./helpers/git-fixtures";
import { useTempDirs } from "./helpers/tracked-temp-dir";

// A git that cannot tell (exit 128: a damaged object, an unreadable pack, a missing ref) is never "the work is not
// there": the check of a merged PR, and the probe of a merge made outside the lane, throw and are asked again. The same
// probe holds back when the branch moves under it.

const tempDir = useTempDirs();
const BRANCH = "lane/x";
const BASE = "refs/heads/main";

interface Scene {
	repo: string;
	worktree: string;
	start: string;
	claim: string;
}

function commit(dir: string, files: Record<string, string>): string {
	for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
	git(dir, "add", "--", ...Object.keys(files));
	git(dir, "commit", "-q", "-m", `write ${Object.keys(files).join(" ")}`);
	return git(dir, "rev-parse", "HEAD");
}

/** A lane of two commits (on its branch, or on a detached HEAD) under a base branch that moved on; `land` is what someone else did there. */
function scene(land: (repo: string, claim: string) => void, detached = false): Scene {
	const root = tempDir("jabbu-unreadable-");
	const [repo, bare, worktree] = [join(root, "repo"), join(root, "bare"), join(root, "wt")];
	git(root, "init", "-q", "--bare", bare);
	git(root, "init", "-q", "-b", "main", repo);
	const start = commit(repo, { "README.md": "hello\n" });
	git(repo, "remote", "add", "origin", bare);
	git(repo, "worktree", "add", "-q", "-b", BRANCH, worktree);
	if (detached) git(worktree, "checkout", "-q", "--detach");
	commit(worktree, { a: "a\n", b: "b\n" });
	const claim = commit(worktree, { c: "c\n", d: "d\n" });
	commit(repo, { elsewhere: "main\n" });
	land(repo, claim);
	git(repo, "push", "-q", "origin", "main");
	return { repo, worktree, start, claim };
}

const squashed = (repo: string, claim: string): void => {
	git(repo, "merge", "-q", "--squash", claim);
	git(repo, "commit", "-q", "-m", "squashed");
	// The claim's own content is gone from the tip: only the squash commit itself tells.
	commit(repo, { a: "a later\n" });
};
const rewritten = (repo: string): void => {
	commit(repo, { a: "a\n", c: "c\n" });
	commit(repo, { b: "b\n", d: "d\n" });
};
const half = (repo: string): void => void commit(repo, { a: "a\n", c: "c\n" });

/** Questions whose 128 is no answer: `cherry` may have no merge base, and an unreachable `origin` is "not seen pushed". */
const MUST_THROW = ["merge-base", "diff", "rev-parse", "rev-list", "commit-tree", "reflog", "status"];
/** The git command of `-C <dir> [-c <setting>…] <command> …`. */
const verbOf = (args: readonly string[]): string =>
	String(args.find((arg, i) => !arg.startsWith("-") && !/^-[cC]$/.test(args[i - 1] ?? "")));

describe("a git that cannot tell is never 'the work is not there'", () => {
	test.each([
		["squash-merged, tree standing", squashed, false, false, true],
		["squash-merged, tree gone", squashed, false, true, true],
		["rewritten into other commits, tree standing", rewritten, false, false, true],
		["rewritten into other commits from a detached HEAD", rewritten, true, false, true],
		["half of it there, tree standing", half, false, false, false],
		["half of it there, tree gone", half, false, true, false],
	])(
		"%s: every question that fails throws or leaves the answer as it is",
		async (_name, land, detached, treeGone, landed) => {
			const { repo, worktree, start, claim } = scene(land, detached);
			const asked: string[] = [];
			const probe = (failAt?: number) => {
				let n = 0;
				const runner: GitRunner = async (args) => {
					if (failAt === undefined) asked.push(verbOf(args));
					return n++ === failAt ? { code: 128, stdout: "", stderr: "fatal: unable to read tree" } : defaultGit(args);
				};
				const input = { repo, worktree, branch: BRANCH, baseBranch: "main", baseSha: start, start, claim };
				return probeLandedOutside(runner, input, treeGone);
			};
			const answer = await probe();
			expect(answer?.sha).toBe(landed ? claim : undefined);
			expect(asked.filter((verb) => MUST_THROW.includes(verb)).length).toBeGreaterThan(4);
			const failed = await Promise.all(asked.map((_verb, at) => probe(at).catch(() => "threw" as const)));
			for (const [at, got] of failed.entries()) {
				const verb = String(asked[at]);
				if (MUST_THROW.includes(verb)) expect([at, verb, got]).toEqual([at, verb, "threw"]);
				else if (got !== "threw") expect([at, verb, got?.sha]).toEqual([at, verb, answer?.sha]);
			}
		},
		60_000,
	);

	test("a damaged object and a ref that is not there", async () => {
		const { repo, start, claim } = scene(squashed);
		expect(await workLanded(defaultGit, { repo, ref: BASE, sha: claim, start })).toBe(true);
		const missing = workLanded(defaultGit, { repo, ref: "refs/remotes/origin/gone", sha: claim, start });
		await expect(missing).rejects.toThrow("merge-base --is-ancestor");
		// The claim's tree, zeroed in place: the history still reads, what it changed does not.
		const tree = git(repo, "rev-parse", `${claim}^{tree}`);
		const file = join(repo, ".git/objects", tree.slice(0, 2), tree.slice(2));
		chmodSync(file, 0o644);
		writeFileSync(file, "");
		await expect(workLanded(defaultGit, { repo, ref: BASE, sha: claim, start })).rejects.toThrow("failed (128)");
	});
});

test("a commit made on the branch while the probe asks keeps the lane open", async () => {
	const merged = (repo: string, claim: string) => {
		git(repo, "merge", "-q", "--squash", claim);
		git(repo, "commit", "-q", "-m", "squashed");
	};
	const { repo, worktree, start, claim } = scene(merged, true);
	const input = { repo, worktree, branch: BRANCH, baseBranch: "main", baseSha: start, start, claim };
	expect((await probeLandedOutside(defaultGit, input, false))?.sha).toBe(claim);
	const late: GitRunner = async (args) => {
		const answer = await defaultGit(args);
		if (verbOf(args) === "reflog") {
			const made = git(repo, "commit-tree", "-p", start, "-m", "late work", `${claim}^{tree}`);
			git(repo, "update-ref", `refs/heads/${BRANCH}`, made);
		}
		return answer;
	};
	expect(await probeLandedOutside(late, input, false)).toBeUndefined();
});
