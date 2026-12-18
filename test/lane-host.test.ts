import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_STDOUT_CAP, dispatchEnv, remoteShellQuote } from "../src/dispatch/omp";
import { createTaskHostOps } from "../src/lanes/host";
import { keptIgnoredPaths, keptReason } from "../src/lanes/host-sync";
import { readRegularFile } from "../src/lanes/read-regular-file";
import { parseRemoteRead, remoteReadArgv } from "../src/lanes/remote-file-io";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { unquoteRemote } from "./helpers/ssh-words";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

type Reply = Partial<RunProcessResult>;
type Script = (words: string[]) => Reply | undefined;

/**
 * A fake ssh: every call is recorded (target and remote words, quotes taken off); `script` answers by the remote words,
 * else exit 0 with no output. `merged` expects (and drops) the trailing `2>&1`.
 */
function sshFake(script: Script, merged = false): { run: ProcessRunner; calls: { target: string; words: string[] }[] } {
	const calls: { target: string; words: string[] }[] = [];
	const run: ProcessRunner = async (cmd) => {
		expect(cmd.slice(0, 6)).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--"]);
		if (merged) expect(cmd.at(-1)).toBe("2>&1");
		const words = cmd
			.slice(7, merged ? -1 : undefined)
			.map((word) => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word));
		calls.push({ target: cmd[6] as string, words });
		return { code: 0, stdout: "", timedOut: false, ...script(words) };
	};
	return { run, calls };
}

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
		const headOf = () => createTaskHostOps().headOf(repo);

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
		const headOf = () => createTaskHostOps().headOf(repo);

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

describe("lane-host-remote-read", () => {
	const PATH = "/home/u/wt/results.json";
	const SYMLINK_ERROR = `${PATH} is a symbolic link, not a regular file`;
	/** The program one remote read sends: `remoteReadArgv`'s third word, unquoted. */
	const READ_PROGRAM = unquoteRemote(remoteReadArgv(PATH)[2] as string);
	/** The remote python read answers "is a symlink" (`ERROR SYMLINK`); a `cat`/`base64` would happily read through it. */
	const symlinked =
		(script: Script): Script =>
		(words) =>
			words[0] === "python3" ? { code: 1, stdout: "ERROR SYMLINK\n" } : script(words);

	describe("remote readBytes refuses a symlink (r45 F1, r51 F1: one atomic step)", () => {
		test("readBytes fails with the local branch's ELOOP error in a single ssh call", async () => {
			const { run, calls } = sshFake(symlinked(() => undefined));
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.readBytes(PATH)).toEqual({ ok: false, error: SYMLINK_ERROR, deterministic: true });
			expect(calls).toHaveLength(1);
			expect(calls[0]?.words).toEqual(["python3", "-c", READ_PROGRAM, PATH]);
			expect(calls.every((call) => call.target === "wsl")).toBe(true);
		});

		test("a regular remote file still reads, in one atomic step per read", async () => {
			const { run, calls } = sshFake((words) =>
				words[0] === "python3" ? { code: 0, stdout: `OK ${Buffer.from("bytes").toString("base64")}\n` } : undefined,
			);
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.readBytes(PATH)).toEqual({ ok: true, value: Buffer.from("bytes") });
			expect(await ops.readBytes(PATH)).toEqual({ ok: true, value: Buffer.from("bytes") });
			expect(calls.map((call) => call.words)).toEqual([
				["python3", "-c", READ_PROGRAM, PATH],
				["python3", "-c", READ_PROGRAM, PATH],
			]);
		});

		test("the read opens without following links: the program uses O_NOFOLLOW and fstats the open fd", () => {
			expect(READ_PROGRAM).toContain("os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW");
			expect(READ_PROGRAM).toContain("os.fstat(fd)");
			expect(READ_PROGRAM).toContain("stat.S_ISREG(st.st_mode)");
		});

		test("a missing remote file is still undefined, not a symlink error", async () => {
			const { run, calls } = sshFake((words) =>
				words[0] === "python3" ? { code: 0, stdout: "MISSING\n" } : undefined,
			);
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.readBytes(PATH)).toEqual({ ok: true, value: undefined });
			expect(calls).toHaveLength(1);
		});
	});

	describe("r72 F5: the remote read program refuses a symlinked parent directory", () => {
		/** A root under the resolved tmpdir (macOS symlinks /var), with `real/` and `link → real/`. */
		function linkedRoot(): { root: string; real: string; link: string } {
			const root = mkdtempSync(join(realpathSync(tmpdir()), "r72-sym-"));
			const real = join(root, "real");
			mkdirSync(real);
			const link = join(root, "link");
			symlinkSync(real, link);
			return { root, real, link };
		}
		const readWith = (...args: string[]) =>
			Bun.spawnSync(["python3", "-c", READ_PROGRAM, ...args], { stdout: "pipe", stderr: "pipe" });

		test("a read through a symlinked parent is refused with the base, and without one", () => {
			const { root, real, link } = linkedRoot();
			try {
				writeFileSync(join(real, "note.txt"), "secret-data");
				for (const args of [[join(link, "note.txt"), root], [join(link, "note.txt")]]) {
					const res = readWith(...args);
					expect(res.exitCode).toBe(1);
					expect(res.stdout.toString().trim()).toBe("ERROR SYMLINK");
				}
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test("a read through a real parent with the base still lands", () => {
			const { root } = linkedRoot();
			try {
				const plain = join(root, "plain");
				mkdirSync(plain);
				writeFileSync(join(plain, "a.txt"), "hello");
				const read = readWith(join(plain, "a.txt"), root);
				expect(read.exitCode).toBe(0);
				expect(read.stdout.toString().trim()).toBe(`OK ${Buffer.from("hello").toString("base64")}`);
				const missing = readWith(join(plain, "nope.txt"), root);
				expect(missing.exitCode).toBe(0);
				expect(missing.stdout.toString().trim()).toBe("MISSING");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test("a path outside the base is refused without touching it", () => {
			const { root } = linkedRoot();
			const outside = mkdtempSync(join(realpathSync(tmpdir()), "r72-out-"));
			try {
				const read = readWith(join(outside, "o.txt"), root);
				expect(read.exitCode).toBe(1);
				expect(read.stdout.toString().trim()).toBe("ERROR OUTSIDE");
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(outside, { recursive: true, force: true });
			}
		});

		test("the argv carries the base, and the parser maps the tags", () => {
			expect(remoteReadArgv(PATH, "/home/u/wt")).toEqual([
				"python3",
				"-c",
				remoteShellQuote(READ_PROGRAM),
				remoteShellQuote(PATH),
				remoteShellQuote("/home/u/wt"),
			]);
			expect(parseRemoteRead(PATH, { code: 1, stdout: "ERROR OUTSIDE\n", stderr: "" })).toEqual({
				kind: "error",
				message: `${PATH} is outside the lane worktree`,
			});
		});

		test("readBytes with a base sends it over ssh", async () => {
			const { run, calls } = sshFake((words) =>
				words[0] === "python3" ? { code: 0, stdout: `OK ${Buffer.from("bytes").toString("base64")}\n` } : undefined,
			);
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.readBytes("/home/u/wt/results.json", "/home/u/wt")).toEqual({
				ok: true,
				value: Buffer.from("bytes"),
			});
			expect(calls.map((call) => call.words)).toEqual([
				["python3", "-c", READ_PROGRAM, "/home/u/wt/results.json", "/home/u/wt"],
			]);
		});
	});

	describe("remote runCheck (r51 F2)", () => {
		const worktree = "/home/u/wt";

		test("a check that exits 255 returns {code: 255} instead of 'host unreachable'", async () => {
			const run: ProcessRunner = async () => ({
				code: 255,
				stdout: "",
				stderr: "test failed: exit 255\n",
				timedOut: false,
			});
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			await expect(ops.runCheck({ worktree, argv: ["bun", "test"], timeoutMs: 1000 })).resolves.toEqual({
				code: 255,
				output: "test failed: exit 255\n",
				timedOut: false,
			});
		});

		test("a genuine ssh failure (255 + ssh's own stderr) still throws 'host unreachable'", async () => {
			const run: ProcessRunner = async () => ({
				code: 255,
				stdout: "",
				stderr: "ssh: connect to host wsl port 22: Connection refused\n",
				timedOut: false,
			});
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			await expect(ops.runCheck({ worktree, argv: ["bun", "test"], timeoutMs: 1000 })).rejects.toThrow(
				"host unreachable",
			);
		});

		test("a caller abort rejects as the abort, not 'host unreachable'", async () => {
			const ctrl = new AbortController();
			ctrl.abort();
			const run: ProcessRunner = async () => ({ code: null, stdout: "", stderr: "", timedOut: false });
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			let caught: unknown;
			try {
				await ops.runCheck({ worktree, argv: ["bun", "test"], timeoutMs: 1000, signal: ctrl.signal });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(DOMException);
			expect((caught as DOMException).name).toBe("AbortError");
			expect(String((caught as Error).message)).not.toContain("host unreachable");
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
		const ops = createTaskHostOps();
		expect(await ops.readBytes(join(wt, "link"), wt)).toMatchObject({ ok: false, deterministic: true });
		// A path component that is a regular file makes the open fail with ENOTDIR: an I/O error, not a guard refusal.
		const broken = await ops.readBytes(join(wt, "real", "child"), wt);
		expect(broken.ok).toBe(false);
		expect("deterministic" in broken).toBe(false);
	});

	test("remote: guard tags carry the flag; a timeout and an unknown open error do not", async () => {
		const answer =
			(stdout: string, extra: { timedOut?: boolean; code?: number | null } = {}): ProcessRunner =>
			async () => ({ code: extra.code === undefined ? 1 : extra.code, stdout, timedOut: extra.timedOut ?? false });
		const path = "/home/u/wt/r.json";
		for (const tag of ["SYMLINK", "NOTREG", "OUTSIDE", "TOOLARGE"]) {
			const ops = createTaskHostOps({ sshTarget: "h", run: answer(`ERROR ${tag}\n`) });
			expect(await ops.readBytes(path, "/home/u/wt")).toMatchObject({ ok: false, deterministic: true });
		}
		for (const run of [answer("", { timedOut: true, code: null }), answer("ERROR Permission denied\n")]) {
			const result = await createTaskHostOps({ sshTarget: "h", run }).readBytes(path, "/home/u/wt");
			expect(result.ok).toBe(false);
			expect("deterministic" in result).toBe(false);
		}
	});

	test("remote: a path outside the base is refused before ssh and flagged", async () => {
		const ops = createTaskHostOps({
			sshTarget: "h",
			run: async () => {
				throw new Error("ssh must not run");
			},
		});
		expect(await ops.readBytes("/home/u/other/r.json", "/home/u/wt")).toMatchObject({ ok: false, deterministic: true });
	});
});

describe("host runCheck / headOf", () => {
	function recorder(answer: Partial<RunProcessResult> = {}) {
		const calls: { cmd: string[]; cwd: string | undefined; timeoutMs: number | undefined }[] = [];
		const run: ProcessRunner = async (cmd, opts) => {
			calls.push({ cmd, cwd: opts.cwd, timeoutMs: opts.timeoutMs });
			return { code: 0, stdout: "", timedOut: false, ...answer };
		};
		return { calls, run };
	}

	test("AC-6: local argv runs as the process itself in the worktree, 120 s; output is stdout then stderr", async () => {
		const { calls, run } = recorder({ code: 1, stdout: "out\n", stderr: "err\n" });
		const ops = createTaskHostOps({ run });
		const result = await ops.runCheck({ worktree: "/r/wt", argv: ["bun", "test", "$HOME; id"], timeoutMs: 120_000 });
		expect(calls).toEqual([{ cmd: ["bun", "test", "$HOME; id"], cwd: "/r/wt", timeoutMs: 120_000 }]);
		expect(result).toEqual({ code: 1, output: "out\n\nerr\n", timedOut: false });
		await expect(ops.runCheck({ worktree: "/r/wt; id", argv: ["x"], timeoutMs: 1 })).rejects.toThrow("unsafe path");
	});

	test("AC-6: a real local run sees the worktree as cwd and its arguments verbatim (no shell)", async () => {
		const dir = realpathSync(tempDir("jabbu-check-"));
		const ops = createTaskHostOps({});
		const pwd = await ops.runCheck({ worktree: dir, argv: ["pwd"], timeoutMs: 120_000 });
		expect(pwd).toEqual({ code: 0, output: `${dir}\n`, timedOut: false });
		const echo = await ops.runCheck({ worktree: dir, argv: ["echo", "$HOME;", "`id`"], timeoutMs: 120_000 });
		expect(echo.output).toBe("$HOME; `id`\n");
	});

	test("AC-6: over ssh every argument is single-quoted after a cd into the worktree; ssh failure throws", async () => {
		const { calls, run } = recorder({ stdout: " 0 fail\n" });
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		const result = await ops.runCheck({
			worktree: "/r/wt",
			argv: ["bun", "test", "it's here", "a;b"],
			timeoutMs: 120_000,
		});
		expect(calls).toEqual([
			{
				cmd: [
					"ssh",
					"-o",
					"BatchMode=yes",
					"-o",
					"ConnectTimeout=8",
					"--",
					"wsl",
					"export",
					'PATH="$HOME/.local/bin:$PATH"',
					"&&",
					"cd",
					"'/r/wt'",
					"&&",
					"'bun'",
					"'test'",
					"'it'\\''s here'",
					"'a;b'",
				],
				cwd: undefined,
				timeoutMs: 120_000,
			},
		]);
		expect(result).toEqual({ code: 0, output: " 0 fail\n", timedOut: false });
		const down = createTaskHostOps({
			sshTarget: "wsl",
			run: recorder({ code: 255, stderr: "ssh: connect to host wsl port 22: No route to host" }).run,
		});
		await expect(down.runCheck({ worktree: "/r/wt", argv: ["true"], timeoutMs: 1 })).rejects.toThrow(
			"host unreachable",
		);
		const slow = createTaskHostOps({ sshTarget: "wsl", run: recorder({ code: null, timedOut: true }).run });
		expect(await slow.runCheck({ worktree: "/r/wt", argv: ["sleep"], timeoutMs: 1 })).toMatchObject({ timedOut: true });
	});

	test("readBytes over ssh reads base64 and returns the file's exact bytes; a failed read is a missing file", async () => {
		const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x41, 0x0a]);
		const { calls, run } = recorder({ stdout: `OK ${bytes.toString("base64")}\n` });
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		expect(await ops.readBytes("/r/wt/bin.dat")).toEqual({ ok: true, value: bytes });
		// The read is one atomic ssh step: no separate symlink guard runs first.
		expect(calls).toHaveLength(1);
		expect(calls[0]?.cmd.slice(7)).toEqual(remoteReadArgv("/r/wt/bin.dat"));
		const missingRun: ProcessRunner = async (cmd) => {
			if (cmd.includes("python3")) return { code: 0, stdout: "MISSING\n", timedOut: false };
			return { code: 0, stdout: "", timedOut: false };
		};
		const missing = createTaskHostOps({ sshTarget: "wsl", run: missingRun });
		expect(await missing.readBytes("/r/wt/none")).toEqual({ ok: true, value: undefined });
	});

	test("headOf reads untracked files whatever the repo config says (qa-i #124)", async () => {
		const seen: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			seen.push([...cmd]);
			return { code: 0, stdout: cmd.includes("rev-parse") ? `${"c".repeat(40)}\n` : "", timedOut: false };
		};
		await createTaskHostOps({ run }).headOf("/r/wt");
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
		expect(await createTaskHostOps({ run: answers("") }).headOf("/r/wt")).toEqual({ sha, clean: true });
		expect(await createTaskHostOps({ run: answers("?? new.ts\n") }).headOf("/r/wt")).toEqual({ sha, clean: false });
		await expect(
			createTaskHostOps({ run: answers("", { code: 128, stdout: "fatal: not a git repository" }) }).headOf("/r/wt"),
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
			"/doc/boulder.json\n/doc/ulw-execute/\n/doc/super-run/\n/pr-body.md\n.env\nPROGRESS.md\ndoc/notes.md\nsub/doc/boulder.json\n",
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
