// r65 F8: a remote lane's close/discard/failLaunch also removes its session dir on the host —
// `removeLaneWorktreeOf` used to remove only the worktree and branch, leaking
// `<laneSessionRoot>/<originKey>/e1` (with its session transcripts) on every closed remote lane.
import { describe, expect, test } from "bun:test";
import type { ProcessRunner } from "../src/dispatch/omp";
import { type LaneArtifactDeps, removeLaneWorktreeOf } from "../src/lanes/manager-host";
import type { LaneRow } from "../src/lanes/status";
import type { LogFields } from "../src/log";
import { createTaskHostOps, type TaskHostOps } from "../src/tasks/host";

const REMOTE_REPO = "/srv/work/repo";
const WORKTREE = "/srv/work/repo-l-20270115-01";
const BRANCH = "lane/L-20270115-01";
const SESSION_DIR = "/srv/jabbu/lanes/jabbu/work/demo/e1";

function laneRow(remoteSessionDir?: string): LaneRow {
	return {
		name: "demo",
		title: "demo",
		threadRef: "t",
		originKey: "jabbu/work/demo",
		cwd: WORKTREE,
		sessionDir: "",
		status: "closed",
		history: [],
		meta: {
			host: "wsl",
			remoteRepo: REMOTE_REPO,
			startedAt: 0,
			lastProgressAt: 0,
			steerSeq: 0,
			...(remoteSessionDir === undefined ? {} : { remoteSessionDir }),
		},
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

function opsOf(removed: string[], removeSessionDir?: (dir: string) => Promise<void>): TaskHostOps {
	return {
		pathExists: async () => ({ ok: true, value: false }),
		removeWorktree: async (input: { worktree: string }) => {
			removed.push(`worktree ${input.worktree}`);
		},
		...(removeSessionDir === undefined ? {} : { removeSessionDir }),
	} as unknown as TaskHostOps;
}

/** A git that reports the branch gone, so nothing is left after the removals. */
const goneGit = async () => ({ code: 1, stdout: "", stderr: "" });
const seams = { dispatchHosts: () => ({}), git: () => goneGit };

describe("removeLaneWorktreeOf removes the remote session dir (r65 F8)", () => {
	test("a remote lane's session dir is removed with the worktree, nothing left", async () => {
		const warnings: Array<{ event: string; fields?: LogFields }> = [];
		const removed: string[] = [];
		const left = await removeLaneWorktreeOf(
			depsOf(laneRow(SESSION_DIR), warnings),
			seams,
			() =>
				opsOf(removed, async (dir) => {
					removed.push(`session ${dir}`);
				}),
			"demo",
			tree,
			"wsl",
		);
		expect(removed).toEqual([`worktree ${WORKTREE}`, `session ${SESSION_DIR}`]);
		expect(left).toEqual([]);
		expect(warnings).toEqual([]);
	});

	test("a failed session removal warns and reports the dir as left, the worktree is still gone", async () => {
		const warnings: Array<{ event: string; fields?: LogFields }> = [];
		const removed: string[] = [];
		const left = await removeLaneWorktreeOf(
			depsOf(laneRow(SESSION_DIR), warnings),
			seams,
			() =>
				opsOf(removed, async () => {
					throw new Error("rm: permission denied");
				}),
			"demo",
			tree,
			"wsl",
		);
		expect(removed).toEqual([`worktree ${WORKTREE}`]);
		expect(left).toEqual([`세션 디렉터리 ${SESSION_DIR}`]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.event).toBe("lane_worktree_cleanup_failed");
		expect(String(warnings[0]?.fields?.error ?? "")).toContain("rm: permission denied");
	});

	test("ops without the removal report the dir as left instead of silently leaking it", async () => {
		const warnings: Array<{ event: string; fields?: LogFields }> = [];
		const removed: string[] = [];
		const left = await removeLaneWorktreeOf(
			depsOf(laneRow(SESSION_DIR), warnings),
			seams,
			() => opsOf(removed),
			"demo",
			tree,
			"wsl",
		);
		expect(left).toEqual([`세션 디렉터리 ${SESSION_DIR}`]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.event).toBe("lane_worktree_cleanup_failed");
	});

	test("a local lane (no remote session dir) removes nothing extra", async () => {
		const warnings: Array<{ event: string; fields?: LogFields }> = [];
		const removed: string[] = [];
		const local = laneRow();
		local.meta.host = undefined;
		const left = await removeLaneWorktreeOf(
			depsOf(local, warnings),
			seams,
			() =>
				opsOf(removed, async (dir) => {
					removed.push(`session ${dir}`);
				}),
			"demo",
			tree,
		);
		expect(removed).toEqual([`worktree ${WORKTREE}`]);
		expect(left).toEqual([]);
		expect(warnings).toEqual([]);
	});
});

describe("removeSessionDir host op (r65 F8)", () => {
	test("a nonzero rm throws instead of resolving", async () => {
		const run: ProcessRunner = async () => ({ code: 1, stdout: "rm: cannot remove", timedOut: false });
		const ops = createTaskHostOps({ run });
		await expect(ops.removeSessionDir?.("/srv/jabbu/lanes/jabbu/work/demo/e1")).rejects.toThrow("제거 실패");
		const ok: ProcessRunner = async () => ({ code: 0, stdout: "", timedOut: false });
		await expect(
			createTaskHostOps({ run: ok }).removeSessionDir?.("/srv/jabbu/lanes/jabbu/work/demo/e1"),
		).resolves.toBe(undefined);
	});

	test("only a session dir (`/e1`) is removed; anything else is refused before rm runs", async () => {
		const calls: string[][] = [];
		const run: ProcessRunner = async (argv) => {
			calls.push(argv);
			return { code: 0, stdout: "", timedOut: false };
		};
		const ops = createTaskHostOps({ run });
		await expect(ops.removeSessionDir?.("/srv/jabbu/lanes/jabbu/work/demo")).rejects.toThrow("unsafe session dir");
		await expect(ops.removeSessionDir?.("/srv/jabbu/lanes/jabbu/work/demo/e1")).resolves.toBe(undefined);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.join(" ")).toContain("rm -rf");
	});
});
