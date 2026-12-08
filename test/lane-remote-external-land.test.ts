// r62 remote-lane F4: a remote lane whose branch was merged outside the lane (no PR) is detected and closed as
// `landed` — the `#closeIfLandedOutside` early return for `meta.host` is gone; the check runs against the host
// checkout through the lane's git runner. An unknown or unreachable host skips the check instead of throwing.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import type { LaneRemoteLaneSeams } from "../src/lanes/manager-host";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import { type GitResult, type GitRunner, SHA_PATTERN, VerifyUnavailableError } from "../src/lanes/verify";
import { laneBranchOf } from "../src/lanes/worktree";
import type { TaskHostOps } from "../src/tasks/host";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const REMOTE_REPO = "/srv/work/repo";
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
	removed: Array<{ repo: string; worktree: string; branch: string }>;
	worktree(laneId: string): string;
	state: { dirty: boolean; gone: boolean; down: boolean; mergedOutside: boolean };
	head: { value: string };
}

/** Fake remote host: the git runner answers the claim-verify probes and the outside-land checks from `state`. */
function remoteSeams(liveHosts: () => Record<string, DispatchHostConfig>): Remote {
	const removed: Remote["removed"] = [];
	const head = { value: BASE };
	const state = { dirty: false, gone: false, down: false, mergedOutside: false };
	const ops = {
		pathExists: async () => ({ ok: true, value: !state.gone }),
		createWorktree: async () => ({ ok: true, value: null }),
		removeWorktree: async (input: { repo: string; worktree: string; branch: string }) => {
			removed.push(input);
			state.gone = true;
		},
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
		if (state.down) throw new VerifyUnavailableError("host unreachable: boom");
		const cmd = argv.join(" ");
		if (cmd.includes("rev-parse --show-toplevel")) return gitOk(argv[argv.indexOf("-C") + 1] ?? "");
		if (cmd.includes("status --porcelain")) return gitOk(state.dirty ? " M work.txt\n" : "");
		if (cmd.includes("ls-files -v") || cmd.includes("cat-file -e")) return gitOk();
		if (cmd.includes("branch --list")) return gitOk();
		if (cmd.includes("refs/heads/lane/")) return { code: state.gone ? 1 : 0, stdout: "", stderr: "" };
		if (cmd.includes("merge-base --is-ancestor")) return { code: state.mergedOutside ? 0 : 1, stdout: "", stderr: "" };
		if (cmd.includes("rev-parse")) return gitOk(SHA_PATTERN.test(cmd) ? SHA : head.value);
		if (cmd.includes("merge-base")) return gitOk(BASE);
		return gitOk();
	};
	return {
		seams: { dispatchHosts: liveHosts, ops: () => ops, git: () => git },
		removed,
		worktree: (laneId) => `${REMOTE_REPO}-${laneId.toLowerCase()}`,
		state,
		head,
	};
}

function landMode(mode: "pr" | "ff"): LaneManagerDeps["landMode"] {
	return async () => ({ config: { mode } });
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

/** A remote lane driven to `not-done` (its claim fails on a dirty tree), ready for the outside-land check. */
async function notDoneRemoteLane(repo: string, remotes: Remote) {
	const h = laneHarness(home.dir, {
		landMode: landMode("pr"),
		integrity: () => [],
		remoteLane: remotes.seams,
	});
	const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" });
	await h.settle();
	remotes.head.value = SHA;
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
		const repo = makeRepo(repos);
		const liveHosts = hostsOf(repo);
		const remotes = remoteSeams(() => liveHosts);
		const { h, lane } = await notDoneRemoteLane(repo, remotes);
		// Someone merged the branch into the base outside the lane and removed the worktree by hand.
		remotes.state.mergedOutside = true;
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

	test("an unknown host skips the check: the lane stays not-done and the tick does not throw", async () => {
		const repo = makeRepo(repos);
		let liveHosts = hostsOf(repo);
		const remotes = remoteSeams(() => liveHosts);
		const { h, lane } = await notDoneRemoteLane(repo, remotes);
		liveHosts = {};
		remotes.state.mergedOutside = true;
		remotes.state.gone = true;
		await h.manager.tick();
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		expect(remotes.removed).toEqual([]);
		h.close();
	});

	test("an unreachable host warns once and skips: the lane stays not-done", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(() => hostsOf(repo));
		const { h, lane } = await notDoneRemoteLane(repo, remotes);
		remotes.state.down = true;
		await h.manager.tick();
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		expect(remotes.removed).toEqual([]);
		expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(true);
		h.close();
	});
});
