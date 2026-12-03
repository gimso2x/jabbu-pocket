import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import type { DispatchHostConfig, DispatchPoolConfig } from "../config-dispatch-hosts";
import type { ProcessRunner } from "../dispatch/omp";
import { diskHeadroom } from "../ops/host-resources";
import { DEFAULT_HOST_SESSION_CEILING } from "../ops/host-sessions";
import {
	DEFAULT_MAX_WORKERS,
	DEFAULT_PROBE_TIMEOUT_MS,
	GIB,
	probeRemoteHost,
	type RemoteHostProbe,
} from "../ops/remote-capacity";
import { parseMeminfo } from "./host-metrics";
import { sectionCache } from "./section-cache";
import type { Section } from "./snapshot";

export const POOL_CACHE_TTL_MS = 20_000;

export interface PoolNodeInfo {
	host: string;
	runtime: "local" | "herdr" | "ssh-omp";
	reachable: boolean;
	enabled: boolean;
	weight: number;
	activeWorkers: number;
	maxWorkers: number;
	freeMemGiB: number | null;
	totalMemGiB: number | null;
	memUsedPct: number | null;
	freeDiskGiB: number | null;
	load15: number | null;
	cpus: number | null;
	error?: string;
}

export interface DispatchPoolInfo {
	defaultAuto: boolean;
	nodes: PoolNodeInfo[];
}

const cache = sectionCache<DispatchPoolInfo>(POOL_CACHE_TTL_MS);

/** Test seam: clears cached pool probes between dashboard tests. */
export const clearDispatchPoolCache = (): void => cache.clear();

const round1 = (value: number): number => Math.round(value * 10) / 10;
const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Whether multi-node pool metrics should be probed and rendered for this config. */
export function hasPoolView(
	config: { dispatchPool?: DispatchPoolConfig; dispatchHosts?: Record<string, DispatchHostConfig> } | undefined,
): boolean {
	return (
		config?.dispatchPool !== undefined ||
		Object.values(config?.dispatchHosts ?? {}).some(
			(entry) => entry.pool?.enabled === true || entry.runtime === "ssh-omp",
		)
	);
}

/** Counts open local `[TASK]` rows from a readonly database handle (0 when unavailable). */
export function countLocalActiveTasks(db: Database | undefined): number {
	if (db === undefined) return 0;
	try {
		const row = db
			.query<{ n: number }, []>(
				"SELECT COUNT(*) AS n FROM tasks WHERE host IS NULL AND status IN ('working','blocked')",
			)
			.get();
		return row?.n ?? 0;
	} catch {
		// catch-ok: older or test DB without tasks table reports 0 active local tasks
		return 0;
	}
}

function buildLocalNode(
	homeDir: string,
	localActiveWorkers: number,
	hostSessionCeiling: number | undefined,
	localPenalty: number,
): PoolNodeInfo {
	let mem: ReturnType<typeof parseMeminfo>;
	try {
		mem = parseMeminfo(readFileSync("/proc/meminfo", "utf8"));
	} catch {
		// catch-ok: non-Linux hosts fall back to os.totalmem/freemem
		mem = undefined;
	}
	if (mem === undefined) {
		const tot = Math.max(1024, totalmem());
		const free = Math.min(tot, Math.max(0, freemem()));
		const memAvailPct = Math.min(100, Math.max(0, Math.round((free / tot) * 100)));
		mem = {
			memTotalMb: Math.round(tot / 1_048_576),
			memAvailMb: Math.round(free / 1_048_576),
			memUsedPct: 100 - memAvailPct,
			memAvailPct,
			swapTotalMb: 0,
			swapUsedMb: 0,
		};
	}
	const disk = diskHeadroom(homeDir);
	const cpuCount = Math.max(1, cpus().length || 1);
	const l15 = loadavg()[2] ?? 0;
	return {
		host: "local",
		runtime: "local",
		reachable: true,
		enabled: true,
		weight: -localPenalty,
		activeWorkers: localActiveWorkers,
		maxWorkers: hostSessionCeiling ?? DEFAULT_HOST_SESSION_CEILING,
		freeMemGiB: round1((mem.memAvailMb * 1_048_576) / GIB),
		totalMemGiB: round1((mem.memTotalMb * 1_048_576) / GIB),
		memUsedPct: mem.memUsedPct,
		freeDiskGiB: disk.freeBytes === null ? null : round1(disk.freeBytes / GIB),
		load15: round2(l15),
		cpus: cpuCount,
	};
}

function toRemotePoolNode(host: string, entry: DispatchHostConfig, probe: RemoteHostProbe): PoolNodeInfo {
	return {
		host,
		runtime: entry.runtime === "ssh-omp" ? "ssh-omp" : "herdr",
		reachable: probe.reachable,
		enabled: entry.pool?.enabled ?? false,
		weight: entry.pool?.weight ?? 0,
		activeWorkers: probe.activeWorkers,
		maxWorkers: entry.pool?.maxWorkers ?? DEFAULT_MAX_WORKERS,
		freeMemGiB: probe.freeMemBytes === null ? null : round1(probe.freeMemBytes / GIB),
		totalMemGiB: probe.totalMemBytes === null ? null : round1(probe.totalMemBytes / GIB),
		memUsedPct:
			probe.freeMemRatio === null ? null : Math.min(100, Math.max(0, Math.round((1 - probe.freeMemRatio) * 100))),
		freeDiskGiB: probe.freeDiskBytes === null ? null : round1(probe.freeDiskBytes / GIB),
		load15: probe.load15 === null ? null : round2(probe.load15),
		cpus: probe.cpus,
		...(probe.error === undefined ? {} : { error: probe.error }),
	};
}

/** Reads local + remote pool node capacity (20s cache for SSH probes, fresh local active worker count). */
export async function readDispatchPool(
	config: {
		dispatchPool?: DispatchPoolConfig;
		dispatchHosts?: Record<string, DispatchHostConfig>;
		hostSessionCeiling?: number;
	},
	run: ProcessRunner,
	now: () => number,
	homeDir: string,
	localActiveWorkers: number,
): Promise<Section<DispatchPoolInfo>> {
	const remoteEntries = Object.entries(config.dispatchHosts ?? {}).filter(
		([, entry]) => entry.pool?.enabled === true || entry.runtime === "ssh-omp",
	);
	const cacheKey = `${homeDir}|${JSON.stringify(remoteEntries)}`;
	const timeoutMs = config.dispatchPool?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const localPenalty = config.dispatchPool?.localPenalty ?? 20;
	const section = await cache.read(cacheKey, now, async () => {
		const local = buildLocalNode(homeDir, localActiveWorkers, config.hostSessionCeiling, localPenalty);
		const remotes = await Promise.all(
			remoteEntries.map(async ([host, entry]) =>
				toRemotePoolNode(host, entry, await probeRemoteHost(host, entry, { timeoutMs, run, now })),
			),
		);
		return {
			ok: true as const,
			defaultAuto: config.dispatchPool?.defaultAuto === true,
			nodes: [local, ...remotes],
		};
	});
	if (!section.ok) return section;
	return {
		ok: true,
		defaultAuto: config.dispatchPool?.defaultAuto === true,
		nodes: section.nodes.map((node) =>
			node.host === "local"
				? {
						...node,
						activeWorkers: localActiveWorkers,
						maxWorkers: config.hostSessionCeiling ?? DEFAULT_HOST_SESSION_CEILING,
						weight: -localPenalty,
					}
				: node,
		),
	};
}
