import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as fc from "fast-check";
import type { DaemonContext } from "../src/daemon/daemon-context";
import type { DaemonStore } from "../src/daemon/daemon-store";
import { createAfterSweep, type LogOnce } from "../src/daemon/task-host-removed";
import { DiscordChannel } from "../src/discord/channel";
import { DEFAULT_STDOUT_CAP, dispatchEnv, remoteShellQuote } from "../src/dispatch/omp";
import { createLogger } from "../src/log";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { createHostHealthCache } from "../src/ops/host-health";
import { redact } from "../src/redact";
import { resumeTask, type TaskDispatchDeps } from "../src/tasks/dispatch";
import { acceptanceItems } from "../src/tasks/docs";
import { createTaskHostOps, type TaskHostOps, type TaskResumeOps } from "../src/tasks/host";
import { keptIgnoredNote, removeRemoteWorktree, syncRemoteBase } from "../src/tasks/host-sync";
import { TaskLedger } from "../src/tasks/ledger";
import { readRegularFile } from "../src/tasks/read-regular-file";
import {
	parseRemoteRead,
	REMOTE_READ_PROGRAM,
	REMOTE_STAT_PROGRAM,
	REMOTE_WRITE_PROGRAM,
	remoteReadArgv,
	remoteWriteArgv,
	remoteWriteError,
} from "../src/tasks/remote-file-io";
import { RemoteJudgeClock } from "../src/tasks/remote-judge";
import { CHANNEL, OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { assertAsyncProp } from "./helpers/prop";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("task-host-hidden", () => {
	const tempDir = useTempDirs();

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

		test("an --assume-unchanged edit status hides reads not clean", async () => {
			git(repo, "update-index", "--assume-unchanged", "a.txt");
			writeFileSync(join(repo, "a.txt"), "hidden edit\n");
			expect(git(repo, "status", "--porcelain")).toBe("");
			expect((await headOf()).clean).toBe(false);
		});

		test("a --skip-worktree edit status hides reads not clean", async () => {
			git(repo, "update-index", "--skip-worktree", "a.txt");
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

		test("an assume-unchanged but unmodified readable submodule reads clean", async () => {
			addSubmodule();
			git(repo, "update-index", "--assume-unchanged", "sub");
			expect(git(repo, "status", "--porcelain")).toBe("");
			expect((await headOf()).clean).toBe(true);
		});

		test("a skip-worktree unmodified readable submodule reads clean", async () => {
			addSubmodule();
			git(repo, "update-index", "--skip-worktree", "sub");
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

describe("task-host-read-cap", () => {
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

describe("task-host-remote-symlink", () => {
	type Reply = Partial<RunProcessResult>;
	type Script = (words: string[]) => Reply | undefined;

	/** A fake ssh: every call is recorded (target and remote words, quotes taken off); `script` answers by the remote words. */
	function fake(script: Script): { run: ProcessRunner; calls: { target: string; words: string[] }[] } {
		const calls: { target: string; words: string[] }[] = [];
		const run: ProcessRunner = async (cmd) => {
			expect(cmd.slice(0, 6)).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--"]);
			const words = cmd
				.slice(7)
				.map((word) => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word));
			calls.push({ target: cmd[6] as string, words });
			return { code: 0, stdout: "", timedOut: false, ...script(words) };
		};
		return { run, calls };
	}

	const PATH = "/home/u/wt/results.json";
	const SYMLINK_ERROR = `${PATH} is a symbolic link, not a regular file`;
	/** The remote python read answers "is a symlink" (`ERROR SYMLINK`); a `cat`/`base64` would happily read through it. */
	const symlinked =
		(script: Script): Script =>
		(words) =>
			words[0] === "python3" ? { code: 1, stdout: "ERROR SYMLINK\n" } : script(words);

	describe("remote readFile/readBytes refuse a symlink (r45 F1, r51 F1: one atomic step)", () => {
		test("readFile fails with the local branch's ELOOP error in a single ssh call", async () => {
			const { run, calls } = fake(symlinked(() => undefined));
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.readFile(PATH)).toEqual({ ok: false, error: SYMLINK_ERROR, deterministic: true });
			expect(calls).toHaveLength(1);
			expect(calls[0]?.words).toEqual(["python3", "-c", REMOTE_READ_PROGRAM, PATH]);
			expect(calls.every((call) => call.target === "wsl")).toBe(true);
		});

		test("readBytes fails the same way in a single ssh call", async () => {
			const { run, calls } = fake(symlinked(() => undefined));
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.readBytes(PATH)).toEqual({ ok: false, error: SYMLINK_ERROR, deterministic: true });
			expect(calls).toHaveLength(1);
			expect(calls[0]?.words).toEqual(["python3", "-c", REMOTE_READ_PROGRAM, PATH]);
		});

		test("readPlan delegates to readFile, so a symlinked plan is refused too", async () => {
			const { run, calls } = fake(symlinked(() => undefined));
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			const plan = "/home/u/wt/doc/plans/x.md";
			expect(await ops.readPlan("doc/plans/x.md", "/home/u/wt")).toEqual({
				ok: false,
				error: `${plan} is a symbolic link, not a regular file`,
				deterministic: true,
			});
			expect(calls).toHaveLength(1);
		});

		test("a regular remote file still reads, in one atomic step per read", async () => {
			let n = 0;
			const { run, calls } = fake((words) => {
				if (words[0] !== "python3") return undefined;
				n += 1;
				return { code: 0, stdout: `OK ${Buffer.from(n === 1 ? "hello\n" : "bytes").toString("base64")}\n` };
			});
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.readFile(PATH)).toEqual({ ok: true, value: "hello\n" });
			expect(await ops.readBytes(PATH)).toEqual({ ok: true, value: Buffer.from("bytes") });
			expect(calls.map((call) => call.words)).toEqual([
				["python3", "-c", REMOTE_READ_PROGRAM, PATH],
				["python3", "-c", REMOTE_READ_PROGRAM, PATH],
			]);
		});

		test("the read opens without following links: the program uses O_NOFOLLOW and fstats the open fd", async () => {
			expect(REMOTE_READ_PROGRAM).toContain("os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW");
			expect(REMOTE_READ_PROGRAM).toContain("os.fstat(fd)");
			expect(REMOTE_READ_PROGRAM).toContain("stat.S_ISREG(st.st_mode)");
		});

		test("a missing remote file is still undefined, not a symlink error", async () => {
			const { run, calls } = fake((words) => (words[0] === "python3" ? { code: 0, stdout: "MISSING\n" } : undefined));
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.readFile(PATH)).toEqual({ ok: true, value: undefined });
			expect(calls).toHaveLength(1);
		});
	});

	describe("remote writeFile refuses a dangling symlink (r45 F1 note, r51 F1: one atomic step)", () => {
		const docPath = "/home/u/wt/docs/tasks/T-20261124-13/PROGRESS.md";

		test("an existing path (or a symlink in its place) fails the write in one ssh call", async () => {
			const { run, calls } = fake((words) =>
				words[0] === "python3" ? { code: 1, stdout: "ERROR EXISTS\n" } : undefined,
			);
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.writeFile(docPath, "progress\n")).toEqual({
				ok: false,
				error: `write ${docPath} failed: file exists`,
			});
			expect(calls).toHaveLength(1);
			expect(calls[0]?.words.slice(0, 3)).toEqual(["python3", "-c", REMOTE_WRITE_PROGRAM]);
			expect(calls[0]?.words[3]).toBe(docPath);
			expect(calls[0]?.words[4]).toBe(Buffer.from("progress\n").toString("base64"));
		});

		test("the write opens with O_EXCL|O_NOFOLLOW, so no check-then-write gap remains", async () => {
			expect(REMOTE_WRITE_PROGRAM).toContain("os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW");
		});

		test("a passing write still lands", async () => {
			const { run, calls } = fake(() => ({ code: 0 }));
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.writeFile(docPath, "progress\n")).toEqual({ ok: true, value: null });
			expect(calls).toHaveLength(1);
		});
	});

	describe("r72 F5: remote read/write programs refuse a symlinked parent directory", () => {
		/** A root under the resolved tmpdir (macOS symlinks /var), with `real/` and `link → real/`. */
		function linkedRoot(): { root: string; real: string; link: string } {
			const root = mkdtempSync(join(realpathSync(tmpdir()), "r72-sym-"));
			const real = join(root, "real");
			mkdirSync(real);
			const link = join(root, "link");
			symlinkSync(real, link);
			return { root, real, link };
		}

		test("a write through a symlinked parent is refused with the base, and without one", () => {
			const { root, real, link } = linkedRoot();
			try {
				const encoded = Buffer.from("hello", "utf8").toString("base64");
				for (const args of [
					[REMOTE_WRITE_PROGRAM, join(link, "note.txt"), encoded, root],
					[REMOTE_WRITE_PROGRAM, join(link, "note.txt"), encoded],
				]) {
					const res = Bun.spawnSync(["python3", "-c", ...args], { stdout: "pipe", stderr: "pipe" });
					expect(res.exitCode).toBe(1);
					expect(res.stdout.toString().trim()).toBe("ERROR SYMLINK");
				}
				expect(existsSync(join(real, "note.txt"))).toBe(false);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test("a read through a symlinked parent is refused with the base, and without one", () => {
			const { root, real, link } = linkedRoot();
			try {
				writeFileSync(join(real, "note.txt"), "secret-data");
				for (const args of [
					[REMOTE_READ_PROGRAM, join(link, "note.txt"), root],
					[REMOTE_READ_PROGRAM, join(link, "note.txt")],
				]) {
					const res = Bun.spawnSync(["python3", "-c", ...args], { stdout: "pipe", stderr: "pipe" });
					expect(res.exitCode).toBe(1);
					expect(res.stdout.toString().trim()).toBe("ERROR SYMLINK");
				}
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test("a write and read through a real parent with the base still land", () => {
			const { root } = linkedRoot();
			try {
				const plain = join(root, "plain");
				mkdirSync(plain);
				const encoded = Buffer.from("hello", "utf8").toString("base64");
				const written = Bun.spawnSync(["python3", "-c", REMOTE_WRITE_PROGRAM, join(plain, "a.txt"), encoded, root], {
					stdout: "pipe",
					stderr: "pipe",
				});
				expect(written.exitCode).toBe(0);
				expect(readFileSync(join(plain, "a.txt"), "utf8")).toBe("hello");
				const read = Bun.spawnSync(["python3", "-c", REMOTE_READ_PROGRAM, join(plain, "a.txt"), root], {
					stdout: "pipe",
					stderr: "pipe",
				});
				expect(read.exitCode).toBe(0);
				expect(read.stdout.toString().trim()).toBe(`OK ${encoded}`);
				const missing = Bun.spawnSync(["python3", "-c", REMOTE_READ_PROGRAM, join(plain, "nope.txt"), root], {
					stdout: "pipe",
					stderr: "pipe",
				});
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
				const encoded = Buffer.from("hello", "utf8").toString("base64");
				const read = Bun.spawnSync(["python3", "-c", REMOTE_READ_PROGRAM, join(outside, "o.txt"), root], {
					stdout: "pipe",
					stderr: "pipe",
				});
				expect(read.exitCode).toBe(1);
				expect(read.stdout.toString().trim()).toBe("ERROR OUTSIDE");
				const written = Bun.spawnSync(["python3", "-c", REMOTE_WRITE_PROGRAM, join(outside, "o2.txt"), encoded, root], {
					stdout: "pipe",
					stderr: "pipe",
				});
				expect(written.exitCode).toBe(1);
				expect(written.stdout.toString().trim()).toBe("ERROR OUTSIDE");
				expect(existsSync(join(outside, "o2.txt"))).toBe(false);
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(outside, { recursive: true, force: true });
			}
		});

		test("the argv carries the base, and the parsers map the new tags", () => {
			expect(remoteReadArgv(PATH, "/home/u/wt")).toEqual([
				"python3",
				"-c",
				remoteShellQuote(REMOTE_READ_PROGRAM),
				remoteShellQuote(PATH),
				remoteShellQuote("/home/u/wt"),
			]);
			expect(remoteWriteArgv(PATH, "aGVsbG8=", "/home/u/wt")).toEqual([
				"python3",
				"-c",
				remoteShellQuote(REMOTE_WRITE_PROGRAM),
				remoteShellQuote(PATH),
				remoteShellQuote("aGVsbG8="),
				remoteShellQuote("/home/u/wt"),
			]);
			expect(parseRemoteRead(PATH, { code: 1, stdout: "ERROR OUTSIDE\n", stderr: "" })).toEqual({
				kind: "error",
				message: `${PATH} is outside the lane worktree`,
			});
			expect(remoteWriteError(PATH, { code: 1, stdout: "ERROR SYMLINK\n", stderr: "" })).toBe(
				`write ${PATH} failed: a parent directory is a symbolic link`,
			);
			expect(remoteWriteError(PATH, { code: 1, stdout: "ERROR OUTSIDE\n", stderr: "" })).toBe(
				`write ${PATH} failed: outside the lane worktree`,
			);
		});

		test("readBytes with a base sends it over ssh; readFile sends none", async () => {
			const { run, calls } = fake((words) =>
				words[0] === "python3" ? { code: 0, stdout: `OK ${Buffer.from("bytes").toString("base64")}\n` } : undefined,
			);
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			expect(await ops.readBytes("/home/u/wt/results.json", "/home/u/wt")).toEqual({
				ok: true,
				value: Buffer.from("bytes"),
			});
			expect(await ops.readFile(PATH)).toEqual({ ok: true, value: "bytes" });
			expect(calls.map((call) => call.words)).toEqual([
				["python3", "-c", REMOTE_READ_PROGRAM, "/home/u/wt/results.json", "/home/u/wt"],
				["python3", "-c", REMOTE_READ_PROGRAM, PATH],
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

describe("task-host-removed", () => {
	const CHANNEL = "111111111111111111";
	const THREAD = "222222222222222222";
	const NOW = Date.parse("2026-10-26T06:00:00Z");

	describe("removed-host notice (r61 F4)", () => {
		function rig() {
			const db = new Database(":memory:", { strict: true });
			const clock = { now: () => NOW, monoNow: () => NOW };
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock });
			const transport = new FakeDiscordTransport();
			/** Live config: the test adds/removes `node2` to re-add/remove the host. */
			const dispatchHosts: Record<string, unknown> = {};
			const logs: string[] = [];
			const ctx = {
				options: { config: { dispatchHosts } },
				clock,
				log: createLogger({ sink: (line: string) => logs.push(line), clock, redact }),
				channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			} as unknown as DaemonContext;
			const store = {
				tasks: ledger,
				followups: { openCount: () => 0 },
			} as unknown as DaemonStore;
			const logOnce: LogOnce = (event, row, reason) => logs.push(`${event}:${row.taskId}:${reason}`);
			const afterSweep = createAfterSweep({ ctx, store, logOnce });
			const row = ledger.register({
				title: "사라진 호스트 작업",
				risk: "L2",
				originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
				threadRef: `${CHANNEL}:${THREAD}`,
				host: "node2",
				repo: "/r/repo",
				acceptance: acceptanceItems(["하나"]),
				runtime: "ssh-omp",
			});
			const notices = () =>
				transport.calls.filter(
					(c) =>
						c.method === "createMessage" &&
						(c.content ?? "").includes(row.taskId) &&
						(c.content ?? "").includes("node2"),
				);
			return { ledger, transport, dispatchHosts, afterSweep, row, notices };
		}

		test("r61 F4: a second removal after a re-add notifies again", async () => {
			const r = rig();
			// Host removed: one notice, key recorded.
			await r.afterSweep();
			expect(r.notices()).toHaveLength(1);
			expect("host-removed:node2" in r.ledger.require(r.row.taskId).notices).toBe(true);
			// Still removed: quiet.
			await r.afterSweep();
			expect(r.notices()).toHaveLength(1);
			// Host re-added: no new notice, and the key is dropped.
			r.dispatchHosts.node2 = {};
			await r.afterSweep();
			expect(r.notices()).toHaveLength(1);
			expect("host-removed:node2" in r.ledger.require(r.row.taskId).notices).toBe(false);
			// Removed again: a second notice, key recorded again.
			delete r.dispatchHosts.node2;
			await r.afterSweep();
			expect(r.notices()).toHaveLength(2);
			expect("host-removed:node2" in r.ledger.require(r.row.taskId).notices).toBe(true);
		});

		test("clearNotice drops only the named key; a missing key is a no-op", () => {
			const r = rig();
			r.ledger.recordNotice(r.row.taskId, "host-removed:node2");
			r.ledger.recordNotice(r.row.taskId, "review:1:1");
			r.ledger.clearNotice(r.row.taskId, "host-removed:node2");
			const notices = r.ledger.require(r.row.taskId).notices;
			expect("host-removed:node2" in notices).toBe(false);
			expect("review:1:1" in notices).toBe(true);
			r.ledger.clearNotice(r.row.taskId, "host-removed:node2");
			expect("review:1:1" in r.ledger.require(r.row.taskId).notices).toBe(true);
		});

		test("property (r61 F4): the notice count equals the number of removal episodes", async () => {
			await assertAsyncProp(
				fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }), async (present) => {
					const r = rig();
					for (const isPresent of present) {
						if (isPresent) r.dispatchHosts.node2 = {};
						else delete r.dispatchHosts.node2;
						await r.afterSweep();
					}
					const episodes = present.filter((isPresent, i) => !isPresent && (i === 0 || present[i - 1])).length;
					expect(r.notices()).toHaveLength(episodes);
				}),
				25,
			);
		});
	});
});

describe("task-host-stat-files", () => {
	const tempDir = useTempDirs();

	type Reply = Partial<RunProcessResult>;
	type Script = (words: string[]) => Reply | undefined;

	/** A fake ssh: every call is recorded (target and remote words, quotes taken off); `script` answers by the remote words. */
	function fake(script: Script): { run: ProcessRunner; calls: { target: string; words: string[] }[] } {
		const calls: { target: string; words: string[] }[] = [];
		const run: ProcessRunner = async (cmd) => {
			expect(cmd.slice(0, 6)).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--"]);
			const words = cmd
				.slice(7)
				.map((word) => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word));
			calls.push({ target: cmd[6] as string, words });
			return { code: 0, stdout: "", timedOut: false, ...script(words) };
		};
		return { run, calls };
	}

	const A = "/home/u/wt/docs/tasks/T-20261207-01/spec.md";
	const B = "/home/u/wt/docs/tasks/T-20261207-01/PROGRESS.md";

	describe("r55 opt F4: TaskHostOps.statFiles", () => {
		test("local: (size, mtimeMs) of a regular file, undefined for a missing file or a directory", async () => {
			const dir = tempDir("jabbu-stat-");
			const file = join(dir, "spec.md");
			writeFileSync(file, "hello\n");
			const ops = createTaskHostOps();
			const stats = await ops.statFiles?.([file, join(dir, "missing.md"), dir]);
			expect(stats?.ok).toBe(true);
			if (stats?.ok !== true) throw new Error("stat failed");
			expect(stats.value[0]?.size).toBe(6);
			expect(typeof stats.value[0]?.mtimeMs).toBe("number");
			expect(stats.value[1]).toBeUndefined();
			expect(stats.value[2]).toBeUndefined();
		});

		test("remote: one ssh call stats every path (OK + MISSING lines)", async () => {
			const { run, calls } = fake((words) =>
				words[0] === "python3" ? { stdout: "OK 5 1700000000000\nMISSING\n" } : undefined,
			);
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			const stats = await ops.statFiles?.([A, B]);
			expect(stats).toEqual({ ok: true, value: [{ size: 5, mtimeMs: 1700000000000 }, undefined] });
			expect(calls).toHaveLength(1);
			expect(calls[0]?.words).toEqual(["python3", "-c", REMOTE_STAT_PROGRAM, A, B]);
			expect(calls[0]?.target).toBe("wsl");
		});

		test("remote: a per-path ERROR fails the call (the caller reads instead)", async () => {
			const { run, calls } = fake((words) =>
				words[0] === "python3" ? { stdout: "ERROR SYMLINK\nMISSING\n" } : undefined,
			);
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			const stats = await ops.statFiles?.([A, B]);
			expect(stats?.ok).toBe(false);
			if (stats?.ok !== false) throw new Error("stat unexpectedly succeeded");
			expect(stats.error).toContain(A);
			expect(calls).toHaveLength(1);
		});

		test("remote: a timed-out ssh is an unreachable host", async () => {
			const { run } = fake(() => ({ timedOut: true, stdout: "", stderr: "" }));
			const ops = createTaskHostOps({ sshTarget: "wsl", run });
			const stats = await ops.statFiles?.([A]);
			expect(stats?.ok).toBe(false);
			if (stats?.ok !== false) throw new Error("stat unexpectedly succeeded");
			expect(stats.error).toContain("host unreachable");
		});

		test("remote program: a symlinked parent directory is refused, like a read (r74 F6)", () => {
			const dir = mkdtempSync(join(tmpdir(), "jabbu-stat-symlink-"));
			try {
				const real = join(dir, "real", "docs");
				mkdirSync(real, { recursive: true });
				const file = join(real, "spec.md");
				writeFileSync(file, "hello world\n");
				mkdirSync(join(dir, "wt"), { recursive: true });
				symlinkSync(real, join(dir, "wt", "docs"));
				const linked = join(dir, "wt", "docs", "spec.md");
				const res = spawnSync("python3", ["-c", REMOTE_STAT_PROGRAM, linked, file], { encoding: "utf8" });
				expect(res.status).toBe(0);
				const lines = (res.stdout ?? "").trim().split("\n");
				expect(lines).toHaveLength(2);
				// The read program refuses this path with ERROR SYMLINK; the stat program used to follow the
				// parent symlink and return the target's size/mtime instead.
				expect(lines[0]).toBe("ERROR SYMLINK");
				expect(lines[1]).toMatch(/^OK 12 \d+$/);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});
});

describe("task-host-sync", () => {
	/** The remote side of a call: ssh's argv minus `ssh -o … -o … -- <target>` and the trailing `2>&1`, quotes taken off. */
	const remoteWords = (cmd: string[]): string[] =>
		cmd.slice(7, -1).map((word) => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word));

	type Reply = Partial<RunProcessResult>;
	type Script = (words: string[]) => Reply | undefined;

	/** A fake ssh: every call is recorded (target and remote words); `script` answers by the remote words, else exit 0 with no output. */
	function fake(script: Script): { run: ProcessRunner; calls: { target: string; words: string[] }[] } {
		const calls: { target: string; words: string[] }[] = [];
		const run: ProcessRunner = async (cmd) => {
			expect(cmd.slice(0, 6)).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--"]);
			expect(cmd.at(-1)).toBe("2>&1");
			const words = remoteWords(cmd);
			calls.push({ target: cmd[6] as string, words });
			return { code: 0, stdout: "", timedOut: false, ...script(words) };
		};
		return { run, calls };
	}

	const has = (words: string[], ...needle: string[]) => needle.every((word) => words.includes(word));

	const REMOVE = {
		repo: "/home/u/work/app",
		worktree: "/home/u/work/app-wt/T-20261124-13",
		branch: "task/T-20261124-13",
	};

	describe("removeRemoteWorktree", () => {
		test("성공: 두 명령을 인용해 원격에서 돌리고 undefined", async () => {
			const { run, calls } = fake(() => undefined);
			expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toBeUndefined();
			expect(calls.map((call) => call.words)).toEqual([
				["git", "-C", REMOVE.worktree, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"],
				["git", "-C", REMOVE.repo, "worktree", "remove", "--force", REMOVE.worktree],
				["git", "-C", REMOVE.repo, "branch", "-D", REMOVE.branch],
			]);
			expect(calls.every((call) => call.target === "wsl")).toBe(true);
		});

		test("이미 없음은 성공이다(worktree·branch 둘 다)", async () => {
			const { run } = fake((words) =>
				has(words, "ls-files")
					? { code: 128, stdout: `fatal: cannot change to '${REMOVE.worktree}': No such file or directory` }
					: has(words, "worktree")
						? { code: 128, stdout: `fatal: '${REMOVE.worktree}' is not a working tree` }
						: { code: 1, stdout: `error: branch '${REMOVE.branch}' not found.` },
			);
			expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toBeUndefined();
		});

		test("다시 못 만드는 무시 파일이 있으면 지우지 않고 그 목록을 돌려준다", async () => {
			const { run, calls } = fake((words) =>
				has(words, "ls-files") ? { stdout: "node_modules/\n.env\ndata/local.db\nsrc/x.pyc\n" } : undefined,
			);
			const left = await removeRemoteWorktree(run, "wsl", REMOVE);
			expect(left).toContain("git이 무시하는 파일 2건(.env; data/local.db)");
			expect(calls).toHaveLength(1);
		});

		test("다시 만들어지는 무시 파일뿐이면 그대로 지운다", async () => {
			const { run, calls } = fake((words) =>
				has(words, "ls-files") ? { stdout: "node_modules/\npkg/dist/\n__pycache__/\n" } : undefined,
			);
			expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toBeUndefined();
			expect(calls).toHaveLength(3);
		});

		test("무시 파일을 못 읽으면(ls-files 실패) 지우지 않는다", async () => {
			const { run, calls } = fake((words) =>
				has(words, "ls-files") ? { code: 128, stdout: "fatal: not a git repository" } : undefined,
			);
			expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toContain("git ls-files 실패");
			expect(calls).toHaveLength(1);
		});

		test("원격에 git이 없으면(command not found) 이미 없음이 아니라 실패다", async () => {
			const { run, calls } = fake(() => ({ code: 127, stdout: "bash: line 1: git: command not found" }));
			const left = await removeRemoteWorktree(run, "wsl", REMOVE);
			expect(left).toContain("git ls-files 실패");
			expect(left).toContain("command not found");
			expect(calls).toHaveLength(1);
		});

		test("ls-files가 worktree가 남은 채 'No such file'로 실패해도 무시 파일을 못 본 채 지우지 않는다", async () => {
			const { run, calls } = fake((words) =>
				has(words, "ls-files")
					? { code: 128, stdout: "fatal: index file open failed: No such file or directory" }
					: undefined,
			);
			expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toContain("git ls-files 실패");
			expect(calls).toHaveLength(1);
		});

		test("git이 없어 worktree·branch 명령이 127이면 지웠다고 하지 않는다", async () => {
			const { run } = fake((words) =>
				has(words, "ls-files") ? undefined : { code: 127, stdout: "bash: line 1: git: command not found" },
			);
			expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toContain("worktree 제거 실패");
		});

		test("실패한 첫 줄을 돌려주되 두 번째 명령도 돌린다", async () => {
			const { run, calls } = fake((words) =>
				has(words, "ls-files")
					? undefined
					: has(words, "worktree")
						? { code: 128, stdout: "hint: nothing\nfatal: cannot remove a locked working tree" }
						: { code: 1, stdout: "error: cannot delete branch used by worktree" },
			);
			const left = await removeRemoteWorktree(run, "wsl", REMOVE);
			expect(left).toContain("worktree 제거 실패");
			expect(left).toContain("cannot remove a locked working tree");
			expect(left).not.toContain("branch -D");
			expect(calls).toHaveLength(3);
		});

		test("ssh 255는 오류 문자열이고 다음 명령은 돌리지 않는다", async () => {
			const { run, calls } = fake(() => ({
				code: 255,
				stderr: "ssh: connect to host wsl port 22: Connection refused",
			}));
			const left = await removeRemoteWorktree(run, "wsl", REMOVE);
			expect(left).toContain("원격 호스트에 닿지 못함");
			expect(calls).toHaveLength(1);
		});

		test("타임아웃도 닿지 못함이다", async () => {
			const { run } = fake(() => ({ code: null, timedOut: true }));
			expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toContain("원격 호스트에 닿지 못함");
		});

		test("위험한 경로·브랜치는 아무것도 돌리지 않고 거절한다", async () => {
			for (const bad of [
				{ ...REMOVE, repo: "/home/u/work/app; rm -rf /" },
				{ ...REMOVE, worktree: "relative/path" },
				{ ...REMOVE, branch: "task/../main" },
				{ ...REMOVE, branch: "-D" },
				{ ...REMOVE, branch: "task/$(id)" },
			]) {
				const { run, calls } = fake(() => undefined);
				expect(await removeRemoteWorktree(run, "wsl", bad)).toContain("거절");
				expect(calls).toHaveLength(0);
			}
		});
	});

	const SYNC = {
		host: "wsl",
		repo: "/home/u/work/app",
		baseBranch: "main",
		remote: "origin",
		expectedSlug: "acme/widgets",
	};
	const URL = "https://github.com/acme/widgets.git";
	const CHECKOUT = "/home/u/work/app";
	const LIST = `worktree ${CHECKOUT}\nHEAD abc\nbranch refs/heads/main\n\nworktree /home/u/work/app-wt/x\nHEAD def\nbranch refs/heads/task/T-20261124-13\n`;

	/** The remote repository as a script: remote URL, worktree list, status and the refs `rev-parse` answers. */
	function repo(over: {
		url?: string;
		list?: string;
		dirty?: string;
		refs?: Record<string, string>;
		ancestor?: number;
	}): Script {
		return (words) => {
			const sub = words[3];
			if (sub === "remote") return { stdout: `${over.url ?? URL}\n` };
			if (sub === "worktree") return { stdout: over.list ?? LIST };
			if (sub === "status") return { stdout: over.dirty ?? "" };
			if (sub === "rev-parse") {
				const ref = String(words.at(-1)).replace("^{commit}", "");
				const sha = over.refs?.[ref];
				return sha === undefined ? { code: 1 } : { stdout: `${sha}\n` };
			}
			if (sub === "merge-base") return { code: over.ancestor ?? 0 };
			return undefined;
		};
	}

	const kinds = (calls: { words: string[] }[]) => calls.map((call) => call.words[3]);

	describe("syncRemoteBase", () => {
		test("base가 체크아웃돼 있고 깨끗하면 fetch 뒤 merge --ff-only", async () => {
			const { run, calls } = fake(repo({}));
			expect(await syncRemoteBase(run, "wsl", SYNC)).toBeUndefined();
			const words = calls.map((call) => call.words);
			expect(words).toContainEqual(["git", "-C", SYNC.repo, "fetch", "origin", "main"]);
			expect(words.at(-1)).toEqual(["git", "-C", CHECKOUT, "merge", "--ff-only", "origin/main"]);
			expect(words.findIndex((entry) => entry.includes("fetch"))).toBeLessThan(words.length - 1);
		});

		test("체크아웃이 더러우면 merged-not-synced 메모만 남기고 merge는 부르지 않는다", async () => {
			const { run, calls } = fake(repo({ dirty: " M a.txt\n?? b.txt\n" }));
			const note = await syncRemoteBase(run, "wsl", SYNC);
			expect(note).toBe(`merged-not-synced: 원격 wsl ${SYNC.repo} 갱신 필요 — ${CHECKOUT}에 미커밋 변경 2건`);
			expect(calls.some((call) => call.words.includes("merge"))).toBe(false);
		});

		test("base가 체크아웃이 아니면 update-ref(옛 값 보호)로 옮긴다", async () => {
			const list = "worktree /home/u/work/app\nHEAD abc\nbranch refs/heads/develop\n";
			const refs = { "refs/heads/main": "a".repeat(40), "refs/remotes/origin/main": "b".repeat(40) };
			const { run, calls } = fake(repo({ list, refs }));
			expect(await syncRemoteBase(run, "wsl", SYNC)).toBeUndefined();
			expect(calls.at(-1)?.words).toEqual([
				"git",
				"-C",
				SYNC.repo,
				"update-ref",
				"refs/heads/main",
				"b".repeat(40),
				"a".repeat(40),
			]);
			expect(kinds(calls)).not.toContain("merge");
		});

		test("이미 같은 sha면 아무것도 옮기지 않는다(멱등)", async () => {
			const list = "worktree /home/u/work/app\nHEAD abc\nbranch refs/heads/develop\n";
			const refs = { "refs/heads/main": "c".repeat(40), "refs/remotes/origin/main": "c".repeat(40) };
			const { run, calls } = fake(repo({ list, refs }));
			expect(await syncRemoteBase(run, "wsl", SYNC)).toBeUndefined();
			expect(calls.some((call) => call.words.includes("update-ref"))).toBe(false);
		});

		test("로컬 base가 원격 추적의 조상이 아니면 옮기지 않고 메모", async () => {
			const list = "worktree /home/u/work/app\nHEAD abc\nbranch refs/heads/develop\n";
			const refs = { "refs/heads/main": "a".repeat(40), "refs/remotes/origin/main": "b".repeat(40) };
			const { run, calls } = fake(repo({ list, refs, ancestor: 1 }));
			expect(await syncRemoteBase(run, "wsl", SYNC)).toContain("조상이 아님");
			expect(calls.some((call) => call.words.includes("update-ref"))).toBe(false);
		});

		test("원격 origin이 다른 저장소면 fetch도 ff도 하지 않고 메모", async () => {
			const { run, calls } = fake(repo({ url: "git@github.com:other/thing.git" }));
			const note = await syncRemoteBase(run, "wsl", SYNC);
			expect(note).toContain("merged-not-synced: 원격 wsl");
			expect(note).toContain("other/thing");
			expect(calls).toHaveLength(1);
		});

		test("ssh가 안 되면 메모에 이유가 들어간다", async () => {
			const { run } = fake(() => ({ code: 255, stderr: "ssh: Could not resolve hostname wsl" }));
			const note = await syncRemoteBase(run, "wsl", SYNC);
			expect(note).toContain("merged-not-synced");
			expect(note).toContain("원격 호스트에 닿지 못함");
		});

		test("호스트가 rev-parse 도중에 끊기면 synced라고 하지 않고 메모를 남긴다 (r38 F6)", async () => {
			const list = "worktree /home/u/work/app\nHEAD abc\nbranch refs/heads/develop\n";
			const script: Script = (words) =>
				words[3] === "rev-parse" ? { code: 255, stderr: "ssh: Connection reset by peer" } : repo({ list })(words);
			const { run, calls } = fake(script);
			const note = await syncRemoteBase(run, "wsl", SYNC);
			expect(note).toContain("merged-not-synced");
			expect(note).toContain("원격 호스트에 닿지 못함");
			expect(calls.some((call) => call.words.includes("update-ref"))).toBe(false);
		});

		test("호스트가 worktree list 도중에 끊기면 메모를 남긴다 (r38 F6)", async () => {
			const script: Script = (words) =>
				words[3] === "worktree" ? { code: 255, stderr: "ssh: Connection reset by peer" } : repo({})(words);
			const { run, calls } = fake(script);
			const note = await syncRemoteBase(run, "wsl", SYNC);
			expect(note).toContain("원격 호스트에 닿지 못함");
			expect(calls.some((call) => call.words.includes("merge"))).toBe(false);
		});

		test("호스트가 merge --ff-only 도중에 끊기면 실패 메모를 남긴다 (r38 F6)", async () => {
			const script: Script = (words) =>
				words[3] === "merge" ? { code: 255, stderr: "ssh: Connection reset by peer" } : repo({})(words);
			const { run } = fake(script);
			const note = await syncRemoteBase(run, "wsl", SYNC);
			expect(note).toContain("merged-not-synced");
			expect(note).toContain("원격 호스트에 닿지 못함");
			expect(note).not.toContain("merge --ff-only 실패");
		});

		test("호스트가 update-ref 도중에 끊기면 메모를 남긴다 (r38 F6)", async () => {
			const list = "worktree /home/u/work/app\nHEAD abc\nbranch refs/heads/develop\n";
			const refs = { "refs/heads/main": "a".repeat(40), "refs/remotes/origin/main": "b".repeat(40) };
			const script: Script = (words) =>
				words[3] === "update-ref"
					? { code: 255, stderr: "ssh: Connection reset by peer" }
					: repo({ list, refs })(words);
			const { run, calls } = fake(script);
			const note = await syncRemoteBase(run, "wsl", SYNC);
			expect(note).toContain("원격 호스트에 닿지 못함");
			expect(calls.at(-1)?.words).toContain("update-ref");
		});

		test("위험 문자는 아무것도 돌리지 않고 거절한다", async () => {
			const bad = [
				{ ...SYNC, baseBranch: "main; rm -rf /" },
				{ ...SYNC, baseBranch: "main branch" },
				{ ...SYNC, baseBranch: "ma$(id)" },
				{ ...SYNC, baseBranch: "a..b" },
				{ ...SYNC, baseBranch: "a//b" },
				{ ...SYNC, baseBranch: "main/" },
				{ ...SYNC, baseBranch: "-x" },
				{ ...SYNC, remote: "origin;id" },
				{ ...SYNC, remote: "-u" },
				{ ...SYNC, repo: "/home/u/app && id" },
				{ ...SYNC, repo: "/home/../etc" },
			];
			for (const input of bad) {
				const { run, calls } = fake(repo({}));
				expect(await syncRemoteBase(run, "wsl", input)).toContain("거절");
				expect(calls).toHaveLength(0);
			}
		});

		test("모든 원격 인자는 한 단어씩 따로 인용되어 나간다", async () => {
			const seen: string[][] = [];
			const run: ProcessRunner = async (cmd) => {
				seen.push(cmd.slice(7, -1));
				return { code: 0, stdout: `${URL}\n`, timedOut: false };
			};
			await syncRemoteBase(run, "me@host", { ...SYNC, baseBranch: "release/1.0" });
			expect(seen.length).toBeGreaterThan(0);
			for (const words of seen) for (const word of words) expect(word).toMatch(/^'.*'$/);
			expect(seen[0]).toEqual(["'git'", "'-C'", `'${SYNC.repo}'`, "'remote'", "'get-url'", "'origin'"]);
		});
	});

	describe("keptIgnoredNote: harness state is not worth keeping", () => {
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
			expect(await keptIgnoredNote(git, dir)).toBeUndefined();
		});

		for (const other of ["doc/notes.md", ".env", "PROGRESS.md", "sub/doc/boulder.json"]) {
			test(`harness state beside ${other}: the reason names ${other} only`, async () => {
				const dir = await worktree([...HARNESS, other]);
				const note = await keptIgnoredNote(git, dir);
				expect(note).toContain("git이 무시하는 파일 ");
				expect(note).toContain(other);
				expect(note?.replace(other, "")).not.toMatch(/[(; ]doc\/[;)]|ulw-execute|super-run/);
			});
		}

		test("a remote listing of harness paths only does not block the cleanup", async () => {
			const { run, calls } = fake((words) =>
				has(words, "ls-files") && has(words, "--directory")
					? { stdout: "doc/\ndoc/boulder.json\ndoc/ulw-execute/\n" }
					: has(words, "ls-files")
						? { stdout: "doc/boulder.json\ndoc/ulw-execute/a.json\n" }
						: undefined,
			);
			expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toBeUndefined();
			expect(calls.map((call) => call.words.at(-1))).toContain("doc/");
			expect(calls.some((call) => has(call.words, "branch"))).toBe(true);
		});

		test("a remote `doc/` holding another ignored file keeps it", async () => {
			const { run } = fake((words) =>
				has(words, "ls-files") && has(words, "--directory")
					? { stdout: "doc/\n" }
					: has(words, "ls-files")
						? { stdout: "doc/boulder.json\ndoc/notes.md\n" }
						: undefined,
			);
			expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toContain("git이 무시하는 파일 1건(doc/notes.md)");
		});
	});
});

describe("RemoteJudgeClock", () => {
	const row = { taskId: "T-20261128-01", host: "wsl" };
	const idle = async () => ({ ok: true as const, status: "idle" as const });
	const working = async () => ({ ok: true as const, status: "working" as const });

	test("a stop found by the waits() probe is judged once even when the judgement read no agent status", async () => {
		const clock = new RemoteJudgeClock();
		// The judgement's reads kept failing, so it never read the agent: `judged` got `undefined`.
		clock.judged(row, 0, undefined);
		expect(await clock.waits(row, 60_000, false, idle)).toBe(false); // judge once
		expect(await clock.waits(row, 120_000, false, idle)).toBe(true); // the probe recorded the stop: wait for the slot
		expect(await clock.waits(row, 300_000, false, idle)).toBe(false); // the slot is due again
	});

	test("a working agent clears the stop, so the next stop is judged once again", async () => {
		const clock = new RemoteJudgeClock();
		clock.judged(row, 0, { ok: true, status: "idle" });
		expect(await clock.waits(row, 60_000, false, working)).toBe(true);
		expect(await clock.waits(row, 120_000, false, idle)).toBe(false);
		expect(await clock.waits(row, 180_000, false, idle)).toBe(true);
	});
});

// r58 remote-worker F2+F5: a [TASK] start/resume on an ssh-omp host gets the same preflight a free-form
// remote start gets — a deleted worktree or a missing omp/profile refuses before the start script runs.
// r63 remote-preflight F5: herdr rows go through the same gate (herdr problems only: ssh/cwd).
describe("task-remote-preflight", () => {
	const NOW = Date.parse("2026-12-08T00:00:00Z");
	const THREAD = "400000000000000001";

	/** A dead ssh-omp [TASK] row and the deps to resume it; the fake host answers the health check from `health`. */
	function rig(health: string, botOmpProfile?: string, runtime: "ssh-omp" | "herdr" = "ssh-omp") {
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => NOW },
		});
		const row = ledger.register({
			title: "원격 작업",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
			threadRef: `${CHANNEL}:${THREAD}`,
			host: "node2",
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나"]),
			runtime,
		});
		const startScripts: string[] = [];
		const workspaceScripts: string[] = [];
		const run: ProcessRunner = async (cmd) => {
			const script = cmd.at(-1) ?? "";
			// herdr runs arrive as separate, single-quoted argv elements (`ssh … 'herdr' 'agent' 'list'`), not one script.
			const flat = cmd.join(" ").replaceAll("'", "");
			if (script.includes("PROFILE") && script.includes("--version"))
				return { code: 0, stdout: health, timedOut: false };
			if (flat.includes("agent list")) return { code: 0, stdout: '{"result":{"agents":[]}}', timedOut: false };
			if (flat.includes("workspace list")) {
				workspaceScripts.push(flat);
				return { code: 0, stdout: '{"result":{"workspaces":[]}}', timedOut: false };
			}
			if (script.includes("systemd-run")) {
				startScripts.push(script);
				return { code: 0, stdout: "", timedOut: false };
			}
			if (script.includes("is-active")) return { code: 0, stdout: "NO\n", timedOut: false };
			return { code: 0, stdout: "", timedOut: false };
		};
		const transport = new FakeDiscordTransport();
		const hostOps = {
			pathExists: async () => ({ ok: true, value: true }),
			readFile: async () => ({ ok: false, error: "no docs" }),
			progressLag: async () => ({
				ok: true,
				value: { progressCommit: "", codeCommitsSince: 0, progressDirty: false, otherDirty: 0 },
			}),
		} as unknown as TaskHostOps & TaskResumeOps;
		const deps: TaskDispatchDeps = {
			ledger,
			originKey: row.originKey,
			threadRef: () => row.threadRef,
			rootText: () => undefined,
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			now: () => NOW,
			timezone: "Asia/Seoul",
			workspaceDir: "/h/workspace",
			dispatchHosts: { node2: { ssh: "node2-box", runtime, workDir: "/srv/w" } },
			...(botOmpProfile === undefined ? {} : { ompProfile: botOmpProfile }),
			secretsDir: "/h/secrets",
			run,
			healthCache: createHostHealthCache(),
			hostOps: () => hostOps,
			log: { info() {}, warn() {} },
		};
		return { row, deps, startScripts, workspaceScripts };
	}

	describe("[TASK] resume preflight on an ssh-omp host", () => {
		test("a deleted worktree refuses the resume and no start script runs", async () => {
			const { row, deps, startScripts } = rig("OMP /bin/omp\nVER v\nSDRUN ok\nCWD missing\nPROFILE skip\n");
			const text = await resumeTask(deps, { id: row.taskId, task: "다시 해", host: undefined });
			expect(text).toContain("재개 실패: 시작 거부:");
			expect(text).toContain("작업 디렉터리가 없습니다");
			expect(startScripts).toEqual([]);
		});

		test("a missing bot profile refuses the resume with the bot profile's name", async () => {
			const { row, deps, startScripts } = rig(
				"OMP /bin/omp\nVER v\nSDRUN ok\nCWD /srv/w\nPROFILE missing\n",
				"bot-prof",
			);
			const text = await resumeTask(deps, { id: row.taskId, task: "다시 해", host: undefined });
			expect(text).toContain("재개 실패: 시작 거부:");
			expect(text).toContain("프로필 bot-prof이 호스트에 없습니다");
			expect(startScripts).toEqual([]);
		});

		test("a passing check resumes in the worktree", async () => {
			const { row, deps, startScripts } = rig("OMP /bin/omp\nVER v\nSDRUN ok\nCWD /srv/w\nPROFILE skip\n");
			const text = await resumeTask(deps, { id: row.taskId, task: "다시 해", host: undefined });
			expect(text).toContain("새 에이전트를 시작했습니다");
			expect(startScripts).toHaveLength(1);
			expect(startScripts[0]).toContain(row.worktree);
		});
	});

	describe("[TASK] resume preflight on a herdr host", () => {
		test("a deleted worktree refuses the resume and no herdr workspace command runs", async () => {
			const { row, deps, workspaceScripts } = rig(
				"OMP /bin/omp\nVER v\nSDRUN ok\nCWD missing\nPROFILE skip\n",
				undefined,
				"herdr",
			);
			const text = await resumeTask(deps, { id: row.taskId, task: "다시 해", host: undefined });
			expect(text).toContain("재개 실패: 시작 거부:");
			expect(text).toContain("작업 디렉터리가 없습니다");
			expect(workspaceScripts).toEqual([]);
		});

		test("a missing profile does not refuse a herdr resume: the preflight passes and the herdr start proceeds", async () => {
			const { row, deps, workspaceScripts } = rig(
				"OMP /bin/omp\nVER v\nSDRUN ok\nCWD /srv/w\nPROFILE missing\n",
				undefined,
				"herdr",
			);
			const text = await resumeTask(deps, { id: row.taskId, task: "다시 해", host: undefined });
			expect(text).not.toContain("시작 거부");
			expect(workspaceScripts).toHaveLength(1);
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
