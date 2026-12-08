import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ProcessRunner, type RunProcessResult, realProcessRunner } from "../src/dispatch/omp";
import { createTaskHostOps } from "../src/tasks/host";
import {
	listSessionFileStatsArgv,
	parseRemoteSessionFileStats,
	REMOTE_SESSION_FILE_STATS_PROGRAM,
} from "../src/tasks/remote-session-io";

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

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

describe("r67 F4: TaskHostOps.removeSession", () => {
	test("local: removes a file and a dir, refuses anything outside an epoch dir", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-rm-session-"));
		try {
			mkdirSync(join(dir, "e1"), { recursive: true });
			const file = join(dir, "e1", "2026_11111111-aaaa.jsonl");
			writeFileSync(file, "{}\n");
			const ops = createTaskHostOps();
			expect(await ops.removeSession?.(file)).toEqual({ ok: true, value: null });
			expect(existsSync(file)).toBe(false);
			mkdirSync(join(dir, "e2"), { recursive: true });
			writeFileSync(join(dir, "e2", "2026_22222222-bbbb.jsonl"), "{}\n");
			expect(await ops.removeSession?.(join(dir, "e2"))).toEqual({ ok: true, value: null });
			expect(existsSync(join(dir, "e2"))).toBe(false);
			expect((await ops.removeSession?.(join(dir, "notes")))?.ok).toBe(false);
			expect((await ops.removeSession?.(join(dir, "e1", "notes.txt")))?.ok).toBe(false);
			expect((await ops.removeSession?.(dir))?.ok).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("remote: one ssh call per removal (rm -rf, quoted)", async () => {
		const { run, calls } = fake((words) => (words[0] === "rm" ? { stdout: "" } : undefined));
		const ops = createTaskHostOps({ sshTarget: "node2", run });
		expect(await ops.removeSession?.("/remote/node2/sess/e1/2026_11111111-aaaa.jsonl")).toEqual({
			ok: true,
			value: null,
		});
		expect(await ops.removeSession?.("/remote/node2/sess/e2")).toEqual({ ok: true, value: null });
		expect(calls).toHaveLength(2);
		expect(calls[0]?.words).toEqual(["rm", "-rf", "--", "/remote/node2/sess/e1/2026_11111111-aaaa.jsonl", "2>&1"]);
		expect(calls[1]?.words).toEqual(["rm", "-rf", "--", "/remote/node2/sess/e2", "2>&1"]);
	});

	test("remote: a failed rm is ok:false, an unreachable host is ok:false", async () => {
		const failed = fake(() => ({ code: 1, stdout: "rm: cannot remove: Permission denied\n" }));
		const ops = createTaskHostOps({ sshTarget: "node2", run: failed.run });
		const result = await ops.removeSession?.("/remote/node2/sess/e2");
		expect(result?.ok).toBe(false);
		if (result?.ok !== false) throw new Error("remove unexpectedly succeeded");
		expect(result.error).toContain("Permission denied");
		const down = fake(() => ({ timedOut: true, stdout: "", stderr: "" }));
		const opsDown = createTaskHostOps({ sshTarget: "node2", run: down.run });
		expect((await opsDown.removeSession?.("/remote/node2/sess/e2"))?.ok).toBe(false);
	});
});

describe("r67 F4: REMOTE_SESSION_FILE_STATS_PROGRAM", () => {
	test("the program itself lists a real dir: files with mtimes, symlinks skipped", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-gc-list-"));
		try {
			for (const [epoch, name, mtimeMs] of [
				["e1", "2026_11111111-aaaa.jsonl", 1_700_000_000_000],
				["e1", "2026_22222222-bbbb.jsonl", 1_800_000_000_000],
				["e2", "2026_33333333-cccc.jsonl", 1_750_000_000_000],
			] as const) {
				mkdirSync(join(dir, epoch), { recursive: true });
				const file = join(dir, epoch, name);
				writeFileSync(file, "{}\n");
				utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
			}
			symlinkSync(join(dir, "e1", "2026_11111111-aaaa.jsonl"), join(dir, "e1", "2026_link.jsonl"));
			const result = await realProcessRunner(["python3", "-c", REMOTE_SESSION_FILE_STATS_PROGRAM, dir], {
				timeoutMs: 10_000,
			});
			expect(result.code).toBe(0);
			const files = parseRemoteSessionFileStats(result.stdout);
			expect(files).toEqual([
				{ epochDir: "e1", path: join(dir, "e1", "2026_11111111-aaaa.jsonl"), mtimeMs: 1_700_000_000_000 },
				{ epochDir: "e1", path: join(dir, "e1", "2026_22222222-bbbb.jsonl"), mtimeMs: 1_800_000_000_000 },
				{ epochDir: "e2", path: join(dir, "e2", "2026_33333333-cccc.jsonl"), mtimeMs: 1_750_000_000_000 },
			]);
			const missing = await realProcessRunner(["python3", "-c", REMOTE_SESSION_FILE_STATS_PROGRAM, join(dir, "nope")], {
				timeoutMs: 10_000,
			});
			expect(parseRemoteSessionFileStats(missing.stdout)).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("listSessionFileStatsArgv quotes the program and the dir", () => {
		expect(listSessionFileStatsArgv("/remote/node2/sess")).toEqual([
			"python3",
			"-c",
			`'${REMOTE_SESSION_FILE_STATS_PROGRAM.replaceAll("'", "'\\''")}'`,
			"'/remote/node2/sess'",
		]);
	});

	test("parseRemoteSessionFileStats: MISSING is [], empty or a bad line is undefined", () => {
		expect(parseRemoteSessionFileStats("MISSING\n")).toEqual([]);
		expect(parseRemoteSessionFileStats("")).toBeUndefined();
		expect(parseRemoteSessionFileStats(`F 1 ${b64("e1")}\n`)).toBeUndefined();
	});
});

describe("r67 F4: TaskHostOps.listRemoteSessionFileStats", () => {
	test("remote: one ssh call lists the origin dir; local refuses (the local gc owns local dirs)", async () => {
		const { run, calls } = fake((words) =>
			words[0] === "python3"
				? {
						stdout: `F 1700000000000 ${b64("e1")} ${b64("/remote/node2/sess/e1/2026_11111111-aaaa.jsonl")}\n`,
					}
				: undefined,
		);
		const ops = createTaskHostOps({ sshTarget: "node2", run });
		const listed = await ops.listRemoteSessionFileStats?.("/remote/node2/sess");
		expect(listed).toEqual({
			ok: true,
			value: [{ epochDir: "e1", path: "/remote/node2/sess/e1/2026_11111111-aaaa.jsonl", mtimeMs: 1_700_000_000_000 }],
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.target).toBe("node2");
		const local = createTaskHostOps();
		expect((await local.listRemoteSessionFileStats?.("/tmp/sess"))?.ok).toBe(false);
	});
});
