import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedAvailableModels, clearAvailableModelsCache, setRpcModel } from "../src/omp/rpc-helpers";
import { captureHeads, readGitHeadFast, runGit } from "../src/turn/turn-heads";
import { makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";

const repos: string[] = [];
const dirs: string[] = [];

afterEach(() => {
	clearAvailableModelsCache();
	for (const repo of repos.splice(0)) removeRepoAndWorktrees(repo);
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readGitHeadFast", () => {
	test("matches git rev-parse HEAD on a normal repo and a worktree", async () => {
		const repo = makeRepo(repos);
		const expected = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
		expect(readGitHeadFast(repo)).toBe(expected);

		const wt = mkdtempSync(join(tmpdir(), "jabbu-head-wt-"));
		dirs.push(wt);
		const wtDir = join(wt, "child");
		const added = await runGit(repo, ["worktree", "add", "--detach", wtDir, "HEAD"]);
		expect(added.code).toBe(0);
		expect(readGitHeadFast(wtDir)).toBe(expected);
		const heads = await captureHeads([repo, wtDir]);
		expect(heads.get(repo)).toBe(expected);
		expect(heads.get(wtDir)).toBe(expected);
	});

	test("returns undefined for non-git dirs so captureHeads falls back cleanly", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-nogit-"));
		dirs.push(dir);
		expect(readGitHeadFast(dir)).toBeUndefined();
	});
});

describe("cachedAvailableModels", () => {
	test("expires at five elapsed minutes even when wall time moves backwards", async () => {
		const opts = { ompExecutable: "omp", env: { HOME: tmpdir() } };
		let calls = 0;
		const fetcher = async () => [{ provider: "fixture", id: String(++calls) }];
		const wall = Date.now();
		const elapsed = spyOn(performance, "now").mockReturnValue(100);
		try {
			setSystemTime(new Date(wall));
			expect(await cachedAvailableModels(opts, fetcher)).toEqual(["fixture/1"]);
			setSystemTime(new Date(wall - 3_600_000));
			elapsed.mockReturnValue(300_099);
			expect(await cachedAvailableModels(opts, fetcher)).toEqual(["fixture/1"]);
			elapsed.mockReturnValue(300_100);
			expect(await cachedAvailableModels(opts, fetcher)).toEqual(["fixture/2"]);
		} finally {
			elapsed.mockRestore();
			setSystemTime();
		}
	});

	test("caches real omp calls within TTL, skips injected spawns, and invalidates on setRpcModel error", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-mcache-"));
		dirs.push(dir);
		const fakeBin = join(dir, "omp");
		writeFileSync(fakeBin, "#!/bin/sh\n");
		const opts = { ompExecutable: fakeBin, env: { OMP_PROFILE: "p1" } };
		let calls = 0;
		const fetcher = async () => {
			calls += 1;
			return [
				{ provider: "p", id: "a" },
				{ provider: "p", id: "b" },
			];
		};
		expect(await cachedAvailableModels(opts, fetcher, 1000)).toEqual(["p/a", "p/b"]);
		expect(await cachedAvailableModels(opts, fetcher, 2000)).toEqual(["p/a", "p/b"]);
		expect(calls).toBe(1);

		// Injected spawn bypasses cache
		expect(await cachedAvailableModels({ ...opts, spawn: () => ({}) as never }, fetcher, 2000)).toEqual(["p/a", "p/b"]);
		expect(calls).toBe(2);

		// Failing setRpcModel invalidates the cache entry
		await expect(setRpcModel({ setModel: async () => Promise.reject(new Error("gone")) }, "p/a", opts)).rejects.toThrow(
			"gone",
		);
		expect(await cachedAvailableModels(opts, fetcher, 2500)).toEqual(["p/a", "p/b"]);
		expect(calls).toBe(3);

		// Different PI_CODING_AGENT_DIR does not share cache
		const other = { ompExecutable: fakeBin, env: { OMP_PROFILE: "p1", PI_CODING_AGENT_DIR: join(dir, "agent-b") } };
		expect(await cachedAvailableModels(other, fetcher, 2600)).toEqual(["p/a", "p/b"]);
		expect(calls).toBe(4);
	});
});
