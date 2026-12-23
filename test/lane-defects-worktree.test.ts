import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { LaneInputError } from "../src/lanes/manager-constants";
import { defaultGit, type GitRunner } from "../src/lanes/verify";
import { resolveLaneRepo } from "../src/lanes/worktree";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { git, makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("a lane never starts from another lane's worktree", () => {
	const tempDir = useTempDirs();
	let repos: string[];
	let home: TestHome;

	beforeEach(() => {
		repos = [];
		home = makeHome("jabbu-lane-in-lane-home-");
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	/** A repository with a committed `pkg/` and a lane worktree of it beside it. */
	function withLaneWorktree(): { repo: string; lane: string } {
		const repo = makeRepo(repos);
		mkdirSync(join(repo, "pkg"));
		writeFileSync(join(repo, "pkg", "index.ts"), "export {};\n");
		git(repo, "add", "pkg/index.ts");
		git(repo, "commit", "-q", "-m", "pkg");
		const lane = `${repo}-l-20260101-01`;
		git(repo, "worktree", "add", "-q", "-b", "lane/L-20260101-01", lane);
		return { repo, lane };
	}

	const problemOf = async (cwd: string): Promise<string> => {
		const found = await resolveLaneRepo(cwd);
		expect(found.ok).toBe(false);
		return found.ok ? "" : found.problem;
	};

	test("the top of a lane worktree is refused and the original repository is named", async () => {
		const { repo, lane } = withLaneWorktree();
		expect(await problemOf(lane)).toEndWith(`원래 저장소에서 시작하세요: ${repo}`);
	});

	test("a sub directory of a lane worktree names the same place of the original repository, if it exists", async () => {
		const { repo, lane } = withLaneWorktree();
		expect(await problemOf(join(lane, "pkg"))).toEndWith(`원래 저장소에서 시작하세요: ${join(repo, "pkg")}`);
		mkdirSync(join(lane, "only-here"));
		expect(await problemOf(join(lane, "only-here"))).toEndWith(`원래 저장소에서 시작하세요: ${repo}`);
	});

	test("a lane worktree of an ordinary linked worktree names that worktree", async () => {
		const repo = makeRepo(repos);
		const feature = `${repo}-l-feature`;
		git(repo, "worktree", "add", "-q", "-b", "feature", feature);
		git(repo, "worktree", "add", "-q", "-b", "lane/L-20260101-02", `${feature}-l-20260101-02`);
		expect(await problemOf(`${feature}-l-20260101-02`)).toEndWith(`원래 저장소에서 시작하세요: ${feature}`);
	});

	test("a lane worktree of a bare repository is refused too", async () => {
		const repo = makeRepo(repos);
		const bare = join(realpathSync(tempDir("jabbu-lane-bare-")), "origin.git");
		git(repo, "clone", "-q", "--bare", repo, bare);
		const lane = `${bare}-l-20260101-01`;
		git(bare, "worktree", "add", "-q", "-b", "lane/L-20260101-01", lane);
		expect(await problemOf(lane)).toContain(bare);
	});

	test("a separate repository nested in a lane worktree is refused even when the worktree ignores it", async () => {
		const { repo, lane } = withLaneWorktree();
		const inner = join(lane, "vendor");
		mkdirSync(inner);
		git(inner, "init", "-q");
		writeFileSync(join(inner, "a.txt"), "a\n");
		git(inner, "add", "a.txt");
		git(inner, "commit", "-q", "-m", "init");
		writeFileSync(join(lane, ".gitignore"), "vendor*\n");
		expect(await problemOf(inner)).toEndWith(`원래 저장소에서 시작하세요: ${repo}`);
		const deeper = join(inner, "deeper");
		mkdirSync(deeper);
		git(deeper, "init", "-q");
		git(deeper, "commit", "-q", "--allow-empty", "-m", "init");
		writeFileSync(join(inner, ".gitignore"), "deeper*\n");
		expect(await problemOf(deeper)).toEndWith(`원래 저장소에서 시작하세요: ${repo}`);
	});

	test("an ordinary linked worktree is accepted", async () => {
		const repo = makeRepo(repos);
		const linked = `${repo}-l-hotfix`;
		git(repo, "worktree", "add", "-q", "-b", "hotfix", linked);
		expect(await resolveLaneRepo(linked)).toEqual({ ok: true, value: { repo: linked, baseBranch: "hotfix", sub: "" } });
	});

	test("a plain clone whose directory name looks like a lane worktree is accepted", async () => {
		const repo = makeRepo(repos);
		const clone = `${repo}-l-20260101-01`;
		git(repo, "clone", "-q", repo, clone);
		expect(await resolveLaneRepo(clone)).toEqual({ ok: true, value: { repo: clone, baseBranch: "main", sub: "" } });
	});

	test("a repository whose name is not a lane worktree's costs one git call, as before", async () => {
		const repo = makeRepo(repos);
		const calls: string[][] = [];
		const counting: GitRunner = (args) => {
			calls.push(args);
			return defaultGit(args);
		};
		await resolveLaneRepo(repo, counting);
		// The top-level/branch read and the outer-repository probe.
		expect(calls).toHaveLength(2);
	});

	test("a start and a reservation from a lane worktree create nothing", async () => {
		const { repo, lane } = withLaneWorktree();
		const h = laneHarness(home.dir);
		const started = await h.manager
			.start({ title: "nested lane", cwd: lane, channel: CHANNEL })
			.catch((error: unknown) => error);
		expect(started).toBeInstanceOf(LaneInputError);
		expect(String(started)).toContain(repo);
		const reserved = await h.manager
			.reserve({
				args: { title: "later lane", cwd: lane, channel: CHANNEL },
				after: ["first"],
				originKey: "origin",
				threadRef: undefined,
			})
			.catch((error: unknown) => error);
		expect(reserved).toBeInstanceOf(LaneInputError);
		expect(String(reserved)).toContain(basename(repo));
		expect(String(reserved)).toContain("원래 저장소");
		expect(h.store.listLanes()).toHaveLength(0);
		expect(h.transport.posts()).toEqual([]);
		expect(git(repo, "branch", "--list", "lane/*", "--format=%(refname:short)")).toBe("lane/L-20260101-01");
		h.close();
	});
});
