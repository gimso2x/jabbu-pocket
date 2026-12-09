// 원격 작업 레인(2단계)의 전송 목적지: 레인 meta의 host·원격 필드와 `dispatchHosts` 설정을 `ssh-rpc-spawn` 입력으로
// 엮는다. bot-driver의 `remoteLaneTargetFor` seam과 run.ts의 배선이 쓴다(1단계 시작 거부 경계는 그대로 둔다).
import { basename, dirname, join } from "node:path";
import type { DispatchHostConfig } from "../config-dispatch-hosts";
import { describeSessionHead, type SavedSession } from "../core/sessions";
import type { ProcessRunner } from "../dispatch/omp";
import {
	type RemoteSessionTarget,
	readRemoteNewestSessionFile,
	readRemoteToolCallResult,
} from "../dispatch/omp-remote-read";
import { laneUnitName } from "../omp/ssh-rpc-spawn";
import type { TaskHostOps } from "../tasks/host";
import type { RemoteToolCallReader } from "./progress-evidence-remote";
import type { LaneMeta, LaneRow } from "./status";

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

/** The remote session dir for an origin epoch: lane meta records `e1` at start, and `/new` bumps the ledger epoch, so
 * the driver follows the epoch instead of writing every epoch's session into `e1`. A dir whose last component is
 * not an `e<N>` epoch is left alone — it was not made by the lane plan. */
export function remoteSessionDirForEpoch(dir: string, epoch: number): string {
	return /^e\d+$/.test(basename(dir)) ? join(dirname(dir), `e${epoch}`) : dir;
}

/** 레인 하나의 원격 목적지. host·원격 세션 디렉터리가 없거나 설정에 없는 호스트면 `undefined`(로컬 레인). */
export function laneRemoteTargetOf(
	lane: { meta?: Partial<LaneMeta>; name?: string; cwd?: string; originKey?: string } | undefined,
	hosts: Record<string, DispatchHostConfig> | undefined,
	epoch?: number,
): RemoteLaneTarget | undefined {
	const meta = lane?.meta;
	const host = meta?.host;
	if (meta === undefined || host === undefined || meta.remoteSessionDir === undefined) return undefined;
	const entry = hosts?.[host];
	if (entry === undefined) return undefined;
	const unit = laneUnitName(lane?.name ?? "lane", lane?.originKey ?? lane?.name ?? "lane");
	// Pool-level limits bound lanes too, like the qa-remote and ssh-omp-runtime call sites do.
	const memoryHigh = entry.memoryHigh ?? entry.pool?.memoryHigh;
	const memoryMax = entry.memoryMax ?? entry.pool?.memoryMax;
	// herdr runtime lanes run under herdr, not ssh-omp: no ssh-omp target exists for them.
	if (entry.runtime === "herdr") return undefined;
	const memory =
		memoryHigh === undefined && memoryMax === undefined
			? {}
			: {
					...(memoryHigh === undefined ? {} : { memoryHigh }),
					...(memoryMax === undefined ? {} : { memoryMax }),
				};
	return {
		sshTarget: entry.ssh,
		// The lane's cwd is already the remote path (a lane in a repository sub directory included).
		remoteCwd: lane?.cwd ?? meta.remoteWorktree ?? entry.workDir ?? "~",
		remoteSessionDir:
			epoch === undefined ? meta.remoteSessionDir : remoteSessionDirForEpoch(meta.remoteSessionDir, epoch),
		...(entry.laneSessionRoot === undefined ? {} : { overlayDir: join(entry.laneSessionRoot, "overlays") }),
		...(entry.ompBin === undefined ? {} : { ompBin: entry.ompBin }),
		...(entry.ompProfile === undefined ? {} : { ompProfile: entry.ompProfile }),
		systemd: { unit, ...memory },
	};
}

/** 원격 레인 seam이 스토어에서 읽는 것: origin으로 레인 하나와 그 origin의 epoch. */
interface LaneStoreReader {
	getLaneByOrigin(origin: string): LaneRow | undefined;
	getOrigin(originKey: string): { epoch: number } | undefined;
}

/**
 * bot-driver의 `remoteLaneTargetFor` seam을 만든다. 스토어와 호스트 맵을 값이 아니라 getter로 받아 호출 때마다 읽는다:
 * 데몬 reload가 `config`를 통째로 바꿔도(`dispatchHosts` 포함) 기동 때 값에 묶이지 않고 새 호스트 설정을 따른다.
 */
export function makeRemoteLaneTargetFor(
	getStore: () => LaneStoreReader,
	getHosts: () => Record<string, DispatchHostConfig> | undefined,
): (origin: string) => RemoteLaneTarget | undefined {
	return (origin) => {
		const store = getStore();
		return laneRemoteTargetOf(store.getLaneByOrigin(origin), getHosts(), store.getOrigin(origin)?.epoch);
	};
}

/**
 * The `MailboxDeps.remoteSessionTarget` seam: the same store/host getters as `makeRemoteLaneTargetFor`, mapped to
 * the session target the turn-cost and ledger readers need (ssh target + host session dir).
 */
export function makeRemoteSessionTargetFor(
	getStore: () => LaneStoreReader,
	getHosts: () => Record<string, DispatchHostConfig> | undefined,
): (origin: string) => RemoteSessionTarget | undefined {
	const targetFor = makeRemoteLaneTargetFor(getStore, getHosts);
	return (origin) => {
		const target = targetFor(origin);
		return target === undefined ? undefined : { sshTarget: target.sshTarget, sessionDir: target.remoteSessionDir };
	};
}

/** One `dispatchHosts` entry with a lane session root: where that host's lane sessions are summed from. */
export interface RemoteLaneHost {
	sshTarget: string;
	laneSessionRoot: string;
}

/** Every `dispatchHosts` entry with a lane session root, for the overall cost sums. */
export function remoteLaneHosts(hosts: Record<string, DispatchHostConfig> | undefined): RemoteLaneHost[] {
	if (hosts === undefined) return [];
	const out: RemoteLaneHost[] = [];
	for (const entry of Object.values(hosts)) {
		if (entry.laneSessionRoot !== undefined) out.push({ sshTarget: entry.ssh, laneSessionRoot: entry.laneSessionRoot });
	}
	return out;
}

/** The seams a remote tool-call reader needs: the live `dispatchHosts` and the ssh runner. */
export interface RemoteToolCallSeams {
	dispatchHosts: () => Record<string, DispatchHostConfig> | undefined;
	run?: ProcessRunner;
}

/**
 * A remote lane's tool-call evidence reader: its ssh target + remote session dir, or undefined for a local lane (or
 * an unresolvable host). The reader discovers the newest session file on the host when no driver runs; a running
 * driver's `state().sessionFile` is used instead.
 */
export function remoteToolCallReaderOf(
	seams: RemoteToolCallSeams | undefined,
	lane: LaneRow | undefined,
): RemoteToolCallReader | undefined {
	const target = laneRemoteTargetOf(lane, seams?.dispatchHosts());
	if (target === undefined) return undefined;
	const run = seams?.run;
	return {
		discoverSessionFile: () => readRemoteNewestSessionFile(target.sshTarget, target.remoteSessionDir, run),
		readToolCallResult: (file, id) => readRemoteToolCallResult(target.sshTarget, file, id, run),
	};
}

/** bot-driver의 `laneHostFor` seam을 만든다: 레인의 `meta.host`를 스토어에서 읽는다(설정이 아니라 레인 기록). */
export function makeLaneHostFor(getStore: () => LaneStoreReader): (origin: string) => string | undefined {
	return (origin) => getStore().getLaneByOrigin(origin)?.meta.host;
}

/** bot-driver의 `remoteLaneTargetFor` + `laneHostFor` seam을 한 번에 만든다: `run.ts`가 한 줄로 펼친다. */
export function makeRemoteLaneDepsFor(
	getStore: () => LaneStoreReader,
	getHosts: () => Record<string, DispatchHostConfig> | undefined,
) {
	return {
		remoteLaneTargetFor: makeRemoteLaneTargetFor(getStore, getHosts),
		laneHostFor: makeLaneHostFor(getStore),
	};
}

/**
 * A remote lane's session size on its host, for the large-session warning (`warnLargeLaneSession`): the
 * driver-reported file (`openSessionFile`, the running or idle child's file), stat through the lane's host ops —
 * size only, never content. With no driver (cold resume after a restart) the lane's newest remote session file is
 * discovered with the same listing `/resume-jabbu` uses (`remoteSavedSessionsOf`) and stat instead, so the warning
 * does not silently read 0 bytes. `undefined` for a local lane, a lane with no session file anywhere, or a file the
 * host cannot stat; the caller then warns nothing, like today. Never throws: an unknown host or an unreachable one
 * is `undefined`.
 */
export function remoteLaneSessionSizeOf(
	store: { getLaneByOrigin: (originKey: string) => LaneRow | undefined },
	getRouter: () => { openSessionFile: (originKey: string) => Promise<string | undefined> } | undefined,
	getLanes: () => { hostOpsFor: (host: string | undefined) => TaskHostOps } | undefined,
	getHosts: () => Record<string, DispatchHostConfig> | undefined,
): (originKey: string) => Promise<{ file: string; bytes: number } | undefined> {
	return async (originKey) => {
		try {
			const lane = store.getLaneByOrigin(originKey);
			if (lane?.meta.host === undefined) return undefined;
			const ops = getLanes()?.hostOpsFor(lane.meta.host);
			if (ops === undefined) return undefined;
			const reported = await getRouter()?.openSessionFile(originKey);
			if (reported !== undefined) return statHostFile(ops, reported);
			// No driver: discover the newest remote session file (the listing needs no driver) and stat that.
			const target = laneRemoteTargetOf(lane, getHosts());
			if (target === undefined) return undefined;
			const listed = await ops.listSessionFiles?.(dirname(target.remoteSessionDir));
			const newest = listed?.ok === true ? listed.value[0] : undefined;
			if (newest === undefined) return undefined;
			return statHostFile(ops, newest.path);
		} catch {
			return undefined;
		}
	};
}

/** Stats one host path through the lane's host ops (size only, never content); `undefined` when it cannot be stat'ed. */
async function statHostFile(ops: TaskHostOps, file: string): Promise<{ file: string; bytes: number } | undefined> {
	const stats = await ops.statFiles?.([file]);
	const size = stats?.ok === true ? stats.value?.[0]?.size : undefined;
	return size === undefined ? undefined : { file, bytes: size };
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
