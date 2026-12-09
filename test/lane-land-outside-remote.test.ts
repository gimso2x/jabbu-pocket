// r65 remote-primitives F3: `#closeIfLandedOutside` probes remote lanes too — the branch is fetched into the local
// temporary ref and the same claim-vs-base check runs, with the host worktree's cleanliness read from the host.
// The fetch itself is stubbed here (a real ssh fetch is covered by `fetchLaneBranch`'s own tests); the probe logic
// runs against real git repositories.
import { afterEach, describe, expect, test } from "bun:test";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import { landedOutsideRemote, probeLandedOutside } from "../src/lanes/land-outside";
import { laneTempRefOf, remoteLandProbeOf } from "../src/lanes/pr-land-remote";
import type { LaneRow } from "../src/lanes/status";
import { defaultGit, type GitRunner } from "../src/lanes/verify";
import type { TaskHostOps } from "../src/tasks/host";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";

let repos: string[] = [];
afterEach(() => {
	for (const repo of repos) removeRepoAndWorktrees(repo);
	repos = [];
});

/** `defaultGit` with a throwaway identity: the probe mints squash-probe commits (`commit-tree`). */
const gitRunner: GitRunner = (args) => defaultGit(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);

/** A repo on `main` with a lane branch: `base` is the branch point, `claim` the first lane commit. */
function setup(): { repo: string; base: string; claim: string } {
	const repo = makeRepo(repos);
	const base = git(repo, "rev-parse", "HEAD");
	git(repo, "checkout", "-q", "-b", "lane/x");
	const claim = commitIn(repo, "work.txt");
	return { repo, base, claim };
}

/** The remote half of the probe, stubbed: the fetch returns `tip`, the host worktree reports `clean`. */
const remoteOf = (tip: string, clean: boolean) => ({
	fetchBranch: async () => tip,
	clean: async () => clean,
});

const inputOf = (repo: string, base: string, claim: string) => ({
	repo,
	worktree: repo,
	branch: "lane/x",
	baseBranch: "main",
	baseSha: base,
	claim,
});

describe("probeLandedOutside for a remote lane", () => {
	test("a merged branch is detected when the tree is gone (claimInBase)", async () => {
		const { repo, base, claim } = setup();
		git(repo, "checkout", "-q", "main");
		git(repo, "merge", "-q", "--no-ff", "lane/x", "-m", "merge lane");
		const found = await probeLandedOutside(gitRunner, inputOf(repo, base, claim), true, remoteOf(claim, true));
		expect(found).toEqual({ sha: claim, pushed: false });
	});

	test("a failed fetch with the tree gone still detects the merged branch (claimInBase needs no branch)", async () => {
		const { repo, base, claim } = setup();
		git(repo, "checkout", "-q", "main");
		git(repo, "merge", "-q", "--no-ff", "lane/x", "-m", "merge lane");
		const failingFetch = {
			fetchBranch: async (): Promise<string> => {
				throw new Error("원격 브랜치 fetch 실패");
			},
			clean: async () => true,
		};
		const found = await probeLandedOutside(gitRunner, inputOf(repo, base, claim), true, failingFetch);
		expect(found).toEqual({ sha: claim, pushed: false });
	});

	test("a failed fetch with the tree gone and an unlanded claim returns undefined instead of throwing", async () => {
		const { repo, base, claim } = setup();
		const failingFetch = {
			fetchBranch: async (): Promise<string> => {
				throw new Error("원격 브랜치 fetch 실패");
			},
			clean: async () => true,
		};
		const found = await probeLandedOutside(gitRunner, inputOf(repo, base, claim), true, failingFetch);
		expect(found).toBeUndefined();
	});

	test("a squash-merged tip is detected when the tree stands and the host worktree is clean", async () => {
		const { repo, base, claim } = setup();
		const tip = commitIn(repo, "more.txt");
		git(repo, "checkout", "-q", "main");
		// Squash the tip onto main: one commit with the tip's tree, so the claim's own patch matches no single
		// commit in base — only the branch-tip half (`landedOutsideRemote`) can find it.
		const tree = git(repo, "rev-parse", "lane/x^{tree}");
		const squash = git(repo, "commit-tree", tree, "-p", base, "-m", "squash lane");
		git(repo, "update-ref", "refs/heads/main", squash);
		const found = await probeLandedOutside(gitRunner, inputOf(repo, base, claim), false, remoteOf(tip, true));
		expect(found).toEqual({ sha: claim, pushed: false });
	});

	test("a single-commit squash is detected through the claim itself", async () => {
		const { repo, base, claim } = setup();
		git(repo, "checkout", "-q", "main");
		const tree = git(repo, "rev-parse", "lane/x^{tree}");
		const squash = git(repo, "commit-tree", tree, "-p", base, "-m", "squash lane");
		git(repo, "update-ref", "refs/heads/main", squash);
		const found = await probeLandedOutside(gitRunner, inputOf(repo, base, claim), false, remoteOf(claim, true));
		expect(found).toEqual({ sha: claim, pushed: false });
	});

	test("a dirty host worktree blocks the tip-squash detection", async () => {
		const { repo, base, claim } = setup();
		const tip = commitIn(repo, "more.txt");
		git(repo, "checkout", "-q", "main");
		const tree = git(repo, "rev-parse", "lane/x^{tree}");
		const squash = git(repo, "commit-tree", tree, "-p", base, "-m", "squash lane");
		git(repo, "update-ref", "refs/heads/main", squash);
		const found = await probeLandedOutside(gitRunner, inputOf(repo, base, claim), false, remoteOf(tip, false));
		expect(found).toBeUndefined();
	});

	test("a claim that never reached the base is not detected, tree gone or standing", async () => {
		const { repo, base, claim } = setup();
		const input = inputOf(repo, base, claim);
		expect(await probeLandedOutside(gitRunner, input, false, remoteOf(claim, true))).toBeUndefined();
		expect(await probeLandedOutside(gitRunner, input, true, remoteOf(claim, true))).toBeUndefined();
	});

	test("the local path still works through the same probe (no remote)", async () => {
		const { repo, base, claim } = setup();
		git(repo, "checkout", "-q", "main");
		git(repo, "merge", "-q", "--no-ff", "lane/x", "-m", "merge lane");
		const found = await probeLandedOutside(gitRunner, inputOf(repo, base, claim), false, undefined);
		expect(found).toEqual({ sha: claim, pushed: false });
	});
});

describe("landedOutsideRemote", () => {
	test("needs the claim on the tip, the tip squashed into base, and a clean host worktree", async () => {
		const { repo, base, claim } = setup();
		const tip = commitIn(repo, "more.txt");
		git(repo, "checkout", "-q", "main");
		const tree = git(repo, "rev-parse", "lane/x^{tree}");
		const squash = git(repo, "commit-tree", tree, "-p", base, "-m", "squash lane");
		git(repo, "update-ref", "refs/heads/main", squash);
		const input = { repo, baseBranch: "main", claim, tip, clean: true };
		expect(await landedOutsideRemote(gitRunner, input)).toEqual({ sha: claim, pushed: false });
		expect(await landedOutsideRemote(gitRunner, { ...input, clean: false })).toBeUndefined();
		expect(await landedOutsideRemote(gitRunner, { ...input, tip: claim })).toBeUndefined();
	});
});

const REMOTE_REPO = "/srv/work/repo";
const LANE_ID = "L-20270115-01";

function laneRow(host?: string): LaneRow {
	return {
		name: "demo",
		meta: { host, remoteRepo: REMOTE_REPO, laneId: LANE_ID },
	} as unknown as LaneRow;
}

describe("remoteLandProbeOf", () => {
	test("a local lane has no remote probe", () => {
		expect(
			remoteLandProbeOf(undefined, () => ({}) as TaskHostOps, laneRow(undefined), {
				repo: "/jabbu/repo",
				worktree: `${REMOTE_REPO}-l-x`,
				branch: "lane/x",
			}),
		).toBeUndefined();
	});

	test("an unknown host throws from fetchBranch, and clean() reads the host worktree", async () => {
		const probe = remoteLandProbeOf(
			{ dispatchHosts: () => ({}) },
			() =>
				({
					headOf: async () => ({ sha: "a".repeat(40), clean: false }),
				}) as unknown as TaskHostOps,
			laneRow("ghost"),
			{ repo: "/jabbu/repo", worktree: `${REMOTE_REPO}-l-x`, branch: "lane/x" },
		);
		expect(probe).toBeDefined();
		await expect(probe?.fetchBranch()).rejects.toThrow("호스트 ghost 설정을 읽을 수 없습니다");
		expect(await probe?.clean()).toBe(false);
	});

	test("fetchBranch fetches the branch into the temp ref (tools stubbed)", async () => {
		const fetched: string[][] = [];
		const tip = "b".repeat(40);
		const git: GitRunner = async (argv) => {
			if (argv.join(" ").includes("rev-parse")) return { code: 0, stdout: tip, stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		};
		const probe = remoteLandProbeOf(
			{ dispatchHosts: () => ({ node2: { ssh: "node2" } as DispatchHostConfig }) },
			() => ({}) as TaskHostOps,
			laneRow("node2"),
			{ repo: "/jabbu/repo", worktree: `${REMOTE_REPO}-l-x`, branch: "lane/x" },
			{
				git: async (argv: string[]) => {
					fetched.push(argv);
					return { code: 0, stdout: "", stderr: "", timedOut: false };
				},
				gh: async () => ({ code: 1, stdout: "", stderr: "unused", timedOut: false }),
			},
			git,
		);
		expect(await probe?.fetchBranch()).toBe(tip);
		const fetchCmd = fetched[0]?.join(" ") ?? "";
		expect(fetchCmd).toContain("node2:/srv/work/repo");
		expect(fetchCmd).toContain(`refs/heads/lane/x:${laneTempRefOf(LANE_ID)}`);
	});
});
