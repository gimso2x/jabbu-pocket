import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { createTaskHostOps } from "../src/tasks/host";
import { REMOTE_STAT_PROGRAM } from "../src/tasks/remote-file-io";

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
		const dir = mkdtempSync(join(tmpdir(), "jabbu-stat-"));
		try {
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
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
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
});
