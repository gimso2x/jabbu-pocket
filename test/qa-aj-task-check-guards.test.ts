import { describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_STDOUT_CAP } from "../src/dispatch/omp";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { runWorktreeChecks } from "../src/tasks/evaluate";
import { createTaskHostOps, type TaskHostOps } from "../src/tasks/host";
import type { SignalCheck } from "../src/tasks/signals";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

/** Real local host reads and a fixed HEAD; `runCheck` answers with `code`. */
function localOps(code = 0): TaskHostOps {
	const real = createTaskHostOps();
	return {
		...real,
		headOf: async () => ({ sha: "a".repeat(40), clean: true }),
		runCheck: async () => ({ code, output: code === 127 ? "sh: nope: not found" : "", timedOut: false }),
	};
}

const run = (ops: TaskHostOps, worktree: string, signal: string, known = new Map<string, SignalCheck>()) =>
	runWorktreeChecks(ops, worktree, () => known, [{ id: "c1", signal }]);

describe("[check: file] guard rejections fail the check (AC-4a)", () => {
	function worktree(): { wt: string; outside: string } {
		const base = realpathSync(tempDir("qa-aj-guard-"));
		const wt = join(base, "wt");
		const outside = join(base, "outside");
		mkdirSync(wt);
		mkdirSync(outside);
		return { wt, outside };
	}

	test("symlink, directory, oversized and outside-worktree targets are ok:false results, not throws", async () => {
		const { wt, outside } = worktree();
		writeFileSync(join(wt, "real.json"), "{}");
		symlinkSync(join(wt, "real.json"), join(wt, "link.json"));
		mkdirSync(join(wt, "dir"));
		writeFileSync(join(wt, "big.bin"), Buffer.alloc(DEFAULT_STDOUT_CAP + 1));
		writeFileSync(join(outside, "x.json"), "{}");
		symlinkSync(outside, join(wt, "escape"));
		const ops = localOps();
		for (const path of ["link.json", "dir", "big.bin", "escape/x.json"]) {
			const out = await run(ops, wt, `file ${path}`);
			if (!("results" in out)) throw new Error(`no results for ${path}`);
			expect(out.results).toHaveLength(1);
			expect(out.results[0]?.ok).toBe(false);
			expect(out.results[0]?.detail).toContain(path.split("/").pop() as string);
		}
	});

	test("the failure details name the refusal", async () => {
		const { wt } = worktree();
		writeFileSync(join(wt, "real.json"), "{}");
		symlinkSync(join(wt, "real.json"), join(wt, "link.json"));
		const out = await run(localOps(), wt, "file link.json");
		if (!("results" in out)) throw new Error("no results");
		expect(out.results[0]?.detail).toContain("symbolic link");
	});

	test("a transient read failure still throws (checks stay unavailable)", async () => {
		const { wt } = worktree();
		const ops: TaskHostOps = {
			...localOps(),
			readBytes: async () => ({ ok: false, error: "host unreachable: ssh timed out" }),
		};
		await expect(run(ops, wt, "file a.json")).rejects.toThrow("cannot read a.json: host unreachable");
	});

	test("a missing local file is a failed check as before", async () => {
		const { wt } = worktree();
		const out = await run(localOps(), wt, "file nope.json");
		if (!("results" in out)) throw new Error("no results");
		expect(out.results[0]?.ok).toBe(false);
	});
});

describe("readBytes marks only guard refusals as deterministic", () => {
	test("local guard refusals carry the flag; an unreadable file does not", async () => {
		const base = realpathSync(tempDir("qa-aj-readbytes-"));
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
		const timeout = createTaskHostOps({ sshTarget: "h", run: answer("", { timedOut: true, code: null }) });
		const timedOut = await timeout.readBytes(path, "/home/u/wt");
		expect(timedOut.ok).toBe(false);
		expect("deterministic" in timedOut).toBe(false);
		const denied = createTaskHostOps({ sshTarget: "h", run: answer("ERROR Permission denied\n") });
		const refused = await denied.readBytes(path, "/home/u/wt");
		expect(refused.ok).toBe(false);
		expect("deterministic" in refused).toBe(false);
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

describe("[check: command] exit 127 is marked toolMissing (AC-4b)", () => {
	test("the result keeps toolMissing and is not stored as known", async () => {
		const known = new Map<string, SignalCheck>();
		const out = await run(localOps(127), "/tmp/wt-unused", 'command ["nope-tool"]', known);
		if (!("results" in out)) throw new Error("no results");
		expect(out.results[0]).toMatchObject({ ok: false, toolMissing: true });
		expect(known.size).toBe(0);
	});

	test("an ordinary failure is a violation without the mark and is remembered", async () => {
		const known = new Map<string, SignalCheck>();
		const out = await run(localOps(1), "/tmp/wt-unused", 'command ["false"]', known);
		if (!("results" in out)) throw new Error("no results");
		expect(out.results[0]?.ok).toBe(false);
		expect(out.results[0]).not.toHaveProperty("toolMissing");
		expect(known.size).toBe(1);
	});
});
