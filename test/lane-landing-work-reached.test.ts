import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LaneRow } from "../src/store/lane-rows";
import { CHANNEL } from "./helpers/bot-home";
import { commitIn, git } from "./helpers/git-fixtures";
import { requireLane } from "./helpers/lane-fixtures-a";
import type { LaneHarness } from "./helpers/lane-harness";
import { useLandWorld } from "./helpers/lane-land-world";
import { usePrLandWorld } from "./helpers/lane-pr-land-world";

// Whether a lane's work reached its base branch, judged over real git: a claim that is only partly there keeps the
// lane's branch and worktree, and every way of merging it whole is recognised.

/** Commits `file` with `content` in `dir`; returns the new HEAD. */
function write(dir: string, file: string, content: string): string {
	writeFileSync(join(dir, file), content);
	git(dir, "add", "--", file);
	git(dir, "commit", "-q", "-m", `write ${file}`);
	return git(dir, "rev-parse", "HEAD");
}

/** Merges `ref` into the branch of `cwd` where both wrote `shared.txt`, resolved with both lines: the merge commit. */
function mergeResolved(cwd: string, ref: string): string {
	expect(() => git(cwd, "merge", "-q", "--no-ff", "-m", "merge base", ref)).toThrow();
	writeFileSync(join(cwd, "shared.txt"), "base line\nlane line\n");
	git(cwd, "add", "--", "shared.txt");
	git(cwd, "commit", "-q", "-m", "merge base, resolved");
	return git(cwd, "rev-parse", "HEAD");
}

describe("a merged-not-pushed lane whose work is looked for in origin", () => {
	const { tempDir, tick, claim, startLandLane, originHarness, mergeBaseInto, mergedNotPushed } = useLandWorld();

	const stateOf = (h: LaneHarness, lane: { name: string }) => requireLane(h, lane.name).meta.land?.state;

	/** Claims HEAD of the lane, then lands it while someone pushed first: merged here, the push refused. */
	async function refused(h: LaneHarness, started: { name: string; originKey: string; cwd: string }, bare: string) {
		expect(await claim(h, started, "a.txt 추가")).toContain("검증 통과");
		await mergedNotPushed(h, requireLane(h, started.name), bare, "main");
	}

	/** Runs `work` in a checkout of origin's tip and pushes what it left. */
	function pushFrom(repo: string, work: (dir: string) => void): void {
		const dir = join(tempDir("jabbu-reached-upstream-"), "wt");
		git(repo, "fetch", "-q", "origin");
		git(repo, "worktree", "add", "-q", "--detach", dir, "origin/main");
		work(dir);
		git(dir, "push", "-q", "origin", "HEAD:refs/heads/main");
		git(repo, "worktree", "remove", "--force", dir);
	}

	const squash = (sha: string) => (dir: string) => {
		git(dir, "merge", "-q", "--squash", sha);
		git(dir, "commit", "-q", "-m", "squashed");
	};

	test("a claim that merged the base stays: the base's patch is in origin, the lane's own commit is not", async () => {
		const { repo, bare, h } = originHarness();
		const started = await startLandLane(h, repo);
		commitIn(started.cwd, "a.txt");
		mergeBaseInto(started.cwd, repo);
		git(repo, "push", "-q", "origin", "main");
		await refused(h, started, bare);

		await tick(h);
		expect(stateOf(h, started)).toBe("merged-not-pushed");
		expect(() => git(bare, "cat-file", "-e", "main:a.txt")).toThrow();

		git(repo, "fetch", "-q", "origin");
		git(repo, "merge", "-q", "--no-edit", "origin/main");
		git(repo, "push", "-q", "origin", "main");
		await tick(h);
		expect(requireLane(h, started.name).meta.land).toMatchObject({ state: "landed", pushed: "origin/main" });
	});

	test("a squash of several commits counts as pushed", async () => {
		const { repo, bare, h } = originHarness();
		const started = await startLandLane(h, repo);
		commitIn(started.cwd, "a.txt");
		const sha = commitIn(started.cwd, "b.txt");
		await refused(h, started, bare);
		await tick(h);
		expect(stateOf(h, started)).toBe("merged-not-pushed");

		pushFrom(repo, squash(sha));
		await tick(h);
		expect(stateOf(h, started)).toBe("landed");
	});

	test("a squash of a branch that merged the base with a conflict resolved counts as pushed", async () => {
		const { repo, bare, h } = originHarness();
		const started = await startLandLane(h, repo);
		commitIn(started.cwd, "a.txt");
		write(started.cwd, "shared.txt", "lane line\n");
		write(repo, "shared.txt", "base line\n");
		git(repo, "push", "-q", "origin", "main");
		const sha = mergeResolved(started.cwd, "main");
		await refused(h, started, bare);
		await tick(h);
		expect(stateOf(h, started)).toBe("merged-not-pushed");

		pushFrom(repo, squash(sha));
		await tick(h);
		expect(stateOf(h, started)).toBe("landed");
	});

	for (const how of ["one by one", "squashed"] as const) {
		test(`a lane started on someone's unpushed local commit: its own commits ${how} are enough`, async () => {
			const { repo, bare, h } = originHarness();
			const theirs = commitIn(repo, "local-only.txt");
			const started = await startLandLane(h, repo);
			const first = commitIn(started.cwd, "a.txt");
			const second = commitIn(started.cwd, "b.txt");
			await refused(h, started, bare);

			pushFrom(repo, (dir) => git(dir, "cherry-pick", second));
			await tick(h);
			expect(stateOf(h, started)).toBe("merged-not-pushed");

			pushFrom(repo, (dir) => {
				if (how === "one by one") return void git(dir, "cherry-pick", first);
				// Both files, but no commit of origin is one of the lane's.
				git(dir, "reset", "-q", "--hard", "HEAD~1");
				git(dir, "cherry-pick", "--no-commit", first, second);
				git(dir, "commit", "-q", "-m", "squashed");
				git(dir, "push", "-q", "--force", "origin", "HEAD:refs/heads/main");
			});
			await tick(h);
			expect(stateOf(h, started)).toBe("landed");
			expect(() => git(bare, "merge-base", "--is-ancestor", theirs, "main")).toThrow();
		});
	}

	test("a reopened lane still owes the commits of its earlier claim", async () => {
		const { repo, bare, h } = originHarness();
		const started = await startLandLane(h, repo);
		const first = commitIn(started.cwd, "a.txt");
		expect(await claim(h, started, "a.txt 추가")).toContain("검증 통과");
		h.manager.onOwnerMessage(requireLane(h, started.name), "!reopen b.txt도 추가");
		await h.settle();
		const second = commitIn(started.cwd, "b.txt");
		await refused(h, started, bare);

		pushFrom(repo, (dir) => git(dir, "cherry-pick", second));
		await tick(h);
		expect(stateOf(h, started)).toBe("merged-not-pushed");

		pushFrom(repo, (dir) => git(dir, "cherry-pick", first));
		await tick(h);
		expect(stateOf(h, started)).toBe("landed");
	});
});

describe("a not-done lane merged outside, its worktree and branch gone", () => {
	const { tick, claim, originHarness, mergeBaseInto, removeByHand } = useLandWorld();

	async function goneLane(prepare: (cwd: string, repo: string) => void) {
		const { repo, h } = originHarness();
		const started = await h.manager.start({
			title: "outside",
			cwd: repo,
			channel: CHANNEL,
			acceptance: ['없는 파일 [check: command ["test","-f","never.txt"]]'],
		});
		await h.settle();
		prepare(started.cwd, repo);
		const sha = git(started.cwd, "rev-parse", "HEAD");
		expect(await claim(h, started, "작업")).toContain("[not-done]");
		return { repo, h, lane: requireLane(h, started.name) satisfies LaneRow, sha };
	}

	test("a claim that merged the base is not landed by the base's own patch", async () => {
		const { repo, h, lane } = await goneLane((cwd, main) => {
			commitIn(cwd, "a.txt");
			mergeBaseInto(cwd, main);
		});
		removeByHand(repo, lane);
		await tick(h);
		expect(requireLane(h, lane.name).meta.land?.state).not.toBe("landed");
	});

	test("a squash of several commits and of a resolved base merge is landed", async () => {
		const { repo, h, lane, sha } = await goneLane((cwd, main) => {
			commitIn(cwd, "a.txt");
			commitIn(cwd, "b.txt");
			write(cwd, "shared.txt", "lane line\n");
			write(main, "shared.txt", "base line\n");
			mergeResolved(cwd, "main");
		});
		git(repo, "merge", "-q", "--squash", sha);
		git(repo, "commit", "-q", "-m", "squashed");
		removeByHand(repo, lane);
		await tick(h);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
	});

	test("a squash that kept a file the lane renamed is not landed", async () => {
		const { repo, h, lane } = await goneLane((cwd) => {
			git(cwd, "mv", "README.md", "GUIDE.md");
			git(cwd, "commit", "-q", "-m", "rename");
			commitIn(cwd, "a.txt");
		});
		git(repo, "checkout", "-q", lane.meta.sha ?? lane.meta.claim?.commit ?? "", "--", "GUIDE.md", "a.txt");
		git(repo, "commit", "-q", "-m", "copied without the removal");
		removeByHand(repo, lane);
		await tick(h);
		expect(requireLane(h, lane.name).meta.land?.state).not.toBe("landed");
	});
});

describe("a PR merged with another head", () => {
	const {
		closed,
		fixture,
		prHarness,
		startLane,
		land,
		poll,
		landOf,
		reasonOf,
		requireLane: laneOf,
		tempDir,
	} = usePrLandWorld();
	type World = ReturnType<typeof fixture>;

	/** Rebuilds the PR branch on the remote by `work` in a clone, then merges the PR there. */
	async function mergeRewritten(fx: World, branch: string, work: (dir: string) => void): Promise<void> {
		const dir = tempDir("jabbu-reached-clone-");
		git(dir, "clone", "-q", fx.bare, ".");
		git(dir, "fetch", "-q", fx.repo, `refs/heads/${branch}`);
		work(dir);
		git(dir, "push", "-q", "--force", "origin", `HEAD:refs/heads/${branch}`);
		const head = git(dir, "rev-parse", "HEAD");
		const merged = await fx.fake.tools.gh(
			["pr", "merge", "1", "--squash", "--delete-branch", "--match-head-commit", head],
			{ cwd: fx.repo, signal: AbortSignal.timeout(10_000) },
		);
		expect(merged.code).toBe(0);
	}

	/** A lane whose claim is what `prepare` leaves in its worktree, its PR open. */
	async function openWith(prepare: (cwd: string, repo: string) => void) {
		const fx = fixture();
		const h = prHarness(fx);
		const lane = await startLane(h, fx.repo);
		prepare(lane.cwd, fx.repo);
		const sha = await lane.claim(["z.txt"]);
		await land(h, lane.name);
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		return { fx, h, lane, sha };
	}

	function expectKept(h: LaneHarness, fx: World, lane: { name: string; cwd: string; branch: string }): void {
		expect(existsSync(lane.cwd)).toBe(true);
		expect(git(fx.repo, "branch", "--list", lane.branch)).not.toBe("");
		expect(laneOf(h, lane.name).meta.land?.state).toBe("blocked");
	}

	test("a commit a force push dropped holds the lane: branch and worktree stay, on later ticks too", async () => {
		const { fx, h, lane, sha } = await openWith((cwd) => void commitIn(cwd, "a.txt"));
		await mergeRewritten(fx, lane.branch, (dir) => {
			git(dir, "fetch", "-q", fx.repo, sha);
			git(dir, "cherry-pick", sha);
		});
		await poll(h);
		expect(reasonOf(h, lane.name)).toContain("PR이 다른 커밋으로 머지됨");
		expect(() => git(fx.bare, "cat-file", "-e", "main:a.txt")).toThrow();
		expectKept(h, fx, lane);
		await poll(h);
		expectKept(h, fx, lane);
		h.close();
	});

	test("a commit added on the remote, all of the lane's work squashed with it: landed", async () => {
		const { fx, h, lane } = await openWith((cwd, repo) => {
			commitIn(cwd, "a.txt");
			write(cwd, "shared.txt", "lane line\n");
			write(repo, "shared.txt", "base line\n");
			git(repo, "push", "-q", "origin", "main");
			mergeResolved(cwd, "main");
		});
		await mergeRewritten(fx, lane.branch, (dir) => {
			git(dir, "checkout", "-q", lane.branch);
			commitIn(dir, "review-fix.txt");
		});
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		expect(existsSync(lane.cwd)).toBe(false);
		h.close();
	});

	test("the lane's commits alone, without the unpushed local commit it started on: landed", async () => {
		const fx = fixture();
		commitIn(fx.repo, "local-only.txt");
		const h = prHarness(fx);
		const lane = await startLane(h, fx.repo);
		const first = commitIn(lane.cwd, "a.txt");
		const second = await lane.claim(["b.txt"]);
		await land(h, lane.name);
		await mergeRewritten(fx, lane.branch, (dir) => void git(dir, "cherry-pick", first, second));
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		expect(() => git(fx.bare, "cat-file", "-e", "main:local-only.txt")).toThrow();
		h.close();
	});

	test("the PR merged at the pushed head: landed as before", async () => {
		const { fx, h, lane } = await closed();
		await land(h, lane.name);
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		h.close();
	});
});
