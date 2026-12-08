// 원격 작업 레인(2단계)의 전송 목적지: 레인 meta의 host·원격 필드와 `dispatchHosts` 설정을 `ssh-rpc-spawn` 입력으로
// 엮는다. bot-driver의 `remoteLaneTargetFor` seam과 run.ts의 배선이 쓴다(1단계 시작 거부 경계는 그대로 둔다).
import { join } from "node:path";
import type { DispatchHostConfig } from "../config-dispatch-hosts";
import { laneUnitName } from "../omp/ssh-rpc-spawn";
import type { LaneRow } from "./status";

/** 원격 레인의 omp 세션을 띄울 곳: ssh 대상·원격 작업 디렉터리·세션 디렉터리와 격리 설정. */
export interface RemoteLaneTarget {
	/** `dispatchHosts.<h>.ssh`의 ssh 대상. */
	sshTarget: string;
	/** 원격 워크트리(레인이 cd하는 곳). */
	remoteCwd: string;
	/** 원격 세션 디렉터리(레인 meta). */
	remoteSessionDir: string;
	/** overlay 원격 캐시 디렉터리(`laneSessionRoot/overlays`); 없으면 트랜스포트 기본값을 쓴다. */
	overlayDir?: string;
	/** 원격 omp 실행 경로(`ompBin`). */
	ompBin?: string;
	/** 원격 omp 프로필(`ompProfile`). */
	ompProfile?: string;
	/** systemd 격리: 레인 이름에서 만든 단위와 호스트의 메모리 상한. */
	systemd?: { unit: string; memoryHigh?: string; memoryMax?: string };
}

/** A lane origin's remote destination, or why it has none. `local` is a lane with no remote meta; `remote` is a
 * resolved ssh target; `unresolvable` names a host the lane's meta carries but `dispatchHosts` no longer has — the
 * lane must be refused, never started locally on a path that only exists on that host (or coincidentally exists
 * here too). */
export type LaneRemoteResolution =
	| { kind: "local" }
	| { kind: "remote"; target: RemoteLaneTarget }
	| { kind: "unresolvable"; host: string };

/**
 * Whether a lane runs locally, remotely, or on a host that vanished from `dispatchHosts`. `laneRemoteTargetOf`
 * alone cannot tell the first from the third (both are `undefined`); the driver factory uses this one so an
 * unresolvable remote lane is refused instead of starting locally.
 */
export function resolveLaneRemoteTarget(
	lane: LaneRow | undefined,
	hosts: Record<string, DispatchHostConfig> | undefined,
): LaneRemoteResolution {
	const meta = lane?.meta;
	const host = meta?.host;
	if (meta === undefined || host === undefined || meta.remoteSessionDir === undefined) return { kind: "local" };
	const target = laneRemoteTargetOf(lane, hosts);
	return target === undefined ? { kind: "unresolvable", host } : { kind: "remote", target };
}

/**
 * 레인 하나의 원격 목적지. host·원격 세션 디렉터리가 없거나 설정에 없는 호스트면 `undefined` — 로컬 레인과
 * 호스트가 사라진 원격 레인을 구분하지 않으므로, 구분이 필요하면 `resolveLaneRemoteTarget`을 쓴다.
 */
export function laneRemoteTargetOf(
	lane: LaneRow | undefined,
	hosts: Record<string, DispatchHostConfig> | undefined,
): RemoteLaneTarget | undefined {
	const meta = lane?.meta;
	const host = meta?.host;
	if (meta === undefined || host === undefined || meta.remoteSessionDir === undefined) return undefined;
	const entry = hosts?.[host];
	if (entry === undefined) return undefined;
	const unit = laneUnitName(lane?.name ?? "lane");
	const memory =
		entry.memoryHigh === undefined && entry.memoryMax === undefined
			? {}
			: {
					...(entry.memoryHigh === undefined ? {} : { memoryHigh: entry.memoryHigh }),
					...(entry.memoryMax === undefined ? {} : { memoryMax: entry.memoryMax }),
				};
	return {
		sshTarget: entry.ssh,
		// The lane's cwd is already the remote path (a lane in a repository sub directory included).
		remoteCwd: lane?.cwd ?? meta.remoteWorktree ?? entry.workDir ?? "~",
		remoteSessionDir: meta.remoteSessionDir,
		...(entry.laneSessionRoot === undefined ? {} : { overlayDir: join(entry.laneSessionRoot, "overlays") }),
		...(entry.ompBin === undefined ? {} : { ompBin: entry.ompBin }),
		...(entry.ompProfile === undefined ? {} : { ompProfile: entry.ompProfile }),
		systemd: { unit, ...memory },
	};
}

/**
 * bot-driver의 `remoteLaneTargetFor` seam을 만든다. 스토어와 호스트 맵을 값이 아니라 getter로 받아 호출 때마다 읽는다:
 * 데몬 reload가 `config`를 통째로 바꿔도(`dispatchHosts` 포함) 기동 때 값에 묶이지 않고 새 호스트 설정을 따른다.
 * 호스트가 사라진 원격 레인은 `unresolvable`로 돌려준다 — 드라이버가 로컬로 시작하지 않고 거부한다.
 */
export function makeRemoteLaneTargetFor(
	getStore: () => { getLaneByOrigin(origin: string): LaneRow | undefined },
	getHosts: () => Record<string, DispatchHostConfig> | undefined,
): (origin: string) => LaneRemoteResolution {
	return (origin) => resolveLaneRemoteTarget(getStore().getLaneByOrigin(origin), getHosts());
}
