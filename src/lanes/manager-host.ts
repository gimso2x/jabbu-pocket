// 원격 작업 레인(1단계)의 host 조각: `LaneMeta`의 선택 원격 필드와, 레인 host별 host ops(`dispatchHosts`의
// sshTarget 기반 `createTaskHostOps` 또는 주입 팩토리). manager.ts의 줄 수 래칫 안에서 이 주제를 나눠 둔다.
import type { JabbuConfig } from "../config";
import type { ProcessRunner } from "../dispatch/omp";
import { resolveTaskHost, type TaskHostOps } from "../tasks/host";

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
