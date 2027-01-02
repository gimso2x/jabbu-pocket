import { readFileSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import type { ProcessRunner } from "../omp/process-runner-types";
import {
	type BrowserBreakdown,
	cpuPctOf,
	readBrowserBreakdown,
	readMemoryPressure,
	ZERO_BROWSERS,
} from "./host-signals";
import type { Section } from "./section";
import { sectionCache } from "./section-cache";

/** Cache lifetime for local host CPU/memory/browser probes. */
export const HOST_METRICS_TTL_MS = 30_000;

export interface HostMetricsInfo {
	cpuCores: number;
	load1: number;
	load5: number;
	load15: number;
	cpuPct: number;
	memTotalMb: number;
	memAvailMb: number;
	memUsedPct: number;
	memAvailPct: number;
	swapTotalMb: number;
	swapUsedMb: number;
	pressure?: "normal" | "some" | "full";
	browsers: BrowserBreakdown;
}

/** Pool nodes map their probe fields into this view (`hm`), so browsers may be unknown. */
export type HostMetricsBodyView = Omit<HostMetricsInfo, "browsers"> & { browsers?: BrowserBreakdown };

export interface HostMetricsOptions {
	platform?: NodeJS.Platform;
	meminfoPath?: string;
	pressurePath?: string;
	cpus?: () => number;
	loadavg?: () => [number, number, number];
	totalmem?: () => number;
	freemem?: () => number;
	cacheKey?: string;
}

/** Parses `/proc/meminfo` (kB values) into rounded MiB and availability/usage percentages. */
export function parseMeminfo(
	text: string,
):
	| Pick<HostMetricsInfo, "memTotalMb" | "memAvailMb" | "memUsedPct" | "memAvailPct" | "swapTotalMb" | "swapUsedMb">
	| undefined {
	const vals: Record<string, number> = {};
	for (const line of text.split("\n")) {
		const m = /^([A-Za-z0-9_()]+):\s+(\d+)/.exec(line.trim());
		if (m?.[1] !== undefined && m[2] !== undefined) vals[m[1]] = Number(m[2]);
	}
	const totalKb = vals.MemTotal;
	if (totalKb === undefined || !Number.isFinite(totalKb) || totalKb <= 0) return undefined;
	const rawAvailKb = vals.MemAvailable ?? (vals.MemFree ?? 0) + (vals.Buffers ?? 0) + (vals.Cached ?? 0);
	const availKb = Math.min(totalKb, Math.max(0, rawAvailKb));
	const memTotalMb = Math.round(totalKb / 1024);
	const memAvailMb = Math.round(availKb / 1024);
	const memAvailPct = Math.min(100, Math.max(0, Math.round((availKb / totalKb) * 100)));
	const memUsedPct = 100 - memAvailPct;
	const swapTotalKb = Math.max(0, vals.SwapTotal ?? 0);
	const swapFreeKb = Math.min(swapTotalKb, Math.max(0, vals.SwapFree ?? swapTotalKb));
	return {
		memTotalMb,
		memAvailMb,
		memUsedPct,
		memAvailPct,
		swapTotalMb: Math.round(swapTotalKb / 1024),
		swapUsedMb: Math.round((swapTotalKb - swapFreeKb) / 1024),
	};
}

const cache = sectionCache<HostMetricsInfo>(HOST_METRICS_TTL_MS);

/** Test seam: the module-level cache (shared TTL, real clock) would carry one test's metrics into the next, so tests drop it. */
export const clearHostMetricsCache = (): void => cache.clear();

export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Reads memory/swap from `/proc/meminfo` (skipped on win32), falling back to `os.totalmem/freemem`. */
export function readMeminfo(opts?: HostMetricsOptions): NonNullable<ReturnType<typeof parseMeminfo>> {
	let mem: ReturnType<typeof parseMeminfo>;
	if ((opts?.platform ?? process.platform) !== "win32") {
		try {
			mem = parseMeminfo(readFileSync(opts?.meminfoPath ?? "/proc/meminfo", "utf8"));
		} catch {
			mem = undefined;
		}
	}
	if (mem !== undefined) return mem;
	const tot = Math.max(1024, opts?.totalmem ? opts.totalmem() : totalmem());
	const free = Math.min(tot, Math.max(0, opts?.freemem ? opts.freemem() : freemem()));
	const memAvailPct = Math.min(100, Math.max(0, Math.round((free / tot) * 100)));
	return {
		memTotalMb: Math.round(tot / 1_048_576),
		memAvailMb: Math.round(free / 1_048_576),
		memUsedPct: 100 - memAvailPct,
		memAvailPct,
		swapTotalMb: 0,
		swapUsedMb: 0,
	};
}

/** Reads CPU load, memory/swap/pressure, and browser process RSS on the local host, uncached. */
export async function collectHostMetrics(run: ProcessRunner, opts?: HostMetricsOptions): Promise<HostMetricsInfo> {
	const platform = opts?.platform ?? process.platform;
	const cpuCores = Math.max(1, opts?.cpus ? opts.cpus() : cpus().length || 1);
	const [l1 = 0, l5 = 0, l15 = 0] = opts?.loadavg ? opts.loadavg() : loadavg();
	const pressure = platform === "win32" ? undefined : readMemoryPressure(opts?.pressurePath);
	const browsers = platform === "win32" ? { ...ZERO_BROWSERS } : await readBrowserBreakdown(run);
	return {
		cpuCores,
		load1: round2(l1),
		load5: round2(l5),
		load15: round2(l15),
		cpuPct: cpuPctOf(l1, cpuCores),
		...readMeminfo(opts),
		...(pressure === undefined ? {} : { pressure }),
		browsers,
	};
}

/** {@link collectHostMetrics} behind a 30s cache. Never throws. */
export function readHostMetrics(
	run: ProcessRunner,
	now: () => number,
	opts?: HostMetricsOptions,
): Promise<Section<HostMetricsInfo>> {
	return cache.read(opts?.cacheKey ?? "local", now, async () => ({
		ok: true,
		...(await collectHostMetrics(run, opts)),
	}));
}
