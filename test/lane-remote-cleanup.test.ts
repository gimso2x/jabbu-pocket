// r62 remote-lane F3: `removeLaneWorktreeOf` promises "never thrown" — a host dropped from the config after the
// lane started throws out of the ops/git resolution, so it is caught here: a warn plus the worktree and branch
// reported as left, instead of the throw reaching discard (raw RPC error) or failLaunch (a `working` zombie).
import { describe, expect, test } from "bun:test";
import { type LaneArtifactDeps, removeLaneWorktreeOf } from "../src/lanes/manager-host";
import type { LaneRow } from "../src/lanes/status";
import type { LogFields } from "../src/log";
import type { TaskHostOps } from "../src/tasks/host";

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
