import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import { laneRowIdsReportingOrphans, orphanLaneIds } from "../src/lanes/orphans";
import type { GitRunner } from "../src/lanes/verify";
import { worktreePathOf } from "../src/tasks/docs";
import type { TaskHostOps } from "../src/tasks/host";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { git, makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const CHILD = join(import.meta.dir, "fixtures", "lane-start-crash-child.ts");
let home: TestHome;
let repos: string[];

beforeEach(() => {
	home = makeHome("jabbu-lane-orphan-home-");
	repos = [];
});
afterEach(() => {
	home.remove();
	for (const dir of repos) removeRepoAndWorktrees(dir);
});

test("orphanLaneIds: a branch with a worktree and no row; rows, and branches without a worktree, are not orphans", () => {
	const repo = "/r/app";
	const present = new Set([worktreePathOf(repo, "L-1-01"), worktreePathOf(repo, "L-1-02")]);
	const found = orphanLaneIds(repo, new Set(["L-1-01", "L-1-02", "L-1-03"]), new Set(["L-1-02"]), (p) =>
		present.has(p),
	);
	expect(found).toEqual(["L-1-01"]);
});

test("laneRowIdsReportingOrphans: the same (repo, orphans) set is warned once, a different set or a return warns again", async () => {
	const root = mkdtempSync(join(tmpdir(), "jabbu-orphan-warn-"));
	const repo = join(root, "app");
	// Real worktree directories: `orphanLaneIds` counts a lane id only when its worktree exists on disk.
	mkdirSync(`${repo}-l-1-01`, { recursive: true });
	const warned: string[] = [];
	const log = { warn: (event: string) => warned.push(event) } as never as Parameters<
		typeof laneRowIdsReportingOrphans
	>[3];
	const store = { listLanes: () => [] } as never;
	const reported = new Map<string, string[]>();
	try {
		// Two starts in the same manager on the same orphan set: the second start is silent.
		await laneRowIdsReportingOrphans(store, repo, new Set(["L-1-01"]), log, reported);
		await laneRowIdsReportingOrphans(store, repo, new Set(["L-1-01"]), log, reported);
		expect(warned).toEqual(["lane_orphan_worktrees"]);
		// A different set is a new warning, and after the orphans are gone a reappearance warns again.
		mkdirSync(`${repo}-l-1-02`, { recursive: true });
		await laneRowIdsReportingOrphans(store, repo, new Set(["L-1-01", "L-1-02"]), log, reported);
		rmSync(`${repo}-l-1-01`, { recursive: true, force: true });
		rmSync(`${repo}-l-1-02`, { recursive: true, force: true });
		await laneRowIdsReportingOrphans(store, repo, new Set([]), log, reported);
		await laneRowIdsReportingOrphans(store, repo, new Set([]), log, reported);
		expect(warned).toEqual(["lane_orphan_worktrees", "lane_orphan_worktrees"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a start killed after the worktree exists is reported by the next start, and nothing is deleted", async () => {
	const repo = makeRepo(repos);
	const child = Bun.spawn(["bun", CHILD, home.dir, repo], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	expect(await child.exited).toBe(137);

	const h = laneHarness(home.dir);
	try {
		expect(h.store.listLanes()).toHaveLength(0);
		const lane = await h.manager.start({ title: "second", cwd: repo, channel: CHANNEL, parentOrigin: "discord/dm/1" });
		await h.settle();
		expect(lane.meta.laneId?.endsWith("-02")).toBe(true); // the id of the orphan is skipped, as before
		const warned = h.logs.filter((line) => line.includes("lane_orphan_worktrees"));
		expect(warned).toHaveLength(1);
		expect(warned[0]).toContain("-01");
		const orphanTree = worktreePathOf(repo, `${lane.meta.laneId?.slice(0, -2)}01`);
		expect(existsSync(orphanTree)).toBe(true);
		expect(
			git(repo, "branch", "--list", "lane/*")
				.split("\n")
				.filter((l) => l.trim() !== ""),
		).toHaveLength(2);
	} finally {
		h.close();
	}
});

test("laneRowIdsReportingOrphans: a remote probe reports a host-side orphan the local disk never shows", async () => {
	const warned: Array<{ event: string; fields: Record<string, unknown> }> = [];
	const log = {
		warn: (event: string, fields: Record<string, unknown>) => warned.push({ event, fields }),
	} as never as Parameters<typeof laneRowIdsReportingOrphans>[3];
	const store = { listLanes: () => [] } as never;
	const remote = { repo: "/srv/work/repo", hasWorktree: async (p: string) => p === "/srv/work/repo-l-20270115-01" };
	const rowIds = await laneRowIdsReportingOrphans(store, "/r/app", new Set(["L-20270115-01"]), log, new Map(), remote);
	expect(rowIds).toEqual(new Set());
	expect(warned).toHaveLength(1);
	expect(warned[0]?.fields).toMatchObject({
		lanes: ["L-20270115-01"],
		remoteRepo: "/srv/work/repo",
		remoteLanes: ["L-20270115-01"],
	});
	// A probe that cannot reach the host reports nothing it cannot see.
	const silent: string[] = [];
	const quietLog = { warn: (event: string) => silent.push(event) } as never as Parameters<
		typeof laneRowIdsReportingOrphans
	>[3];
	await laneRowIdsReportingOrphans(store, "/r/app", new Set(["L-20270115-01"]), quietLog, new Map(), {
		repo: "/srv/work/repo",
		hasWorktree: async () => false,
	});
	expect(silent).toEqual([]);
});

test("a remote start reports a host-side orphan worktree and skips its id (r69 F1)", async () => {
	const repo = makeRepo(repos);
	const REMOTE_REPO = "/srv/work/repo";
	const orphanId = "L-20270115-01";
	const orphanWorktree = `${REMOTE_REPO}-l-20270115-01`;
	const created: Array<{ repo: string; worktree: string; branch: string }> = [];
	const ops = {
		pathExists: async (path: string) => ({ ok: true, value: path === orphanWorktree }),
		createWorktree: async (input: { repo: string; worktree: string; branch: string }) => {
			created.push(input);
			return { ok: true, value: null };
		},
		removeWorktree: async () => undefined,
		removeRecords: async () => undefined,
		commitOnTaskBranch: async () => "ok",
		commitDocs: async () => ({ ok: false, error: "read-only" }),
		writeFile: async () => ({ ok: false, error: "read-only" }),
		readFile: async () => ({ ok: true, value: undefined }),
		readBytes: async () => ({ ok: true, value: undefined }),
		readPlan: async () => ({ ok: true, value: undefined }),
		headOf: async () => ({ sha: "c".repeat(40), clean: true }),
		branchDiff: async () => ({ ok: false, error: "read-only" }),
	} as unknown as TaskHostOps;
	const git: GitRunner = async (argv) => {
		const cmd = argv.join(" ");
		if (cmd.includes("branch --list")) return { code: 0, stdout: `lane/${orphanId}\n`, stderr: "" };
		if (cmd.includes("rev-parse --show-toplevel"))
			return { code: 0, stdout: `${argv[argv.indexOf("-C") + 1] ?? ""}\n`, stderr: "" };
		if (cmd.includes("rev-parse")) return { code: 0, stdout: `${"c".repeat(40)}\n`, stderr: "" };
		return { code: 0, stdout: "", stderr: "" };
	};
	const h = laneHarness(home.dir, {
		landMode: async () => ({ config: { mode: "pr", requiredChecks: [] } }),
		remoteLane: {
			dispatchHosts: () => ({
				node2: {
					ssh: "node2",
					runtime: "ssh-omp",
					laneSessionRoot: "/srv/jabbu/lanes",
					repos: { [repo]: REMOTE_REPO },
				} as unknown as DispatchHostConfig,
			}),
			ops: () => ops,
			git: () => git,
			pick: async () => ({
				kind: "picked",
				host: "node2",
				repo: REMOTE_REPO,
				reason: "auto",
				auto: true,
				candidates: [],
			}),
			pool: () => ({ dispatchPool: { laneOffload: true }, lanes: { land: { [repo]: { mode: "pr" } } } }),
		},
	});
	try {
		const lane = await h.manager.start({ title: "remote", cwd: repo, channel: CHANNEL });
		await h.settle();
		expect(lane.meta.laneId?.endsWith("-02")).toBe(true); // the host orphan's id is skipped, as before
		expect(lane.meta.host).toBe("node2");
		const warned = h.logs.filter((line) => line.includes("lane_orphan_worktrees"));
		expect(warned).toHaveLength(1);
		expect(warned[0]).toContain("-01");
		expect(created).toHaveLength(1);
		expect(created[0]?.worktree).toBe(`${REMOTE_REPO}-l-20270115-02`);
	} finally {
		h.close();
	}
});
