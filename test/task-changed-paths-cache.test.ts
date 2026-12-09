import { afterEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { CHANGED_PATHS_BACKSTOP_MS, cachedChangedPaths } from "../src/tasks/progress-evidence";
import { git, makeRepo } from "./helpers/git-fixtures";

const repos: string[] = [];
afterEach(() => {
	for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const realRun: ProcessRunner = async (cmd, opts) => {
	const run = Bun.spawnSync(cmd, {
		stdout: "pipe",
		stderr: "pipe",
		cwd: opts?.cwd,
		env: { ...process.env, ...(opts?.env ?? {}) },
	});
	return { code: run.exitCode ?? 1, stdout: run.stdout.toString(), timedOut: false };
};

/** `git` calls the dep makes, by argv word (a full probe: symbolic-ref, rev-parse, merge-base, diff, status). */
function countingRun(): { run: ProcessRunner; calls: string[][] } {
	const calls: string[][] = [];
	const run: ProcessRunner = async (cmd, opts) => {
		calls.push(cmd);
		return realRun(cmd, opts);
	};
	return { run, calls };
}

const count = (calls: string[][], word: string): number => calls.filter((cmd) => cmd.includes(word)).length;

test("r55 opt F3: an unchanged worktree reuses the paths (one rev-parse, no new diff or status)", async () => {
	const dir = makeRepo(repos);
	writeFileSync(join(dir, "a.txt"), "x\n");
	git(dir, "add", "a.txt");
	git(dir, "commit", "-q", "-m", "a");
	const { run, calls } = countingRun();
	const now = { ms: 1_000_000 };
	const changedPaths = cachedChangedPaths(
		run,
		() => undefined,
		() => now.ms,
	);
	const row = { taskId: "T-1", worktree: dir };
	writeFileSync(join(dir, "b.txt"), "y\n");
	expect(await changedPaths(row)).toEqual(["b.txt"]);
	expect(count(calls, "diff")).toBe(1);
	expect(count(calls, "status")).toBe(1);
	await changedPaths(row);
	expect(count(calls, "diff")).toBe(1);
	expect(count(calls, "status")).toBe(1);
	expect(count(calls, "rev-parse")).toBe(3);
});

test("r55 opt F3: a new commit and the backstop re-read the paths", async () => {
	const dir = makeRepo(repos);
	writeFileSync(join(dir, "a.txt"), "x\n");
	git(dir, "add", "a.txt");
	git(dir, "commit", "-q", "-m", "a");
	const { run, calls } = countingRun();
	const now = { ms: 1_000_000 };
	const changedPaths = cachedChangedPaths(
		run,
		() => undefined,
		() => now.ms,
	);
	const row = { taskId: "T-1", worktree: dir };
	writeFileSync(join(dir, "b.txt"), "y\n");
	expect(await changedPaths(row)).toEqual(["b.txt"]);
	git(dir, "add", "b.txt");
	git(dir, "commit", "-q", "-m", "b");
	writeFileSync(join(dir, "c.txt"), "z\n");
	expect(await changedPaths(row)).toEqual(["c.txt"]);
	expect(count(calls, "diff")).toBe(2);
	await changedPaths(row);
	expect(count(calls, "diff")).toBe(2);
	now.ms += CHANGED_PATHS_BACKSTOP_MS + 1;
	expect(await changedPaths(row)).toEqual(["c.txt"]);
	expect(count(calls, "diff")).toBe(3);
});

test("r55 opt F3: a failed read is not cached (onSkip answers every time)", async () => {
	const { run } = countingRun();
	const skipped: string[] = [];
	const changedPaths = cachedChangedPaths(run, (_row, reason) => {
		skipped.push(reason);
		return undefined;
	});
	const row = { taskId: "T-1", worktree: "/no-such-worktree" };
	expect(await changedPaths(row)).toBeUndefined();
	expect(await changedPaths(row)).toBeUndefined();
	expect(skipped).toHaveLength(2);
});
