// r62 remote-lane F3: `removeLaneWorktreeOf` promises "never thrown" — a host dropped from the config after the
// lane started throws out of the ops/git resolution, so it is caught here: a warn plus the worktree and branch
// reported as left, instead of the throw reaching discard (raw RPC error) or failLaunch (a `working` zombie).
import { afterEach, describe, expect, test } from "bun:test";
import {
	cleanupStartLeftovers,
	type LaneArtifactDeps,
	type LaneHostPlan,
	removeLaneWorktreeOf,
} from "../src/lanes/manager-host";
import type { LaneRow } from "../src/lanes/status";
import type { GitRunner } from "../src/lanes/verify";
import { VerifyUnavailableError } from "../src/lanes/verify";
import type { LogFields } from "../src/log";
import type { TaskHostOps } from "../src/tasks/host";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";

const repos: string[] = [];

afterEach(() => {
	for (const repo of repos.splice(0)) removeRepoAndWorktrees(repo);
});

const REMOTE_REPO = "/srv/work/repo";
const WORKTREE = "/srv/work/repo-l-20270115-01";
const BRANCH = "lane/L-20270115-01";

function laneRow(): LaneRow {
	return {
		name: "demo",
		title: "demo",
		threadRef: "t",
		originKey: "jabbu/work/demo",
		cwd: WORKTREE,
		sessionDir: "",
		status: "closed",
		history: [],
		meta: { host: "ghost", remoteRepo: REMOTE_REPO, startedAt: 0, lastProgressAt: 0, steerSeq: 0 },
		createdAt: 0,
		updatedAt: 0,
	} as LaneRow;
}

function depsOf(lane: LaneRow, warnings: Array<{ event: string; fields?: LogFields }>): LaneArtifactDeps {
	return {
		store: { getLane: () => lane, patchLane: () => lane },
		log: {
			warn: (event: string, fields?: LogFields) => {
				warnings.push({ event, fields });
			},
		},
	};
}

const tree = { repo: REMOTE_REPO, worktree: WORKTREE, branch: BRANCH };
const LEFT = [`worktree ${WORKTREE}`, `브랜치 ${BRANCH}`];

describe("removeLaneWorktreeOf never throws on an unknown host (r62 remote-lane F3)", () => {
	test("a throwing opsOf is a warn plus both leftovers, not a throw", async () => {
		const warnings: Array<{ event: string; fields?: LogFields }> = [];
		const opsOf = (): TaskHostOps => {
			throw new Error("알 수 없는 호스트: ghost");
		};
		const left = await removeLaneWorktreeOf(depsOf(laneRow(), warnings), undefined, opsOf, "demo", tree, "ghost");
		expect(left).toEqual(LEFT);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.event).toBe("lane_worktree_cleanup_failed");
		expect(String(warnings[0]?.fields?.error ?? "")).toContain("알 수 없는 호스트: ghost");
	});

	test("a throwing lane git is the same warn-plus-leftovers (the removal is not attempted blind)", async () => {
		const warnings: Array<{ event: string; fields?: LogFields }> = [];
		const removed: string[] = [];
		const ops = {
			pathExists: async () => ({ ok: true, value: true }),
			removeWorktree: async (input: { worktree: string }) => {
				removed.push(input.worktree);
			},
		} as unknown as TaskHostOps;
		const seams = {
			dispatchHosts: () => ({}),
			git: (): never => {
				throw new Error("알 수 없는 호스트: ghost");
			},
		};
		const left = await removeLaneWorktreeOf(depsOf(laneRow(), warnings), seams, () => ops, "demo", tree, "ghost");
		expect(left).toEqual(LEFT);
		expect(removed).toEqual([]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.event).toBe("lane_worktree_cleanup_failed");
	});
});

describe("removeLaneWorktreeOf never throws when the host dies mid-cleanup (r65 remote-primitives F5)", () => {
	test("a host unreachable during the left-check reports both as left, not a throw", async () => {
		const warnings: Array<{ event: string; fields?: LogFields }> = [];
		const ops = {
			pathExists: async () => ({ ok: false, error: "host unreachable: boom" }),
			removeWorktree: async () => undefined,
		} as unknown as TaskHostOps;
		const seams = {
			dispatchHosts: () => ({}),
			git: (): GitRunner => async () => {
				throw new VerifyUnavailableError("host unreachable: boom");
			},
		};
		const left = await removeLaneWorktreeOf(depsOf(laneRow(), warnings), seams, () => ops, "demo", tree, "ghost");
		expect(left).toEqual(LEFT);
		expect(warnings).toHaveLength(0);
	});

	test("an unreadable worktree is left even when the branch is confirmed gone", async () => {
		const warnings: Array<{ event: string; fields?: LogFields }> = [];
		const ops = {
			pathExists: async () => ({ ok: false, error: "host unreachable: boom" }),
			removeWorktree: async () => undefined,
		} as unknown as TaskHostOps;
		const seams = {
			dispatchHosts: () => ({}),
			git: (): GitRunner => async () => ({ code: 1, stdout: "", stderr: "" }),
		};
		const left = await removeLaneWorktreeOf(depsOf(laneRow(), warnings), seams, () => ops, "demo", tree, "ghost");
		expect(left).toEqual([`worktree ${WORKTREE}`]);
		expect(warnings).toHaveLength(0);
	});
});

describe("cleanupStartLeftovers prunes the placed checkout (r65 remote-primitives F4)", () => {
	test("a remote lane's retry prunes the host checkout through the lane's git, not the local repo", async () => {
		const warnings: Array<{ event: string; fields?: LogFields }> = [];
		const pruned = { value: false };
		const prunes: string[][] = [];
		const git: GitRunner = async (argv) => {
			if (argv.includes("prune")) {
				prunes.push(argv);
				pruned.value = true;
				return { code: 0, stdout: "", stderr: "" };
			}
			return { code: pruned.value ? 1 : 0, stdout: "", stderr: "" };
		};
		const ops = {
			pathExists: async () => ({ ok: true, value: !pruned.value }),
			removeWorktree: async () => undefined,
		} as unknown as TaskHostOps;
		const seams = { dispatchHosts: () => ({}), git: () => git };
		const placed = {
			kind: "remote",
			host: "node2",
			repo: () => REMOTE_REPO,
			worktree: () => WORKTREE,
			fields: () => ({ host: "node2", remoteRepo: REMOTE_REPO }),
			proceed: () => placed,
		} as unknown as LaneHostPlan;
		await cleanupStartLeftovers(depsOf(laneRow(), warnings), seams, () => ops, {
			placed,
			repo: "/local/repo",
			worktree: WORKTREE,
			branch: BRANCH,
			laneId: "demo",
		});
		expect(prunes).toEqual([["-C", REMOTE_REPO, "worktree", "prune"]]);
		expect(warnings).toHaveLength(0); // the retry cleared the stale entry: nothing left to report
	});
});

describe("removeLaneWorktreeOf drops the lane temp ref on discard (r69 F5)", () => {
	const REF = "refs/jabbu/lane/L-20270115-01";

	function remoteLaneRow(localRepo: string): LaneRow {
		const row = laneRow();
		return {
			...row,
			meta: { ...row.meta, host: "node2", repo: localRepo, laneId: "L-20270115-01" },
		};
	}

	function discardDeps() {
		return {
			ops: {
				pathExists: async () => ({ ok: false, error: "host unreachable: boom" }),
				removeWorktree: async () => undefined,
			} as unknown as TaskHostOps,
			seams: {
				dispatchHosts: () => ({ node2: { ssh: "node2" } }),
				git: (): GitRunner => async () => {
					throw new VerifyUnavailableError("host unreachable: boom");
				},
			},
		};
	}

	test("a remote lane's discard drops the ref from the local clone (a later attempt re-fetches)", async () => {
		const localRepo = makeRepo(repos);
		const sha = commitIn(localRepo, "a.txt");
		git(localRepo, "update-ref", REF, sha);
		expect(git(localRepo, "for-each-ref", "--format=%(refname)", "refs/jabbu/lane/")).toBe(REF);
		const warnings: Array<{ event: string; fields?: LogFields }> = [];
		const { ops, seams } = discardDeps();
		const left = await removeLaneWorktreeOf(
			depsOf(remoteLaneRow(localRepo), warnings),
			seams,
			() => ops,
			"demo",
			tree,
			"node2",
		);
		expect(left).toEqual(LEFT);
		expect(git(localRepo, "for-each-ref", "--format=%(refname)", "refs/jabbu/lane/")).toBe("");
	});

	test("a local lane's discard keeps its refs: it never fetched one", async () => {
		const localRepo = makeRepo(repos);
		const sha = commitIn(localRepo, "a.txt");
		git(localRepo, "update-ref", REF, sha);
		const warnings: Array<{ event: string; fields?: LogFields }> = [];
		const { ops, seams } = discardDeps();
		const row = remoteLaneRow(localRepo);
		const local = { ...row, meta: { ...row.meta, host: undefined } };
		await removeLaneWorktreeOf(depsOf(local, warnings), seams, () => ops, "demo", tree);
		expect(git(localRepo, "for-each-ref", "--format=%(refname)", "refs/jabbu/lane/")).toBe(REF);
	});
});
