import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import type { DispatchHostConfig, DispatchPoolConfig } from "../src/config-dispatch-hosts";
import { LIVE_FIELDS, planReload } from "../src/daemon/reload";
import { clearDispatchPoolCache, readDispatchPool } from "../src/dashboard/pool-nodes";
import { clearRemotePeerHealthCache } from "../src/dashboard/remote-peer-health";
import { buildSnapshot, type SnapshotDeps } from "../src/dashboard/snapshot";
import {
	type CandidateEval,
	compareCandidates,
	evaluateLocal,
	evaluateRemote,
	scoreHost,
} from "../src/dispatch/host-picker";
import { sshOmpHostOptions } from "../src/dispatch/ssh-omp-runtime";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { clearHostMetricsCache } from "../src/ops/host-metrics";
import {
	createRemoteProbeCache,
	GIB,
	parseRemoteProbeOutput,
	probeRemoteHost,
	type RemoteHostProbe,
	type RemoteProbeCache,
} from "../src/ops/remote-capacity";
import { openStore } from "../src/store/db";
import type { HostLoadReader } from "../src/turn/host-resources";
import { makeHome, type TestHome } from "./helpers/bot-home";

const NOW = Date.parse("2026-12-03T02:00:00Z");

const meminfoText = (availGiB: number, totalGiB = 24): string =>
	[
		`MemTotal:       ${Math.round((totalGiB * GIB) / 1024)} kB`,
		`MemAvailable:   ${Math.round((availGiB * GIB) / 1024)} kB`,
	].join("\n");

const probeStdout = (opts: {
	freeMemGiB?: number;
	totalMemGiB?: number;
	load15?: number;
	/** 1/5/15-minute loads: absent keeps the legacy single-number `LOAD` (load1/load5 null). */
	lavg?: [number, number, number];
	cpus?: number;
	freeDiskGiB?: number;
	totalDiskGiB?: number;
	workers?: number;
}): string => {
	const totalMemKb = Math.round(((opts.totalMemGiB ?? 24) * GIB) / 1024);
	const availMemKb = Math.round(((opts.freeMemGiB ?? 16) * GIB) / 1024);
	const totalDisk = Math.round((opts.totalDiskGiB ?? 100) * GIB);
	const freeDisk = Math.round((opts.freeDiskGiB ?? 50) * GIB);
	return [
		`MEM MemTotal: ${totalMemKb}`,
		`MEM MemAvailable: ${availMemKb}`,
		`LOAD ${(opts.load15 ?? 0.4).toFixed(2)}`,
		...(opts.lavg === undefined
			? []
			: [`LAVG ${opts.lavg[0].toFixed(2)} ${opts.lavg[1].toFixed(2)} ${opts.lavg[2].toFixed(2)}`]),
		`CPUS ${opts.cpus ?? 4}`,
		`DISK ${freeDisk} ${totalDisk}`,
		`WORKERS ${opts.workers ?? 0}`,
	].join("\n");
};

/** A successful ssh probe answering `probeStdout(opts)`. */
const probeAnswer = (opts: Parameters<typeof probeStdout>[0]): RunProcessResult => ({
	code: 0,
	stdout: probeStdout(opts),
	timedOut: false,
});

const idleHostLoad = (availGiB = 12, load15 = 0.5): Partial<HostLoadReader> => ({
	meminfo: () => meminfoText(availGiB, 24),
	loadavg: () => [load15, load15, load15],
	cpuCount: () => 4,
	cgroup: () => undefined,
	procCmdlines: () => [],
});

const healthyDisk = (path = "/home/worker/work") => ({ path, freeBytes: 60 * GIB, totalBytes: 100 * GIB });

describe("dispatchPool config & live reload", () => {
	const homes: Array<{ remove(): void }> = [];
	afterEach(() => {
		while (homes.length > 0) homes.pop()?.remove();
	});

	function writeRawConfig(patch: Record<string, unknown>): string {
		const home = makeHome("jabbu-pool-cfg-");
		homes.push(home);
		const path = join(home.dir, "config.json");
		const base = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		writeFileSync(path, JSON.stringify({ ...base, ...patch }), { mode: 0o600 });
		return home.dir;
	}

	test("loads dispatchPool, accepts pool.memoryMax fallback, and live-reloads", () => {
		const dir = writeRawConfig({
			dispatchPool: {
				defaultAuto: true,
				probeTimeoutMs: 3000,
				probeTtlMs: 20000,
				localPenalty: 20,
				simpleOffload: true,
				localLabel: "oci",
			},
			dispatchHosts: {
				node2: {
					ssh: "node2",
					runtime: "ssh-omp",
					workDir: "/home/worker/work",
					pool: { enabled: true, weight: 10, maxWorkers: 3, minFreeMemGiB: 4, minFreeDiskGiB: 10, memoryMax: "6G" },
					repos: { "/home/worker/work/jabbu-pocket/": "/home/worker/work/jabbu-pocket/" },
				},
			},
		});
		const loaded = loadConfig(dir);
		expect(loaded.dispatchPool).toEqual({
			defaultAuto: true,
			probeTimeoutMs: 3000,
			probeTtlMs: 20000,
			localPenalty: 20,
			simpleOffload: true,
			localLabel: "oci",
		});
		expect(loaded.dispatchHosts?.node2?.repos).toEqual({
			"/home/worker/work/jabbu-pocket": "/home/worker/work/jabbu-pocket",
		});
		const node2Loaded = loaded.dispatchHosts?.node2;
		if (node2Loaded === undefined) throw new Error("expected node2");
		expect(sshOmpHostOptions(node2Loaded)).toMatchObject({ memoryMax: "6G" });

		expect(LIVE_FIELDS).toContain("dispatchPool");
		const plan = planReload(loaded, { ...loaded, dispatchPool: { ...loaded.dispatchPool, defaultAuto: false } });
		expect(plan.changed).toEqual(["dispatchPool"]);
		expect(plan.restartRequired).toEqual([]);
		expect(plan.next.dispatchPool?.defaultAuto).toBe(false);
	});

	test("rejects invalid dispatchPool values and reserved host names local/auto", () => {
		const badCases: Array<[Record<string, unknown>, string]> = [
			[{ dispatchPool: "bad" }, "dispatchPool"],
			[{ dispatchPool: { unknownKey: true } }, "dispatchPool.unknownKey"],
			[{ dispatchPool: { laneOffload: true } }, "dispatchPool.laneOffload"],
			[
				{ dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: "/tmp/lanes" } } },
				"dispatchHosts.node2.laneSessionRoot",
			],
			[{ dispatchPool: { defaultAuto: "yes" } }, "dispatchPool.defaultAuto"],
			[{ dispatchPool: { probeTimeoutMs: 100 } }, "dispatchPool.probeTimeoutMs"],
			[{ dispatchPool: { probeTtlMs: -1 } }, "dispatchPool.probeTtlMs"],
			[{ dispatchPool: { localPenalty: 999 } }, "dispatchPool.localPenalty"],
			[{ dispatchPool: { localLabel: "" } }, "dispatchPool.localLabel"],
			[{ dispatchPool: { localLabel: "local" } }, "dispatchPool.localLabel"],
			[{ dispatchPool: { localLabel: 5 } }, "dispatchPool.localLabel"],
			[{ dispatchHosts: { local: { ssh: "local", runtime: "ssh-omp" } } }, "dispatchHosts.local"],
			[{ dispatchHosts: { auto: { ssh: "auto", runtime: "ssh-omp" } } }, "dispatchHosts.auto"],
			[
				{ dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", pool: { enabled: true, memoryMax: "6GB" } } } },
				"dispatchHosts.node2.pool.memoryMax",
			],
		];
		for (const [patch, field] of badCases) {
			const dir = writeRawConfig(patch);
			expect(() => loadConfig(dir), JSON.stringify(patch)).toThrow(`field=${field}`);
		}
	});
});

describe("remote-capacity probe & TTL cache", () => {
	test("parses normal output, MemFree+Buffers+Cached fallback, and broken output", () => {
		const normal = parseRemoteProbeOutput("node2", "node2", probeStdout({ freeMemGiB: 18, workers: 2 }), NOW);
		expect(normal.reachable).toBe(true);
		expect(normal.activeWorkers).toBe(2);
		expect(normal.cpus).toBe(4);
		expect(normal.freeMemBytes).toBeCloseTo(18 * GIB, -4);
		// Legacy single-number LOAD: only the 15-minute value, no swap/pressure/browser/session detail.
		expect(normal.load15).toBeCloseTo(0.4, 5);
		expect(normal.load1).toBeNull();
		expect(normal.load5).toBeNull();
		expect(normal.swapTotalMb).toBeNull();
		expect(normal.swapUsedMb).toBeNull();
		expect(normal.ompSessions).toBeNull();
		expect(normal.pressure).toBeUndefined();
		expect(normal.browsers).toBeUndefined();

		const detailed = parseRemoteProbeOutput(
			"node2",
			"node2",
			[
				"MEM MemTotal: 24548116",
				"MEM MemAvailable: 14448720",
				"MEM SwapTotal: 8388604",
				"MEM SwapFree: 5903428",
				"LAVG 1.60 0.90 0.40",
				"PRESS some avg10=0.00 avg60=0.01",
				"PRESS full avg10=0.00 avg60=0.00",
				"CPUS 8",
				"DISK 42949672960 107374182400",
				"WORKERS 2",
				"B 204800 chrome /opt/chrome --type=gpu-process",
				"BEND",
				"SESSIONS 2",
			].join("\n"),
			NOW,
		);
		expect(detailed.reachable).toBe(true);
		expect(detailed.load1).toBeCloseTo(1.6, 5);
		expect(detailed.load5).toBeCloseTo(0.9, 5);
		expect(detailed.load15).toBeCloseTo(0.4, 5);
		expect(detailed.swapTotalMb).toBe(8192);
		expect(detailed.swapUsedMb).toBe(2427);
		expect(detailed.pressure).toBe("normal");
		expect(detailed.browsers).toEqual({
			total: 1,
			rssMb: 200,
			chrome: 1,
			headless: 0,
			playwright: 0,
			agentBrowser: 0,
		});
		expect(detailed.ompSessions).toBe(2);
		// LAVG overrides the legacy line within one probe; an all-invalid LAVG keeps the legacy value.
		const lavgConflict = parseRemoteProbeOutput(
			"node2",
			"node2",
			["MEM MemTotal: 1024000", "MEM MemAvailable: 512000", "LOAD 7.00", "LAVG bad worse worse", "CPUS 2"].join("\n"),
			NOW,
		);
		expect(lavgConflict.load15).toBeCloseTo(7.0, 5);
		expect(lavgConflict.load1).toBeNull();

		const fallback = parseRemoteProbeOutput(
			"node2",
			"node2",
			["MEM MemTotal: 1024000", "MEM MemFree: 204800", "MEM Buffers: 102400", "MEM Cached: 204800", "CPUS 4"].join(
				"\n",
			),
			NOW,
		);
		expect(fallback.reachable).toBe(true);
		expect(fallback.freeMemRatio).toBeCloseTo(0.5, 5);

		const broken = parseRemoteProbeOutput("node2", "node2", "garbage output\n", NOW);
		expect(broken.reachable).toBe(false);
		expect(broken.error).toBe("probe parse failed");
	});

	test("handles SSH failure/timeout, runs probeMany in parallel, caches with TTL, dedupes inflight, and counts a reservation without a probe", async () => {
		let now = NOW;
		let node2Calls = 0;
		const gate = Promise.withResolvers<void>();
		let waitFirst = false;

		const run: ProcessRunner = async (cmd) => {
			const host = cmd[cmd.indexOf("--") + 1];
			if (host === "node3") return { code: 255, stdout: "", stderr: "Connection refused", timedOut: false };
			if (host === "slow") return { code: null, stdout: "", timedOut: true };
			node2Calls += 1;
			if (waitFirst) await gate.promise;
			return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 1 }), timedOut: false };
		};

		const unsafe = await probeRemoteHost("bad", { ssh: "-oProxyCommand=id" }, { run, now: () => now });
		expect(unsafe).toMatchObject({ reachable: false, error: "unsafe ssh target" });

		const timed = await probeRemoteHost("slow", { ssh: "slow" }, { run, timeoutMs: 2500, now: () => now });
		expect(timed).toMatchObject({ reachable: false, error: "timed out" });

		const cache = createRemoteProbeCache();
		const entries: Array<readonly [string, Pick<DispatchHostConfig, "ssh" | "workDir">]> = [
			["node2", { ssh: "node2", workDir: "~/work" }],
			["node3", { ssh: "node3", workDir: "/home/worker/work" }],
		];

		// First probeMany hits both once; second within TTL hits cache (0 extra calls).
		const first = await cache.probeMany(entries, { ttlMs: 20_000, run, now: () => now });
		expect(first.get("node2")?.reachable).toBe(true);
		expect(first.get("node2")?.activeWorkers).toBe(1);
		expect(first.get("node3")?.reachable).toBe(false);
		expect(node2Calls).toBe(1);

		cache.noteInflightStarted("node2");
		const hit = await cache.probeHost(
			"node2",
			{ ssh: "node2", workDir: "~/work" },
			{ ttlMs: 20_000, run, now: () => now + 5_000 },
		);
		expect(hit.activeWorkers).toBe(2);
		cache.noteInflightEnded("node2");
		expect(node2Calls).toBe(1);

		// Changing workDir or ssh invalidates cache immediately.
		await cache.probeHost("node2", { ssh: "node2", workDir: "/other" }, { ttlMs: 20_000, run, now: () => now + 5_000 });
		expect(node2Calls).toBe(2);

		// Advancing past TTL triggers re-probe; concurrent callers share one inflight call.
		now += 25_000;
		waitFirst = true;
		const p1 = cache.probeHost("node2", { ssh: "node2", workDir: "/other" }, { ttlMs: 20_000, run, now: () => now });
		const p2 = cache.probeHost("node2", { ssh: "node2", workDir: "/other" }, { ttlMs: 20_000, run, now: () => now });
		gate.resolve();
		await Promise.all([p1, p2]);
		expect(node2Calls).toBe(3);
	});

	/** A probe cache over node2, whose probe always reports one unit; `activeAt(at)` probes it at `at` (20 s TTL). */
	function oneUnitNode2() {
		const cache = createRemoteProbeCache();
		const run: ProcessRunner = async () => probeAnswer({ freeMemGiB: 20, workers: 1 });
		const entry = { ssh: "node2", workDir: "~/work" };
		const activeAt = async (at: number): Promise<number> =>
			(await cache.probeHost("node2", entry, { ttlMs: 20_000, run, now: () => at })).activeWorkers;
		return { cache, activeAt };
	}

	test("simple runs count in activeWorkers until they end, surviving a re-probe past the TTL", async () => {
		const { cache, activeAt } = oneUnitNode2();
		expect(await activeAt(NOW)).toBe(1);

		cache.noteInflightStarted("node2");
		cache.noteInflightStarted("node2");
		expect(await activeAt(NOW + 5_000)).toBe(3);

		// A fresh probe past the TTL still counts the in-flight simple runs (the probe only sees task units).
		expect(await activeAt(NOW + 25_000)).toBe(3);

		cache.noteInflightEnded("node2");
		expect(await activeAt(NOW + 30_000)).toBe(2);
		cache.noteInflightEnded("node2");
		cache.noteInflightEnded("node2"); // ending twice never goes negative
		expect(await activeAt(NOW + 30_000)).toBe(1);
	});

	test("pick-time reservations count in activeWorkers until released, surviving a re-probe past the TTL (r73 F6)", async () => {
		const { cache, activeAt } = oneUnitNode2();
		expect(await activeAt(NOW)).toBe(1);

		// A [TASK] pick reserves its slot until the worker starts; the next pick sees it.
		cache.noteInflightStarted("node2");
		expect(await activeAt(NOW + 5_000)).toBe(2);

		// The approval wait outlasts the probe TTL, but the reservation is a separate counter: a fresh
		// probe past the TTL still counts it (the probe only sees units, not the pending worker).
		expect(await activeAt(NOW + 25_000)).toBe(2);

		// A failed/refused start releases the reservation; ending twice never goes negative.
		cache.noteInflightEnded("node2");
		cache.noteInflightEnded("node2");
		expect(await activeAt(NOW + 30_000)).toBe(1);
	});
});

describe("host-picker invariants", () => {
	const poolHost = (ssh: string, pool: Partial<NonNullable<DispatchHostConfig["pool"]>>): DispatchHostConfig => ({
		ssh,
		runtime: "ssh-omp",
		workDir: "/home/worker/work",
		pool: { enabled: true, minFreeMemGiB: 4, minFreeDiskGiB: 10, ...pool },
	});
	const baseHosts: Record<string, DispatchHostConfig> = {
		node2: poolHost("node2", { weight: 10, maxWorkers: 3 }),
		node3: poolHost("node3", { weight: 25, maxWorkers: 4 }),
	};

	/** Every host of `hosts` probed through `cache` plus the local host, evaluated as the simple-run pick does, best first. */
	async function ranked(
		run: ProcessRunner,
		over: { hosts?: Record<string, DispatchHostConfig>; cache?: RemoteProbeCache; load?: Partial<HostLoadReader> } = {},
	): Promise<CandidateEval[]> {
		const entries = Object.entries(over.hosts ?? baseHosts);
		const probes = await (over.cache ?? createRemoteProbeCache()).probeMany(entries, {
			ttlMs: 20_000,
			run,
			now: () => NOW,
		});
		const local = await evaluateLocal(
			{ hostLoad: over.load ?? idleHostLoad(16, 0.4), diskHeadroom: () => healthyDisk() },
			"/home/worker/work",
			20,
		);
		return [...entries.map(([host, entry]) => evaluateRemote(host, entry, probes.get(host), 20)), local].sort(
			compareCandidates,
		);
	}
	const passing = (evals: readonly CandidateEval[]): string[] => evals.filter((ev) => ev.passed).map((ev) => ev.host);
	const reasonOf = (evals: readonly CandidateEval[], host: string): string =>
		evals.find((ev) => ev.host === host)?.reason ?? "";

	test("an unreachable host is refused, equal hosts order by weight and localPenalty, and reservations spread a burst", async () => {
		const cache = createRemoteProbeCache();
		let node3Reachable = false;
		const run: ProcessRunner = async (cmd) => {
			const host = cmd[cmd.indexOf("--") + 1];
			if (host === "node3" && !node3Reachable) {
				return { code: 255, stdout: "", stderr: "Host down", timedOut: false };
			}
			return probeAnswer({ freeMemGiB: 16, totalMemGiB: 24, load15: 0.4, workers: 0 });
		};

		// node3 unreachable -> node2 wins over local (localPenalty=20 vs node2 weight=+10)
		const first = await ranked(run, { cache });
		expect(passing(first)).toEqual(["node2", "local"]);
		expect(reasonOf(first, "node3")).toStartWith("node3: unreachable");

		// node3 online with a fresh cache: node3 (+25) -> node2 (+10) once node3 holds a reservation -> node3 (1 vs 2)
		cache.clear();
		node3Reachable = true;
		expect(passing(await ranked(run, { cache }))[0]).toBe("node3");
		cache.noteInflightStarted("node3");
		expect(passing(await ranked(run, { cache }))[0]).toBe("node2");
		cache.noteInflightStarted("node2");
		cache.noteInflightStarted("node2");
		expect(passing(await ranked(run, { cache }))[0]).toBe("node3");
		// Verify local score formula directly
		expect(
			scoreHost({ freeMemGiB: 16, activeWorkers: 0, load15: 0.4, cpus: 4, weight: 0, isLocal: true, localPenalty: 20 }),
		).toBeCloseTo(
			scoreHost({
				freeMemGiB: 16,
				activeWorkers: 0,
				load15: 0.4,
				cpus: 4,
				weight: 10,
				isLocal: false,
				localPenalty: 20,
			}) - 30,
			5,
		);
	});

	test("a pick-time reservation fills the host for the next pick, and releasing it frees the slot again (r73 F6)", async () => {
		const cache = createRemoteProbeCache();
		const run: ProcessRunner = async () => probeAnswer({ freeMemGiB: 16, totalMemGiB: 24, workers: 0 });
		const hosts = { node2: poolHost("node2", { weight: 10, maxWorkers: 1 }) };
		expect(passing(await ranked(run, { cache, hosts }))).toContain("node2");
		cache.noteInflightStarted("node2");
		const full = await ranked(run, { cache, hosts });
		expect(passing(full)).not.toContain("node2");
		expect(reasonOf(full, "node2")).toBe("node2: activeWorkers 1/1");
		cache.noteInflightEnded("node2");
		expect(passing(await ranked(run, { cache, hosts }))).toContain("node2");
	});

	test("refuses with per-node reasons when all candidates violate capacity floors", async () => {
		const res = await ranked(
			async (cmd) => {
				const host = cmd[cmd.indexOf("--") + 1];
				if (host === "node3") return { code: 255, stdout: "", stderr: "unreachable", timedOut: false };
				return probeAnswer({ freeMemGiB: 16, totalMemGiB: 24, workers: 3 });
			},
			{ load: idleHostLoad(1.5, 0.5) }, // 1.5/24 = 6.25% < 10%
		);
		expect(passing(res)).toEqual([]);
		expect(reasonOf(res, "node3")).toContain("node3: unreachable");
		expect(reasonOf(res, "node2")).toContain("node2: activeWorkers 3/3");
		expect(reasonOf(res, "local")).toContain("local: 호스트 메모리 여유");

		// Also the remote disk and memory floors
		const low = await ranked(async (cmd) => {
			const host = cmd[cmd.indexOf("--") + 1];
			if (host === "node3") return probeAnswer({ freeMemGiB: 2, totalMemGiB: 24, freeDiskGiB: 30 });
			return probeAnswer({ freeMemGiB: 16, freeDiskGiB: 5, totalDiskGiB: 100 });
		});
		expect(passing(low)).toEqual(["local"]);
		expect(reasonOf(low, "node3")).toContain("node3: 여유 메모리");
		expect(reasonOf(low, "node2")).toContain("node2: 여유 디스크");
	});

	/** A nodeH probe with no worker units and, unless undefined, `sessions` omp rpc sessions. */
	const nodeHProbe = (sessions?: number) =>
		parseRemoteProbeOutput(
			"nodeH",
			"nodeH",
			`${probeStdout({ freeMemGiB: 20, workers: 0 })}${sessions === undefined ? "" : `\nSESSIONS ${sessions}`}`,
			NOW,
		);
	/** nodeH's pool: up to 3 workers. */
	const nodeHPool = { enabled: true, weight: 0, maxWorkers: 3, minFreeMemGiB: 4, minFreeDiskGiB: 10 };
	const evalNodeH = (entry: DispatchHostConfig, probe: RemoteHostProbe) => evaluateRemote("nodeH", entry, probe, 20);

	test("ssh-omp hosts, with or without an explicit runtime, do not count omp sessions as workers", () => {
		const probe = nodeHProbe(3);
		expect(probe.activeWorkers).toBe(0);
		expect(probe.ompSessions).toBe(3);
		for (const entry of [
			{ ssh: "nodeH", runtime: "ssh-omp" as const, pool: nodeHPool },
			{ ssh: "nodeH", pool: nodeHPool },
		]) {
			const ev = evalNodeH(entry, probe);
			expect(ev.activeWorkers).toBe(0);
			expect(ev.passed).toBe(true);
		}
	});
});

describe("dashboard dispatchPool snapshot", () => {
	const homes: Array<{ remove(): void }> = [];
	beforeEach(() => {
		clearHostMetricsCache();
		clearDispatchPoolCache();
		clearRemotePeerHealthCache();
	});
	afterEach(() => {
		while (homes.length > 0) homes.pop()?.remove();
	});

	function createDashboardHome() {
		const home = makeHome("jabbu-pool-dash-");
		homes.push(home);
		const store = openStore({
			path: join(home.dir, "jabbu.db"),
			clock: { now: () => NOW },
			redact: (text) => text,
		});
		store.close();
		return home;
	}

	/** The dashboard snapshot of `home` with the daemon offline and every process answered by `run`; `over` replaces fields. */
	function snapshotOf(home: TestHome, run: ProcessRunner, over: Partial<SnapshotDeps> = {}) {
		return buildSnapshot({
			homeDir: home.dir,
			repoDir: home.dir,
			config: { ...home.config },
			timezone: "Asia/Seoul",
			now: () => NOW,
			callDaemon: async () => {
				throw new Error("offline");
			},
			run,
			ompVersion: async () => "omp 19.4.1",
			usageLimits: true,
			...over,
		});
	}

	test("omits dispatchPool on single-node config and reports pool nodes on multi-node config", async () => {
		const home = createDashboardHome();
		let sshCalls = 0;
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") {
				sshCalls += 1;
				const host = cmd[cmd.indexOf("--") + 1];
				if (host === "node3") return { code: 255, stdout: "", stderr: "Connection refused", timedOut: false };
				// Full probe (LAVG): a legacy LOAD-only answer leaves load1 null (r57 F6).
				return probeAnswer({ freeMemGiB: 20, totalMemGiB: 24, workers: 2, lavg: [1.6, 0.9, 0.4] });
			}
			return { code: 0, stdout: "", timedOut: false };
		};

		const singleSnap = await snapshotOf(home, run);
		expect(singleSnap.dispatchPool).toBeUndefined();
		expect(sshCalls).toBe(0);

		const multiSnap = await snapshotOf(home, run, {
			config: {
				...home.config,
				dispatchPool: { defaultAuto: true, localPenalty: 20 },
				dispatchHosts: {
					node2: { ssh: "node2", runtime: "ssh-omp", pool: { enabled: true, maxWorkers: 3 } },
					node3: { ssh: "node3", runtime: "ssh-omp", pool: { enabled: true, maxWorkers: 4 } },
				},
			},
		});
		expect(multiSnap.dispatchPool?.ok).toBe(true);
		if (multiSnap.dispatchPool?.ok) {
			expect(multiSnap.dispatchPool.defaultAuto).toBe(true);
			expect(multiSnap.dispatchPool.nodes.map((n) => [n.host, n.reachable, n.activeWorkers, n.maxWorkers])).toEqual([
				["local", true, 0, 8],
				["node2", true, 2, 3],
				["node3", false, 0, 4],
			]);
		}
	});

	test("dashboard pool counts in-flight simple runs through the shared probe cache, surviving a re-probe", async () => {
		let now = NOW;
		const cache = createRemoteProbeCache();
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") return probeAnswer({ freeMemGiB: 20, workers: 1, lavg: [1.6, 0.9, 0.4] });
			return { code: 0, stdout: "", timedOut: false };
		};
		const config: { dispatchPool: DispatchPoolConfig; dispatchHosts: Record<string, DispatchHostConfig> } = {
			dispatchPool: { defaultAuto: true, localPenalty: 20, probeTtlMs: 20_000 },
			dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", pool: { enabled: true, maxWorkers: 3 } } },
		};
		const node2Of = (section: Awaited<ReturnType<typeof readDispatchPool>>) =>
			section.ok ? section.nodes.find((node) => node.host === "node2") : undefined;

		const first = await readDispatchPool(config, run, () => now, "/home/worker", undefined, cache);
		expect(node2Of(first)?.activeWorkers).toBe(1);

		cache.noteInflightStarted("node2");
		cache.noteInflightStarted("node2");
		// Past both TTLs the pool re-probes, and the in-flight simple runs are still counted (r57 F2).
		now += 25_000;
		const reprobed = await readDispatchPool(config, run, () => now, "/home/worker", undefined, cache);
		expect(node2Of(reprobed)?.activeWorkers).toBe(3);

		cache.noteInflightEnded("node2");
		cache.noteInflightEnded("node2");
		now += 25_000;
		const done = await readDispatchPool(config, run, () => now, "/home/worker", undefined, cache);
		expect(node2Of(done)?.activeWorkers).toBe(1);
	});

	test("dispatchPool.probeTtlMs drives the pool section cache (0 re-probes on every read)", async () => {
		const cache = createRemoteProbeCache();
		let now = NOW;
		let sshCalls = 0;
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") {
				sshCalls += 1;
				return probeAnswer({ freeMemGiB: 20, workers: 1, lavg: [1.6, 0.9, 0.4] });
			}
			return { code: 0, stdout: "", timedOut: false };
		};
		const hosts: Record<string, DispatchHostConfig> = {
			node2: { ssh: "node2", runtime: "ssh-omp", pool: { enabled: true, maxWorkers: 3 } },
		};
		const zero = { dispatchPool: { defaultAuto: true, probeTtlMs: 0 }, dispatchHosts: hosts };
		await readDispatchPool(zero, run, () => now, "/home/worker", undefined, cache);
		expect(sshCalls).toBe(1);
		await readDispatchPool(zero, run, () => now, "/home/worker", undefined, cache);
		expect(sshCalls).toBe(2);

		// A 300s TTL serves the cache 25s later, past the 20s default (r57 F8).
		const longTtl = { dispatchPool: { defaultAuto: true, probeTtlMs: 300_000 }, dispatchHosts: hosts };
		await readDispatchPool(longTtl, run, () => now, "/home/worker", undefined, cache);
		expect(sshCalls).toBe(3);
		now += 25_000;
		await readDispatchPool(longTtl, run, () => now, "/home/worker", undefined, cache);
		expect(sshCalls).toBe(3);
	});

	test("a partial remote probe leaves the node without host metrics", async () => {
		const home = createDashboardHome();
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh")
				// Legacy LOAD only: load1/load5 stay null, so the node carries no `hm` (r57 F6).
				return probeAnswer({ freeMemGiB: 20, totalMemGiB: 24, workers: 2 });
			return { code: 0, stdout: "", timedOut: false };
		};
		const snap = await snapshotOf(home, run, {
			config: {
				...home.config,
				dispatchPool: { defaultAuto: true, localPenalty: 20 },
				dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", pool: { enabled: true, maxWorkers: 3 } } },
			},
		});
		expect(snap.dispatchPool?.ok).toBe(true);
		if (snap.dispatchPool?.ok) {
			const node2 = snap.dispatchPool.nodes.find((node) => node.host === "node2");
			expect(node2?.reachable).toBe(true);
			expect(node2?.hm).toBeUndefined();
		}
	});

	test("remote peer probe starts before the daemon answers, overlapping the IPC", async () => {
		const home = createDashboardHome();
		let peerProbeCalls = 0;
		const daemonGate = Promise.withResolvers<unknown>();
		const peerGate = Promise.withResolvers<RunProcessResult>();
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") {
				peerProbeCalls += 1;
				return peerGate.promise;
			}
			return { code: 0, stdout: "", timedOut: false };
		};
		const snapPromise = snapshotOf(home, run, {
			callDaemon: () => daemonGate.promise,
			peers: [
				{
					name: "peer7",
					home: "/home/peer7",
					ssh: "peer7",
					workspaceDir: "/home/peer7/workspace",
					timezone: "Asia/Seoul",
				},
			],
		});
		// The probe starts during the snapshot's first synchronous stretch, while the daemon is still pending (r57 F7).
		expect(peerProbeCalls).toBe(1);
		daemonGate.reject(new Error("offline"));
		peerGate.resolve({ code: 0, stdout: "LOCK 1\nHB -\nDB NOFILE\nSESSIONS 2\n", timedOut: false });
		const snap = await snapPromise;
		expect(snap.peerHealth?.ok).toBe(true);
		if (snap.peerHealth?.ok) {
			const peer7 = snap.peerHealth.items.find((item) => item.name === "peer7");
			expect(peer7?.running).toBe(true);
			expect(peer7?.sessions).toBe(2);
		}
	});
});
