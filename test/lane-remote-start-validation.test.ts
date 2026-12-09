// r62 remote-lane F6+F7: host-plan validation probes the mapped remote path, a leftover LOCAL worktree directory
// no longer consumes a remote lane's id, and `lanes attach` refuses to print a guessed ssh command when the
// host entry is gone.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { remoteLaneAttachGuidance } from "../src/cli/lanes-attach-remote";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import type { ProcessRunner } from "../src/dispatch/omp";
import { LaneInputError } from "../src/lanes/manager-constants";
import { type LaneRemoteLaneSeams, laneHostPlan } from "../src/lanes/manager-host";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import { laneBranchIdsChecked } from "../src/lanes/remote-start-checks";
import { defaultGit, type GitResult, type GitRunner, SHA_PATTERN } from "../src/lanes/verify";
import type { RemoteHostProbe } from "../src/ops/remote-capacity";
import { worktreePathOf } from "../src/tasks/docs";
import type { TaskHostOps } from "../src/tasks/host";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const REMOTE_REPO = "/srv/work/repo";
/** A healthy host probe for the fake remote host: 16GiB free, 100GiB disk, idle. */
const HEALTHY_PROBE: RemoteHostProbe = {
	host: "node2",
	ssh: "node2",
	reachable: true,
	probedAt: 0,
	freeMemBytes: 16 * 1024 ** 3,
	totalMemBytes: 32 * 1024 ** 3,
	freeMemRatio: 0.5,
	load15: 0.5,
	cpus: 4,
	freeDiskBytes: 100 * 1024 ** 3,
	totalDiskBytes: 200 * 1024 ** 3,
	freeDiskRatio: 0.5,
	activeWorkers: 0,
	load1: 0.5,
	load5: 0.5,
	swapTotalMb: 0,
	swapUsedMb: 0,
	ompSessions: 0,
};
const HOST_ENTRY = {
	ssh: "node2",
	runtime: "ssh-omp",
	laneSessionRoot: "/srv/jabbu/lanes",
	repos: { "/jabbu/repo": REMOTE_REPO },
} as unknown as DispatchHostConfig;
function hostsOf(repo: string): Record<string, DispatchHostConfig> {
	return { node2: { ...HOST_ENTRY, repos: { [repo]: REMOTE_REPO } } };
}
const SHA = "b".repeat(40);
const BASE = "c".repeat(40);
const FIRST_LANE_ID = "L-20270115-01";

function gitOk(stdout = ""): GitResult {
	return { code: 0, stdout, stderr: "" };
}

interface Remote {
	seams: LaneRemoteLaneSeams;
	created: Array<{ repo: string; worktree: string; branch: string }>;
	gitArgv: string[][];
	worktree(laneId: string): string;
	state: { validRepo: boolean };
}

/** Fake remote host: the git runner answers the repo probe from `state.validRepo` and the claim probes. */
function remoteSeams(repo: string): Remote {
	const created: Remote["created"] = [];
	const gitArgv: string[][] = [];
	const head = { value: BASE };
	const state = { validRepo: true };
	const ops = {
		pathExists: async () => ({ ok: true, value: false }),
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
		runCheck: async () => ({ code: 0, output: "ok", timedOut: false }),
		headOf: async () => ({ sha: head.value, clean: true }),
		branchDiff: async () => ({ ok: false, error: "read-only" }),
	} as unknown as TaskHostOps;
	const git: GitRunner = async (argv) => {
		gitArgv.push(argv);
		const cmd = argv.join(" ");
		if (cmd.includes("rev-parse --git-dir"))
			return state.validRepo
				? gitOk(".git\n")
				: { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git" };
		if (cmd.includes("rev-parse --show-toplevel")) return gitOk(argv[argv.indexOf("-C") + 1] ?? "");
		if (cmd.includes("status --porcelain") || cmd.includes("ls-files -v") || cmd.includes("cat-file -e"))
			return gitOk();
		if (cmd.includes("rev-parse")) return gitOk(SHA_PATTERN.test(cmd) ? SHA : head.value);
		if (cmd.includes("merge-base --is-ancestor")) return { code: 1, stdout: "", stderr: "" };
		if (cmd.includes("branch --list")) return gitOk();
		if (cmd.includes("merge-base")) return gitOk(BASE);
		return gitOk();
	};
	// The lane-start preflight's health script: this host is up, omp/profile/cwd all fine.
	const run: ProcessRunner = async (cmd) => {
		const script = cmd.at(-1) ?? "";
		if (script.includes("PROFILE"))
			return { code: 0, stdout: "OMP /bin/omp\nVER 1.0\nSDRUN ok\nCWD /srv/work/repo\nPROFILE ok\n", timedOut: false };
		return { code: 0, stdout: "", timedOut: false };
	};
	const probe = async (): Promise<RemoteHostProbe> => HEALTHY_PROBE;
	return {
		seams: {
			dispatchHosts: () => hostsOf(repo),
			ops: () => ops,
			git: () => git,
			run,
			probe,
			pool: () => ({ dispatchPool: { laneOffload: true }, lanes: { land: { "/jabbu/repo": { mode: "pr" } } } }),
		},
		created,
		gitArgv,
		worktree: (laneId) => `${REMOTE_REPO}-${laneId.toLowerCase()}`,
		state,
	};
}

function landMode(mode: "pr" | "ff"): LaneManagerDeps["landMode"] {
	return async () => ({ config: { mode } });
}

let home: TestHome;
let repos: string[] = [];
let extraDirs: string[] = [];

beforeEach(() => {
	home = makeHome("jabbu-lane-remote-start-validation-");
	repos = [];
	extraDirs = [];
});

afterEach(() => {
	home.remove();
	for (const repo of repos) removeRepoAndWorktrees(repo);
	for (const dir of extraDirs) rmSync(dir, { recursive: true, force: true });
});

describe("remote host-plan validation (r62 remote-lane F6+F7)", () => {
	test("laneHostPlan: a mapped path that is not a git checkout is refused as LaneInputError", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		remotes.state.validRepo = false;
		await expect(laneHostPlan("node2", repo, remotes.seams, landMode("pr"))).rejects.toThrow("git 저장소가 아닙니다");
		remotes.state.validRepo = true;
		const plan = await laneHostPlan("node2", repo, remotes.seams, landMode("pr"));
		expect(plan.kind).toBe("remote");
		expect(plan.repo("/anywhere")).toBe(REMOTE_REPO);
	});

	test("start: a non-repo mapping is refused before any worktree is made", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		remotes.state.validRepo = false;
		const h = laneHarness(home.dir, {
			landMode: landMode("pr"),
			integrity: () => [],
			remoteLane: remotes.seams,
		});
		try {
			await expect(h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" })).rejects.toThrow(
				"git 저장소가 아닙니다",
			);
			expect(h.store.listLanes()).toHaveLength(0);
			expect(remotes.created).toEqual([]);
			expect(remotes.gitArgv[0]?.join(" ")).toContain("rev-parse --git-dir");
		} finally {
			h.close();
		}
	});

	test("start: a leftover LOCAL worktree directory does not consume a remote lane's id", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		// A local directory sits where the first candidate id's worktree would be — it is not the remote lane's
		// worktree, so the remote start must still take that id.
		const localDir = worktreePathOf(repo, FIRST_LANE_ID);
		mkdirSync(localDir);
		extraDirs.push(localDir);
		const h = laneHarness(home.dir, {
			landMode: landMode("pr"),
			integrity: () => [],
			remoteLane: remotes.seams,
		});
		try {
			const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" });
			await h.settle();
			expect(h.store.getLane(lane.name)?.meta.laneId).toBe(FIRST_LANE_ID);
		} finally {
			h.close();
		}
	});

	test('start: host "Auto" is the auto pick, not an unknown explicit host', async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir, { landMode: landMode("pr"), integrity: () => [] });
		try {
			const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "Auto" });
			await h.settle();
			// No pool is configured, so the auto pick falls back to a local lane.
			expect(h.store.getLane(lane.name)?.meta.host).toBeUndefined();
		} finally {
			h.close();
		}
	});

	test("attach: a gone host entry prints no guessed ssh command, only the re-register note", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		const h = laneHarness(home.dir, {
			landMode: landMode("pr"),
			integrity: () => [],
			remoteLane: remotes.seams,
		});
		try {
			const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" });
			await h.settle();
			const gone: string[] = [];
			expect(remoteLaneAttachGuidance(home.dir, lane.name, {}, (line) => void gone.push(line))).toBe(true);
			expect(gone.join("\n")).toContain("다시 등록");
			expect(gone.join("\n")).not.toContain("ssh -t");
			const present: string[] = [];
			expect(remoteLaneAttachGuidance(home.dir, lane.name, hostsOf(repo), (line) => void present.push(line))).toBe(
				true,
			);
			expect(present.join("\n")).toContain("ssh -t node2");
		} finally {
			h.close();
		}
	});

	test("laneBranchIdsChecked: a local git failure refuses as LaneInputError, not a raw git error (r70 F7)", async () => {
		// A mapped path that is not a checkout: real git exits 128 on `branch --list`, and the start must
		// refuse it as input (like the remote half) instead of surfacing the raw git failure.
		const notRepo = join(home.dir, "not-a-repo");
		mkdirSync(notRepo, { recursive: true });
		extraDirs.push(notRepo);
		const plan = await laneHostPlan(undefined, notRepo, undefined, undefined);
		expect(plan.kind).toBe("local");
		expect(plan.host).toBeUndefined();
		const thrown = laneBranchIdsChecked(plan, notRepo, defaultGit);
		await expect(thrown).rejects.toBeInstanceOf(LaneInputError);
		await expect(thrown).rejects.toThrow("로컬 저장소");
	});
});
