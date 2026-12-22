import { readFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { dirname } from "node:path";
import type { DispatchHostConfig, DispatchPoolConfig } from "../config-dispatch-hosts";
import type { LaneLandRepoConfig } from "../config-validate";
import type { ProcessRunner } from "../omp/process-runner-types";
import {
	DEFAULT_MAX_WORKERS,
	DEFAULT_MIN_FREE_DISK_GIB,
	DEFAULT_MIN_FREE_MEM_GIB,
	DEFAULT_PROBE_TIMEOUT_MS,
	DEFAULT_PROBE_TTL_MS,
	defaultRemoteProbeCache,
	GIB,
	type RemoteHostProbe,
	type RemoteProbeCache,
} from "../ops/remote-capacity";
import {
	DISK_MIN_FREE_RATIO,
	type DiskView,
	diskHeadroom,
	type HostLoadReader,
	START_MEM_AVAILABLE_MIN_RATIO,
} from "../turn/host-resources";
import type { SessionCeilingGate } from "../turn/host-sessions";
import { startCapacity } from "../turn/start-capacity";
import { resolveRemoteRepo } from "./remote-repo";

export const DEFAULT_LOCAL_PENALTY = 20;

function readLocalMeminfo(): string | undefined {
	try {
		return readFileSync("/proc/meminfo", "utf8");
	} catch {
		// catch-ok: non-Linux or unreadable /proc/meminfo falls back to null GiB
		return undefined;
	}
}

/** Reads local available memory in GiB from `hostLoad.meminfo` (or `/proc/meminfo`), returning `null` when unavailable. */
export function localFreeMemGiB(hostLoad?: Partial<HostLoadReader>): number | null {
	const text = hostLoad?.meminfo ? hostLoad.meminfo() : readLocalMeminfo();
	if (text === undefined) return null;
	const field = (name: string): number | undefined => {
		const m = new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, "m").exec(text);
		return m === null ? undefined : Number(m[1]);
	};
	const totalKb = field("MemTotal");
	if (totalKb === undefined || totalKb <= 0) return null;
	const mf = field("MemFree");
	const buf = field("Buffers");
	const cached = field("Cached");
	const availKb =
		field("MemAvailable") ??
		(mf !== undefined || buf !== undefined || cached !== undefined
			? (mf ?? 0) + (buf ?? 0) + (cached ?? 0)
			: undefined);
	if (availKb === undefined) return null;
	return (Math.min(totalKb, Math.max(0, availKb)) * 1024) / GIB;
}

/** Computes host placement score (`freeMemGiB * 10 - activeWorkers * 25 - (load15/cpus) * 15 + weight - localPenalty`). */
export function scoreHost(input: {
	freeMemGiB: number;
	activeWorkers: number;
	load15: number;
	cpus: number;
	weight: number;
	isLocal: boolean;
	localPenalty: number;
}): number {
	const { freeMemGiB, activeWorkers, load15, cpus, weight, isLocal, localPenalty } = input;
	const loadTerm = (load15 / Math.max(1, cpus)) * 15;
	return freeMemGiB * 10 - activeWorkers * 25 - loadTerm + weight - (isLocal ? localPenalty : 0);
}

export interface CandidateEval {
	host: string;
	passed: boolean;
	score?: number;
	weight: number;
	activeWorkers: number;
	freeMemGiB: number | null;
	repo?: string;
	reason?: string;
}

export interface PickLaneHostInput {
	specRepo: string;
	localRunnable: boolean;
	dispatchPool?: DispatchPoolConfig | undefined;
	dispatchHosts?: Record<string, DispatchHostConfig> | undefined;
	lanesLand?: Record<string, LaneLandRepoConfig> | undefined;
	localActiveWorkers?: number;
	hostLoad?: Partial<HostLoadReader> | undefined;
	diskHeadroom?: ((path: string) => DiskView) | undefined;
	hostSessions?: SessionCeilingGate | undefined;
	probeCache?: RemoteProbeCache | undefined;
	run?: ProcessRunner | undefined;
	now?: (() => number) | undefined;
}

export type PickLaneHostResult =
	| {
			kind: "picked";
			host: string | null;
			repo: string;
			reason: string;
			score?: number;
			auto: boolean;
			candidates: CandidateEval[];
	  }
	| {
			kind: "refused";
			reasons: string[];
			candidates: CandidateEval[];
			fallback: { host: string | null; repo: string };
	  };

/** A refused candidate: the early exits (unreachable, unreadable memory, no local runtime) share this shape. */
function refusedEval(host: string, weight: number, activeWorkers: number, repo: string, reason: string): CandidateEval {
	return { host, passed: false, weight, activeWorkers, freeMemGiB: null, repo, reason };
}

export function evaluateRemote(
	host: string,
	entry: DispatchHostConfig,
	repo: string,
	probe: RemoteHostProbe | undefined,
	localPenalty: number,
): { eval: CandidateEval; reachableMapped: boolean } {
	const weight = entry.pool?.weight ?? 0;
	const maxWorkers = entry.pool?.maxWorkers ?? DEFAULT_MAX_WORKERS;
	const minFreeMemGiB = entry.pool?.minFreeMemGiB ?? DEFAULT_MIN_FREE_MEM_GIB;
	const minFreeDiskGiB = entry.pool?.minFreeDiskGiB ?? DEFAULT_MIN_FREE_DISK_GIB;

	if (probe === undefined || !probe.reachable) {
		return {
			reachableMapped: false,
			eval: refusedEval(host, weight, 0, repo, `${host}: unreachable${probe?.error ? ` (${probe.error})` : ""}`),
		};
	}

	const freeMemGiB = probe.freeMemBytes === null ? null : probe.freeMemBytes / GIB;
	const freeDiskGiB = probe.freeDiskBytes === null ? null : probe.freeDiskBytes / GIB;
	const { activeWorkers } = probe;
	if (freeMemGiB === null || probe.freeMemRatio === null) {
		return {
			reachableMapped: true,
			eval: refusedEval(host, weight, activeWorkers, repo, `${host}: 메모리 조회 실패`),
		};
	}

	const score = scoreHost({
		freeMemGiB,
		activeWorkers,
		load15: probe.load15 ?? 0,
		cpus: probe.cpus ?? 1,
		weight,
		isLocal: false,
		localPenalty,
	});

	const failures: string[] = [];
	if (freeMemGiB < minFreeMemGiB) {
		failures.push(`여유 메모리 ${freeMemGiB.toFixed(1)}GiB (기준 ${minFreeMemGiB}GiB)`);
	}
	if (probe.freeMemRatio < START_MEM_AVAILABLE_MIN_RATIO) {
		failures.push(
			`여유 메모리 ${Math.floor(probe.freeMemRatio * 100)}% (기준 ${Math.floor(START_MEM_AVAILABLE_MIN_RATIO * 100)}%)`,
		);
	}
	if (freeDiskGiB !== null && freeDiskGiB < minFreeDiskGiB) {
		failures.push(`여유 디스크 ${freeDiskGiB.toFixed(1)}GiB (기준 ${minFreeDiskGiB}GiB)`);
	}
	if (probe.freeDiskRatio !== null && probe.freeDiskRatio < DISK_MIN_FREE_RATIO) {
		failures.push(
			`여유 디스크 ${Math.floor(probe.freeDiskRatio * 100)}% (기준 ${Math.floor(DISK_MIN_FREE_RATIO * 100)}%)`,
		);
	}
	if (activeWorkers >= maxWorkers) failures.push(`activeWorkers ${activeWorkers}/${maxWorkers}`);

	return {
		reachableMapped: true,
		eval: {
			host,
			passed: failures.length === 0,
			score,
			weight,
			activeWorkers,
			freeMemGiB,
			repo,
			...(failures.length === 0 ? {} : { reason: `${host}: ${failures.join("; ")}` }),
		},
	};
}

export function compareCandidates(a: CandidateEval, b: CandidateEval): number {
	return (
		(b.score ?? Number.NEGATIVE_INFINITY) - (a.score ?? Number.NEGATIVE_INFINITY) ||
		b.weight - a.weight ||
		a.activeWorkers - b.activeWorkers ||
		(b.freeMemGiB ?? Number.NEGATIVE_INFINITY) - (a.freeMemGiB ?? Number.NEGATIVE_INFINITY) ||
		a.host.localeCompare(b.host)
	);
}

export async function evaluateLocal(
	input: Pick<PickLaneHostInput, "hostLoad" | "diskHeadroom" | "hostSessions" | "localActiveWorkers">,
	diskPath: string,
	localPenalty: number,
	repo: string,
): Promise<CandidateEval> {
	const measure = () =>
		startCapacity(input.hostLoad, [(input.diskHeadroom ?? diskHeadroom)(diskPath)], input.hostSessions);
	let cap = measure();
	// The child kept ready for a conversation must not cost a delegated run its place: end it, then measure once more.
	if ((cap.sessionFull === true || cap.memoryLow === true) && (await input.hostSessions?.releaseStandby?.()) === true)
		cap = measure();
	const freeMemGiB = localFreeMemGiB(input.hostLoad);
	const activeWorkers = input.localActiveWorkers ?? 0;
	return {
		host: "local",
		passed: cap.refusals.length === 0,
		score: scoreHost({
			freeMemGiB: freeMemGiB ?? 0,
			activeWorkers,
			load15: (input.hostLoad?.loadavg ?? loadavg)()[2] ?? 0,
			cpus: Math.max(1, (input.hostLoad?.cpuCount ?? (() => cpus().length))()),
			weight: 0,
			isLocal: true,
			localPenalty,
		}),
		weight: 0,
		activeWorkers,
		freeMemGiB,
		repo,
		...(cap.refusals.length === 0 ? {} : { reason: `local: ${cap.refusals.join("; ")}` }),
	};
}

/**
 * Auto-selects the host (`local` or a pooled `dispatchHosts` key) and its mapped repo path for a remote lane QA run:
 * every pool-enabled host with a repo mapping is probed and scored against the local candidate.
 */
export async function pickLaneHost(input: PickLaneHostInput): Promise<PickLaneHostResult> {
	const { specRepo, dispatchPool, dispatchHosts, lanesLand } = input;
	const localPenalty = dispatchPool?.localPenalty ?? DEFAULT_LOCAL_PENALTY;
	const timeoutMs = dispatchPool?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const ttlMs = dispatchPool?.probeTtlMs ?? DEFAULT_PROBE_TTL_MS;
	const candidates: CandidateEval[] = [];
	const toProbe: Array<{ host: string; entry: DispatchHostConfig; repo: string }> = [];

	for (const [host, entry] of Object.entries(dispatchHosts ?? {})) {
		if (entry.pool?.enabled !== true) continue;
		const weight = entry.pool.weight ?? 0;
		const mappedRepo = resolveRemoteRepo(specRepo, host, entry, lanesLand);
		if (mappedRepo === undefined) {
			candidates.push({
				host,
				passed: false,
				weight,
				activeWorkers: 0,
				freeMemGiB: null,
				reason: `${host}: 저장소 매핑 없음`,
			});
			continue;
		}
		toProbe.push({ host, entry, repo: mappedRepo });
	}

	const cache = input.probeCache ?? defaultRemoteProbeCache;
	const probes = await cache.probeMany(
		toProbe.map((item) => [item.host, item.entry] as const),
		{
			timeoutMs,
			ttlMs,
			...(input.run === undefined ? {} : { run: input.run }),
			...(input.now === undefined ? {} : { now: input.now }),
		},
	);

	const reachableMappedRemotes: CandidateEval[] = [];
	for (const item of toProbe) {
		const res = evaluateRemote(item.host, item.entry, item.repo, probes.get(item.host), localPenalty);
		candidates.push(res.eval);
		if (res.reachableMapped) reachableMappedRemotes.push(res.eval);
	}

	const localActive = input.localActiveWorkers ?? 0;
	if (!input.localRunnable)
		candidates.push(refusedEval("local", 0, localActive, specRepo, "local: 로컬 워커 런타임 없음"));
	else candidates.push(await evaluateLocal(input, dirname(specRepo), localPenalty, specRepo));

	const passing = candidates.filter((candidate) => candidate.passed).sort(compareCandidates);
	const winner = passing[0];
	if (winner !== undefined) {
		return {
			kind: "picked",
			host: winner.host === "local" ? null : winner.host,
			repo: winner.repo ?? specRepo,
			reason: `auto:${winner.host}(score=${winner.score?.toFixed(1) ?? "0"})`,
			...(winner.score === undefined ? {} : { score: winner.score }),
			auto: true,
			candidates,
		};
	}

	const bestRemote = reachableMappedRemotes.sort(compareCandidates)[0];
	const reasons = candidates
		.map((candidate) => candidate.reason)
		.filter((reason): reason is string => reason !== undefined);
	return {
		kind: "refused",
		reasons: reasons.length > 0 ? reasons : ["사용 가능한 호스트 없음"],
		candidates,
		fallback:
			bestRemote !== undefined
				? { host: bestRemote.host, repo: bestRemote.repo ?? specRepo }
				: { host: null, repo: specRepo },
	};
}
