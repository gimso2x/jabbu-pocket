import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeLaneChanges, laneChangedFiles } from "../src/lanes/changes";
import { classifyLaneCompletion, laneDiffUnreadRefusal } from "../src/lanes/integrity";
import { collectLaneDiff, coordinationRefusals } from "../src/lanes/lane-diff";
import { checkLaneScope, outsideScope, parseLaneLeftovers, parseLaneScope } from "../src/lanes/scope";
import { defaultGit, type GitRunner, LANE_DIFF_MAX_BYTES } from "../src/lanes/verify";
import { redact } from "../src/redact";
import type { LaneLandState, LaneRow, LaneStatus } from "../src/store/lane-rows";
import { git, makeRepo } from "./helpers/git-fixtures";

describe("lane-diff", () => {
	const roots: string[] = [];
	afterAll(() => {
		for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	});
	const git = (cwd: string, ...args: string[]): string =>
		execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], {
			cwd,
			encoding: "utf8",
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
		}).trim();

	/** About `kb` kilobytes of distinct comment lines, with `extra` lines after them. */
	const filler = (kb: number, tag: string, ...extra: string[]): string =>
		`${Array.from({ length: Math.ceil((kb * 1024) / 40) }, (_, i) => `// ${tag} filler line number ${i}`).join("\n")}\n${extra.map((line) => `${line}\n`).join("")}`;

	/** A repository with one base commit; `lane(files)` commits the files and returns `{ dir, base, head }`. */
	function repoWith(files: Record<string, string>, before: Record<string, string> = {}, rename?: [string, string]) {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-lane-diff-"));
		roots.push(dir);
		git(dir, "init", "-q", "-b", "main");
		const write = (all: Record<string, string>) => {
			for (const [name, text] of Object.entries(all)) {
				mkdirSync(join(dir, name, ".."), { recursive: true });
				writeFileSync(join(dir, name), text);
			}
		};
		write({ "README.md": "base\n", ...before });
		git(dir, "add", ".");
		git(dir, "commit", "-q", "-m", "base");
		const base = git(dir, "rev-parse", "HEAD");
		if (rename !== undefined) git(dir, "mv", rename[0], rename[1]);
		write(files);
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "lane work");
		return { dir, base, head: git(dir, "rev-parse", "HEAD") };
	}

	const categories = (diff: string): string[] =>
		classifyLaneCompletion({ summary: "done", diff }).map((r) => r.category);

	describe("a diff past the output cap is read file by file (T-20261124-03 AC-4)", () => {
		test("(a) the whole is over 512KB but each file is under: no unread files, a late TODO is found", async () => {
			const { dir, base, head } = repoWith({
				"src/a.ts": filler(250, "a"),
				"src/b.ts": filler(250, "b"),
				"src/c.ts": filler(250, "c", "// TODO finish this"),
			});
			const { diff, unread } = await collectLaneDiff(dir, { baseSha: base }, head);
			expect(Buffer.byteLength(diff)).toBeGreaterThan(LANE_DIFF_MAX_BYTES);
			expect(unread).toEqual([]);
			expect(categories(diff)).toEqual(["unfinished_work_marker"]);
		});

		test("a `:`-leading file name is read as that file, not as pathspec magic", async () => {
			const { dir, base, head } = repoWith({
				":colon.ts": "// TODO finish the colon-named file\nexport const colon = 1;\n",
				"src/a.ts": filler(250, "a"),
				"src/b.ts": filler(250, "b"),
				"src/c.ts": filler(250, "c"),
			});
			const { diff, unread } = await collectLaneDiff(dir, { baseSha: base }, head);
			expect(unread).toEqual([]);
			expect(diff).toContain("+++ b/:colon.ts");
			expect(diff).toContain("// TODO finish the colon-named file");
			expect(categories(diff)).toEqual(["unfinished_work_marker"]);
		});

		test("(b) one code file over 512KB is named as unread; another file's TODO is still found", async () => {
			const { dir, base, head } = repoWith({
				"src/huge.ts": filler(700, "huge"),
				"src/small.ts": "// TODO later\nexport const small = 1;\n",
			});
			const { diff, unread } = await collectLaneDiff(dir, { baseSha: base }, head);
			expect(unread).toEqual(["src/huge.ts"]);
			expect(categories(diff)).toEqual(["unfinished_work_marker"]);
			const refusal = laneDiffUnreadRefusal(unread);
			expect(refusal).toMatchObject({ category: "lane_diff_unavailable" });
			expect(refusal.excerpt).toBe("읽지 못한 파일 1개: src/huge.ts");
			expect(refusal.remedy).toContain("나눠 커밋");
		});

		test("(b) the excerpt names the first three unread files", () => {
			expect(laneDiffUnreadRefusal(["a", "b", "c", "d"]).excerpt).toBe("읽지 못한 파일 4개: a, b, c…");
		});

		test("(c) only non-code files are large: nothing unread, nothing refused", async () => {
			const { dir, base, head } = repoWith({
				"docs/big.md": filler(700, "md"),
				"bun.lock": filler(700, "lock"),
				"src/ok.ts": "export const ok = 1;\n",
			});
			const { diff, unread } = await collectLaneDiff(dir, { baseSha: base }, head);
			expect(unread).toEqual([]);
			expect(diff).toContain("+++ b/src/ok.ts");
			expect(diff).not.toContain("filler line");
			expect(categories(diff)).toEqual([]);
		});

		test("(d) a large diff with a renamed file that dropped its guard: the deleted line is read", async () => {
			const guarded = (name: string) => filler(150, name, 'if (!ok) throw new Error("bad input");');
			const { dir, base, head } = repoWith(
				{
					"src/new-name.ts": filler(150, "old"),
					"src/x.ts": filler(250, "x"),
					"src/y.ts": filler(250, "y"),
				},
				{ "src/old-name.ts": guarded("old") },
				["src/old-name.ts", "src/new-name.ts"],
			);
			const { diff, unread } = await collectLaneDiff(dir, { baseSha: base }, head);
			expect(unread).toEqual([]);
			expect(categories(diff)).toEqual(["guard_deletion_without_adversarial_regression"]);
		});

		test("the total limits stop the reading: the rest is unread by name", async () => {
			const { dir, base, head } = repoWith({
				"src/a.ts": filler(250, "a"),
				"src/b.ts": filler(250, "b"),
				"src/c.ts": filler(250, "c"),
			});
			const limits = { totalMaxBytes: 8 * 1024 * 1024, maxFiles: 1, totalMs: 60_000, now: () => 0 };
			const byFiles = await collectLaneDiff(dir, { baseSha: base }, head, undefined, limits);
			expect(byFiles.unread).toEqual(["src/b.ts", "src/c.ts"]);
			expect(byFiles.diff).toContain("+++ b/src/a.ts");
			const byBytes = await collectLaneDiff(dir, { baseSha: base }, head, undefined, {
				...limits,
				maxFiles: 9,
				totalMaxBytes: 300_000,
			});
			expect(byBytes.unread).toEqual(["src/b.ts", "src/c.ts"]);
			let tick = 0;
			const byTime = await collectLaneDiff(dir, { baseSha: base }, head, undefined, {
				...limits,
				maxFiles: 9,
				totalMs: 10,
				now: () => (tick++ === 0 ? 0 : 10),
			});
			expect(byTime.unread).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
		});
	});

	describe("coordinationRefusals: a claim's diff must not carry doc/boulder.json changes", () => {
		const refusalOf = (diff: string) => coordinationRefusals(diff).map((r) => r.category);

		test("an added, edited or deleted doc/boulder.json refuses once", () => {
			const added = `diff --git a/doc/boulder.json b/doc/boulder.json
--- a/doc/boulder.json
+++ b/doc/boulder.json
@@ -1 +1,2 @@
+{"claimed": true}`;
			expect(refusalOf(added)).toEqual(["coordination_file_change"]);
			expect(coordinationRefusals(added)).toHaveLength(1);
			const deleted = `diff --git a/doc/boulder.json b/doc/boulder.json
--- a/doc/boulder.json
+++ /dev/null
@@ -1 +0,0 @@
-{"claimed": true}`;
			expect(refusalOf(deleted)).toEqual(["coordination_file_change"]);
		});

		test("a rename away from doc/boulder.json with edits refuses, and so does a rename onto it", () => {
			const away = `diff --git a/doc/boulder.json b/doc/state/boulder.json
--- a/doc/boulder.json
+++ b/doc/state/boulder.json
@@ -1 +1,2 @@
 {"claimed": true}
+{"moved": true}`;
			expect(refusalOf(away)).toEqual(["coordination_file_change"]);
			expect(coordinationRefusals(away)[0]?.excerpt).toContain("doc/boulder.json");
			const onto = `diff --git a/doc/other.json b/doc/boulder.json
--- a/doc/other.json
+++ b/doc/boulder.json
@@ -1 +1,2 @@
 {"claimed": true}
+{"moved": true}`;
			expect(refusalOf(onto)).toEqual(["coordination_file_change"]);
			expect(coordinationRefusals(onto)[0]?.excerpt).toContain("doc/boulder.json");
		});

		test("headers with no hunk refuse nothing: a mode flip is not a change", () => {
			const mode = `diff --git a/doc/boulder.json b/doc/boulder.json
--- a/doc/boulder.json
+++ b/doc/boulder.json
old mode 100644
new mode 100755`;
			expect(refusalOf(mode)).toEqual([]);
		});

		test("another file, a pure rename, and the same path inside a hunk body do not refuse", () => {
			const other = `diff --git a/doc/plans/x.md b/doc/plans/x.md
--- a/doc/plans/x.md
+++ b/doc/plans/x.md
@@ -1 +1 @@
- old
+ new`;
			expect(refusalOf(other)).toEqual([]);
			const renamed = `diff --git a/doc/boulder.json b/doc/state/boulder.json
--- a/doc/boulder.json
+++ b/doc/state/boulder.json
similarity index 100%
rename from doc/boulder.json
rename to doc/state/boulder.json`;
			expect(refusalOf(renamed)).toEqual([]);
			// A hunk body may look like a header (`--- a/…` next to `+++ b/…`): inside a hunk it is content, not one.
			const disguised = `diff --git a/src/x.ts b/src/x.ts
--- a/src/x.ts
+++ b/src/x.ts
@@ -1,2 +1,2 @@
--- a/doc/boulder.json
+++ b/doc/boulder.json
+ kept`;
			expect(refusalOf(disguised)).toEqual([]);
		});
	});
});

describe("lane-changes", () => {
	// computeLaneChanges: real git repositories in temp directories; the lane
	// branches are made in the repository itself (the computation reads refs only, never a worktree).

	let repos: string[] = [];

	afterEach(() => {
		for (const repo of repos) rmSync(repo, { recursive: true, force: true });
		repos = [];
	});

	const baseOf = (repo: string): string => git(repo, "symbolic-ref", "--short", "HEAD");

	/** Writes `files` (path → content) in `repo` and commits them on the checked-out branch; returns the new HEAD. */
	function commit(repo: string, files: Record<string, string | Uint8Array>): string {
		for (const [path, content] of Object.entries(files)) writeFileSync(join(repo, path), content);
		git(repo, "add", "--", ...Object.keys(files));
		git(repo, "commit", "-q", "-m", "change");
		return git(repo, "rev-parse", "HEAD");
	}

	/** Makes `branch` off `base`, commits `files` on it and returns to `base`; returns the branch tip. */
	function branchWith(repo: string, base: string, branch: string, files: Record<string, string | Uint8Array>): string {
		git(repo, "checkout", "-q", "-b", branch, base);
		const tip = commit(repo, files);
		git(repo, "checkout", "-q", base);
		return tip;
	}

	function laneRow(
		name: string,
		repo: string,
		baseBranch: string,
		over: { sha?: string; status?: LaneStatus; land?: LaneLandState } = {},
	): LaneRow {
		return {
			name,
			title: name,
			threadRef: "D1:1.1",
			originKey: `jabbu/work/${name}`,
			cwd: repo,
			sessionDir: "/tmp/none",
			status: over.status ?? "closed",
			history: [],
			meta: {
				startedAt: 0,
				lastProgressAt: 0,
				steerSeq: 0,
				repo,
				branch: `lane/${name}`,
				baseBranch,
				...(over.sha === undefined ? {} : { sha: over.sha }),
				...(over.land === undefined ? {} : { land: { state: over.land, attempts: 0 } }),
			},
			createdAt: 0,
			updatedAt: 0,
		};
	}

	const lines = (n: number, word = "line"): string => Array.from({ length: n }, (_, i) => `${word} ${i}\n`).join("");
	const BINARY = new Uint8Array([0, 1, 2, 3, 0, 255, 0, 7]);

	/** A repository whose base holds `old.ts` (3 lines) and a lane `me` changing 3 files: +10 −2, one binary. */
	function laneRepo(): { repo: string; base: string; sha: string } {
		const repo = makeRepo(repos, "jabbu-lane-changes-");
		const base = baseOf(repo);
		commit(repo, { "old.ts": "a\nb\nc\n" });
		const sha = branchWith(repo, base, "lane/me", {
			"old.ts": "a\nx\ny\nz\n", // −b −c +x +y +z: +3 −2
			"new.ts": lines(7), // +7
			"image.bin": BINARY,
		});
		return { repo, base, sha };
	}

	describe("computeLaneChanges", () => {
		test("AC-1: file count, line sums and top (most changed first); the binary counts as a file only", async () => {
			const { repo, base, sha } = laneRepo();
			const changes = await computeLaneChanges(laneRow("me", repo, base, { sha }), []);
			expect(changes).toEqual({
				sha,
				files: 3,
				insertions: 10,
				deletions: 2,
				top: [
					{ path: "new.ts", added: 7, deleted: 0 },
					{ path: "old.ts", added: 3, deleted: 2 },
				],
				overlaps: [],
				baseDrift: [],
			});
		});

		test("AC-2: base drift and overlaps with unmerged lanes of the same repository only", async () => {
			const { repo, base, sha } = laneRepo();
			// The base changes old.ts and README.md after the merge-base: only old.ts is this lane's file too.
			commit(repo, { "old.ts": "a\nb\nc\nd\n", "README.md": "changed\n" });
			branchWith(repo, base, "lane/open", { "new.ts": "other\n", "solo.ts": "x\n" });
			branchWith(repo, base, "lane/held", { "old.ts": "held\n" });
			branchWith(repo, base, "lane/done", { "new.ts": "landed\n" });
			branchWith(repo, base, "lane/gone", { "new.ts": "discarded\n" });
			branchWith(repo, base, "lane/apart", { "solo.ts": "only\n" });
			const elsewhere = makeRepo(repos, "jabbu-lane-changes-other-");
			branchWith(elsewhere, baseOf(elsewhere), "lane/far", { "new.ts": "far\n" });
			const me = laneRow("me", repo, base, { sha });
			const others = [
				me,
				laneRow("open", repo, base, { status: "working" }),
				laneRow("held", repo, base, { status: "closed", land: "blocked" }),
				laneRow("done", repo, base, { status: "closed", land: "landed" }),
				laneRow("gone", repo, base, { status: "closed", land: "discarded" }),
				laneRow("apart", repo, base, { status: "not-done" }),
				laneRow("far", elsewhere, baseOf(elsewhere), { status: "working" }),
				laneRow("nobranch", repo, base, { status: "paused" }),
			];
			const changes = await computeLaneChanges(me, others);
			expect(changes.baseDrift).toEqual(["old.ts"]);
			expect(changes.overlaps).toEqual([
				{ lane: "open", files: ["new.ts"] },
				{ lane: "held", files: ["old.ts"] },
			]);
			expect(changes.overlapError).toBeUndefined();
			expect(changes.files).toBe(3);
		});

		test("AC-3: this lane's own diff failing is `error` without a throw; another lane failing is `overlapError` only", async () => {
			const { repo, base, sha } = laneRepo();
			commit(repo, { "old.ts": "a\nb\nc\nd\n" });
			branchWith(repo, base, "lane/broken", { "new.ts": "broken\n" });
			branchWith(repo, base, "lane/fine", { "new.ts": "fine\n" });
			const me = laneRow("me", repo, base, { sha });
			const failNumstat: GitRunner = (args) =>
				args.includes("--numstat")
					? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: bad object\n" })
					: defaultGit(args);
			const own = await computeLaneChanges(me, [], failNumstat);
			expect(own).toMatchObject({ sha, files: 0, insertions: 0, deletions: 0, top: [], overlaps: [], baseDrift: [] });
			expect(own.error).toContain("diff --numstat 실패");
			const throwing: GitRunner = () => Promise.reject(new Error("git missing"));
			expect((await computeLaneChanges(me, [], throwing)).error).toContain("git missing");

			const failBroken: GitRunner = (args) =>
				args.some((arg) => arg.includes("lane/broken") && arg.includes(".."))
					? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: broken\n" })
					: defaultGit(args);
			const others = [
				laneRow("broken", repo, base, { status: "working" }),
				laneRow("fine", repo, base, { status: "working" }),
			];
			const partial = await computeLaneChanges(me, others, failBroken);
			expect(partial.error).toBeUndefined();
			expect(partial.files).toBe(3);
			expect(partial.top.map((entry) => entry.path)).toEqual(["new.ts", "old.ts"]);
			expect(partial.baseDrift).toEqual(["old.ts"]);
			expect(partial.overlaps).toEqual([{ lane: "fine", files: ["new.ts"] }]);
			expect(partial.overlapError).toContain("레인 broken");
		});

		test("AC-3b: a renamed file reads as a delete and an add even with rename detection configured", async () => {
			const repo = makeRepo(repos, "jabbu-lane-changes-rename-");
			const base = baseOf(repo);
			git(repo, "config", "diff.renames", "copies");
			commit(repo, { "keep.ts": lines(20, "same") });
			git(repo, "checkout", "-q", "-b", "lane/mv", base);
			git(repo, "mv", "keep.ts", "moved.ts");
			const sha = commit(repo, { "moved.ts": `${lines(20, "same")}extra\n` });
			git(repo, "checkout", "-q", base);
			const changes = await computeLaneChanges(laneRow("mv", repo, base, { sha }), []);
			expect(changes.error).toBeUndefined();
			expect(changes).toMatchObject({ files: 2, insertions: 21, deletions: 20 });
			expect(changes.top).toEqual([
				{ path: "moved.ts", added: 21, deleted: 0 },
				{ path: "keep.ts", added: 0, deleted: 20 },
			]);
		});
	});

	describe("scope check and leftovers", () => {
		test("AC-2: every changed file is listed (no top-5 cap), and all of them outside the scope are kept", async () => {
			const repo = makeRepo(repos, "jabbu-lane-scope-");
			const base = baseOf(repo);
			mkdirSync(join(repo, "src", "lanes"), { recursive: true });
			mkdirSync(join(repo, "src", "tasks"), { recursive: true });
			const outside = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`src/tasks/x${i}.ts`, lines(i + 1)]));
			const sha = branchWith(repo, base, "lane/me", { "src/lanes/in.ts": lines(2), ...outside });
			const files = await laneChangedFiles(repo, base, sha);
			expect(files).toHaveLength(8);
			const row = laneRow("me", repo, base, { sha });
			row.meta.scope = ["src/lanes/**"];
			const result = await checkLaneScope(row, sha);
			expect(result.scopeError).toBeUndefined();
			expect(result.scopeViolations?.slice().sort()).toEqual(Object.keys(outside).sort());
			// Inside the scope only: nothing recorded; no scope: no violations (and no protected file, so no raise).
			expect(outsideScope(["src/lanes/a.ts", "src/lanes/sub/b.ts"], ["src/lanes/**"])).toEqual([]);
			const unscoped = await checkLaneScope(laneRow("me", repo, base, { sha }), sha);
			expect(unscoped).toEqual({ scopeViolations: undefined, scopeError: undefined });
		});

		test("a protected file in the claim raises the lane's risk to its path floor, never an unrated lane to its default", async () => {
			const repo = makeRepo(repos, "jabbu-lane-path-risk-");
			const base = baseOf(repo);
			mkdirSync(join(repo, "src", "safety"), { recursive: true });
			mkdirSync(join(repo, "src", "release"), { recursive: true });
			const l3 = branchWith(repo, base, "lane/a", { "src/safety/approval.ts": lines(1), "README.md": "x\n" });
			const rated = laneRow("a", repo, base, { sha: l3 });
			rated.meta.risk = "L1";
			expect(await checkLaneScope(rated, l3)).toEqual({
				scopeViolations: undefined,
				scopeError: undefined,
				risk: "L3",
				riskRaisedBy: ["src/safety/approval.ts"],
			});
			// Unrated counts as DEFAULT_LANE_RISK (L3): an L3 floor leaves it unrated, an L4 one raises it.
			expect((await checkLaneScope(laneRow("a", repo, base, { sha: l3 }), l3)).risk).toBeUndefined();
			const l4 = branchWith(repo, base, "lane/b", { "src/release/leak-check.ts": lines(1) });
			expect((await checkLaneScope(laneRow("b", repo, base, { sha: l4 }), l4)).risk).toBe("L4");
			// A git failure holds the merge for an unscoped lane too: the path floor could not be read.
			const failing: GitRunner = async (args) =>
				args.includes("--name-only") ? { code: 128, stdout: "", stderr: "fatal: bad object\n" } : defaultGit(args);
			expect((await checkLaneScope(laneRow("b", repo, base, { sha: l4 }), l4, failing)).scopeError).toContain("fatal");
		});

		test("AC-3: a git failure is scopeError (one line), never an empty violation list", async () => {
			const repo = makeRepo(repos, "jabbu-lane-scope-");
			const base = baseOf(repo);
			const sha = branchWith(repo, base, "lane/me", { "a.ts": "a\n" });
			const failing: GitRunner = async (args) =>
				args.includes("--name-only") ? { code: 128, stdout: "", stderr: "fatal: bad object\n" } : defaultGit(args);
			const row = laneRow("me", repo, base, { sha });
			row.meta.scope = ["src/**"];
			const result = await checkLaneScope(row, sha, failing);
			expect(result.scopeViolations).toBeUndefined();
			expect(result.scopeError).toContain("fatal: bad object");
		});

		test("leftovers: at most 20 items of {text, blocking}; text redacted and cut to 200 characters", () => {
			const long = "가".repeat(300);
			const parsed = parseLaneLeftovers([
				{ text: long, blocking: false },
				{ text: "토큰 xoxb-TEST-0 정리", blocking: true },
			]);
			expect(parsed.ok).toBe(true);
			if (!parsed.ok) return;
			expect(parsed.value[0]?.text).toHaveLength(200);
			expect(parsed.value[1]).toEqual({ text: redact("토큰 xoxb-TEST-0 정리"), blocking: true });
			expect(parseLaneLeftovers(undefined)).toEqual({ ok: true, value: [] });
			expect(parseLaneLeftovers([{ text: "a" }]).ok).toBe(false);
			expect(parseLaneLeftovers(Array.from({ length: 21 }, () => ({ text: "a", blocking: false }))).ok).toBe(false);
			expect(parseLaneScope(["/abs/**"]).ok).toBe(false);
			expect(parseLaneScope(["./src/**"])).toEqual({ ok: true, value: ["src/**"] });
		});
	});
});
