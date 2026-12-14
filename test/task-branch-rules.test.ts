import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BranchRule, loadConfig } from "../src/config";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { baseProblem, branchProblem } from "../src/ref-safety";
import { parseBranchBase, resolveTaskBase } from "../src/tasks/base-ref";
import { branchRuleFor, resolveTaskBranch } from "../src/tasks/branch";
import { createTaskHostOps } from "../src/tasks/host";
import { removeRemoteWorktree } from "../src/tasks/host-sync";
import { TaskSpecError } from "../src/tasks/spec-error";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("task-branch-rules", () => {
	const tempDir = useTempDirs();

	const HANGUL = "feature/202611-배너교체";
	const COMPANY: BranchRule = {
		repoPrefix: "/home/dev/repo/",
		exclude: ["/home/dev/repo/personal"],
		pattern: "^(feature/\\d{6}|hotfix/\\d{8})-[^\\s/]+$",
		example: "feature/YYYYMM-기능명",
	};

	describe("AC-6: repoPrefix path boundary and exclude", () => {
		test("a repository matches on a path boundary only", () => {
			expect(branchRuleFor([COMPANY], "/home/dev/repo/web-app")).toBe(COMPANY);
			expect(branchRuleFor([COMPANY], "/home/dev/repo")).toBe(COMPANY);
			expect(branchRuleFor([COMPANY], "/home/dev/repo-x")).toBeUndefined();
			expect(branchRuleFor([COMPANY], "/home/dev/repository/app")).toBeUndefined();
		});

		test("exclude leaves a repository (and what is under it) out, on a boundary too", () => {
			expect(branchRuleFor([COMPANY], "/home/dev/repo/personal")).toBeUndefined();
			expect(branchRuleFor([COMPANY], "/home/dev/repo/personal/")).toBeUndefined();
			expect(branchRuleFor([COMPANY], "/home/dev/repo/personal-2")).toBe(COMPANY);
		});

		test("the longest matching prefix wins", () => {
			const inner: BranchRule = { ...COMPANY, repoPrefix: "/home/dev/repo/web", pattern: "^web/.+$" };
			expect(branchRuleFor([COMPANY, inner], "/home/dev/repo/web/app")).toBe(inner);
			expect(branchRuleFor([inner, COMPANY], "/home/dev/repo/other")).toBe(COMPANY);
		});
	});

	describe("AC-2/AC-3: resolveTaskBranch", () => {
		const repo = "/home/dev/repo/web-app";
		test("a rule demands a matching branch and shows its example", () => {
			expect(() => resolveTaskBranch([COMPANY], repo, undefined)).toThrow("feature/YYYYMM-기능명");
			expect(() => resolveTaskBranch([COMPANY], repo, "task/x")).toThrow("feature/YYYYMM-기능명");
			expect(resolveTaskBranch([COMPANY], repo, HANGUL)).toBe(HANGUL);
			expect(resolveTaskBranch([COMPANY], repo, "hotfix/20261127-긴급")).toBe("hotfix/20261127-긴급");
		});
		test("without a rule: absent → default, given → that name, unsafe → refused", () => {
			expect(resolveTaskBranch([COMPANY], "/home/dev/repo/personal", undefined)).toBeUndefined();
			expect(resolveTaskBranch(undefined, repo, "my/branch")).toBe("my/branch");
			expect(() => resolveTaskBranch(undefined, repo, "a;b")).toThrow("taskSpec.branch");
		});
		test("a matching pattern still passes the common safety check", () => {
			const loose: BranchRule = { ...COMPANY, pattern: ".*" };
			expect(() => resolveTaskBranch([loose], repo, "feature/202611-a$(id)")).toThrow("taskSpec.branch");
		});
	});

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
			]) {
				expect(branchProblem(bad), JSON.stringify(bad)).toBeDefined();
			}
		});

		test("r46 F6: HEAD is refused as a branch name; head, HEAD-x and foo/HEAD pass (git refuses only bare HEAD)", () => {
			expect(branchProblem("HEAD")).toBeDefined();
			for (const ok of ["head", "HEAD-x", "foo/HEAD", "HEAD/foo"]) {
				expect(branchProblem(ok), ok).toBeUndefined();
			}
		});

		const record = () => {
			const calls: string[][] = [];
			const run: ProcessRunner = async (cmd) => {
				calls.push(cmd);
				return { code: 0, stdout: cmd.includes("'rev-parse'") ? `${"a".repeat(40)}\n` : "", timedOut: false };
			};
			return { calls, run };
		};

		test("ssh worktree create, cleanup and diff carry the Hangul branch single-quoted", async () => {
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

		test("remote cleanup accepts the Hangul branch and refuses a metacharacter one", async () => {
			const { calls, run } = record();
			const input = { repo: "/home/dev/repo/app", worktree: "/home/dev/repo/app-t-1", branch: HANGUL };
			expect(await removeRemoteWorktree(run, "wsl", input)).toBeUndefined();
			expect(calls.length).toBeGreaterThan(0);
			const before = calls.length;
			expect(await removeRemoteWorktree(run, "wsl", { ...input, branch: "x;id" })).toContain("거절");
			expect(calls).toHaveLength(before);
		});
	});

	describe("AC-4: invalid branchRules are config errors", () => {
		let home: TestHome;
		beforeEach(() => {
			home = makeHome("jabbu-branch-rules-");
		});
		afterEach(() => home.remove());

		function write(branchRules: unknown): void {
			const path = join(home.dir, "config.json");
			const config = JSON.parse(readFileSync(path, "utf8"));
			writeFileSync(path, JSON.stringify({ ...config, herdr: {}, dispatchHosts: { h: { ssh: "h", branchRules } } }), {
				mode: 0o600,
			});
		}

		test("a valid rule loads", () => {
			write([COMPANY]);
			expect(loadConfig(home.dir).dispatchHosts?.h?.branchRules).toEqual([COMPANY]);
		});

		test("regex error, relative or unsafe prefix, unknown key, wrong shapes are refused", () => {
			for (const bad of [
				[{ ...COMPANY, pattern: "(" }],
				[{ ...COMPANY, pattern: "" }],
				[{ ...COMPANY, repoPrefix: "repo/" }],
				[{ ...COMPANY, repoPrefix: "/home/../etc" }],
				[{ ...COMPANY, exclude: ["rel"] }],
				[{ ...COMPANY, exclude: "/a" }],
				[{ ...COMPANY, prefix: "/x" }],
				[{ ...COMPANY, example: "" }],
				[{ repoPrefix: "/a/", pattern: "x" }],
				["rule"],
				{ repoPrefix: "/a/" },
			]) {
				write(bad);
				expect(() => loadConfig(home.dir), JSON.stringify(bad)).toThrow("dispatchHosts.h.branchRules");
			}
		});
	});

	describe("commitDocs under a repository commit-msg hook", () => {
		let root: string;
		beforeEach(() => {
			root = realpathSync(tempDir("jabbu-branch-hook-"));
		});
		afterEach(() => rmSync(root, { recursive: true, force: true }));

		function repoWithHook(hook: string): string {
			const git = (...args: string[]) => {
				const result = Bun.spawnSync(["git", "-C", root, ...args]);
				if (result.exitCode !== 0) throw new Error(result.stderr.toString());
				return result.stdout.toString().trim();
			};
			git("init", "-q", "-b", HANGUL);
			git("config", "user.email", "t@example.com");
			git("config", "user.name", "t");
			const target = join(root, ".git", "hooks", "commit-msg");
			writeFileSync(target, hook);
			chmodSync(target, 0o755);
			mkdirSync(join(root, "docs", "tasks", "T-20261127-04"), { recursive: true });
			writeFileSync(join(root, "docs", "tasks", "T-20261127-04", "spec.md"), "x\n");
			return git("rev-parse", "--show-toplevel");
		}

		// A company hook: the message must open with `[<branch>]`.
		const HOOK = `#!/bin/sh\ncase "$(head -n1 "$1")" in "[$(git symbolic-ref --short HEAD)]"*) exit 0;; esac\necho "message must start with [branch]" >&2\nexit 1\n`;

		test("a hook that demands a [branch] head is met on the second try, with the Hangul branch", async () => {
			const worktree = repoWithHook(HOOK);
			const ops = createTaskHostOps({});
			const done = await ops.commitDocs({ worktree, taskId: "T-20261127-04", branch: HANGUL });
			expect(done.ok).toBe(true);
			const subject = Bun.spawnSync(["git", "-C", worktree, "log", "-1", "--format=%s"]).stdout.toString().trim();
			expect(subject).toBe(`[${HANGUL}] docs(task): T-20261127-04 4문서`);
		});

		test("without a hook the plain title is kept", async () => {
			const worktree = repoWithHook("#!/bin/sh\nexit 0\n");
			const done = await createTaskHostOps({}).commitDocs({ worktree, taskId: "T-20261127-04", branch: HANGUL });
			expect(done.ok).toBe(true);
			expect(Bun.spawnSync(["git", "-C", worktree, "log", "-1", "--format=%s"]).stdout.toString().trim()).toBe(
				"docs(task): T-20261127-04 4문서",
			);
		});

		test("a hook that refuses both messages is a failure, not a swallowed error", async () => {
			const worktree = repoWithHook("#!/bin/sh\necho nope >&2\nexit 1\n");
			const done = await createTaskHostOps({}).commitDocs({ worktree, taskId: "T-20261127-04", branch: HANGUL });
			expect(done).toMatchObject({ ok: false });
		});
	});
});

describe("task-base-ref", () => {
	const SHA = "c".repeat(40);
	const REPO = "/home/dev/repo/web-app";
	const WORKTREE = "/home/dev/repo/web-app-t-20261127-01";
	const BRANCH = "feature/202611-x";

	/** A recording ssh runner: `answer` maps the remote command (words as the remote shell reads them) to a result. */
	function recorder(answer: (git: string[]) => { code: number; stdout: string } = () => ({ code: 0, stdout: "" })) {
		const calls: string[][] = [];
		const run: ProcessRunner = async (raw) => {
			const words = raw.slice(raw.indexOf("--") + 2).map((w) => (w.startsWith("'") ? w.slice(1, -1) : w));
			const git = words.slice(0, -1); // the trailing `2>&1`
			calls.push(git);
			return { ...answer(git), timedOut: false };
		};
		return { calls, run };
	}
	const happy = (remotes: string) => (git: string[]) =>
		git[3] === "remote"
			? { code: 0, stdout: remotes }
			: git[3] === "rev-parse"
				? { code: 0, stdout: `${SHA}\n` }
				: { code: 0, stdout: "" };
	/** No remotes configured; `rev-parse` resolves the base, and `--symbolic-full-name` answers `symbolic`. */
	const staleTracking = (symbolic: string) => (git: string[]) =>
		git[3] === "remote"
			? { code: 0, stdout: "" }
			: git[3] === "rev-parse" && git[4] === "--symbolic-full-name"
				? { code: 0, stdout: `${symbolic}\n` }
				: git[3] === "rev-parse"
					? { code: 0, stdout: `${SHA}\n` }
					: { code: 0, stdout: "" };
	const create = (run: ProcessRunner, base?: string) =>
		createTaskHostOps({ run, sshTarget: "wsl" }).createWorktree({
			repo: REPO,
			worktree: WORKTREE,
			branch: BRANCH,
			...(base === undefined ? {} : { base }),
		});
	const WORKTREE_ADD = ["git", "-C", REPO, "worktree", "add", "--no-track", "-b", BRANCH, WORKTREE, SHA];

	describe("AC-1: remote worktree creation order", () => {
		test("origin/master: remote → shadow check → fetch → rev-parse → worktree add --no-track from the sha", async () => {
			const { calls, run } = recorder(happy("origin\n"));
			expect(await create(run, "origin/master")).toEqual({ ok: true, value: null });
			expect(calls).toEqual([
				["git", "-C", REPO, "remote"],
				["git", "-C", REPO, "rev-parse", "--symbolic-full-name", "origin/master"],
				["git", "-C", REPO, "fetch", "--quiet", "origin", "+refs/heads/master:refs/remotes/origin/master"],
				["git", "-C", REPO, "rev-parse", "--verify", "--quiet", "origin/master^{commit}"],
				WORKTREE_ADD,
			]);
		});

		test("origin/feature/202611-x fetches the whole branch name after the remote", async () => {
			const { calls, run } = recorder(happy("origin\nupstream\n"));
			await create(run, "origin/feature/202611-x");
			expect(calls[2]).toEqual([
				"git",
				"-C",
				REPO,
				"fetch",
				"--quiet",
				"origin",
				"+refs/heads/feature/202611-x:refs/remotes/origin/feature/202611-x",
			]);
			expect(calls[3]).toEqual([
				"git",
				"-C",
				REPO,
				"rev-parse",
				"--verify",
				"--quiet",
				"origin/feature/202611-x^{commit}",
			]);
		});

		test("the longest remote name wins", async () => {
			const { calls, run } = recorder(happy("team\nteam/fork\n"));
			await create(run, "team/fork/dev");
			expect(calls[2]?.slice(4)).toEqual(["--quiet", "team/fork", "+refs/heads/dev:refs/remotes/team/fork/dev"]);
		});

		test("a local feature/202611-x (no remote prefix) is not fetched", async () => {
			const { calls, run } = recorder(happy("origin\n"));
			await create(run, "feature/202611-x");
			// The second rev-parse is the stale-tracking-ref check (`--symbolic-full-name`): no fetch runs.
			expect(calls.map((c) => c[3])).toEqual(["remote", "rev-parse", "rev-parse", "worktree"]);
			expect(calls[2]?.slice(3)).toEqual(["rev-parse", "--symbolic-full-name", "feature/202611-x"]);
		});

		test("a stale remote-tracking ref with no such remote is refused, and no worktree is added", async () => {
			const { calls, run } = recorder(staleTracking("refs/remotes/origin/master"));
			const result = await create(run, "origin/master");
			expect(result).toMatchObject({ ok: false });
			expect((result as { error: string }).error).toContain("원격이 없습니다");
			expect(calls.some((c) => c[3] === "worktree")).toBe(false);
		});

		test("a local branch of the same name is still a valid base", async () => {
			const { run } = recorder(staleTracking("refs/heads/origin/master"));
			expect(await create(run, "origin/master")).toEqual({ ok: true, value: null });
		});

		test("a local branch named origin/foo is not overwritten by fetching the remote's foo (r72 F3)", async () => {
			const { calls, run } = recorder((git) =>
				git[3] === "remote"
					? { code: 0, stdout: "origin\n" }
					: git[3] === "rev-parse" && git[4] === "--symbolic-full-name"
						? { code: 0, stdout: "refs/heads/origin/foo\n" }
						: git[3] === "fetch"
							? { code: 128, stdout: "fatal: couldn't find remote ref" }
							: git[3] === "rev-parse"
								? { code: 0, stdout: `${SHA}\n` }
								: { code: 0, stdout: "" },
			);
			// The remote has no such branch: without the shadow check the fetch would fail the whole creation.
			expect(await create(run, "origin/foo")).toEqual({ ok: true, value: null });
			expect(calls.some((c) => c[3] === "fetch")).toBe(false);
		});

		test("an ambiguous name (no full name) is not refused", async () => {
			const { run } = recorder(staleTracking(""));
			expect(await create(run, "origin/master")).toEqual({ ok: true, value: null });
		});

		test("no base: HEAD, no remote listing, no fetch, still --no-track from the sha", async () => {
			const { calls, run } = recorder(happy(""));
			await create(run);
			expect(calls).toEqual([["git", "-C", REPO, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], WORKTREE_ADD]);
		});

		test("a commit id is resolved like any ref and never fetched", async () => {
			const { calls, run } = recorder(happy(""));
			await create(run, SHA);
			expect(calls.map((c) => c[3])).toEqual(["rev-parse", "worktree"]);
		});

		test("a failed fetch or remote listing is an error, never a fallback to a stale local ref", async () => {
			const failing = (step: string) =>
				recorder((git) => (git[3] === step ? { code: 128, stdout: "fatal: boom" } : happy("origin\n")(git)));
			for (const step of ["remote", "fetch"]) {
				const { calls, run } = failing(step);
				const result = await create(run, "origin/master");
				expect(result).toMatchObject({ ok: false });
				expect((result as { error: string }).error).toContain("boom");
				expect(calls.some((c) => c[3] === "worktree")).toBe(false);
			}
		});

		test("an unresolvable base is an error that names it, and no worktree is added", async () => {
			const { calls, run } = recorder((git) =>
				git[3] === "rev-parse" ? { code: 1, stdout: "" } : { code: 0, stdout: "" },
			);
			expect(await create(run, "feature/missing")).toEqual({
				ok: false,
				error: "기준 ref를 찾을 수 없습니다: feature/missing",
			});
			expect(calls.some((c) => c[3] === "worktree")).toBe(false);
		});

		test("an unsafe base never reaches ssh", async () => {
			const { calls, run } = recorder();
			for (const base of ["a;b", "-x", "a..b", "x@{1}", "$(id)"])
				await expect(create(run, base)).rejects.toThrow("unsafe base");
			expect(calls).toEqual([]);
		});
	});

	describe("AC-2: base priority and safety", () => {
		const RULE: BranchRule = { repoPrefix: "/home/dev/repo/", pattern: ".*", example: "x", base: "origin/master" };
		test("taskSpec.base beats the rule's base, which beats HEAD", () => {
			expect(resolveTaskBase([RULE], REPO, "origin/develop")).toBe("origin/develop");
			expect(resolveTaskBase([RULE], REPO, undefined)).toBe("origin/master");
			expect(resolveTaskBase([{ ...RULE, base: undefined }], REPO, undefined)).toBe("HEAD");
			expect(resolveTaskBase(undefined, REPO, undefined)).toBe("HEAD");
			expect(resolveTaskBase([RULE], "/elsewhere/app", undefined)).toBe("HEAD");
		});
		test("an unsafe base is refused", () => {
			for (const bad of ["a;b", "-x", "a..b", "x@{1}", "a b", "x`id`"]) {
				expect(baseProblem(bad), bad).toBeDefined();
				expect(() => resolveTaskBase(undefined, REPO, bad)).toThrow("taskSpec.base");
			}
			for (const good of ["origin/master", "HEAD", "feature/202611-배너", SHA])
				expect(baseProblem(good), good).toBeUndefined();
		});
	});

	describe("AC-5: branchRules[].base in the config", () => {
		let home: TestHome;
		beforeEach(() => {
			home = makeHome("jabbu-base-rules-");
		});
		afterEach(() => home.remove());
		const rule = (base: unknown) => ({ repoPrefix: "/home/dev/repo/", pattern: "^x$", example: "x", base });

		function write(branchRules: unknown): void {
			const path = join(home.dir, "config.json");
			const config = JSON.parse(readFileSync(path, "utf8"));
			writeFileSync(path, JSON.stringify({ ...config, herdr: {}, dispatchHosts: { h: { ssh: "h", branchRules } } }), {
				mode: 0o600,
			});
		}

		test("a valid base loads", () => {
			write([rule("origin/master")]);
			expect(loadConfig(home.dir).dispatchHosts?.h?.branchRules?.[0]?.base).toBe("origin/master");
		});

		test("an empty, metacharacter or non-string base is a config error", () => {
			for (const bad of ["", "a;b", "$(id)", "-x", "a b", 5, null]) {
				write([rule(bad)]);
				expect(() => loadConfig(home.dir), JSON.stringify(bad)).toThrow("dispatchHosts.h.branchRules[0].base");
			}
		});
	});

	describe("parseBranchBase", () => {
		test("a branch or base shaped like a secret is refused at registration", () => {
			expect(() => parseBranchBase({ branch: "feat/xoxb-TEST-0" })).toThrow(TaskSpecError);
			expect(() => parseBranchBase({ branch: "task/T-1", base: "sk-TEST-0000000000000000" })).toThrow(/taskSpec\.base/);
		});

		test("plain refs are trimmed and kept as given", () => {
			expect(parseBranchBase({ branch: " task/T-1 ", base: " main " })).toEqual({ branch: "task/T-1", base: "main" });
			expect(parseBranchBase({})).toEqual({});
		});
	});
});
