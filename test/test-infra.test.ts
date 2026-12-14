import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { renderUnit, unitsCommand } from "../src/cli/units";
import { dispatchEnv, herdrSshArgv, remoteShellQuote, runOmpPrint } from "../src/dispatch/omp";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { createTaskHostOps } from "../src/tasks/host";
import { FakeClock } from "./helpers/fake-clock";
import { git, makeRepo } from "./helpers/git-fixtures";
import { HOSTILE_CONTROL, HOSTILE_PATH, HOSTILE_QUOTED, shellSideEffects } from "./helpers/hostile-path";
import { readRecording, recordingChild } from "./helpers/recording-child";
import { trackedTempDir } from "./helpers/tracked-temp-dir";
import { treeSnapshot } from "./helpers/tree-snapshot";
import { within } from "./helpers/within";
import {
	cleanupStaleScratchDirs,
	installNetworkGuard,
	isExternalUrl,
	isPidAlive,
	type NetworkAttempt,
	networkAttempts,
	pickScratchBase,
	removeScratchDir,
	SCRATCH_DIR_PREFIX,
} from "./preload";

// What the test helpers promise: a fixture git no host setting can change, a hostile name that stays one word through
// every shell it crosses, a unit file that keeps a path as one word, a child that gets no secret, a snapshot that sees
// content, and a guard that keeps the suite on this machine. Each case proves the promise through the real tool.
describe("test-infra", () => {
	const repos: string[] = [];
	const scratchDirs: string[] = [];
	afterEach(() => {
		for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
		for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	/** A directory this test owns, left for `afterEach` to remove. */
	const scratch = (prefix = "jabbu-infra-"): string => trackedTempDir(scratchDirs, prefix);
	describe("fixture git ignores this host's global configuration", () => {
		test("a hostile global .gitconfig never reaches a fixture repo", () => {
			// A developer's own config at the top of every git lookup: a commit there would need gpg and the branch would not
			// be `main`. The fixture points HOME and GIT_CONFIG_GLOBAL at its own world, so none of it is read.
			const hostileHome = scratch("jabbu-hostile-home-");
			writeFileSync(
				join(hostileHome, ".gitconfig"),
				["[init]", "\tdefaultBranch = hostile", "[commit]", "\tgpgsign = true", "[alias]", "\tinit = nope", ""].join(
					"\n",
				),
			);
			const saved = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
			process.env.HOME = hostileHome;
			process.env.GIT_CONFIG_GLOBAL = join(hostileHome, ".gitconfig");
			try {
				const repo = makeRepo(repos);
				expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
				expect(git(repo, "log", "-1", "--format=%s")).toBe("init");
				// A commit under the hostile config would fail on the missing signing key; the fixture's own config commits.
				writeFileSync(join(repo, "next.txt"), "x\n");
				git(repo, "add", "--", "next.txt");
				git(repo, "commit", "-q", "-m", "second");
				expect(git(repo, "log", "-1", "--format=%s")).toBe("second");
			} finally {
				if (saved.HOME === undefined) delete process.env.HOME;
				else process.env.HOME = saved.HOME;
				if (saved.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL;
				else process.env.GIT_CONFIG_GLOBAL = saved.GIT_CONFIG_GLOBAL;
			}
		});

		test("a hook in the repository itself never runs for a fixture commit", () => {
			const repo = makeRepo(repos);
			const marker = join(repo, "hook-ran");
			const hook = join(repo, ".git", "hooks", "pre-commit");
			mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
			writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
			chmodSync(hook, 0o755);
			writeFileSync(join(repo, "hooked.txt"), "x\n");
			git(repo, "add", "--", "hooked.txt");
			git(repo, "commit", "-q", "-m", "no hook");
			// `core.hooksPath` points at an empty directory, so the repository's own hook is never consulted.
			expect(Bun.file(marker).size).toBe(0);
			expect(git(repo, "log", "-1", "--format=%s")).toBe("no hook");
		});
	});

	describe("hostile pathnames survive every shell they cross", () => {
		test("remoteShellQuote round-trips through a real POSIX shell as one word", () => {
			const dir = scratch();
			const printed = execFileSync("sh", ["-c", `printf '%s' ${remoteShellQuote(HOSTILE_PATH)}`], {
				encoding: "utf8",
				cwd: dir,
			});
			expect(printed).toBe(HOSTILE_PATH);
			// Nothing in the name ran: had the shell read it, the substitutions would have left their files here.
			expect(shellSideEffects(dir)).toEqual([]);
		});

		test("the herdr ssh delegation hands the pane a hostile word as one argument", () => {
			const dir = scratch();
			const bin = recordingChild(dir);
			const argv = herdrSshArgv("some-host", bin, ["agent", "prompt", "worker", HOSTILE_PATH]);
			// `ssh` joins its trailing words into one remote shell line: run exactly that line here, with this shell.
			execFileSync("sh", ["-c", argv.slice(7).join(" ")], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
			const [run] = readRecording(dir);
			expect(run?.argv).toEqual([bin, "agent", "prompt", "worker", HOSTILE_PATH]);
			expect(shellSideEffects(dir)).toEqual([]);
		});

		test("a remote [check:] line reaches the command with a hostile argv element verbatim", async () => {
			const dir = scratch();
			const repo = makeRepo(repos);
			const bin = recordingChild(dir);
			// The real ssh line, run by a real shell: argv is single-quoted there, so the element arrives as one word.
			const ops = createTaskHostOps({
				sshTarget: "some-host",
				run: async (cmd) => {
					const line = cmd.slice(7);
					const child = spawnSync("sh", ["-c", line.join(" ")], { encoding: "utf8", cwd: dir });
					return { code: child.status, stdout: child.stdout, stderr: child.stderr, timedOut: false };
				},
			});
			const result = await ops.runCheck({ worktree: repo, argv: [bin, HOSTILE_PATH], timeoutMs: 20_000 });
			expect(result.code).toBe(0);
			const [run] = readRecording(dir);
			expect(run?.argv).toEqual([bin, HOSTILE_PATH]);
			expect(shellSideEffects(dir)).toEqual([]);
		});

		test("the remote check line exports the shim PATH, then cd's into the worktree", async () => {
			const dir = scratch();
			const repo = makeRepo(repos);
			const home = scratch("jabbu-shim-home-");
			const bin = recordingChild(dir);
			const ops = createTaskHostOps({
				sshTarget: "some-host",
				run: async (cmd) => {
					const child = spawnSync("sh", ["-c", cmd.slice(7).join(" ")], {
						encoding: "utf8",
						cwd: dir,
						env: { ...process.env, HOME: home, PATH: "/usr/bin:/bin" },
					});
					return { code: child.status, stdout: child.stdout, stderr: child.stderr, timedOut: false };
				},
			});
			const result = await ops.runCheck({ worktree: repo, argv: [bin, "true"], timeoutMs: 20_000 });
			expect(result.code).toBe(0);
			const [run] = readRecording(dir);
			// A non-interactive ssh shell skips the profile: the line puts the user shims (npm, bun) on PATH itself.
			expect(run?.env.PATH?.startsWith(`${join(home, ".local", "bin")}:`)).toBe(true);
			expect(run?.cwd).toBe(realpathSync(repo));
		});

		test("a worktree path a shell could read never becomes an ssh line at all", async () => {
			const calls: string[][] = [];
			const run: ProcessRunner = async (cmd) => {
				calls.push(cmd);
				return { code: 0, stdout: "", timedOut: false };
			};
			const ops = createTaskHostOps({ sshTarget: "some-host", run });
			await expect(
				ops.runCheck({ worktree: `/tmp/${HOSTILE_PATH}`, argv: ["true"], timeoutMs: 20_000 }),
			).rejects.toThrow(/unsafe path/);
			// Refused before anything is handed to ssh.
			expect(calls).toEqual([]);
		});
	});

	describe("a rendered systemd unit carries a hostile path as one quoted word", () => {
		const template = "[Service]\nExecStart=@BUN@ --no-env-file @REPO_DIR@/src/main.ts\nEnvironment=PATH=@PATH@\n";

		test("a path with spaces, quotes or substitutions is one double-quoted ExecStart= word", () => {
			const dir = scratch();
			const bun = join(dir, "bun");
			const repoDir = join(dir, HOSTILE_PATH);
			const home = join(dir, HOSTILE_QUOTED);
			const text = renderUnit("jabbu-x.service", template, { bun, repoDir, home });
			const execLine = text.split("\n").find((line) => line.startsWith("ExecStart=")) as string;
			// A word of plain characters goes out bare; a hostile one is wrapped so systemd never splits it at a space, and
			// the characters systemd itself reads inside double quotes (`\`, `"` and `$`) are escaped — `$` is doubled, so
			// a `${VAR}` in the path reaches the program literally instead of expanding.
			const escaped = `${repoDir}/src/main.ts`.replace(/[\\"]/g, "\\$&").replace(/\$/g, () => "$$");
			expect(execLine).toBe(`ExecStart=${bun} --no-env-file "${escaped}"`);
			// systemd splits a directive at unquoted whitespace: every space of the line is inside the quoted word or
			// between the three words, and the quoted word comes back whole.
			const words: string[] = [];
			let current = "";
			let quoted = false;
			for (let i = 0; i < execLine.length; i++) {
				const char = execLine[i] as string;
				if (quoted && char === "\\") {
					current += execLine[++i] ?? "";
					continue;
				}
				if (char === '"') {
					quoted = !quoted;
					continue;
				}
				if (char === " " && !quoted) {
					if (current !== "") words.push(current);
					current = "";
					continue;
				}
				current += char;
			}
			if (current !== "") words.push(current);
			expect(quoted).toBe(false);
			// The word comes back whole; the `$$` in it is systemd's literal-dollar escape, collapsed back to `$` on read.
			expect(words).toEqual([`ExecStart=${bun}`, "--no-env-file", `${repoDir.replace(/\$/g, () => "$$")}/src/main.ts`]);
			// The name is carried whole, not interpreted: nothing in it ran in this directory.
			expect(shellSideEffects(dir)).toEqual([]);
		});

		test("a control character in HOME is refused instead of splitting the unit file", () => {
			const write = process.stderr.write;
			let stderr = "";
			process.stderr.write = ((chunk: string | Uint8Array) => {
				stderr += String(chunk);
				return true;
			}) as typeof process.stderr.write;
			try {
				const code = unitsCommand(["render", "--dry-run"], { HOME: join("/home", HOSTILE_CONTROL) });
				expect(code).toBe(2);
				expect(stderr).toContain("control character");
			} finally {
				process.stderr.write = write;
			}
		});
	});

	describe("a spawned child gets no secret and no inherited git redirect", () => {
		test("dispatchEnv drops Slack, jabbu and GIT_* variables and keeps the rest", () => {
			const env = dispatchEnv({
				SLACK_BOT_TOKEN: "xoxb-TEST-0",
				JABBU_HOME: "/home/someone/.jabbu",
				GIT_CONFIG_GLOBAL: "/home/someone/.gitconfig",
				GIT_DIR: "/elsewhere/.git",
				LD_PRELOAD: "/tmp/inject.so",
				KEEP_ME: "kept",
				PATH: "/usr/bin:/bin",
			});
			expect(env.SLACK_BOT_TOKEN).toBeUndefined();
			expect(env.JABBU_HOME).toBeUndefined();
			expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
			expect(env.GIT_DIR).toBeUndefined();
			expect(env.LD_PRELOAD).toBeUndefined();
			expect(env.KEEP_ME).toBe("kept");
			expect(env.PATH).toBe("/usr/bin:/bin");
		});

		test("a real local [check:] child sees exactly those variables", async () => {
			const dir = scratch();
			const bin = recordingChild(dir);
			const ops = createTaskHostOps({
				inheritedEnv: {
					...process.env,
					SLACK_BOT_TOKEN: "xoxb-TEST-0",
					JABBU_HOME: "/home/someone/.jabbu",
					GIT_CONFIG_GLOBAL: "/home/someone/.gitconfig",
					KEEP_ME: "kept",
				},
			});
			const result = await ops.runCheck({ worktree: dir, argv: [bin], timeoutMs: 20_000 });
			expect(result.code).toBe(0);
			const [run] = readRecording(dir);
			expect(run?.env.KEEP_ME).toBe("kept");
			for (const key of ["SLACK_BOT_TOKEN", "JABBU_HOME", "GIT_CONFIG_GLOBAL"]) expect(run?.env[key]).toBeUndefined();
			expect(Object.keys(run?.env ?? {}).some((key) => key.startsWith("GIT_"))).toBe(false);
		});

		test("the omp RPC argv carries the prompt as one element, not as shell text", async () => {
			const seen: string[][] = [];
			const run: ProcessRunner = async (cmd) => {
				seen.push(cmd);
				return { code: 0, stdout: "ok", timedOut: false };
			};
			const task = `do the thing; ${HOSTILE_PATH}`;
			await runOmpPrint({ task, cwd: "/tmp", systemPromptAppendix: "", ompBin: "/bin/omp", run });
			const [cmd] = seen;
			// The prompt is the last element after `--`: an omp flag can never be read out of its text.
			expect(cmd?.at(-1)).toBe(task);
			expect(cmd?.at(-2)).toBe("--");
			expect(cmd?.filter((element) => element === task)).toHaveLength(1);
		});
	});

	describe("tree-snapshot sees content, not timestamps", () => {
		test("a rewritten file of the same size still differs", () => {
			const dir = scratch();
			const file = join(dir, "note.txt");
			writeFileSync(file, "aaaa\n");
			const before = treeSnapshot(dir);
			const { atime, mtime } = { atime: new Date(1_000_000), mtime: new Date(1_000_000) };
			writeFileSync(file, "bbbb\n");
			// Same size, same mtime: only the bytes differ, and that is what the snapshot compares.
			utimesSync(file, atime, mtime);
			const after = treeSnapshot(dir);
			expect(after.get("note.txt")?.sha256).not.toBe(before.get("note.txt")?.sha256);
			expect(after.get("note.txt")?.mode).toBe(before.get("note.txt")?.mode);
		});

		test("a swapped symlink shows even though lstat's mode matches", () => {
			const dir = scratch();
			const link = join(dir, "current");
			writeFileSync(join(dir, "v1"), "one\n");
			writeFileSync(join(dir, "v2"), "two\n");
			symlinkSync("v1", link);
			const before = treeSnapshot(dir);
			rmSync(link);
			symlinkSync("v2", link);
			const after = treeSnapshot(dir);
			// The target's name is the link's content: `lstat` reports the same mode for both.
			expect(after.get("current")?.mode).toBe(before.get("current")?.mode);
			expect(after.get("current")?.sha256).not.toBe(before.get("current")?.sha256);
		});

		test("an empty directory, a FIFO and a socket show in the snapshot", async () => {
			const dir = scratch();
			const before = treeSnapshot(dir);
			const empty = join(dir, "empty");
			mkdirSync(empty);
			expect(Bun.spawnSync(["mkfifo", join(dir, "pipe")]).exitCode).toBe(0);
			const server = createServer();
			try {
				await new Promise<void>((resolve) => server.listen(join(dir, "sock"), resolve));
				const after = treeSnapshot(dir);
				expect([...after.keys()].sort()).toEqual([...before.keys(), "empty", "pipe", "sock"].sort());
				// No content to hash: the entry records presence and mode, so the residue cannot hide.
				expect(after.get("empty")).toEqual({ mode: lstatSync(empty).mode, sha256: "" });
				expect(after.get("pipe")?.sha256).toBe("");
				expect(after.get("sock")?.sha256).toBe("");
			} finally {
				server.close();
			}
		});
	});

	describe("the network guard separates this machine from the outside", () => {
		/** A guard target shaped like the globals, with the calls it took written down. */
		function target() {
			const fetched: string[] = [];
			const sockets: string[] = [];
			class FakeSocket {
				constructor(readonly url: string | URL) {
					sockets.push(String(url));
				}
			}
			return {
				fetched,
				sockets,
				target: {
					fetch: async (input: string | URL | Request, _init?: RequestInit) => {
						const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
						fetched.push(url);
						return new Response("ok");
					},
					WebSocket: FakeSocket as unknown as typeof WebSocket,
				},
			};
		}

		test("loopback, unix sockets and local files are not external", async () => {
			for (const url of [
				"http://localhost:8080/x",
				"http://127.0.0.1:1/x",
				"http://[::1]/x",
				"http://api.localhost/x",
				"file:///etc/hosts",
				"data:text/plain,hi",
			]) {
				expect(isExternalUrl(url)).toBe(false);
			}
			for (const url of ["https://example.com/x", "wss://gateway.discord.gg", "http://10.0.0.1/x"]) {
				expect(isExternalUrl(url)).toBe(true);
			}
			// A unix socket fetch has no host to reach: it is local whatever string rides along.
			const fake = target();
			installNetworkGuard(fake.target, "block", () => {});
			const response = await fake.target.fetch("http://unix/x", { unix: "/tmp/sock" } as RequestInit);
			expect(await response.text()).toBe("ok");
			expect(fake.fetched).toEqual(["http://unix/x"]);
		});

		test("record mode records the attempt and still runs it", async () => {
			const fake = target();
			const attempts: NetworkAttempt[] = [];
			const undo = installNetworkGuard(fake.target, "record", (attempt) => attempts.push(attempt));
			try {
				const response = await fake.target.fetch("https://example.com/x");
				expect(await response.text()).toBe("ok");
				new fake.target.WebSocket("wss://gateway.discord.gg");
				expect(attempts.map((attempt) => [attempt.kind, attempt.url])).toEqual([
					["fetch", "https://example.com/x"],
					["websocket", "wss://gateway.discord.gg"],
				]);
				// Recorded, not stopped: the real call still went out.
				expect(fake.fetched).toEqual(["https://example.com/x"]);
				expect(fake.sockets).toEqual(["wss://gateway.discord.gg"]);
			} finally {
				undo();
			}
		});

		test("block mode throws before the external call and leaves the local one alone", async () => {
			const fake = target();
			const attempts: NetworkAttempt[] = [];
			const undo = installNetworkGuard(fake.target, "block", (attempt) => attempts.push(attempt));
			try {
				await expect(fake.target.fetch("https://example.com/x")).rejects.toThrow(/external destination/);
				expect(() => new fake.target.WebSocket("wss://gateway.discord.gg")).toThrow(/external destination/);
				// The refusal is before the call: neither placeholder ran.
				expect(fake.fetched).toEqual([]);
				expect(fake.sockets).toEqual([]);
				expect(await (await fake.target.fetch("http://127.0.0.1:9/x")).text()).toBe("ok");
				expect(fake.fetched).toEqual(["http://127.0.0.1:9/x"]);
				expect(attempts).toHaveLength(2);
			} finally {
				undo();
			}
		});

		test("an undone guard leaves the originals in place", async () => {
			const fake = target();
			const originalFetch = fake.target.fetch;
			const originalSocket = fake.target.WebSocket;
			const undo = installNetworkGuard(fake.target, "block", () => {});
			expect(fake.target.fetch).not.toBe(originalFetch);
			undo();
			expect(fake.target.fetch).toBe(originalFetch);
			expect(fake.target.WebSocket).toBe(originalSocket);
		});

		test("no test in this run has reached outside this machine", () => {
			// The preload installs the guard in block mode for every worker, before any test file in it runs: an
			// external attempt throws in the test that makes it, so an empty list here (and a green suite) is what
			// lets `block` stay the default. (Record mode still exists for debugging via JABBU_TEST_NET_GUARD=record.)
			expect(networkAttempts).toEqual([]);
		});

		test("the preload's own guard blocks external fetches by default", async () => {
			// The live guard on globalThis: in record mode this would run a real fetch, so the test only runs
			// under the default.
			if (process.env.JABBU_TEST_NET_GUARD === "record") return;
			await expect(fetch("https://example.com/x")).rejects.toThrow(/test-net-guard/);
		});
	});

	describe("the shared FakeClock keeps wall and monotonic time apart", () => {
		test("a wall-only or mono-only step leaves the other reading untouched; a bare advance moves both", () => {
			const clock = new FakeClock(100, 10);
			clock.advanceWall(5);
			expect([clock.now(), clock.monoNow()]).toEqual([105, 10]);
			clock.advanceMono(7);
			expect([clock.now(), clock.monoNow()]).toEqual([105, 17]);
			clock.advance(1);
			expect([clock.now(), clock.monoNow()]).toEqual([106, 18]);
			expect(clock.monoNow()).not.toBe(clock.now());
		});
	});
});

describe("test-scratch", () => {
	const REPO_ROOT = resolve(import.meta.dir, "..");

	async function spawnDeadPid(): Promise<number> {
		const proc = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
		const pid = proc.pid;
		await proc.exited;
		return pid;
	}

	describe("test scratch tmpdir preload", () => {
		test("preload points tmpdir() and child process TMPDIR to jabbu-test-<pid>-*", () => {
			const currentTmp = tmpdir();
			expect(process.env.TMPDIR).toBe(currentTmp);
			expect(basename(currentTmp).startsWith(`${SCRATCH_DIR_PREFIX}${process.pid}-`)).toBe(true);
			expect(statSync(currentTmp).isDirectory()).toBe(true);

			const nodeChild = spawnSync(
				process.execPath,
				["-e", "import { tmpdir } from 'node:os'; process.stdout.write(tmpdir());"],
				{ encoding: "utf8" },
			);
			expect(nodeChild.status).toBe(0);
			expect(nodeChild.stdout).toBe(currentTmp);

			const bunChild = Bun.spawnSync(
				[process.execPath, "-e", "import { tmpdir } from 'node:os'; process.stdout.write(tmpdir());"],
				{ env: process.env },
			);
			expect(bunChild.exitCode).toBe(0);
			expect(new TextDecoder().decode(bunChild.stdout)).toBe(currentTmp);
		});

		test("cleanupStaleScratchDirs removes dead PID dirs and keeps live PID, symlink, and other dirs", async () => {
			const base = mkdtempSync(join(tmpdir(), "scratch-cleanup-"));
			const deadPid = await spawnDeadPid();
			expect(isPidAlive(deadPid)).toBe(false);

			const deadDir = join(base, `${SCRATCH_DIR_PREFIX}${deadPid}-dead`);
			const aliveDir = join(base, `${SCRATCH_DIR_PREFIX}${process.pid}-alive`);
			const otherDir = join(base, "jabbu-other-123");
			const targetDir = join(base, "keep-target");
			const symlinkDir = join(base, `${SCRATCH_DIR_PREFIX}${deadPid}-link`);

			mkdirSync(deadDir);
			writeFileSync(join(deadDir, "leftover.txt"), "stale");
			mkdirSync(aliveDir);
			mkdirSync(otherDir);
			mkdirSync(targetDir);
			symlinkSync(targetDir, symlinkDir);

			const warnings: string[] = [];
			const removed = cleanupStaleScratchDirs(base, { warn: (msg) => warnings.push(msg) });

			expect(removed).toEqual([deadDir]);
			expect(warnings).toEqual([]);
			expect(existsSync(deadDir)).toBe(false);
			expect(existsSync(aliveDir)).toBe(true);
			expect(existsSync(otherDir)).toBe(true);
			expect(existsSync(symlinkDir)).toBe(true);
			expect(existsSync(targetDir)).toBe(true);
		});

		test("cleanupStaleScratchDirs skips directories owned by a different uid", async () => {
			const base = mkdtempSync(join(tmpdir(), "scratch-uid-"));
			const deadPid = await spawnDeadPid();
			const dir = join(base, `${SCRATCH_DIR_PREFIX}${deadPid}-other-uid`);
			mkdirSync(dir);

			const differentUid = (process.getuid?.() ?? 1000) + 1;
			const removed = cleanupStaleScratchDirs(base, {
				uid: differentUid,
				isAlive: () => false,
				warn: () => {},
			});

			expect(removed).toEqual([]);
			expect(existsSync(dir)).toBe(true);
		});

		test("cleanupStaleScratchDirs chmods restrictive trees before deleting and warns without throwing on error", async () => {
			const base = mkdtempSync(join(tmpdir(), "scratch-chmod-"));
			const deadPid = await spawnDeadPid();
			const lockedDir = join(base, `${SCRATCH_DIR_PREFIX}${deadPid}-locked`);
			const nestedDir = join(lockedDir, "nested");
			mkdirSync(nestedDir, { recursive: true });
			writeFileSync(join(nestedDir, "secret.txt"), "data");
			chmodSync(nestedDir, 0o500);
			chmodSync(lockedDir, 0o500);

			const warnings: string[] = [];
			const removed = cleanupStaleScratchDirs(base, { warn: (msg) => warnings.push(msg) });
			expect(removed).toEqual([lockedDir]);
			expect(warnings).toEqual([]);
			expect(existsSync(lockedDir)).toBe(false);

			const missingWarnings: string[] = [];
			expect(
				cleanupStaleScratchDirs(join(base, "does-not-exist"), { warn: (msg) => missingWarnings.push(msg) }),
			).toEqual([]);
			expect(missingWarnings.length).toBe(1);

			if (process.getuid?.() !== 0) {
				const roParent = join(base, "ro-parent");
				const blockedChild = join(roParent, `${SCRATCH_DIR_PREFIX}${deadPid}-blocked`);
				mkdirSync(blockedChild, { recursive: true });
				chmodSync(roParent, 0o500);
				try {
					const rmWarnings: string[] = [];
					expect(removeScratchDir(blockedChild, (msg) => rmWarnings.push(msg))).toBe(false);
					expect(rmWarnings.length).toBe(1);
				} finally {
					chmodSync(roParent, 0o700);
				}
			}
		});

		test("the scratch base is /dev/shm only without an explicit TMPDIR and with room there", () => {
			const roomy = () => 8 * 1024 ** 3;
			expect(pickScratchBase(false, "/var/tmp", roomy)).toBe("/dev/shm");
			expect(pickScratchBase(true, "/var/tmp", roomy)).toBe("/var/tmp");
			expect(pickScratchBase(false, "/var/tmp", () => 4 * 1024 ** 3)).toBe("/var/tmp");
			expect(pickScratchBase(false, "/var/tmp", () => 64 * 1024 ** 2)).toBe("/var/tmp");
			expect(pickScratchBase(false, "/var/tmp", () => undefined)).toBe("/var/tmp");
		});

		test("end-to-end bun test child cleans dead PID dir, preserves live PID dir, and removes its own scratch dir", async () => {
			const fixtureRoot = mkdtempSync(join(tmpdir(), "scratch-e2e-"));
			const e2eBase = join(fixtureRoot, "tmp-base");
			const suiteDir = join(fixtureRoot, "suite");
			mkdirSync(e2eBase);
			mkdirSync(suiteDir);

			const deadPid = await spawnDeadPid();
			const staleDir = join(e2eBase, `${SCRATCH_DIR_PREFIX}${deadPid}-stale`);
			const liveDir = join(e2eBase, `${SCRATCH_DIR_PREFIX}${process.pid}-live`);
			const unrelatedDir = join(e2eBase, "jabbu-unrelated-999");
			mkdirSync(staleDir);
			mkdirSync(liveDir);
			mkdirSync(unrelatedDir);

			const innerTestFile = join(suiteDir, "inner.test.ts");
			writeFileSync(
				innerTestFile,
				[
					'import { expect, test } from "bun:test";',
					'import { tmpdir } from "node:os";',
					'import { basename, dirname } from "node:path";',
					'test("isolated scratch", () => {',
					"\tconst t = tmpdir();",
					`\texpect(dirname(t)).toBe(${JSON.stringify(e2eBase)});`,
					`\texpect(basename(t).startsWith("jabbu-test-" + process.pid + "-")).toBe(true);`,
					"});",
					"",
				].join("\n"),
			);

			const res = Bun.spawnSync([process.execPath, "test", innerTestFile], {
				cwd: REPO_ROOT,
				env: { ...process.env, TMPDIR: e2eBase },
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(res.exitCode).toBe(0);
			expect(existsSync(staleDir)).toBe(false);
			expect(existsSync(liveDir)).toBe(true);
			expect(existsSync(unrelatedDir)).toBe(true);
			expect(readdirSync(e2eBase).sort()).toEqual([basename(liveDir), basename(unrelatedDir)].sort());
		});
	});
});

describe("helpers-within", () => {
	test("within rejects a promise that never settles after the limit", async () => {
		const never = new Promise<never>(() => {});
		await expect(within(never, 20, "x")).rejects.toThrow("timeout after 20ms waiting for x");
	});

	test("within returns the value when the promise settles before the limit", async () => {
		expect(await within(Promise.resolve("ok"), 1000, "x")).toBe("ok");
	});
});

describe("smoke", () => {
	test("smoke: test runner works", () => {
		expect(1 + 1).toBe(2);
	});
});
