import type { DispatchHostConfig } from "../config-dispatch-hosts";
import { dispatchEnv, type ProcessRunner, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import { redactThenClip } from "../redact";
import { type BrowserBreakdown, parseBrowserPs, parseMemoryPressure } from "./host-signals";

export const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
export const DEFAULT_PROBE_TTL_MS = 20_000;
export const DEFAULT_MIN_FREE_MEM_GIB = 4;
export const DEFAULT_MIN_FREE_DISK_GIB = 10;
export const DEFAULT_MAX_WORKERS = 3;
export const GIB = 1024 ** 3;

/** Snapshot of one remote dispatch host's memory, CPU load, disk headroom, active worker units and omp RPC sessions. */
export interface RemoteHostProbe {
	host: string;
	ssh: string;
	reachable: boolean;
	probedAt: number;
	freeMemBytes: number | null;
	totalMemBytes: number | null;
	freeMemRatio: number | null;
	load15: number | null;
	cpus: number | null;
	freeDiskBytes: number | null;
	totalDiskBytes: number | null;
	freeDiskRatio: number | null;
	activeWorkers: number;
	/** 1/5-minute load averages (`null` when the remote sent only the legacy single-number `LOAD`). */
	load1: number | null;
	load5: number | null;
	swapTotalMb: number | null;
	swapUsedMb: number | null;
	pressure?: "normal" | "some" | "full";
	browsers?: BrowserBreakdown;
	/** Running `omp --mode rpc`/`rpc-ui` sessions (`null` when the remote sent no `SESSIONS` line). */
	ompSessions: number | null;
	error?: string;
}

export interface RemoteProbeOptions {
	timeoutMs?: number;
	ttlMs?: number;
	run?: ProcessRunner;
	now?: () => number;
}

export interface RemoteProbeCache {
	probeHost(
		host: string,
		entry: Pick<DispatchHostConfig, "ssh" | "workDir">,
		opts?: RemoteProbeOptions,
	): Promise<RemoteHostProbe>;
	probeMany(
		entries: ReadonlyArray<readonly [string, Pick<DispatchHostConfig, "ssh" | "workDir">]>,
		opts?: RemoteProbeOptions,
	): Promise<Map<string, RemoteHostProbe>>;
	noteWorkerStarted(host: string): void;
	/** Optimistic reservation for a worker the probe cannot see yet (a simple (`omp -p`) run, or a [TASK] pick awaiting start): counted in `activeWorkers` until `noteInflightEnded`. */
	noteInflightStarted(host: string): void;
	noteInflightEnded(host: string): void;
	/** In-flight reservations for `host` (picked but not started yet). */
	inflightCount(host: string): number;
	clear(): void;
}

/** Single-shot remote bash script reading `/proc/meminfo`, `/proc/loadavg`, `/proc/pressure/memory`, `nproc`, `df`,
 * browser processes and running `omp --mode rpc`/`rpc-ui` sessions, plus active `jabbu-w-*` task and `jabbu-lane-*`
 * lane units. */
export function buildRemoteProbeScript(workDir?: string): string {
	const qWork = remoteShellQuote(workDir ?? "");
	return [
		`RAW=${qWork}`,
		`case "$RAW" in ""|"~") WD="$HOME" ;; "~/"*) WD="$HOME/\${RAW#"~/"}" ;; *) WD="$RAW" ;; esac`,
		'[ -d "$WD" ] || WD="$HOME"',
		"awk '/^(MemTotal|MemAvailable|MemFree|Buffers|Cached|SwapTotal|SwapFree):/{printf \"MEM %s %s\\n\",$1,$2}' /proc/meminfo 2>/dev/null || true",
		"awk '{printf \"LOAD %s\\n\",$3}' /proc/loadavg 2>/dev/null || true",
		"awk '{printf \"LAVG %s %s %s\\n\",$1,$2,$3}' /proc/loadavg 2>/dev/null || true",
		"awk '{printf \"PRESS %s\\n\",$0}' /proc/pressure/memory 2>/dev/null || true",
		'printf "CPUS %s\\n" "$(nproc 2>/dev/null || echo 1)"',
		'df -P -B1 "$WD" 2>/dev/null | awk \'NR==2{printf "DISK %s %s\\n",$4,$2}\' || true',
		"WORKERS=$(systemctl --user list-units 'jabbu-w-*' 'jabbu-lane-*' --state=active --no-legend 2>/dev/null | awk 'NF>0{c++} END{print c+0}')",
		`printf "WORKERS %s\\n" "\${WORKERS:-0}"`,
		"ps -eo rss=,comm=,args= 2>/dev/null | awk 'NF>0{printf \"B %s\\n\",$0}' || true",
		'printf "BEND\\n"',
		'SESSIONS=$(ps -eo args= 2>/dev/null | awk \'{n=split($0,t," "); omp=0; mode=0; for(i=1;i<=n;i++){a=t[i]; sub(/.*\\//,"",a); if(a=="omp")omp=1; if(t[i]=="--mode" && (t[i+1]=="rpc" || t[i+1]=="rpc-ui"))mode=1} if(omp==1 && mode==1)c++} END{print c+0}\')',
		`printf "SESSIONS %s\\n" "\${SESSIONS:-0}"`,
	].join("\n");
}

function emptyProbe(host: string, ssh: string, probedAt: number, error?: string): RemoteHostProbe {
	return {
		host,
		ssh,
		reachable: false,
		probedAt,
		freeMemBytes: null,
		totalMemBytes: null,
		freeMemRatio: null,
		load15: null,
		cpus: null,
		freeDiskBytes: null,
		totalDiskBytes: null,
		freeDiskRatio: null,
		activeWorkers: 0,
		load1: null,
		load5: null,
		swapTotalMb: null,
		swapUsedMb: null,
		ompSessions: null,
		...(error === undefined ? {} : { error }),
	};
}

/** Parses stdout emitted by {@link buildRemoteProbeScript} into a {@link RemoteHostProbe}. */
export function parseRemoteProbeOutput(host: string, ssh: string, stdout: string, probedAt: number): RemoteHostProbe {
	const mem = new Map<string, number>();
	let load15: number | null = null;
	let load1: number | null = null;
	let load5: number | null = null;
	let cpus: number | null = null;
	let freeDiskBytes: number | null = null;
	let totalDiskBytes: number | null = null;
	let freeDiskRatio: number | null = null;
	let activeWorkers = 0;
	let swapTotalMb: number | null = null;
	let swapUsedMb: number | null = null;
	let ompSessions: number | null = null;
	let pressureText = "";
	const browserLines: string[] = [];
	let sawBrowsers = false;

	for (const rawLine of stdout.split("\n")) {
		const line = rawLine.trim();
		if (line === "") continue;
		const parts = line.split(/\s+/);
		const tag = parts[0];
		if (tag === "MEM" && parts.length >= 3) {
			const name = (parts[1] ?? "").replace(/:$/, "");
			const kb = Number(parts[2]);
			if (name !== "" && Number.isFinite(kb) && kb >= 0) mem.set(name, kb);
		} else if (tag === "LOAD" && parts.length >= 2) {
			const val = Number(parts[1]);
			if (Number.isFinite(val) && val >= 0) load15 = val;
		} else if (tag === "LAVG" && parts.length >= 4) {
			const l1 = Number(parts[1]);
			const l5 = Number(parts[2]);
			const l15 = Number(parts[3]);
			if ([l1, l5, l15].every((v) => Number.isFinite(v) && v >= 0)) {
				load1 = l1;
				load5 = l5;
				load15 = l15;
			}
		} else if (tag === "PRESS" && parts.length >= 2) {
			pressureText += `${line.slice("PRESS".length + 1)}\n`;
		} else if (tag === "CPUS" && parts.length >= 2) {
			const val = Number.parseInt(parts[1] ?? "", 10);
			if (Number.isInteger(val) && val >= 1) cpus = val;
		} else if (tag === "DISK" && parts.length >= 3) {
			const avail = Number(parts[1]);
			const total = Number(parts[2]);
			if (Number.isFinite(avail) && Number.isFinite(total) && avail >= 0 && total > 0) {
				freeDiskBytes = Math.min(total, avail);
				totalDiskBytes = total;
				freeDiskRatio = Math.min(1, Math.max(0, freeDiskBytes / total));
			}
		} else if (tag === "WORKERS" && parts.length >= 2) {
			const count = Number.parseInt(parts[1] ?? "", 10);
			if (Number.isInteger(count) && count >= 0) activeWorkers = count;
		} else if (tag === "B" && parts.length >= 2) {
			browserLines.push(line.slice("B".length + 1));
		} else if (tag === "BEND") {
			sawBrowsers = true;
		} else if (tag === "SESSIONS" && parts.length >= 2) {
			const count = Number.parseInt(parts[1] ?? "", 10);
			if (Number.isInteger(count) && count >= 0) ompSessions = count;
		}
	}

	const totalKb = mem.get("MemTotal");
	const hasFallbackMem = mem.has("MemFree") || mem.has("Buffers") || mem.has("Cached");
	const availKb =
		mem.get("MemAvailable") ??
		(hasFallbackMem ? (mem.get("MemFree") ?? 0) + (mem.get("Buffers") ?? 0) + (mem.get("Cached") ?? 0) : undefined);

	let freeMemBytes: number | null = null;
	let totalMemBytes: number | null = null;
	let freeMemRatio: number | null = null;
	if (totalKb !== undefined && totalKb > 0 && availKb !== undefined) {
		const clampedAvail = Math.min(totalKb, Math.max(0, availKb));
		freeMemBytes = clampedAvail * 1024;
		totalMemBytes = totalKb * 1024;
		freeMemRatio = clampedAvail / totalKb;
	}

	const swapTotalKb = mem.get("SwapTotal");
	if (swapTotalKb !== undefined && swapTotalKb > 0) {
		swapTotalMb = Math.round(swapTotalKb / 1024);
		const swapFreeKb = mem.get("SwapFree");
		if (swapFreeKb !== undefined) {
			swapUsedMb = Math.round((swapTotalKb - Math.min(swapTotalKb, Math.max(0, swapFreeKb))) / 1024);
		}
	}
	const pressure = pressureText === "" ? undefined : parseMemoryPressure(pressureText);
	const browsers = sawBrowsers ? parseBrowserPs(browserLines.join("\n")) : undefined;

	if (freeMemBytes === null && cpus === null) {
		return emptyProbe(host, ssh, probedAt, "probe parse failed");
	}
	return {
		host,
		ssh,
		reachable: true,
		probedAt,
		freeMemBytes,
		totalMemBytes,
		freeMemRatio,
		load15,
		cpus,
		freeDiskBytes,
		totalDiskBytes,
		freeDiskRatio,
		activeWorkers,
		load1,
		load5,
		swapTotalMb,
		swapUsedMb,
		...(pressure === undefined ? {} : { pressure }),
		...(browsers === undefined ? {} : { browsers }),
		ompSessions,
	};
}

/** Runs one SSH resource probe against `entry`; returns `reachable: false` instead of throwing on failure/timeout. */
export async function probeRemoteHost(
	host: string,
	entry: Pick<DispatchHostConfig, "ssh" | "workDir">,
	opts: Omit<RemoteProbeOptions, "ttlMs"> = {},
): Promise<RemoteHostProbe> {
	const now = opts.now ?? Date.now;
	if (entry.ssh.startsWith("-")) return emptyProbe(host, entry.ssh, now(), "unsafe ssh target");
	const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const connectSec = Math.max(1, Math.ceil(timeoutMs / 1000));
	const argv = [
		"ssh",
		"-o",
		"BatchMode=yes",
		"-o",
		`ConnectTimeout=${connectSec}`,
		"--",
		entry.ssh,
		"bash",
		"-lc",
		remoteShellQuote(buildRemoteProbeScript(entry.workDir)),
	];
	try {
		const res = await (opts.run ?? realProcessRunner)(argv, { timeoutMs, env: dispatchEnv(process.env) });
		const probedAt = now();
		if (res.timedOut) return emptyProbe(host, entry.ssh, probedAt, "timed out");
		if (res.code !== 0) {
			const msg = redactThenClip(res.stderr?.trim() || res.stdout.trim() || `exit ${res.code}`, 160);
			return emptyProbe(host, entry.ssh, probedAt, msg);
		}
		return parseRemoteProbeOutput(host, entry.ssh, res.stdout, probedAt);
	} catch (error) {
		return emptyProbe(
			host,
			entry.ssh,
			now(),
			redactThenClip(error instanceof Error ? error.message : String(error), 160),
		);
	}
}

/** Creates an isolated TTL + inflight-deduped cache with optimistic worker reservation (`noteWorkerStarted`). */
export function createRemoteProbeCache(): RemoteProbeCache {
	const cached = new Map<string, { ssh: string; workDir: string | undefined; probe: RemoteHostProbe }>();
	const inflight = new Map<string, Promise<RemoteHostProbe>>();
	/** Workers in flight per host that the probe cannot see yet — simple (`omp -p`) runs (no task unit) and
	 * [TASK] picks reserved at pick time (not started yet): added to `activeWorkers` on every return (a fresh
	 * probe would otherwise forget them at the TTL boundary). */
	const inflightExtra = new Map<string, number>();

	/** `probe` with this host's in-flight workers counted in `activeWorkers`. */
	const withInflight = (host: string, probe: RemoteHostProbe): RemoteHostProbe => {
		const extra = inflightExtra.get(host) ?? 0;
		return extra === 0 ? probe : { ...probe, activeWorkers: probe.activeWorkers + extra };
	};

	async function probeHost(
		host: string,
		entry: Pick<DispatchHostConfig, "ssh" | "workDir">,
		opts: RemoteProbeOptions = {},
	): Promise<RemoteHostProbe> {
		const ttlMs = opts.ttlMs ?? DEFAULT_PROBE_TTL_MS;
		const now = opts.now ?? Date.now;
		const nowMs = now();
		if (ttlMs > 0) {
			const hit = cached.get(host);
			if (
				hit !== undefined &&
				hit.ssh === entry.ssh &&
				hit.workDir === entry.workDir &&
				nowMs - hit.probe.probedAt >= 0 &&
				nowMs - hit.probe.probedAt < ttlMs
			) {
				return withInflight(host, hit.probe);
			}
		}
		const key = `${host}\0${entry.ssh}\0${entry.workDir ?? ""}`;
		const existing = inflight.get(key);
		if (existing !== undefined) return existing;
		const promise = probeRemoteHost(host, entry, opts)
			.then((probe) => {
				if (ttlMs > 0) cached.set(host, { ssh: entry.ssh, workDir: entry.workDir, probe });
				return withInflight(host, probe);
			})
			.finally(() => {
				if (inflight.get(key) === promise) inflight.delete(key);
			});
		inflight.set(key, promise);
		return promise;
	}

	async function probeMany(
		entries: ReadonlyArray<readonly [string, Pick<DispatchHostConfig, "ssh" | "workDir">]>,
		opts: RemoteProbeOptions = {},
	): Promise<Map<string, RemoteHostProbe>> {
		return new Map(
			await Promise.all(entries.map(async ([host, entry]) => [host, await probeHost(host, entry, opts)] as const)),
		);
	}

	function noteWorkerStarted(host: string): void {
		const hit = cached.get(host);
		if (hit?.probe.reachable)
			cached.set(host, { ...hit, probe: { ...hit.probe, activeWorkers: hit.probe.activeWorkers + 1 } });
	}

	function noteInflightStarted(host: string): void {
		inflightExtra.set(host, (inflightExtra.get(host) ?? 0) + 1);
	}

	function noteInflightEnded(host: string): void {
		const next = (inflightExtra.get(host) ?? 0) - 1;
		if (next <= 0) inflightExtra.delete(host);
		else inflightExtra.set(host, next);
	}
	function inflightCount(host: string): number {
		return inflightExtra.get(host) ?? 0;
	}

	function clear(): void {
		cached.clear();
		inflight.clear();
		inflightExtra.clear();
	}

	return { probeHost, probeMany, noteWorkerStarted, noteInflightStarted, noteInflightEnded, inflightCount, clear };
}

export const defaultRemoteProbeCache = createRemoteProbeCache();
