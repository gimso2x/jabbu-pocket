import { describe, expect, test } from "bun:test";
import { createTaskHostOps } from "../src/lanes/host";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { branchProblem } from "../src/ref-safety";

const HANGUL = "feature/202611-배너교체";

describe("AC-5: one branch safety check for worktree, land and cleanup", () => {
	test("Hangul and the old task/lane names pass", () => {
		for (const ok of [HANGUL, "task/T-20261127-04", "lane/L-20261127-01", "main", "release/1.2"]) {
			expect(branchProblem(ok), ok).toBeUndefined();
		}
	});
	test("shell metacharacters, options, whitespace and bad ref shapes are refused", () => {
		for (const bad of [
			"",
			"-D",
			"a b",
			"a\tb",
			"a\nb",
			"a;b",
			"a&b",
			"a|b",
			"a<b",
			"a>b",
			"a'b",
			'a"b',
			"a`b",
			"a$(id)",
			"a\\b",
			"a..b",
			"a//b",
			"a/",
			"/a",
			"a.lock",
			"a/.b",
			"a.",
			"a@{1}",
			"a:b",
			"a~b",
			"a*b",
			`feature/${"가".repeat(201)}`,
		])
			expect(branchProblem(bad), JSON.stringify(bad)).toBeDefined();
	});

	test("r46 F6: HEAD is refused as a branch name; head, HEAD-x and foo/HEAD pass (git refuses only bare HEAD)", () => {
		expect(branchProblem("HEAD")).toBeDefined();
		for (const ok of ["head", "HEAD-x", "foo/HEAD", "HEAD/foo"]) expect(branchProblem(ok), ok).toBeUndefined();
	});

	const record = () => {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			return { code: 0, stdout: cmd.includes("'rev-parse'") ? `${"a".repeat(40)}\n` : "", timedOut: false };
		};
		return { calls, run };
	};

	test("ssh worktree create and cleanup carry the Hangul branch single-quoted", async () => {
		const { calls, run } = record();
		const ops = createTaskHostOps({ run, sshTarget: "wsl" });
		const git = { repo: "/home/dev/repo/app", worktree: "/home/dev/repo/app-t-1", branch: HANGUL };
		expect(await ops.createWorktree(git)).toEqual({ ok: true, value: null });
		await ops.removeWorktree(git);
		expect(calls[1]?.slice(7, -1)).toEqual([
			"'git'",
			"'-C'",
			"'/home/dev/repo/app'",
			"'worktree'",
			"'add'",
			"'--no-track'",
			"'-b'",
			`'${HANGUL}'`,
			"'/home/dev/repo/app-t-1'",
			`'${"a".repeat(40)}'`,
		]);
		expect(calls.some((c) => c.includes(`'${HANGUL}'`) && c.includes("'-D'"))).toBe(true);
		// Every remote word is quoted: nothing but the trailing `2>&1` reaches the remote shell bare.
		for (const cmd of calls) for (const word of cmd.slice(7, -1)) expect(word).toMatch(/^'.*'$/s);
	});

	test("an unsafe branch never reaches ssh", async () => {
		const { calls, run } = record();
		const ops = createTaskHostOps({ run, sshTarget: "wsl" });
		const git = { repo: "/r/app", worktree: "/r/app-t-1" };
		for (const branch of ["a;rm -rf ~", "x$(id)", "-b", "a b"]) {
			await expect(ops.createWorktree({ ...git, branch })).rejects.toThrow("unsafe branch");
			await expect(ops.removeWorktree({ ...git, branch })).rejects.toThrow("unsafe branch");
		}
		expect(calls).toEqual([]);
	});
});

const SHA = "c".repeat(40);
const REPO = "/home/dev/repo/web-app";
const WORKTREE = "/home/dev/repo/web-app-t-20261127-01";
const BRANCH = "feature/202611-x";

describe("lane worktree creation", () => {
	const gitC = (...args: string[]) => ["git", "-C", REPO, ...args];
	const WORKTREE_ADD = ["git", "-C", REPO, "worktree", "add", "--no-track", "-b", BRANCH, WORKTREE, SHA];
	/** A recording ssh runner: the remote command's words as the remote shell reads them; `rev-parse` answers `rev`. */
	function recorder(rev = { code: 0, stdout: `${SHA}\n` }) {
		const calls: string[][] = [];
		const run: ProcessRunner = async (raw) => {
			const words = raw.slice(raw.indexOf("--") + 2).map((w) => (w.startsWith("'") ? w.slice(1, -1) : w));
			const git = words.slice(0, -1); // the trailing `2>&1`
			calls.push(git);
			return { ...(git[3] === "rev-parse" ? rev : { code: 0, stdout: "" }), timedOut: false };
		};
		return { calls, run };
	}
	const create = (run: ProcessRunner) =>
		createTaskHostOps({ run, sshTarget: "wsl" }).createWorktree({ repo: REPO, worktree: WORKTREE, branch: BRANCH });

	test("HEAD is resolved to a commit, nothing is fetched, and the worktree is added --no-track from the sha", async () => {
		const { calls, run } = recorder();
		expect(await create(run)).toEqual({ ok: true, value: null });
		expect(calls).toEqual([gitC("rev-parse", "--verify", "--quiet", "HEAD^{commit}"), WORKTREE_ADD]);
	});

	test("an unresolvable HEAD is an error that names it, and no worktree is added", async () => {
		const { calls, run } = recorder({ code: 1, stdout: "" });
		expect(await create(run)).toEqual({ ok: false, error: "기준 ref를 찾을 수 없습니다: HEAD" });
		expect(calls.some((c) => c[3] === "worktree")).toBe(false);
	});
});
