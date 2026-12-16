import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LaneDiffUnavailable } from "../src/lanes/integrity";
import { collectLaneDiff } from "../src/lanes/lane-diff";
import { defaultGit, nestedRepos, verifyClaim } from "../src/lanes/verify";
import { git, makeRepo } from "./helpers/git-fixtures";

describe("a repository nested in the lane worktree (QA #224)", () => {
	const repos: string[] = [];
	afterAll(() => {
		for (const dir of repos) rmSync(dir, { recursive: true, force: true });
	});

	/** A repo with a clean tree whose nested `git init` directory is ignored, so outer `status` prints nothing. */
	function repoWithHiddenNested(): { repo: string; base: string } {
		const repo = makeRepo(repos);
		const base = git(repo, "rev-parse", "HEAD");
		writeFileSync(join(repo, ".gitignore"), "nested/\n");
		git(repo, "add", "--", ".gitignore");
		git(repo, "commit", "-q", "-m", "ignore nested");
		const nested = join(repo, "nested");
		mkdirSync(nested);
		git(nested, "init", "-q");
		writeFileSync(join(nested, "work.ts"), "export const x = 1;\n");
		return { repo, base };
	}

	test("verifyClaim refuses the lane even when the outer tree looks clean", async () => {
		const { repo, base } = repoWithHiddenNested();
		expect(git(repo, "status", "--porcelain")).toBe("");
		const result = await verifyClaim({ repo, commit: "HEAD", summary: "s" }, repo, base);
		expect(result.ok).toBe(false);
		expect(result.ok === false && result.reasons.join()).toContain("nested_repo: nested");
	});

	test("collectLaneDiff does not read the outer diff as the whole work: it is unavailable", async () => {
		const { repo, base } = repoWithHiddenNested();
		const head = git(repo, "rev-parse", "HEAD");
		await expect(collectLaneDiff(repo, { baseSha: base }, head)).rejects.toBeInstanceOf(LaneDiffUnavailable);
	});

	test("a regular repository passes both, and a symlinked directory is not walked into", async () => {
		const repo = makeRepo(repos);
		const base = git(repo, "rev-parse", "HEAD");
		const other = makeRepo(repos);
		symlinkSync(other, join(repo, "link"));
		git(repo, "add", "link");
		git(repo, "commit", "-q", "-m", "link");
		const head = git(repo, "rev-parse", "HEAD");
		expect(await nestedRepos(repo, defaultGit)).toEqual([]);
		const result = await verifyClaim({ repo, commit: "HEAD", summary: "s" }, repo, base);
		expect(result).toEqual({ ok: true, sha: head });
		const diff = await collectLaneDiff(repo, { baseSha: base }, head);
		expect(diff.diff).toContain("link");
	});

	test("a submodule the outer repository records is not a nested repository", async () => {
		const repo = makeRepo(repos);
		const inner = makeRepo(repos);
		git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "sub");
		git(repo, "commit", "-q", "-m", "add submodule");
		expect(await nestedRepos(repo, defaultGit)).toEqual([]);
	});
});
