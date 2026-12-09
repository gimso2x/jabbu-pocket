// A remote lane start's host checks, kept out of `manager.ts` (LOC 래칫): the `checkRemoteStart` preflight
// right after `laneHostPlan` (a refusal is never force-bypassable), the host-capacity probe that replaces the
// local `startCapacity` for a remote plan, and the branch-list read with its raw ssh failure converted to a
// `LaneInputError`. The resolved cwd from the preflight is NOT adopted as the plan's repo: the mapped path is
// what landing and worktree code keys on, and a symlinked checkout still works under its mapped path (R1).
import { checkRemoteStart } from "../dispatch/remote-preflight";
import { defaultRemoteProbeCache, type RemoteHostProbe } from "../ops/remote-capacity";
import { type CandidateEval, DEFAULT_LOCAL_PENALTY, evaluateRemote } from "../tasks/host-picker";
import type { StartCapacity } from "../turn/start-capacity";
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

/** The start-time floor of a remote lane's host: one capacity probe (`evaluateRemote`, the same inputs the
 * pool pick judges) instead of the local memory/disk/session checks, which measure the wrong machine. A
 * failed probe refuses like a local capacity refusal — the owner may force past it on the card. */
export async function remoteLaneCapacity(
	plan: LaneHostPlan,
	seams: LaneRemoteLaneSeams | undefined,
): Promise<StartCapacity> {
	const empty: StartCapacity = { refusals: [], warning: undefined, memoryLow: undefined, sessionFull: undefined };
	if (plan.kind !== "remote" || plan.host === undefined || plan.entry === undefined) return empty;
	const host = plan.host;
	const entry = plan.entry;
	const probe: RemoteHostProbe | undefined =
		seams?.probe !== undefined
			? await seams.probe(host, entry)
			: await defaultRemoteProbeCache.probeHost(host, entry, {
					...(seams?.run === undefined ? {} : { run: seams.run }),
				});
	const penalty = seams?.pool?.()?.dispatchPool?.localPenalty ?? DEFAULT_LOCAL_PENALTY;
	const { eval: evaluated } = evaluateRemote(host, entry, plan.remoteRepo ?? "", probe, penalty);
	if (evaluated.passed) return empty;
	return { ...empty, refusals: [evaluated.reason ?? `${host}: 호스트 용량 부족`] };
}

/** The `startNote` line when the auto pick fell back to local only because every remote candidate failed —
 * a dead host hides behind an ordinary local start otherwise. `undefined` when local won on its score. */
export function remoteFallbackNote(candidates: readonly CandidateEval[]): string | undefined {
	const failed = candidates.filter((candidate) => candidate.host !== "local" && !candidate.passed);
	if (failed.length === 0) return undefined;
	const reasons = failed.map((candidate) => candidate.reason ?? `${candidate.host}: 실패`);
	return `원격 호스트 전원 실패로 로컬로 시작합니다: ${reasons.join("; ")}`;
}

/** The `lane/*` branches a new lane id must not collide with: the local repository's, plus the host
 * checkout's for a remote lane. Either read failing refuses as input (`LaneInputError`) — a host that died
 * between the preflight and this read, a branch list over the cap, or a local git failure (the mapped repo
 * may not be a checkout yet) — never as a raw git or ssh error. */
export async function laneBranchIdsChecked(plan: LaneHostPlan, repo: string, laneGit: GitRunner): Promise<Set<string>> {
	let ids: Set<string>;
	try {
		ids = new Set(await laneIdsOnBranches(repo));
	} catch (error) {
		const detail = (error instanceof Error ? error.message : String(error)).slice(0, 200);
		throw new LaneInputError(`로컬 저장소 ${repo}의 레인 브랜치 목록을 읽을 수 없습니다: ${detail}`);
	}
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
