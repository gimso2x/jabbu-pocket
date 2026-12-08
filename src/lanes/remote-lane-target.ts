// 원격 작업 레인(2단계)의 전송 목적지: 레인 meta의 host·원격 필드와 `dispatchHosts` 설정을 `ssh-rpc-spawn` 입력으로
// 엮는다. bot-driver의 `remoteLaneTargetFor` seam과 run.ts의 배선이 쓴다(1단계 시작 거부 경계는 그대로 둔다).
import { basename, dirname, join } from "node:path";
import type { DispatchHostConfig } from "../config-dispatch-hosts";
import { describeSessionHead, type SavedSession } from "../core/sessions";
import { laneUnitName } from "../omp/ssh-rpc-spawn";
import type { TaskHostOps } from "../tasks/host";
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

/** 레인 하나의 원격 목적지. host·원격 세션 디렉터리가 없거나 설정에 없는 호스트면 `undefined`(로컬 레인). */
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
 */
export function makeRemoteLaneTargetFor(
	getStore: () => { getLaneByOrigin(origin: string): LaneRow | undefined },
	getHosts: () => Record<string, DispatchHostConfig> | undefined,
): (origin: string) => RemoteLaneTarget | undefined {
	return (origin) => laneRemoteTargetOf(getStore().getLaneByOrigin(origin), getHosts());
}

/**
 * `/resume-jabbu`'s remote listing for one origin: the lane's remote session files (the origin dir, so it covers
 * both the pre-#1509 `e1` layout and one dir per epoch), described from the heads the list program carries.
 * The store is passed directly (it is stable across reloads); the hosts and lanes stay getters so a reload that
 * replaces the config, or a lanes manager built after the router, is followed. `undefined` is the local listing's
 * turn: a local lane, an unconfigured host, no list op, or any failure — never a throw, so an unreachable host
 * cannot turn the listing into a failed turn.
 */
export function remoteSavedSessionsOf(
	store: { getLaneByOrigin(origin: string): LaneRow | undefined },
	getHosts: () => Record<string, DispatchHostConfig> | undefined,
	getLanes: () => { hostOpsFor(host: string): TaskHostOps | undefined } | undefined,
): (origin: string) => Promise<SavedSession[] | undefined> {
	return async (origin) => {
		try {
			const lane = store.getLaneByOrigin(origin);
			const target = laneRemoteTargetOf(lane, getHosts());
			const host = lane?.meta.host;
			if (target === undefined || host === undefined) return undefined;
			const listed = await getLanes()?.hostOpsFor(host)?.listSessionFiles?.(dirname(target.remoteSessionDir));
			if (listed === undefined || !listed.ok) return undefined;
			return listed.value.map((entry) => {
				const { id, preview } = describeSessionHead(entry.head);
				return {
					file: entry.path,
					id: id ?? basename(entry.path, ".jsonl"),
					epochDir: entry.epochDir,
					modifiedAt: entry.mtimeMs,
					preview,
				};
			});
		} catch {
			return undefined;
		}
	};
}
