import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { realProcessRunner } from "../src/dispatch/omp";
import { createLaneHostOps, type LaneHostOps } from "../src/lanes/host";
import type { LaneRow } from "../src/store/lane-rows";
import { commitIn, git } from "./helpers/git-fixtures";
import { requireLane } from "./helpers/lane-fixtures-a";
import type { LaneHarness, LaneHarnessExtra } from "./helpers/lane-harness";
import { useLandWorld } from "./helpers/lane-land-world";
import { usePrLandWorld } from "./helpers/lane-pr-land-world";

// A cleanup after a merge (or a start that failed) drops only commits it judged: one made since keeps the branch.

/** The real host ops; `then` runs right after git removed a worktree, before the branch goes. */
function afterWorktreeRemoval(then: () => void): LaneHostOps {
	return createLaneHostOps({
		run: async (argv, options) => {
			const result = await realProcessRunner(argv, options);
			if (argv.includes("worktree") && argv.includes("remove") && result.code === 0) then();
			return result;
		},
	});
}

/** A commit on `branch` made without a checkout of it, as a process outside the lane would leave. */
function commitOnBranch(repo: string, branch: string): string {
	const sha = git(repo, "commit-tree", `${branch}^{tree}`, "-p", branch, "-m", "later work");
	git(repo, "update-ref", `refs/heads/${branch}`, sha);
	return sha;
}

const treeOf = (lane: LaneRow) => ({
	repo: lane.meta.repo ?? "",
	worktree: lane.meta.worktree ?? "",
	branch: lane.meta.branch ?? "",
});
const tipOf = (lane: LaneRow): string =>
	git(treeOf(lane).repo, "for-each-ref", "--format=%(objectname)", `refs/heads/${treeOf(lane).branch}`);

/** The landed (or discarded) row keeps `sha` on its branch and says so, without telling the owner to delete it. */
function expectKept(h: LaneHarness, lane: LaneRow, sha: string, state: "landed" | "discarded" = "landed"): void {
	const land = requireLane(h, lane.name).meta.land;
	expect(land?.state).toBe(state);
	expect(tipOf(lane)).toBe(sha);
	expect(land?.cleanup).toContain("브랜치에 새 커밋이 있어 남겼습니다");
	expect(land?.cleanup).not.toContain("손으로 지우세요");
}

describe("a branch that moved after the merge was judged", () => {
	const { closedLane, ownerLand, tick, startLandLane, repoWithOrigin, harness, tempDir } = useLandWorld();

	/** A closed lane someone merged outside; `late` is its harness extra. */
	async function mergedOutside(extra: LaneHarnessExtra = {}) {
		const closed = await closedLane(extra);
		git(closed.repo, "merge", "-q", "--ff-only", treeOf(closed.lane).branch);
		git(closed.repo, "config", `branch.${treeOf(closed.lane).branch}.description`, "lane");
		return closed;
	}
	const branchConfig = (lane: LaneRow): string =>
		git(treeOf(lane).repo, "config", "--local", "--list")
			.split("\n")
			.filter((line) => line.startsWith(`branch.${treeOf(lane).branch}.`))
			.join("\n");

	test("merged outside, a commit in the worktree before it goes: the worktree and the branch stay", async () => {
		let late = "";
		let worktree = "";
		const { h, lane } = await mergedOutside({
			stopWhenIdle: async () => {
				if (worktree !== "" && late === "") late = commitIn(worktree, "late.txt");
			},
		});
		worktree = treeOf(lane).worktree;
		await tick(h);
		expect(late).not.toBe("");
		expectKept(h, lane, late);
		expect(existsSync(join(worktree, "late.txt"))).toBe(true);
	});

	test("merged outside, a commit on the branch after the worktree went: the branch stays", async () => {
		let late = "";
		let onRemoved = (): void => {};
		const { repo, h, lane } = await mergedOutside({ hostOps: afterWorktreeRemoval(() => onRemoved()) });
		onRemoved = () => {
			late = commitOnBranch(repo, treeOf(lane).branch);
		};
		await tick(h);
		expectKept(h, lane, late);
		expect(existsSync(treeOf(lane).worktree)).toBe(false);
	});

	test("merged outside and nothing since: the worktree, the branch and its settings go", async () => {
		const { h, lane } = await mergedOutside();
		expect(branchConfig(lane)).not.toBe("");
		await tick(h);
		expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "landed" });
		expect(requireLane(h, lane.name).meta.land?.cleanup).toBeUndefined();
		expect(existsSync(treeOf(lane).worktree)).toBe(false);
		expect(tipOf(lane)).toBe("");
		expect(branchConfig(lane)).toBe("");
	});

	test("merged outside, a detached HEAD past the claim with work the base lacks: the worktree stays", async () => {
		const { h, lane } = await mergedOutside();
		const { worktree } = treeOf(lane);
		git(worktree, "checkout", "-q", "--detach");
		const late = commitIn(worktree, "late.txt");
		await tick(h);
		const land = requireLane(h, lane.name).meta.land;
		expect(land?.state).toBe("landed");
		expect(land?.cleanup).toContain("새 커밋이 있어 남겼습니다");
		expect(git(worktree, "rev-parse", "HEAD")).toBe(late);
	});

	test("a branch another worktree took meanwhile stays", async () => {
		const other = join(tempDir("jabbu-lane-kept-"), "other");
		let onRemoved = (): void => {};
		const { repo, h, lane, sha } = await mergedOutside({ hostOps: afterWorktreeRemoval(() => onRemoved()) });
		onRemoved = () => void git(repo, "worktree", "add", "-q", other, treeOf(lane).branch);
		await tick(h);
		const land = requireLane(h, lane.name).meta.land;
		expect(land?.state).toBe("landed");
		expect(land?.cleanup).toContain("다른 worktree가 쓰고 있어 남겼습니다");
		expect(tipOf(lane)).toBe(sha);
	});

	test("the core's own merge: landed, and the branch with the later commit stays", async () => {
		let late = "";
		let onRemoved = (): void => {};
		const removing = { hostOps: afterWorktreeRemoval(() => onRemoved()) };
		const { repo, h, lane } = await closedLane(removing);
		onRemoved = () => {
			late = commitOnBranch(repo, treeOf(lane).branch);
		};
		await ownerLand(h, lane.name);
		expectKept(h, lane, late);
	});

	test("a start that failed: the branch with a commit the start did not make stays, and the notice says so", async () => {
		const { repo } = repoWithOrigin();
		let late = "";
		let branch = "";
		const h = harness({
			hostOps: afterWorktreeRemoval(() => {
				late = commitOnBranch(repo, branch);
			}),
		});
		const lane = requireLane(h, (await startLandLane(h, repo)).name);
		branch = treeOf(lane).branch;
		await h.manager.failLaunch(lane.originKey, "모델을 찾지 못했습니다");
		expectKept(h, lane, late, "discarded");
		const notice = h.transport.posts((text) => text.includes("시작하지 못")).at(-1);
		expect(notice?.content).toContain("새 커밋이 있어 남겼습니다");
		expect(notice?.content).not.toContain("손으로 지우세요");
	});
});

describe("a PR merge whose branch moved", () => {
	const { fixture, prHarness, startLane, closeLane, land, poll } = usePrLandWorld();

	test("landed, and the branch with the later commit stays", async () => {
		const fx = fixture();
		let late = "";
		let onRemoved = (): void => {};
		const h = prHarness(fx, { hostOps: afterWorktreeRemoval(() => onRemoved()) });
		const { name, sha } = await closeLane(h, fx.repo);
		const lane = requireLane(h, name);
		onRemoved = () => {
			late = commitOnBranch(fx.repo, treeOf(lane).branch);
		};
		await land(h, name);
		fx.fake.setCi(sha, "success");
		await poll(h);
		expectKept(h, lane, late);
	});

	test("a claim on a detached HEAD past the lane's branch: landed, and the worktree and the branch go", async () => {
		const fx = fixture();
		const h = prHarness(fx);
		const { name, originKey, cwd } = await startLane(h, fx.repo);
		commitIn(cwd, "a.txt");
		git(cwd, "checkout", "-q", "--detach");
		commitIn(cwd, "b.txt");
		const sha = git(cwd, "rev-parse", "HEAD");
		expect(await h.manager.claimDone(originKey, { repo: cwd, commit: "HEAD", summary: "파일 둘" })).toContain(
			"검증 통과",
		);
		await h.settle();
		const tree = treeOf(requireLane(h, name));
		await land(h, name);
		fx.fake.setCi(sha, "success");
		await poll(h);
		const { land: row } = requireLane(h, name).meta;
		expect(row?.state).toBe("landed");
		expect(row?.cleanup).toBeUndefined();
		expect(existsSync(tree.worktree)).toBe(false);
		expect(git(fx.repo, "branch", "--list", tree.branch)).toBe("");
	});
});
