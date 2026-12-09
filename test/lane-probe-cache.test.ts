import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { claimCoveredByTip } from "../src/lanes/hidden-changes";
import { LAND_PROBE_BACKSTOP_MS, LandProbeCache } from "../src/lanes/land-outside";
import type { GitRunner } from "../src/lanes/verify";
import type { LaneRow } from "../src/store/lane-rows";

/** `rev-parse` answers for the refs the probe key reads; anything else is missing (exit 1). */
function tipGit(tips: Record<string, string>): { git: GitRunner; calls: string[][] } {
	const calls: string[][] = [];
	const git: GitRunner = async (args) => {
		calls.push(args);
		const sha = tips[args[args.length - 1] ?? ""];
		return sha === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: `${sha}\n`, stderr: "" };
	};
	return { git, calls };
}

/** A lane row with only what the probe key reads: the two tips, the claim, and a worktree without a `.git`. */
function probeLane(): LaneRow {
	return {
		status: "not-done",
		meta: {
			repo: "/repo",
			worktree: tmpdir(),
			branch: "lane-x",
			baseBranch: "main",
			baseSha: "base000",
		},
	} as unknown as LaneRow;
}

describe("LandProbeCache (r55 opt F1)", () => {
	test("first probe runs, an unchanged second inside the backstop does not, the backstop and a moved tip do", async () => {
		const cache = new LandProbeCache();
		const lane = probeLane();
		const { git, calls } = tipGit({
			"refs/heads/main^{commit}": "aaa",
			"refs/heads/lane-x^{commit}": "bbb",
		});
		const now = 1_000_000;
		expect(await cache.shouldProbe(git, "L-1", lane, "claim111", now)).toBe(true);
		expect(calls).toHaveLength(2);
		expect(await cache.shouldProbe(git, "L-1", lane, "claim111", now + 1000)).toBe(false);
		expect(await cache.shouldProbe(git, "L-1", lane, "claim111", now + LAND_PROBE_BACKSTOP_MS)).toBe(true);
		const moved = tipGit({
			"refs/heads/main^{commit}": "ccc",
			"refs/heads/lane-x^{commit}": "bbb",
		});
		expect(await cache.shouldProbe(moved.git, "L-1", lane, "claim111", now + LAND_PROBE_BACKSTOP_MS + 1000)).toBe(true);
	});

	test("an unreadable branch tip always probes", async () => {
		const cache = new LandProbeCache();
		const lane = probeLane();
		const { git } = tipGit({ "refs/heads/main^{commit}": "aaa" });
		expect(await cache.shouldProbe(git, "L-1", lane, "claim111", 1_000_000)).toBe(true);
		expect(await cache.shouldProbe(git, "L-1", lane, "claim111", 1_000_100)).toBe(true);
	});
});

describe("LandProbeCache.firstLandBlocked (r59 F6)", () => {
	test("the same sha blocking for the same reason tells once; a changed reason tells again", () => {
		const cache = new LandProbeCache();
		expect(cache.firstLandBlocked("L-1", "sha1", "check failed")).toBe(true);
		expect(cache.firstLandBlocked("L-1", "sha1", "check failed")).toBe(false);
		expect(cache.firstLandBlocked("L-1", "sha1", "merge conflict")).toBe(true);
		expect(cache.firstLandBlocked("L-1", "sha1", "merge conflict")).toBe(false);
		expect(cache.firstLandBlocked("L-1", "sha2", "check failed")).toBe(true);
		expect(cache.firstLandBlocked("L-2", "sha1", "check failed")).toBe(true);
	});

	test("a re-request of the same block is the same block: only the attempt/error count in the reason changed", () => {
		const cache = new LandProbeCache();
		const notFf2 =
			"main(132bd2babe66)가 레인 커밋보다 앞서 있어 ff 불가 — 2번째라 레인에 다시 맡기지 않았습니다. 직접 rebase하거나 `!reopen`·`폐기`로 정해 주세요.";
		const notFf3 = notFf2.replace("2번째", "3번째");
		expect(cache.firstLandBlocked("L-1", "sha1", notFf2)).toBe(true);
		expect(cache.firstLandBlocked("L-1", "sha1", notFf3)).toBe(false);
		expect(cache.firstLandBlocked("L-1", "sha1", "머지를 3번 끝내지 못함: boom")).toBe(true);
		expect(cache.firstLandBlocked("L-1", "sha1", "머지를 4번 끝내지 못함: boom")).toBe(false);
		expect(cache.firstLandBlocked("L-1", "sha1", "머지를 4번 끝내지 못함: other")).toBe(true);
	});

	test("the told set is pruned past 1000 entries, like the probe keys", () => {
		const cache = new LandProbeCache();
		for (let i = 0; i < 1001; i++) expect(cache.firstLandBlocked("L-1", `sha${i}`, "r")).toBe(true);
		// The 1002nd distinct triple clears the set first: the first triple is told again.
		expect(cache.firstLandBlocked("L-1", "sha1001", "r")).toBe(true);
		expect(cache.firstLandBlocked("L-1", "sha0", "r")).toBe(true);
	});
});

describe("claimCoveredByTip (r55 opt F1)", () => {
	/** `git diff --name-only` answers per `to` ref, with every call recorded. */
	function diffGit(byTo: Record<string, string>): {
		git: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
		diffs: string[];
	} {
		const diffs: string[] = [];
		const git = async (args: string[]) => {
			diffs.push(args.join(" "));
			return { code: 0, stdout: byTo[args[args.length - 1] ?? ""] ?? "", stderr: "" };
		};
		return { git, diffs };
	}

	test("the claim is the tip: one diff, covered", async () => {
		const { git, diffs } = diffGit({ sha1: "a.txt\nb.txt\n" });
		expect(await claimCoveredByTip(git, "/repo", "base", "sha1", "sha1")).toBe(true);
		expect(diffs).toHaveLength(1);
	});

	test("a different tip: two diffs, covered only when the tip carries the claim's files", async () => {
		const covered = diffGit({ sha1: "a.txt\n", tip9: "a.txt\nb.txt\n" });
		expect(await claimCoveredByTip(covered.git, "/repo", "base", "sha1", "tip9")).toBe(true);
		expect(covered.diffs).toHaveLength(2);
		const missed = diffGit({ sha1: "a.txt\n", tip9: "b.txt\n" });
		expect(await claimCoveredByTip(missed.git, "/repo", "base", "sha1", "tip9")).toBe(false);
	});

	test("an empty claim covers nothing", async () => {
		const { git, diffs } = diffGit({ sha1: "" });
		expect(await claimCoveredByTip(git, "/repo", "base", "sha1", "tip9")).toBe(false);
		expect(diffs).toHaveLength(1);
	});
});
