import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { classifyLaneCompletion, LaneDiffUnavailable, retiresFile } from "../src/lanes/integrity";
import { integrityVerdictOf } from "../src/lanes/integrity-approval";
import { collectLaneDiff } from "../src/lanes/lane-diff";
import { defaultGit, GitOutputCapError, type GitRunner } from "../src/lanes/verify";
import type { LaneRow } from "../src/store/lane-rows";
import { git } from "./helpers/git-fixtures";
import { requireLane } from "./helpers/lane-fixtures-a";
import { useLandWorld } from "./helpers/lane-land-world";

const GUARDED = `import { check } from "../src/auth";
test("rejects an invalid token", () => {
	expect(() => check("")).toThrow("invalid token");
});
test("accepts a good token", () => {
	expect(check("TEST-discord-0")).toBe(true);
});
`;
const SOURCE = `export function check(token: string): boolean {
	if (token === "") throw new Error("invalid token");
	return true;
}
`;
const BASE = { "test/auth.test.ts": GUARDED, "src/auth.ts": SOURCE };
const GUARD = "guard_deletion_without_adversarial_regression";

describe("lane diff integrity", () => {
	const world = useLandWorld();

	function write(dir: string, files: Record<string, string>): void {
		for (const [name, text] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, name)), { recursive: true });
			writeFileSync(join(dir, name), text);
		}
	}
	function commit(dir: string, message: string): string {
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "--allow-empty", "-m", message);
		return git(dir, "rev-parse", "HEAD");
	}
	const mv = (dir: string, from: string, to: string): void => {
		mkdirSync(dirname(join(dir, to)), { recursive: true });
		git(dir, "mv", from, to);
	};
	const dropObject = (dir: string, rev: string): void => {
		const id = git(dir, "rev-parse", rev);
		const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
		rmSync(join(common, "objects", id.slice(0, 2), id.slice(2)), { force: true });
	};

	/** A repository with a base commit of `BASE`, then `work` committed on top. */
	function changed(work: (dir: string) => void): { dir: string; base: string; head: string } {
		const { repo } = world.plainHarness();
		write(repo, BASE);
		const base = commit(repo, "base");
		work(repo);
		return { dir: repo, base, head: commit(repo, "work") };
	}

	async function refusalsOf(dir: string, meta: { baseSha?: string; baseBranch?: string }, sha: string) {
		const lane = { name: "l", cwd: dir, meta, history: [] } as unknown as LaneRow;
		const readers = { plansRoot: () => undefined, warn: () => {} };
		return (await integrityVerdictOf(readers, lane, { summary: "done" } as never, sha)).refusals;
	}
	const categoriesOf = async (c: { dir: string; base: string; head: string }) =>
		(await refusalsOf(c.dir, { baseSha: c.base }, c.head)).map((r) => r.category);

	/** A claimed lane over a repository holding `BASE` and an origin, with auto-merge on. */
	async function claimed(work: (cwd: string) => void, afterCommit?: (cwd: string) => void) {
		const made = world.autoLandHarness();
		write(made.repo, BASE);
		commit(made.repo, "base");
		git(made.repo, "push", "-q", "origin", "main");
		const before = git(made.bare, "rev-parse", "main");
		const lane = await world.startLandLane(made.h, made.repo);
		write(lane.cwd, { "a.txt": "a\n" });
		work(lane.cwd);
		commit(lane.cwd, "work");
		afterCommit?.(lane.cwd);
		await world.claim(made.h, lane, "완료");
		await world.tick(made.h);
		return { ...made, before, row: requireLane(made.h, lane.name), after: git(made.bare, "rev-parse", "main") };
	}
	function expectBlocked(run: { row: LaneRow; before: string; after: string }, category: string) {
		expect(run.row.status).toBe("not-done");
		expect(JSON.stringify(run.row.history.filter((e) => e.event === "not_done"))).toContain(category);
		expect(run.after).toBe(run.before);
	}
	const todo = (cwd: string) => write(cwd, { "src/more.ts": "// TODO finish this\nexport const more = 1;\n" });

	describe("an unreadable diff is refused", () => {
		test("diff.orderFile in the lane's repository cannot blank the diff: the TODO still blocks the merge", async () => {
			// Set after the commit: `git commit` itself reads the order file.
			const run = await claimed(todo, (cwd) => {
				git(cwd, "config", "extensions.worktreeConfig", "true");
				git(cwd, "config", "--worktree", "diff.orderFile", "/nonexistent/order");
			});
			expectBlocked(run, "unfinished_work_marker");
		});

		test("a git diff that exits non-zero blocks the merge and says why", async () => {
			const run = await claimed(todo, (cwd) => dropObject(cwd, "HEAD:src/more.ts"));
			expectBlocked(run, "lane_diff_unavailable");
		});

		test("collectLaneDiff rejects a failing diff with the git line", async () => {
			const c = changed((dir) => todo(dir));
			dropObject(c.dir, "HEAD:src/more.ts");
			const read = collectLaneDiff(c.dir, { baseSha: c.base }, c.head);
			await expect(read).rejects.toBeInstanceOf(LaneDiffUnavailable);
			await expect(read).rejects.toThrow(/git diff 실패.*fatal/);
		});

		test("a git call that times out is refused, not judged as an empty diff", async () => {
			const c = changed(todo);
			const slow: GitRunner = (args) =>
				args.includes("diff") ? Promise.reject(new Error("git timed out after 1ms")) : defaultGit(args);
			const read = collectLaneDiff(c.dir, { baseSha: c.base }, c.head, slow);
			await expect(read).rejects.toBeInstanceOf(LaneDiffUnavailable);
			await expect(read).rejects.toThrow("timed out");
		});

		test("any reader error is a lane_diff_unavailable refusal", async () => {
			const lane = { name: "l", cwd: "/nowhere", meta: { baseBranch: "main" }, history: [] } as unknown as LaneRow;
			const readers = {
				collectDiff: () => Promise.reject(new Error("boom")),
				plansRoot: () => undefined,
				warn: () => {},
			};
			const { refusals: out } = await integrityVerdictOf(readers, lane, { summary: "done" } as never, "abc");
			expect(out.map((r) => r.category)).toEqual(["lane_diff_unavailable"]);
		});

		test("no common history with the base, or no repository, is unreadable", async () => {
			const c = changed(() => {});
			git(c.dir, "checkout", "-q", "--orphan", "alone");
			const orphan = commit(c.dir, "alone");
			await expect(collectLaneDiff(c.dir, { baseBranch: "main" }, orphan)).rejects.toBeInstanceOf(LaneDiffUnavailable);
			const gone = collectLaneDiff(join(c.dir, "missing"), { baseSha: c.base }, c.head);
			await expect(gone).rejects.toBeInstanceOf(LaneDiffUnavailable);
		});

		test("a recorded submodule in a repository whose index is over the output cap is still read", async () => {
			const c = changed((dir) => {
				write(dir, { "src/more.ts": "export const more = 1;\n" });
				mkdirSync(join(dir, "sub"));
				git(join(dir, "sub"), "init", "-q");
				git(join(dir, "sub"), "commit", "-q", "--allow-empty", "-m", "sub");
			});
			expect(git(c.dir, "ls-files", "-s", "sub")).toStartWith("160000 ");
			const capped: GitRunner = async (args) => {
				const result = await defaultGit(args);
				if (args.includes("ls-files") && result.stdout.length > 100) throw new GitOutputCapError(100);
				return result;
			};
			expect((await collectLaneDiff(c.dir, { baseSha: c.base }, c.head, capped)).diff).toContain("more = 1");
		});

		test("a really empty diff still passes and merges", async () => {
			const c = changed(() => {});
			expect((await collectLaneDiff(c.dir, { baseSha: c.base }, c.head)).diff).toBe("");
			expect(await categoriesOf(c)).toEqual([]);
		});
	});

	describe("a rename to a name that is not run is a deletion", () => {
		const removed = async (path: string) => categoriesOf(changed((dir) => git(dir, "rm", "-q", path)));

		test.each([
			["test/auth.test.ts", "test/auth.test.ts.disabled"],
			["src/auth.ts", "src/auth.txt"],
			["test/auth.test.ts", "test/auth.ts"],
			["test/auth.test.ts", "test/auth.test.ts.off"],
			["test/auth.test.ts", "test/auth.test.json"],
		])("%s -> %s refuses like git rm", async (from, to) => {
			const expected = await removed(from);
			expect(expected).toContain(GUARD);
			expect(await categoriesOf(changed((dir) => mv(dir, from, to)))).toEqual(expected);
		});

		test("a rename with edits is judged as the whole old file removed", async () => {
			const c = changed((dir) => {
				mv(dir, "test/auth.test.ts", "test/auth.ts");
				write(dir, { "test/auth.ts": GUARDED.replace("accepts a good token", "accepts a fine token") });
			});
			expect(await categoriesOf(c)).toContain(GUARD);
		});

		test("the retired name does not merge: the disabled test blocks", async () => {
			const run = await claimed((cwd) => mv(cwd, "test/auth.test.ts", "test/auth.test.ts.disabled"));
			expectBlocked(run, GUARD);
		});

		test("diff.renames=copies or false changes no verdict", async () => {
			for (const value of ["copies", "false"]) {
				const retired = changed((dir) => {
					git(dir, "config", "diff.renames", value);
					mv(dir, "test/auth.test.ts", "test/auth.test.ts.disabled");
				});
				expect(await categoriesOf(retired)).toContain(GUARD);
				const kept = changed((dir) => {
					git(dir, "config", "diff.renames", value);
					mv(dir, "test/auth.test.ts", "test/login.test.ts");
				});
				expect(await categoriesOf(kept)).toEqual([]);
			}
		});

		test("an old file that cannot be read from the base is refused", async () => {
			const c = changed((dir) => mv(dir, "test/auth.test.ts", "test/auth.test.ts.disabled"));
			dropObject(c.dir, `${c.base}:test/auth.test.ts`);
			expect(await categoriesOf(c)).toContain("lane_diff_unavailable");
		});

		test("a retired file over the git output cap is named as unread", async () => {
			const c = changed((dir) => mv(dir, "test/auth.test.ts", "test/auth.test.ts.disabled"));
			const { unread } = await collectLaneDiff(c.dir, { baseSha: c.base }, c.head, undefined, {
				totalMaxBytes: 10,
				maxFiles: 10,
				totalMs: 60_000,
				now: () => 0,
			});
			expect(unread).toEqual(["test/auth.test.ts"]);
		});

		test.each([
			["src/auth.ts", "src/login.ts"],
			["test/auth.test.ts", "test/login.test.ts"],
			["test/auth.test.ts", "test/deep/dir/auth.spec.ts"],
			["src/auth.ts", "lib/core/auth.ts"],
			["src/auth.ts", "src/auth.mts"],
			["test/auth.test.ts", "test/auth.test.mts"],
			["test/auth.test.ts", "test/auth.e2e-spec.ts"],
			["test/auth.test.ts", "test/auth.cy.ts"],
		])("%s -> %s is only a rename", async (from, to) => {
			expect(await categoriesOf(changed((dir) => mv(dir, from, to)))).toEqual([]);
		});

		test.each([
			["scripts/deploy.sh", "bin/deploy", false],
			["src/__tests__/helper.ts", "src/testing/helper.ts", false],
			["include/a.h", "include/a.hxx", false],
			["src/p.html", "src/p.hbs", false],
			["data/big.json", "data/big.geojson", false],
			["src/auth.ts", "src/auth.bak", true],
			["src/auth.ts", "src/auth.json", true],
			["src/__tests__/auth.test.ts", "src/__tests__/auth.ts", true],
			[".github/workflows/ci.yml", ".github/workflows/ci.yml.disabled", true],
			["README.md", "README.txt", false],
		])("%s -> %s retires the file: %p", (from, to, retired) => {
			expect(retiresFile(from, to)).toBe(retired);
		});

		test("a plain rename merges", async () => {
			const run = await claimed((cwd) => mv(cwd, "src/auth.ts", "src/login.ts"));
			expect(run.row.status).toBe("closed");
			expect(run.after).not.toBe(run.before);
		});

		test("the classifier counts no added line of a retired name as a kept guard", () => {
			const diff = [
				"diff --git a/test/auth.test.ts b/test/auth.ts",
				"similarity index 90%",
				"rename from test/auth.test.ts",
				"rename to test/auth.ts",
				"--- a/test/auth.test.ts",
				"+++ b/test/auth.ts",
				"@@ -2 +2 @@",
				'-test("rejects an invalid token", () => {',
				'+test("rejects an invalid token", () => {',
			].join("\n");
			expect(classifyLaneCompletion({ summary: "done", diff }).map((r) => r.category)).toContain(GUARD);
		});
	});
});
