import type { Database } from "bun:sqlite";
import { cpus, loadavg } from "node:os";
import type { DispatchHostConfig, DispatchPoolConfig } from "../config-dispatch-hosts";
import type { ProcessRunner } from "../dispatch/omp";
import type { HostHealth } from "../ops/host-health";
import { type BrowserBreakdown, cpuPctOf, readBrowserBreakdown, readMemoryPressure } from "../ops/host-signals";
import {
	DEFAULT_MAX_WORKERS,
	DEFAULT_PROBE_TIMEOUT_MS,
	defaultRemoteProbeCache,
	GIB,
	type RemoteHostProbe,
	type RemoteProbeCache,
} from "../ops/remote-capacity";
import { diskHeadroom } from "../turn/host-resources";
import { DEFAULT_HOST_SESSION_CEILING, ompRpcSessions } from "../turn/host-sessions";
import { type HostMetricsBodyView, readMeminfo, round2 } from "./host-metrics";
import { withPoolHealth } from "./pool-health";
import { type Section, section } from "./section";
import { sectionCache } from "./section-cache";

export const POOL_CACHE_TTL_MS = 20_000;

export interface PoolNodeInfo {
	host: string;
	/** Display name of the local node (`dispatchPool.localLabel`); remote nodes have none. */
	label?: string;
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
	load1: number | null;
	load5: number | null;
	cpuPct: number | null;
	swapTotalMb: number | null;
	swapUsedMb: number | null;
	pressure?: "normal" | "some" | "full";
	browsers?: BrowserBreakdown;
	/** Host-metrics view for the live-rail card; mapped server-side so shipped code reuses {@link renderHostMetricsBody}. */
	hm?: HostMetricsBodyView;
	/** Running `omp --mode rpc`/`rpc-ui` sessions (`null` when unknown). */
	ompSessions: number | null;
	/** Light host check of a reachable `ssh-omp` node (omp, systemd-run, work directory, profile). */
	health?: Pick<HostHealth, "checkedAt" | "ok" | "problems" | "ompVersion">;
	error?: string;
}

export interface DispatchPoolInfo {
	defaultAuto: boolean;
	nodes: PoolNodeInfo[];
}

/** One section cache per probe TTL: `probeTtlMs` is read per snapshot, and a cache built with one TTL cannot
 * serve another. `probeTtlMs: 0` never reaches a cache (every read re-probes). */
const sectionCaches = new Map<number, ReturnType<typeof sectionCache<DispatchPoolInfo>>>();
const sectionCacheFor = (ttlMs: number): ReturnType<typeof sectionCache<DispatchPoolInfo>> => {
	const found = sectionCaches.get(ttlMs);
	if (found !== undefined) return found;
	const created = sectionCache<DispatchPoolInfo>(ttlMs);
	sectionCaches.set(ttlMs, created);
	return created;
};

/** Test seam: clears cached pool probes between dashboard tests. */
export const clearDispatchPoolCache = (): void => {
	for (const entry of sectionCaches.values()) entry.clear();
	// The pool probes through the shared probe cache (r57 F2), so its answers must go too.
	defaultRemoteProbeCache.clear();
};

const round1 = (value: number): number => Math.round(value * 10) / 10;

/** Maps a pool node's probe fields into the live-rail host-metrics view (`hm`). */
const hmOf = (n: PoolNodeInfo): HostMetricsBodyView => ({
	cpuCores: n.cpus ?? 0,
	load1: n.load1 ?? 0,
	load5: n.load5 ?? 0,
	load15: n.load15 ?? 0,
	cpuPct: n.cpuPct ?? 0,
	memTotalMb: Math.round((n.totalMemGiB ?? 0) * 1024),
	memAvailMb: Math.round((n.freeMemGiB ?? 0) * 1024),
	memUsedPct: n.memUsedPct ?? 0,
	memAvailPct: 100 - (n.memUsedPct ?? 0),
	swapTotalMb: n.swapTotalMb ?? 0,
	swapUsedMb: n.swapUsedMb ?? 0,
	...(n.pressure === undefined ? {} : { pressure: n.pressure }),
	...(n.browsers === undefined ? {} : { browsers: n.browsers }),
});

const isPoolHost = (entry: DispatchHostConfig): boolean => entry.pool?.enabled === true || entry.runtime === "ssh-omp";

/** Whether multi-node pool metrics should be probed and rendered for this config. */
export function hasPoolView(
	config: { dispatchPool?: DispatchPoolConfig; dispatchHosts?: Record<string, DispatchHostConfig> } | undefined,
): boolean {
	return config?.dispatchPool !== undefined || Object.values(config?.dispatchHosts ?? {}).some(isPoolHost);
}

/** Counts open local `[TASK]` rows from a readonly database handle (0 when unavailable). */
function countLocalActiveTasks(db: Database | undefined): number {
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

/** Working lanes per host: `local` counts lanes without `meta.host`, `byHost` the remote lanes of each host. */
export interface LaneWorkerCounts {
	local: number;
	byHost: Record<string, number>;
}

const NO_LANES: LaneWorkerCounts = { local: 0, byHost: {} };

/** Counts `working` lanes by their `meta.host` from a readonly database handle; an unreadable or old ledger counts none. */
export function countLanesByHost(db: Database | undefined): LaneWorkerCounts {
	if (db === undefined) return NO_LANES;
	try {
		const rows = db
			.query<{ n: number; host: unknown }, []>(
				"SELECT COUNT(*) AS n, CASE WHEN json_valid(meta) THEN json_extract(meta, '$.host') END AS host FROM lanes WHERE status = 'working' GROUP BY host",
			)
			.all();
		const counts: LaneWorkerCounts = { local: 0, byHost: {} };
		for (const row of rows) {
			// A host that is not text is a corrupt meta: it counts nowhere, not on local.
			if (typeof row.host === "string" && row.host !== "") counts.byHost[row.host] = row.n;
			else if (row.host === null || row.host === "") counts.local += row.n;
		}
		return counts;
	} catch {
		// catch-ok: older or test DB without lanes table reports no lane workers
		return NO_LANES;
	}
}

async function buildLocalNode(
	run: ProcessRunner,
	homeDir: string,
	localActiveWorkers: number,
	hostSessionCeiling: number | undefined,
	localPenalty: number,
	localLabel: string | undefined,
): Promise<PoolNodeInfo> {
	const mem = readMeminfo();
	const disk = diskHeadroom(homeDir);
	const cpuCount = Math.max(1, cpus().length || 1);
	const [l1 = 0, l5 = 0, l15 = 0] = loadavg();
	const pressure = readMemoryPressure();
	const browsers = await readBrowserBreakdown(run);
	const node: PoolNodeInfo = {
		host: "local",
		...(localLabel === undefined ? {} : { label: localLabel }),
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
		load1: round2(l1),
		load5: round2(l5),
		cpuPct: cpuPctOf(l1, cpuCount),
		swapTotalMb: mem.swapTotalMb,
		swapUsedMb: mem.swapUsedMb,
		...(pressure === undefined ? {} : { pressure }),
		browsers,
		ompSessions: ompRpcSessions() ?? null,
	};
	return { ...node, hm: hmOf(node) };
}

function toRemotePoolNode(host: string, entry: DispatchHostConfig, probe: RemoteHostProbe): PoolNodeInfo {
	const node: PoolNodeInfo = {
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
		load1: probe.load1 === null ? null : round2(probe.load1),
		load5: probe.load5 === null ? null : round2(probe.load5),
		cpuPct: probe.load1 !== null && probe.cpus !== null && probe.cpus >= 1 ? cpuPctOf(probe.load1, probe.cpus) : null,
		swapTotalMb: probe.swapTotalMb,
		swapUsedMb: probe.swapUsedMb,
		...(probe.pressure === undefined ? {} : { pressure: probe.pressure }),
		...(probe.browsers === undefined ? {} : { browsers: probe.browsers }),
		ompSessions: probe.ompSessions,
		...(probe.error === undefined ? {} : { error: probe.error }),
	};
	// A partial probe must not render as an idle host: `hmOf` fills the missing fields with 0 ("0.00 / 4코어 · 0%",
	// "100% 여유", "가용 0.0 GB"), so only a probe with load, cpu count and memory all present gets `hm`; the live
	// rail then falls through to its "리소스 데이터 없음" branch instead.
	const hasMetrics = probe.load1 !== null && probe.cpus !== null && probe.freeMemBytes !== null;
	return hasMetrics ? { ...node, hm: hmOf(node) } : node;
}

/** Reads local + remote pool node capacity (probe-TTL cache for SSH probes, fresh local worker counts from the ledger).
 * Remote workers — task units and lane units alike — come from the probe, so a lane shows within one probe TTL. */
export async function readDispatchPool(
	config: {
		dispatchPool?: DispatchPoolConfig;
		dispatchHosts?: Record<string, DispatchHostConfig>;
		hostSessionCeiling?: number;
	},
	run: ProcessRunner,
	now: () => number,
	homeDir: string,
	db: Database | undefined,
	/** Shared probe cache (default {@link defaultRemoteProbeCache}): the picker's optimistic simple-run counts ride
	 * along, so the pool card and the picker see the same `activeWorkers`. */
	probeCache: RemoteProbeCache = defaultRemoteProbeCache,
): Promise<Section<DispatchPoolInfo>> {
	// Local workers are fresh per call; the probe already counts remote lane units, so only the local lane count
	// is added here — adding the remote ledger count again would count every remote lane twice.
	const laneWorkers = countLanesByHost(db);
	const localWorkers = countLocalActiveTasks(db) + laneWorkers.local;
	const remoteEntries = Object.entries(config.dispatchHosts ?? {}).filter(([, entry]) => isPoolHost(entry));
	const cacheKey = `${homeDir}|${JSON.stringify(remoteEntries)}`;
	const timeoutMs = config.dispatchPool?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const ttlMs = config.dispatchPool?.probeTtlMs ?? POOL_CACHE_TTL_MS;
	const localPenalty = config.dispatchPool?.localPenalty ?? 20;
	const localLabel = config.dispatchPool?.localLabel;
	const build = async (): Promise<Section<DispatchPoolInfo>> => {
		const local = await buildLocalNode(run, homeDir, localWorkers, config.hostSessionCeiling, localPenalty, localLabel);
		const probes = await probeCache.probeMany(
			remoteEntries.map(([host, entry]) => [host, entry] as const),
			{ timeoutMs, ttlMs, run, now },
		);
		const remotes = await Promise.all(
			remoteEntries.map(async ([host, entry]) =>
				toRemotePoolNode(
					host,
					entry,
					probes.get(host) ?? (await probeCache.probeHost(host, entry, { timeoutMs, ttlMs, run, now })),
				),
			),
		);
		return {
			ok: true as const,
			defaultAuto: config.dispatchPool?.defaultAuto === true,
			nodes: [local, ...(await withPoolHealth(remoteEntries, remotes, config.dispatchPool, run, now))],
		};
	};
	// `probeTtlMs: 0` means probe on every read, like the picker's `ttlMs > 0` branch.
	const pooled = ttlMs === 0 ? await section(build) : await sectionCacheFor(ttlMs).read(cacheKey, now, build);
	if (!pooled.ok) return pooled;
	return {
		ok: true,
		defaultAuto: config.dispatchPool?.defaultAuto === true,
		nodes: pooled.nodes.map((node) =>
			node.host === "local"
				? {
						...node,
						activeWorkers: localWorkers,
						maxWorkers: config.hostSessionCeiling ?? DEFAULT_HOST_SESSION_CEILING,
						weight: -localPenalty,
					}
				: node,
		),
	};
}
