// A remote lane start's host checks, kept out of `manager.ts` (LOC 래칫): the `checkRemoteStart` preflight
// right after `laneHostPlan` (a refusal is never force-bypassable), and the branch-list read with its raw ssh
// failure converted to a `LaneInputError`. The resolved cwd from the preflight is NOT adopted as the plan's
// repo: the mapped path is what landing and worktree code keys on, and a symlinked checkout still works under
// its mapped path (R1).
import { checkRemoteStart } from "../dispatch/remote-preflight";
import { LaneInputError } from "./manager-constants";
import type { LaneHostPlan, LaneRemoteLaneSeams } from "./manager-host";
import { GitOutputCapError, type GitRunner, VerifyUnavailableError } from "./verify";
import { laneIdsOnBranches } from "./worktree";

/** A remote lane start is refused here — before the force card and the first branch list — when the host
 * cannot be reached, or its omp/profile/cwd/secrets check fails. Local and `pool-refused` plans pass
 * through: their host is not known yet, or there is none. */
export async function preflightLaneStart(plan: LaneHostPlan, seams: LaneRemoteLaneSeams | undefined): Promise<void> {
	if (plan.kind !== "remote" || plan.host === undefined || plan.entry === undefined || plan.remoteRepo === undefined)
		return;
	const checked = await checkRemoteStart({
		host: plan.host,
		entry: plan.entry,
		cwd: plan.remoteRepo,
		workspaceDir: seams?.workspaceDir ?? "",
		...(seams?.run === undefined ? {} : { run: seams.run }),
		...(seams?.healthCache === undefined ? {} : { cache: seams.healthCache }),
	});
	if (!checked.ok) throw new LaneInputError(checked.error);
}

/** The `lane/*` branches a new lane id must not collide with: the local repository's, plus the host
 * checkout's for a remote lane. A host that died between the preflight and this read refuses as input
 * (`LaneInputError`), never as a raw ssh error — and a branch list over the cap refuses the same way. */
export async function laneBranchIdsChecked(plan: LaneHostPlan, repo: string, laneGit: GitRunner): Promise<Set<string>> {
	const ids = new Set(await laneIdsOnBranches(repo));
	if (plan.host === undefined) return ids;
	try {
		for (const id of await laneIdsOnBranches(plan.repo(repo), laneGit)) ids.add(id);
	} catch (error) {
		if (error instanceof VerifyUnavailableError)
			throw new LaneInputError(`호스트 ${plan.host}에 닿지 않아 레인을 시작할 수 없습니다`);
		if (error instanceof GitOutputCapError)
			throw new LaneInputError(`호스트 ${plan.host}의 레인 브랜치 목록이 너무 커서 시작할 수 없습니다`);
		throw error;
	}
	return ids;
}
