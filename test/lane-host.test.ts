import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_STDOUT_CAP, dispatchEnv } from "../src/dispatch/omp";
import { createLaneHostOps } from "../src/lanes/host";
import { keptIgnoredPaths, keptReason } from "../src/lanes/host-sync";
import { readRegularFile } from "../src/lanes/read-regular-file";
import { failedCommandDetail } from "../src/lanes/signal-eval";
import type { ProcessRunner, RunProcessOptions, RunProcessResult } from "../src/omp/process-runner-types";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

describe("lane-host-hidden", () => {
	const tempDir = useTempDirs();
	const HIDING_FLAGS = ["--assume-unchanged", "--skip-worktree"];

	const git = (dir: string, ...args: string[]): string =>
		execFileSync("git", ["-C", dir, ...args], { env: dispatchEnv(process.env), encoding: "utf8" }).trim();

	let root: string;
	let repo: string;

	beforeEach(() => {
		root = realpathSync(tempDir("jabbu-host-hidden-"));
		repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo], { env: dispatchEnv(process.env) });
		git(repo, "config", "user.name", "t");
		git(repo, "config", "user.email", "t@example.test");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "a.txt"), "task a\n");
		writeFileSync(join(repo, "run.sh"), "#!/bin/sh\n");
		chmodSync(join(repo, "run.sh"), 0o755);
		git(repo, "add", "a.txt", "run.sh");
		git(repo, "commit", "-q", "-m", "init");
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	describe("headOf hidden changes (the remote landing's cleanliness gate)", () => {
		const headOf = () => createLaneHostOps().headOf(repo);

		test("a clean worktree reads clean", async () => {
			const head = await headOf();
			expect(head.clean).toBe(true);
			expect(head.sha).toBe(git(repo, "rev-parse", "HEAD"));
		});

		test("a plain uncommitted edit reads not clean (as before)", async () => {
			writeFileSync(join(repo, "a.txt"), "edited\n");
			expect((await headOf()).clean).toBe(false);
		});

		test.each(HIDING_FLAGS)("an edit hidden by %s reads not clean", async (flag) => {
			git(repo, "update-index", flag, "a.txt");
			writeFileSync(join(repo, "a.txt"), "hidden edit\n");
			expect(git(repo, "status", "--porcelain")).toBe("");
			expect((await headOf()).clean).toBe(false);
		});

		test("a flag without an edit still reads clean", async () => {
			git(repo, "update-index", "--assume-unchanged", "a.txt");
			git(repo, "update-index", "--skip-worktree", "run.sh");
			expect((await headOf()).clean).toBe(true);
		});

		test("an execute-bit change under --assume-unchanged reads not clean", async () => {
			git(repo, "update-index", "--assume-unchanged", "a.txt");
			chmodSync(join(repo, "a.txt"), 0o755);
			expect(git(repo, "status", "--porcelain")).toBe("");
			expect((await headOf()).clean).toBe(false);
		});
	});

	describe("headOf hidden changes: gitlinks (a submodule's HEAD is the content)", () => {
		const headOf = () => createLaneHostOps().headOf(repo);

		const addSubmodule = (): string => {
			const srcRepo = join(root, "sub-src");
			execFileSync("git", ["init", "-q", "-b", "main", srcRepo], { env: dispatchEnv(process.env) });
			git(srcRepo, "config", "user.name", "t");
			git(srcRepo, "config", "user.email", "t@example.test");
			git(srcRepo, "config", "commit.gpgsign", "false");
			writeFileSync(join(srcRepo, "s.txt"), "sub\n");
			git(srcRepo, "add", "s.txt");
			git(srcRepo, "commit", "-q", "-m", "sub init");
			git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", srcRepo, "sub");
			git(repo, "commit", "-q", "-m", "add sub");
			return join(repo, "sub");
		};

		const moveSubmoduleHead = (sub: string): void => {
			writeFileSync(join(sub, "s.txt"), "moved\n");
			git(sub, "add", "s.txt");
			git(sub, "-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "-m", "sub moved");
		};

		test.each(HIDING_FLAGS)("an unmodified readable submodule flagged %s reads clean", async (flag) => {
			addSubmodule();
			git(repo, "update-index", flag, "sub");
			expect(git(repo, "status", "--porcelain")).toBe("");
			expect((await headOf()).clean).toBe(true);
		});

		test("a flagged submodule whose HEAD moved reads not clean", async () => {
			const sub = addSubmodule();
			git(repo, "update-index", "--assume-unchanged", "sub");
			moveSubmoduleHead(sub);
			expect(git(repo, "status", "--porcelain")).toBe("");
			expect((await headOf()).clean).toBe(false);
		});

		test("a flagged submodule git cannot read keeps the refusal", async () => {
			const sub = addSubmodule();
			git(repo, "update-index", "--assume-unchanged", "sub");
			rmSync(join(sub, ".git"), { recursive: true, force: true });
			expect((await headOf()).clean).toBe(false);
		});
	});
});

describe("lane-host-read-cap", () => {
	const tempDir = useTempDirs();

	describe("readRegularFile size cap", () => {
		test("a file past 64 KiB is refused, like the SSH read path; a small file still reads", async () => {
			const dir = tempDir("jabbu-read-cap-");
			const small = join(dir, "small.md");
			const big = join(dir, "big.md");
			writeFileSync(small, "hello\n");
			writeFileSync(big, "x".repeat(DEFAULT_STDOUT_CAP + 1));
			await expect(readRegularFile(small)).resolves.toEqual(Buffer.from("hello\n"));
			await expect(readRegularFile(big)).rejects.toThrow("is too large to read");
			await expect(readRegularFile(join(dir, "missing.md"))).resolves.toBeUndefined();
		});
	});
});

describe("readBytes marks only guard refusals as deterministic", () => {
	const tempDir = useTempDirs();

	test("local guard refusals carry the flag; an unreadable file does not", async () => {
		const base = realpathSync(tempDir("jabbu-readbytes-"));
		const wt = join(base, "wt");
		mkdirSync(wt);
		writeFileSync(join(wt, "real"), "x");
		symlinkSync(join(wt, "real"), join(wt, "link"));
		const ops = createLaneHostOps();
		expect(await ops.readBytes(join(wt, "link"), wt)).toMatchObject({ ok: false, deterministic: true });
		// A path component that is a regular file makes the open fail with ENOTDIR: an I/O error, not a guard refusal.
		const broken = await ops.readBytes(join(wt, "real", "child"), wt);
		expect(broken.ok).toBe(false);
		expect("deterministic" in broken).toBe(false);
	});
});

describe("host runCheck / headOf", () => {
	function recorder(answer: Partial<RunProcessResult> = {}) {
		const calls: {
			cmd: string[];
			cwd: string | undefined;
			timeoutMs: number | undefined;
			stdoutMode?: RunProcessOptions["stdoutMode"];
		}[] = [];
		const run: ProcessRunner = async (cmd, opts) => {
			calls.push({ cmd, cwd: opts.cwd, timeoutMs: opts.timeoutMs, stdoutMode: opts.stdoutMode });
			return { code: 0, stdout: "", timedOut: false, ...answer };
		};
		return { calls, run };
	}

	test("AC-6: local argv runs as the process itself in the worktree, 120 s; output is stdout then stderr", async () => {
		const { calls, run } = recorder({ code: 1, stdout: "out\n", stderr: "err\n" });
		const ops = createLaneHostOps({ run });
		const result = await ops.runCheck({ worktree: "/r/wt", argv: ["bun", "test", "$HOME; id"], timeoutMs: 120_000 });
		expect(calls).toEqual([
			{ cmd: ["bun", "test", "$HOME; id"], cwd: "/r/wt", timeoutMs: 120_000, stdoutMode: "head-tail" },
		]);
		expect(result).toEqual({ code: 1, output: "out\n\nerr\n", timedOut: false });
		await expect(ops.runCheck({ worktree: "/r/wt; id", argv: ["x"], timeoutMs: 1 })).rejects.toThrow("unsafe path");
	});

	test("runCheck forwards result.truncated even when stdout is shorter than CHECK_STDOUT_CAP and preserves tail failure summary", async () => {
		const tail = "(fail) auth guard rejects bad token [2.10ms]\n 1 fail\n";
		const { calls, run } = recorder({
			code: 1,
			stdout: `preamble\n…[truncated 9000000 chars]…\n${tail}`,
			truncated: true,
		});
		const ops = createLaneHostOps({ run });
		const result = await ops.runCheck({ worktree: "/r/wt", argv: ["bun", "test"], timeoutMs: 120_000 });
		expect(calls[0]?.stdoutMode).toBe("head-tail");
		expect(result.truncated).toBe(true);
		const detail = failedCommandDetail(result.code, result.output);
		expect(detail).toContain("(fail) auth guard rejects bad token");
		expect(detail).toContain("1 fail");
	});

	test("AC-6: a real local run sees the worktree as cwd and its arguments verbatim (no shell)", async () => {
		const dir = realpathSync(tempDir("jabbu-check-"));
		const ops = createLaneHostOps({});
		const pwd = await ops.runCheck({ worktree: dir, argv: ["pwd"], timeoutMs: 120_000 });
		expect(pwd).toEqual({ code: 0, output: `${dir}\n`, timedOut: false });
		const echo = await ops.runCheck({ worktree: dir, argv: ["echo", "$HOME;", "`id`"], timeoutMs: 120_000 });
		expect(echo.output).toBe("$HOME; `id`\n");
	});

	test("headOf reads untracked files whatever the repo config says (qa-i #124)", async () => {
		const seen: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			seen.push([...cmd]);
			return { code: 0, stdout: cmd.includes("rev-parse") ? `${"c".repeat(40)}\n` : "", timedOut: false };
		};
		await createLaneHostOps({ run }).headOf("/r/wt");
		expect(seen.find((cmd) => cmd.includes("status"))).toContain("--untracked-files=all");
	});

	test("headOf: HEAD sha plus whether git status --porcelain is empty; git failure throws", async () => {
		const sha = "c".repeat(40);
		const answers =
			(porcelain: string, revParse = { code: 0, stdout: `${sha}\n` }): ProcessRunner =>
			async (cmd) => ({
				...(cmd.includes("rev-parse") ? revParse : { code: 0, stdout: porcelain }),
				timedOut: false,
			});
		expect(await createLaneHostOps({ run: answers("") }).headOf("/r/wt")).toEqual({ sha, clean: true });
		expect(await createLaneHostOps({ run: answers("?? new.ts\n") }).headOf("/r/wt")).toEqual({ sha, clean: false });
		await expect(
			createLaneHostOps({ run: answers("", { code: 128, stdout: "fatal: not a git repository" }) }).headOf("/r/wt"),
		).rejects.toThrow("git rev-parse failed");
	});
});

describe("keptIgnoredPaths: harness state is not worth keeping", () => {
	const roots: string[] = [];
	afterAll(() => {
		for (const root of roots) rmSync(root, { recursive: true, force: true });
	});
	const git = async (args: string[]) => {
		const proc = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		return { code: await proc.exited, stdout, stderr };
	};
	/** A real repository whose ignore rules cover the harness state, with `files` written (all ignored). */
	async function worktree(files: string[]): Promise<string> {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-kept-"));
		roots.push(dir);
		await git(["-C", dir, "init", "-q"]);
		writeFileSync(
			join(dir, ".gitignore"),
			"/doc/boulder.json\n/doc/ulw-execute/\n/doc/super-run/\n/pr-body.md\n.env\nPROGRESS.md\ndoc/notes.md\nsub/doc/boulder.json\n*next-env.d.ts\nnext-env.d.ts.bak\n",
		);
		for (const file of files) {
			mkdirSync(dirname(join(dir, file)), { recursive: true });
			writeFileSync(join(dir, file), "x\n");
		}
		return dir;
	}
	const HARNESS = ["doc/boulder.json", "doc/ulw-execute/a/state.json", "doc/super-run/run.json", "pr-body.md"];

	test("only harness state (the listing carries a `doc/` line): nothing is kept", async () => {
		const dir = await worktree(HARNESS);
		expect(
			(await git(["-C", dir, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"])).stdout,
		).toContain("doc/");
		expect(await keptIgnoredPaths(git, dir)).toEqual({ ok: true, paths: [] });
	});

	for (const other of ["doc/notes.md", ".env", "PROGRESS.md", "sub/doc/boulder.json"]) {
		test(`harness state beside ${other}: ${other} is kept, the harness state is not`, async () => {
			const dir = await worktree([...HARNESS, other]);
			const kept = await keptIgnoredPaths(git, dir);
			if (!kept.ok) throw new Error(kept.reason);
			expect(kept.paths).toContain(other);
			expect(kept.paths.filter((path) => /^doc\/(?:boulder|ulw-execute|super-run)|^pr-body\.md$/.test(path))).toEqual(
				[],
			);
		});
	}

	/** A Next.js app: `app/` holds a tracked source, so git lists the ignored files in it one by one. */
	async function nextApp(ignored: string[]): Promise<string> {
		const dir = await worktree(ignored);
		mkdirSync(join(dir, "app"), { recursive: true });
		writeFileSync(join(dir, "app/page.tsx"), "x\n");
		await git(["-C", dir, "add", "app/page.tsx"]);
		return dir;
	}

	test("next-env.d.ts at the root and below is rebuilt output: nothing is kept", async () => {
		const dir = await nextApp(["next-env.d.ts", "app/next-env.d.ts"]);
		expect(await keptIgnoredPaths(git, dir)).toEqual({ ok: true, paths: [] });
	});

	test("beside next-env.d.ts, .env and look-alike names are kept", async () => {
		const others = ["app/.env", "app/my-next-env.d.ts", "app/next-env.d.ts.bak"];
		const dir = await nextApp(["app/next-env.d.ts", ...others]);
		const kept = await keptIgnoredPaths(git, dir);
		if (!kept.ok) throw new Error(kept.reason);
		expect(kept.paths.sort()).toEqual(others);
	});

	test("a missing worktree keeps nothing; a failed listing is an error, never an empty list", async () => {
		expect(await keptIgnoredPaths(git, join(tmpdir(), "jabbu-kept-missing-dir"))).toEqual({ ok: true, paths: [] });
		const dir = mkdtempSync(join(tmpdir(), "jabbu-kept-nogit-"));
		roots.push(dir);
		expect((await keptIgnoredPaths(git, dir)).ok).toBe(false);
	});

	test("keptReason names the count and shows the first five paths", () => {
		const reason = keptReason(["a", "b", "c", "d", "e", "f"], "/wt");
		expect(reason).toContain("git이 무시하는 파일 6건(a; b; c; d; e; …)");
		expect(reason).toContain("/wt");
	});
});
