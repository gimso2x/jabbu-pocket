import { describe, expect, test } from "bun:test";
import {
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
import { join } from "node:path";
import { remoteShellQuote } from "../src/dispatch/omp";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { createTaskHostOps } from "../src/tasks/host";
import {
	parseRemoteRead,
	REMOTE_READ_PROGRAM,
	REMOTE_WRITE_PROGRAM,
	remoteReadArgv,
	remoteWriteArgv,
	remoteWriteError,
} from "../src/tasks/remote-file-io";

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
		expect(await ops.readFile(PATH)).toEqual({ ok: false, error: SYMLINK_ERROR });
		expect(calls).toHaveLength(1);
		expect(calls[0]?.words).toEqual(["python3", "-c", REMOTE_READ_PROGRAM, PATH]);
		expect(calls.every((call) => call.target === "wsl")).toBe(true);
	});

	test("readBytes fails the same way in a single ssh call", async () => {
		const { run, calls } = fake(symlinked(() => undefined));
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		expect(await ops.readBytes(PATH)).toEqual({ ok: false, error: SYMLINK_ERROR });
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
