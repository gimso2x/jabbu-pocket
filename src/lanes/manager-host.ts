// 원격 작업 레인(1단계)의 host 조각: `LaneMeta`의 선택 원격 필드와, 레인 host별 host ops(`dispatchHosts`의
// sshTarget 기반 `createTaskHostOps` 또는 주입 팩토리). manager.ts의 줄 수 래칫 안에서 이 주제를 나눠 둔다.
import type { JabbuConfig } from "../config";
import type { DispatchHostConfig } from "../config-dispatch-hosts";
import { sessionDirFor } from "../core/origin";
import type { ProcessRunner } from "../dispatch/omp";
import { defaultHostHealthCache, type HostHealthCache } from "../ops/host-health";
import { worktreePathOf } from "../tasks/docs";
import { resolveTaskHost, type TaskHostOps } from "../tasks/host";
import { resolveRemoteRepo } from "../tasks/remote-repo";
import type { LaneTree } from "./lane-tree";
import { LaneInputError } from "./manager-constants";
import { resolveBaseSha } from "./verify";
import { laneBranchOf } from "./worktree";

/** Fields of a lane that runs on a `dispatchHosts` host (`jabbu_work_start` `host`): the configured entry and its
 * remote `repo`, worktree and session dir. Every field is absent on a local lane, so serialization stays as before. */
export interface LaneRemoteFields {
	host?: string;
	remoteRepo?: string;
	remoteWorktree?: string;
	remoteSessionDir?: string;
}

/** The seams behind `hostOpsFor` for a lane that runs on a remote host: the live `dispatchHosts`, the remote ops'
 * process runner (test seam; absent = real processes) and an ops factory override (test seam; default sshTarget ops). */
export interface LaneRemoteLaneSeams {
	dispatchHosts: () => JabbuConfig["dispatchHosts"] | undefined;
	run?: ProcessRunner;
	ops?: (host: string) => TaskHostOps;
	/** Health cache for the lane-start preflight (test seam; default the shared cache). */
	healthCache?: HostHealthCache;
}

/** Host ops of the lane's host: `undefined` is the given default ops; a remote host resolves through `dispatchHosts`
 * to `createTaskHostOps` on its ssh target (or the injected factory). Unknown host throws, as does a host that
 * declared no lane sessions (`laneSessionRoot` absent) — there is nowhere to put the lane. */
export function hostOpsOfLane(
	seams: Pick<LaneRemoteLaneSeams, "dispatchHosts" | "ops" | "run"> | undefined,
	ops: TaskHostOps,
	host: string | undefined,
): TaskHostOps {
	if (host === undefined) return ops;
	if (seams?.ops !== undefined) return seams.ops(host);
	const hosts = seams?.dispatchHosts();
	const entry = hosts !== undefined && Object.hasOwn(hosts, host) ? hosts[host] : undefined;
	if (entry !== undefined && entry.laneSessionRoot === undefined)
		throw new Error(`호스트 ${host}에 laneSessionRoot가 없어 레인을 둘 수 없습니다`);
	return resolveTaskHost(host, hosts, { run: seams?.run });
}

/** The remote paths a lane start on `host` uses: the host's repo mapping, the worktree under it, and the entry. */
export interface RemoteLaneStartPaths {
	host: string;
	entry: DispatchHostConfig & { laneSessionRoot: string };
	remoteRepo: string;
	remoteWorktree: string;
	/** The worktree creation input on the host (`remoteRepo`/`remoteWorktree`/branch). */
	tree: LaneTree;
}

/**
 * Resolves a remote lane's repo/worktree before anything is created: the host must be configured, take lanes
 * (`laneSessionRoot`), and map the repo (`dispatchHosts.<h>.repos`). A missing mapping is refused — without it the
 * remote `worktree add` would run against a local path that is not there. A local lane is `undefined`.
 */
export function remoteLaneStartPaths(
	seams: Pick<LaneRemoteLaneSeams, "dispatchHosts"> | undefined,
	host: string | undefined,
	repo: string,
	laneId: string,
): RemoteLaneStartPaths | undefined {
	if (host === undefined) return undefined;
	const hosts = seams?.dispatchHosts();
	const entry = hosts !== undefined && Object.hasOwn(hosts, host) ? hosts[host] : undefined;
	if (entry === undefined) throw new LaneInputError(`알 수 없는 호스트: ${host}`);
	const laneSessionRoot = entry.laneSessionRoot;
	if (laneSessionRoot === undefined)
		throw new LaneInputError(`호스트 ${host}에 laneSessionRoot가 없어 레인을 둘 수 없습니다`);
	const remoteRepo = resolveRemoteRepo(repo, host, entry);
	if (remoteRepo === undefined)
		throw new LaneInputError(
			`호스트 ${host}에 저장소 ${repo}의 원격 경로가 없습니다(dispatchHosts.${host}.repos에 매핑하세요)`,
		);
	const remoteWorktree = worktreePathOf(remoteRepo, laneId);
	return {
		host,
		entry: { ...entry, laneSessionRoot },
		remoteRepo,
		remoteWorktree,
		tree: { repo: remoteRepo, worktree: remoteWorktree, branch: laneBranchOf(laneId) },
	};
}

/**
 * Preflight for a remote lane start: the host must be healthy (reachable, omp present, the remote repo usable)
 * before anything is created on it. Uses the shared health cache, so a start right after a health check does not
 * ssh twice; the seams' runner (when set) drives the check. Refuses with `LaneInputError` when the host is not ok;
 * a local lane is a no-op.
 */
export async function preflightRemoteLaneStart(
	seams: Pick<LaneRemoteLaneSeams, "run" | "healthCache"> | undefined,
	remote: RemoteLaneStartPaths | undefined,
): Promise<void> {
	if (remote === undefined) return;
	const health = await (seams?.healthCache ?? defaultHostHealthCache).read(remote.host, remote.entry, {
		cwd: remote.remoteRepo,
		...(seams?.run !== undefined ? { run: seams.run } : {}),
	});
	if (!health.ok)
		throw new LaneInputError(
			`호스트 ${remote.host}가 레인을 시작할 수 없습니다: ${health.problems.join(", ")}${health.error === undefined ? "" : ` (${health.error})`}`,
		);
}

/** HEAD of the new worktree: the lane host's `headOf` for a remote lane, the local `resolveBaseSha` otherwise. Throws
 * when the HEAD cannot be read (a remote `headOf` throws; a local one with no commit throws here). */
export async function laneBaseSha(
	ops: TaskHostOps,
	remote: RemoteLaneStartPaths | undefined,
	worktree: string,
): Promise<string> {
	if (remote === undefined) {
		const sha = await resolveBaseSha(worktree);
		if (sha === undefined) throw new Error(`cannot read HEAD of the new worktree ${worktree}`);
		return sha;
	}
	return (await ops.headOf(remote.remoteWorktree)).sha;
}

/** The remote fields `insertLane` records for a remote lane; a local lane records none of them. */
export function remoteLaneMeta(remote: RemoteLaneStartPaths | undefined, originKey: string): LaneRemoteFields {
	if (remote === undefined) return {};
	return {
		host: remote.host,
		remoteRepo: remote.remoteRepo,
		remoteWorktree: remote.remoteWorktree,
		remoteSessionDir: sessionDirFor(remote.entry.laneSessionRoot, originKey, 1),
	};
}
