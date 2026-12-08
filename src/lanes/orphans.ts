import { existsSync } from "node:fs";
import type { Logger } from "../log";
import type { Store } from "../store/db";
import { worktreePathOf } from "../tasks/docs";
import type { TaskHostOps } from "../tasks/host";
import type { LaneHostPlan } from "./manager-host";

/** A remote start plan's host-side orphan probe: the lane's repository on its host and a worktree check over its ops. */
export interface RemoteOrphanProbe {
	/** The lane's repository on its host (`placed.repo(repo)`). */
	repo: string;
	/** Whether the host worktree path exists (`false` when the read fails: an unreachable host hides no orphan). */
	hasWorktree: (path: string) => Promise<boolean>;
}

/** The host-side orphan probe of a start plan: `undefined` for a local lane (its worktrees are on this machine). */
export function remoteOrphanProbeOf(
	ops: TaskHostOps,
	placed: LaneHostPlan,
	repo: string,
): RemoteOrphanProbe | undefined {
	if (placed.host === undefined) return undefined;
	const remoteRepo = placed.repo(repo);
	return {
		repo: remoteRepo,
		hasWorktree: async (path) => {
			const res = await ops.pathExists(path);
			return res.ok === true && res.value === true;
		},
	};
}

/**
 * Lane ids that have a `lane/*` branch and a worktree directory in `repo` but no row in the registry: what a start
 * leaves when the process dies between creating the worktree and writing the row. Report only (nothing is deleted:
 * a branch can also be work somebody kept). `nextLaneId` already skips these ids, so a new lane never collides.
 */
export function orphanLaneIds(
	repo: string,
	branchIds: ReadonlySet<string>,
	rowIds: ReadonlySet<string>,
	hasWorktree: (path: string) => boolean = existsSync,
): string[] {
	return [...branchIds].filter((id) => !rowIds.has(id) && hasWorktree(worktreePathOf(repo, id))).sort();
}

/** The lane ids in the registry; logs one warning when `repo` holds orphans (see `orphanLaneIds`). A remote plan's
 * orphans need the host-side probe: their worktrees live on the host, so the local disk never shows them. */
export async function laneRowIdsReportingOrphans(
	store: Pick<Store, "listLanes">,
	repo: string,
	branchIds: ReadonlySet<string>,
	log: Logger,
	/** Per repo, the orphan set last warned about: the same set again is the same warning, not a new one. */
	reported: Map<string, string[]> = new Map(),
	remote?: RemoteOrphanProbe,
): Promise<Set<string>> {
	const rowIds = new Set(
		store.listLanes().flatMap((lane) => (lane.meta.laneId === undefined ? [] : [lane.meta.laneId])),
	);
	const orphans = orphanLaneIds(repo, branchIds, rowIds);
	const remoteOrphans: string[] = [];
	if (remote !== undefined) {
		for (const id of [...branchIds].filter((id) => !rowIds.has(id) && !orphans.includes(id))) {
			if (await remote.hasWorktree(worktreePathOf(remote.repo, id))) {
				orphans.push(id);
				remoteOrphans.push(id);
			}
		}
		orphans.sort();
	}
	const last = reported.get(repo);
	const same = last !== undefined && last.length === orphans.length && last.every((id, i) => id === orphans[i]);
	if (orphans.length > 0 && !same) {
		log.warn("lane_orphan_worktrees", {
			repo,
			lanes: orphans,
			...(remoteOrphans.length === 0 ? {} : { remoteRepo: remote?.repo, remoteLanes: remoteOrphans }),
			hint:
				remoteOrphans.length === 0
					? "worktree와 lane/* 브랜치는 있고 레지스트리 행이 없음(시작 중 크래시 잔여물일 수 있음). 삭제하지 않음: git worktree list로 확인 후 직접 정리"
					: "worktree와 lane/* 브랜치는 있고 레지스트리 행이 없음(시작 중 크래시 잔여물일 수 있음). 삭제하지 않음: 호스트의 git worktree list로 확인 후 직접 정리",
		});
		reported.set(repo, orphans);
	} else if (orphans.length === 0 && last !== undefined) {
		reported.delete(repo); // the orphans are gone: a set appearing again warns again
	}
	return rowIds;
}
