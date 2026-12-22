import { readFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import type { DispatchHostConfig } from "../config-dispatch-hosts";
import {
	DEFAULT_MAX_WORKERS,
	DEFAULT_MIN_FREE_DISK_GIB,
	DEFAULT_MIN_FREE_MEM_GIB,
	GIB,
	type RemoteHostProbe,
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
	reason?: string;
}

/** What the local candidate is measured with. */
interface LocalMeasureInput {
	hostLoad?: Partial<HostLoadReader> | undefined;
	diskHeadroom?: ((path: string) => DiskView) | undefined;
	hostSessions?: SessionCeilingGate | undefined;
}

/** A refused candidate: the early exits (unreachable, unreadable memory) share this shape. */
const refusedEval = (host: string, weight: number, activeWorkers: number, reason: string): CandidateEval => ({
	host,
	passed: false,
	weight,
	activeWorkers,
	freeMemGiB: null,
	reason,
});

export function evaluateRemote(
	host: string,
	entry: DispatchHostConfig,
	probe: RemoteHostProbe | undefined,
	localPenalty: number,
): CandidateEval {
	const weight = entry.pool?.weight ?? 0;
	const maxWorkers = entry.pool?.maxWorkers ?? DEFAULT_MAX_WORKERS;
	const minFreeMemGiB = entry.pool?.minFreeMemGiB ?? DEFAULT_MIN_FREE_MEM_GIB;
	const minFreeDiskGiB = entry.pool?.minFreeDiskGiB ?? DEFAULT_MIN_FREE_DISK_GIB;

	if (probe === undefined || !probe.reachable)
		return refusedEval(host, weight, 0, `${host}: unreachable${probe?.error ? ` (${probe.error})` : ""}`);

	const freeMemGiB = probe.freeMemBytes === null ? null : probe.freeMemBytes / GIB;
	const freeDiskGiB = probe.freeDiskBytes === null ? null : probe.freeDiskBytes / GIB;
	const { activeWorkers } = probe;
	if (freeMemGiB === null || probe.freeMemRatio === null)
		return refusedEval(host, weight, activeWorkers, `${host}: 메모리 조회 실패`);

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
		host,
		passed: failures.length === 0,
		score,
		weight,
		activeWorkers,
		freeMemGiB,
		...(failures.length === 0 ? {} : { reason: `${host}: ${failures.join("; ")}` }),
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
	input: LocalMeasureInput,
	diskPath: string,
	localPenalty: number,
): Promise<CandidateEval> {
	const measure = () =>
		startCapacity(input.hostLoad, [(input.diskHeadroom ?? diskHeadroom)(diskPath)], input.hostSessions);
	let cap = measure();
	// The child kept ready for a conversation must not cost a delegated run its place: end it, then measure once more.
	if ((cap.sessionFull === true || cap.memoryLow === true) && (await input.hostSessions?.releaseStandby?.()) === true)
		cap = measure();
	const freeMemGiB = localFreeMemGiB(input.hostLoad);
	return {
		host: "local",
		passed: cap.refusals.length === 0,
		score: scoreHost({
			freeMemGiB: freeMemGiB ?? 0,
			activeWorkers: 0,
			load15: (input.hostLoad?.loadavg ?? loadavg)()[2] ?? 0,
			cpus: Math.max(1, (input.hostLoad?.cpuCount ?? (() => cpus().length))()),
			weight: 0,
			isLocal: true,
			localPenalty,
		}),
		weight: 0,
		activeWorkers: 0,
		freeMemGiB,
		...(cap.refusals.length === 0 ? {} : { reason: `local: ${cap.refusals.join("; ")}` }),
	};
}
