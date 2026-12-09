// r66 remote-primitives F2 + r-lists F5: the remote evidence hash (`REMOTE_HASH_PROGRAM`) hashes a file on its
// host without pulling it over ssh, and refuses a symlink (the file itself, or a directory on its way out of the
// worktree) the way the local twin does.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { createTaskHostOps } from "../src/tasks/host";
import { parseRemoteHash, REMOTE_HASH_PROGRAM, remoteHashArgv } from "../src/tasks/remote-file-io";

const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

let dir: string;
let other: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-remote-hash-"));
	other = mkdtempSync(join(tmpdir(), "jabbu-remote-hash-other-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	rmSync(other, { recursive: true, force: true });
});

/** Runs the hash program the way ssh would: `python3 -c <program> <path> <worktree> <cap>`. */
async function runHash(path: string, within: string, cap: number): Promise<{ code: number | null; stdout: string }> {
	const proc = Bun.spawn(["python3", "-c", REMOTE_HASH_PROGRAM, path, within, String(cap)], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const code = await proc.exited;
	if (stderr.trim() !== "") throw new Error(`hash program stderr: ${stderr}`);
	return { code, stdout };
}

describe("REMOTE_HASH_PROGRAM (run for real)", () => {
	test("a regular file hashes; a file past the cap is TOOLARGE, not a partial hash", async () => {
		const file = join(dir, "run.txt");
		const bytes = new TextEncoder().encode("suite green\n");
		writeFileSync(file, bytes);
		expect(await runHash(file, dir, 1024)).toEqual({ code: 0, stdout: `OK ${sha256(bytes)}\n` });
		const big = join(dir, "big.log");
		writeFileSync(big, new Uint8Array(100_000).fill(7));
		expect(await runHash(big, dir, 64_000)).toEqual({ code: 1, stdout: "ERROR TOOLARGE\n" });
	});

	test("a missing file is MISSING; a directory is NOTREG", async () => {
		expect(await runHash(join(dir, "gone.txt"), dir, 1024)).toEqual({ code: 0, stdout: "MISSING\n" });
		expect(await runHash(dir, dir, 1024)).toEqual({ code: 1, stdout: "ERROR NOTREG\n" });
	});

	test("a symlinked file is refused, and a symlinked directory cannot smuggle a file out", async () => {
		const outside = join(dir, "outside.txt");
		writeFileSync(outside, "secret\n");
		const linkFile = join(dir, "link.txt");
		symlinkSync(outside, linkFile);
		expect(await runHash(linkFile, dir, 1024)).toEqual({ code: 1, stdout: "ERROR SYMLINK\n" });
		const hidden = join(other, "hidden");
		mkdirSync(hidden);
		writeFileSync(join(hidden, "secret.txt"), "secret\n");
		const linkDir = join(dir, "linkdir");
		symlinkSync(hidden, linkDir);
		expect(lstatSync(linkDir).isSymbolicLink()).toBe(true);
		expect(await runHash(join(linkDir, "secret.txt"), dir, 1024)).toEqual({
			code: 1,
			stdout: "ERROR OUTSIDE\n",
		});
		// The same file through its real path still hashes — but only inside its own worktree.
		expect(await runHash(join(hidden, "secret.txt"), other, 1024)).toEqual({
			code: 0,
			stdout: `OK ${sha256("secret\n")}\n`,
		});
	});

	test("the program opens without following links: O_NOFOLLOW and a streamed sha256", () => {
		expect(REMOTE_HASH_PROGRAM).toContain("os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW");
		expect(REMOTE_HASH_PROGRAM).toContain("hashlib.sha256()");
		expect(REMOTE_HASH_PROGRAM).toContain("os.path.realpath(p)");
	});
});

describe("parseRemoteHash", () => {
	const ok = (stdout: string, code = 0) => parseRemoteHash("/w/a.txt", { code, stdout, stderr: "" });
	test("OK, MISSING and every tag map to the local read wording", () => {
		expect(ok(`OK ${"a".repeat(64)}\n`)).toEqual({ kind: "ok", value: "a".repeat(64) });
		expect(ok("MISSING\n")).toEqual({ kind: "missing" });
		expect(ok("ERROR SYMLINK\n", 1)).toEqual({
			kind: "error",
			message: "/w/a.txt is a symbolic link, not a regular file",
		});
		expect(ok("ERROR NOTREG\n", 1)).toEqual({ kind: "error", message: "/w/a.txt is not a regular file" });
		expect(ok("ERROR OUTSIDE\n", 1)).toEqual({ kind: "error", message: "/w/a.txt is outside the lane worktree" });
		expect(ok("ERROR TOOLARGE\n", 1)).toEqual({ kind: "error", message: "/w/a.txt is too large to read" });
		expect(ok("OK not-a-hash\n")).toEqual({
			kind: "error",
			message: "/w/a.txt is unreadable on the host: exit 0",
		});
	});
});

describe("TaskHostOps.hashFile", () => {
	test("the local host streams the hash; a missing file is undefined, a symlink or escape is a failure", async () => {
		const ops = createTaskHostOps({});
		const file = join(dir, "a.txt");
		const bytes = new TextEncoder().encode("hello\n");
		writeFileSync(file, bytes);
		expect(await ops.hashFile?.(file, dir, 1024)).toEqual({ ok: true, value: sha256(bytes) });
		expect(await ops.hashFile?.(join(dir, "gone.txt"), dir, 1024)).toEqual({ ok: true, value: undefined });
		expect(await ops.hashFile?.(file, dir, 2)).toEqual({
			ok: false,
			error: `${file} is too large to read`,
		});
		const link = join(dir, "l.txt");
		symlinkSync(file, link);
		expect(await ops.hashFile?.(link, dir, 1024)).toEqual({
			ok: false,
			error: `${link} is a symbolic link, not a regular file`,
		});
		const escaped = join(other, "secret.txt");
		writeFileSync(escaped, "secret\n");
		expect(await ops.hashFile?.(escaped, dir, 1024)).toEqual({
			ok: false,
			error: `${escaped} is outside ${dir}`,
		});
		expect(existsSync(file)).toBe(true);
	});

	test("over ssh it runs one hash program per file and maps its answers", async () => {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			const words = cmd.slice(7).map((word) => (word.startsWith("'") ? word.slice(1, -1) : word));
			const path = words[3] ?? "";
			if (path.endsWith("gone.txt")) return { code: 0, stdout: "MISSING\n", timedOut: false };
			if (path.endsWith("link.txt")) return { code: 1, stdout: "ERROR SYMLINK\n", timedOut: false };
			return { code: 0, stdout: `OK ${"b".repeat(64)}\n`, timedOut: false };
		};
		const ops = createTaskHostOps({ sshTarget: "node2", run });
		const path = "/srv/wt/a.txt";
		expect(await ops.hashFile?.(path, "/srv/wt", 10_000)).toEqual({ ok: true, value: "b".repeat(64) });
		expect(calls[0]?.slice(7)).toEqual(remoteHashArgv(path, "/srv/wt", 10_000));
		expect(await ops.hashFile?.("/srv/wt/gone.txt", "/srv/wt", 10_000)).toEqual({ ok: true, value: undefined });
		expect(await ops.hashFile?.("/srv/wt/link.txt", "/srv/wt", 10_000)).toEqual({
			ok: false,
			error: "/srv/wt/link.txt is a symbolic link, not a regular file",
		});
	});

	test("over ssh an unreachable host is a failure, never a missing file", async () => {
		const run: ProcessRunner = async () => ({
			code: 255,
			stdout: "",
			stderr: "ssh: connect to host node2 port 22: Connection refused",
			timedOut: false,
		});
		const ops = createTaskHostOps({ sshTarget: "node2", run });
		expect(await ops.hashFile?.("/srv/wt/a.txt", "/srv/wt", 10_000)).toEqual({
			ok: false,
			error: expect.stringContaining("host unreachable"),
		});
	});
});
