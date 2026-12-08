// r62 remote-lane F4 on the r65 probe: a remote lane whose work someone merged into the base outside the lane (no
// PR) is closed as `landed` and its host tree removed; a lane whose host left `dispatchHosts` is skipped before any
// host call, and an unreachable host is a warn-and-skip, never a failed tick.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import type { ProcessRunner } from "../src/dispatch/omp";
import { LaneInputError } from "../src/lanes/manager-constants";
import type { LaneRemoteLaneSeams } from "../src/lanes/manager-host";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import type { ProcRunner } from "../src/lanes/pr";
import type { GitRunner } from "../src/lanes/verify";
import { laneBranchOf } from "../src/lanes/worktree";
import type { RemoteHostProbe } from "../src/ops/remote-capacity";
import type { TaskHostOps } from "../src/tasks/host";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const REMOTE_REPO = "/srv/work/repo";
const FIRST_LANE_ID = "L-20270115-01";
const HOST_ENTRY = {
	ssh: "node2",
	runtime: "ssh-omp",
	laneSessionRoot: "/srv/jabbu/lanes",
	repos: { "/jabbu/repo": REMOTE_REPO },
} as unknown as DispatchHostConfig;
function hostsOf(repo: string): Record<string, DispatchHostConfig> {
	return { node2: { ...HOST_ENTRY, repos: { [repo]: REMOTE_REPO } } };
}
const IDLE_PROBE: RemoteHostProbe = {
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
const okProc = async () => ({ code: 0, stdout: "", stderr: "", timedOut: false });

interface Remote {
	seams: LaneRemoteLaneSeams;
	removed: Array<{ repo: string; worktree: string; branch: string }>;
	worktree(laneId: string): string;
	/** The host tree: dirty fails a claim, gone means removed by hand, down fails every host call, noOps is a host
	 * entry that can no longer hold the lane (`hostOpsOfLane`'s `LaneInputError`). */
	state: { dirty: boolean; gone: boolean; down: boolean; noOps: boolean };
	/** The remote worktree's HEAD the fake git reports; a test moves it before claiming. */
	head: { value: string };
}

/** Fake remote host: the tree removal is recorded, the git runner answers the claim probes from `state`. */
function remoteSeams(liveHosts: () => Record<string, DispatchHostConfig>): Remote {
	const removed: Remote["removed"] = [];
	const head = { value: "a".repeat(40) };
	const state = { dirty: false, gone: false, down: false, noOps: false };
	const ops = {
		pathExists: async () =>
			state.down
				? { ok: false, error: "ssh: connect to host node2 port 22: No route to host" }
				: { ok: true, value: !state.gone },
		createWorktree: async () => ({ ok: true, value: null }),
		removeWorktree: async (input: { repo: string; worktree: string; branch: string }) => {
			removed.push(input);
			state.gone = true;
		},
		removeSessionDir: async () => undefined,
		removeRecords: async () => undefined,
		commitOnTaskBranch: async () => "ok",
		commitDocs: async () => ({ ok: false, error: "read-only" }),
		writeFile: async () => ({ ok: false, error: "read-only" }),
		readFile: async () => ({ ok: true, value: undefined }),
		readBytes: async () => ({ ok: true, value: undefined }),
		readPlan: async () => ({ ok: true, value: undefined }),
		runCheck: async () => ({ code: 0, output: "ok", timedOut: false }),
		headOf: async () => ({ sha: head.value, clean: !state.dirty }),
		branchDiff: async () => ({ ok: false, error: "read-only" }),
	} as unknown as TaskHostOps;
	const gitRunner: GitRunner = async (argv) => {
		if (state.down) throw new Error("host unreachable: boom");
		const cmd = argv.join(" ");
		if (cmd.includes("rev-parse --show-toplevel"))
			return { code: 0, stdout: argv[argv.indexOf("-C") + 1] ?? "", stderr: "" };
		if (cmd.includes("status --porcelain")) return { code: 0, stdout: state.dirty ? " M work.txt\n" : "", stderr: "" };
		if (cmd.includes("refs/heads/lane/")) return { code: state.gone ? 1 : 0, stdout: "", stderr: "" };
		if (cmd.includes("rev-parse")) return { code: 0, stdout: head.value, stderr: "" };
		return { code: 0, stdout: "", stderr: "" };
	};
	// The lane-start preflight's health script: this host is up, omp/profile/cwd all fine.
	const run: ProcessRunner = async (argv) => {
		if ((argv.at(-1) ?? "").includes("PROFILE"))
			return { code: 0, stdout: "OMP /bin/omp\nVER 1.0\nSDRUN ok\nCWD /srv/work/repo\nPROFILE ok\n", timedOut: false };
		return { code: 0, stdout: "", timedOut: false };
	};
	return {
		seams: {
			dispatchHosts: liveHosts,
			ops: () => {
				if (state.noOps) throw new LaneInputError("호스트 node2에 laneSessionRoot가 없어 레인을 둘 수 없습니다");
				return ops;
			},
			git: () => gitRunner,
			run,
			probe: async () => IDLE_PROBE,
		},
		removed,
		worktree: (laneId) => `${REMOTE_REPO}-${laneId.toLowerCase()}`,
		state,
		head,
	};
}

let home: TestHome;
let repos: string[] = [];

beforeEach(() => {
	home = makeHome("jabbu-lane-remote-extland-");
	repos = [];
});

afterEach(() => {
	home.remove();
	for (const repo of repos) removeRepoAndWorktrees(repo);
});

/** A repo on `main` with one more commit on `lane/x`: the claim a host branch would carry. */
function claimOf(): { repo: string; claim: string } {
	const repo = makeRepo(repos);
	git(repo, "checkout", "-q", "-b", "lane/x");
	const claim = commitIn(repo, "work.txt");
	git(repo, "checkout", "-q", "main");
	return { repo, claim };
}

/** The landing git the probe's branch fetch runs through: a fetch from the host sets the local temporary ref to the
 * branch tip (a real commit of `repo`, so the local claim check can read it); a host that is down fails the ssh
 * fetch; every other call answers ok. */
function fetchAs(repo: string, tip: string, down: () => boolean): LaneManagerDeps["prTools"] {
	const runner: ProcRunner = async (argv) => {
		if (argv.includes("fetch")) {
			if (down()) return { code: 255, stdout: "", stderr: "ssh: connect to host node2 port 22", timedOut: false };
			git(repo, "update-ref", argv.at(-1)?.split(":").at(-1) ?? "", tip);
		}
		return okProc();
	};
	return { git: runner, gh: runner };
}

/** A remote lane driven to `not-done` (its claim fails on a dirty host tree), ready for the outside-land check. */
async function notDoneRemoteLane(repo: string, claim: string, remotes: Remote) {
	const h = laneHarness(home.dir, {
		landMode: async () => ({ config: { mode: "pr" } }),
		integrity: () => [],
		remoteLane: remotes.seams,
		prTools: fetchAs(repo, claim, () => remotes.state.down),
	});
	const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" });
	await h.settle();
	remotes.head.value = claim;
	remotes.state.dirty = true;
	const reply = await h.manager.claimDone(lane.originKey, {
		repo: remotes.worktree(FIRST_LANE_ID),
		commit: "HEAD",
		summary: "s",
	});
	expect(reply).toContain("not-done");
	await h.settle();
	expect(h.store.getLane(lane.name)?.status).toBe("not-done");
	return { h, lane };
}

describe("remote lane merged outside (r62 remote-lane F4)", () => {
	test("a claim in the base with the tree gone closes the lane as landed and removes the remote tree", async () => {
		const { repo, claim } = claimOf();
		const remotes = remoteSeams(() => hostsOf(repo));
		const { h, lane } = await notDoneRemoteLane(repo, claim, remotes);
		// Someone merged the branch into the base outside the lane and removed the host worktree by hand.
		git(repo, "merge", "-q", "--no-ff", "lane/x", "-m", "merge lane");
		remotes.state.gone = true;
		await h.manager.tick();
		const row = h.store.getLane(lane.name);
		expect(row?.status).toBe("closed");
		expect(row?.meta.land?.state).toBe("landed");
		expect(remotes.removed).toEqual([
			{ repo: REMOTE_REPO, worktree: remotes.worktree(FIRST_LANE_ID), branch: laneBranchOf(FIRST_LANE_ID) },
		]);
		h.close();
	});

	test("a host gone from dispatchHosts skips the check: the lane stays not-done, nothing is read or removed", async () => {
		const { repo, claim } = claimOf();
		let liveHosts = hostsOf(repo);
		const remotes = remoteSeams(() => liveHosts);
		const { h, lane } = await notDoneRemoteLane(repo, claim, remotes);
		git(repo, "merge", "-q", "--no-ff", "lane/x", "-m", "merge lane");
		liveHosts = {};
		remotes.state.gone = true;
		await h.manager.tick();
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		expect(remotes.removed).toEqual([]);
		expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(false);
		h.close();
	});

	test("an unreachable host warns and skips: the lane stays not-done and the tick does not fail", async () => {
		const { repo, claim } = claimOf();
		const remotes = remoteSeams(() => hostsOf(repo));
		const { h, lane } = await notDoneRemoteLane(repo, claim, remotes);
		remotes.state.down = true;
		await h.manager.tick();
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		expect(remotes.removed).toEqual([]);
		expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(true);
		expect(h.logs.some((line) => line.includes("lane_tick_failed"))).toBe(false);
		h.close();
	});

	test("a host entry that can no longer hold the lane warns and skips the same way", async () => {
		const { repo, claim } = claimOf();
		const remotes = remoteSeams(() => hostsOf(repo));
		const { h, lane } = await notDoneRemoteLane(repo, claim, remotes);
		remotes.state.noOps = true;
		await h.manager.tick();
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		expect(remotes.removed).toEqual([]);
		expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(true);
		expect(h.logs.some((line) => line.includes("lane_tick_failed"))).toBe(false);
		h.close();
	});
});
