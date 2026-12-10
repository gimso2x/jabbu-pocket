import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import type { DispatchHostConfig, DispatchPoolConfig } from "../src/config-dispatch-hosts";
import { LIVE_FIELDS, planReload } from "../src/daemon/reload";
import { clearHostMetricsCache } from "../src/dashboard/host-metrics";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { clearDispatchPoolCache, readDispatchPool } from "../src/dashboard/pool-nodes";
import { clearRemotePeerHealthCache } from "../src/dashboard/remote-peer-health";
import { buildSnapshot } from "../src/dashboard/snapshot";
import { DiscordChannel } from "../src/discord/channel";
import { buildDispatchTool } from "../src/dispatch/tool";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { createRemoteProbeCache, GIB, parseRemoteProbeOutput, probeRemoteHost } from "../src/ops/remote-capacity";
import { openStore } from "../src/store/db";
import type { HostResult, ProgressLag, TaskHostOps, TaskResumeOps } from "../src/tasks/host";
import { evaluateRemote, pickTaskHost, resolveRemoteRepo, scoreHost } from "../src/tasks/host-picker";
import { TaskLedger } from "../src/tasks/ledger";
import { resolveWorktreeMainRepo } from "../src/tasks/remote-repo";
import { sshOmpHostOptions } from "../src/tasks/ssh-omp-runtime";
import type { HostLoadReader } from "../src/turn/host-resources";
import { makeHome, OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { git } from "./helpers/git-fixtures";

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

const idleHostLoad = (availGiB = 12, load15 = 0.5): Partial<HostLoadReader> => ({
	meminfo: () => meminfoText(availGiB, 24),
	loadavg: () => [load15, load15, load15],
	cpuCount: () => 4,
	cgroup: () => undefined,
	procCmdlines: () => [],
});

const healthyDisk = (path = "/home/worker/work") => ({
	path,
	freeBytes: 60 * GIB,
	totalBytes: 100 * GIB,
});

function makeFakeHostOps(): TaskHostOps & TaskResumeOps {
	const files = new Map<string, string>();
	return {
		async pathExists(): Promise<HostResult<boolean>> {
			return { ok: true, value: false };
		},
		async createWorktree(): Promise<HostResult<null>> {
			return { ok: true, value: null };
		},
		async removeWorktree(): Promise<void> {},
		async removeRecords(): Promise<void> {},
		async writeFile(path, content): Promise<HostResult<null>> {
			files.set(path, content);
			return { ok: true, value: null };
		},
		async readFile(path): Promise<HostResult<string | undefined>> {
			return { ok: true, value: files.get(path) };
		},
		async readBytes(): Promise<HostResult<Uint8Array | undefined>> {
			return { ok: true, value: undefined };
		},
		async commitOnTaskBranch() {
			return "ok" as const;
		},
		async branchDiff(): Promise<HostResult<string>> {
			return { ok: true, value: "" };
		},
		async commitDocs(): Promise<HostResult<string>> {
			return { ok: true, value: "a".repeat(40) };
		},
		async runCheck() {
			return { code: 0, output: "", timedOut: false };
		},
		async headOf() {
			return { sha: "b".repeat(40), clean: true };
		},
		async progressLag(): Promise<HostResult<ProgressLag>> {
			return {
				ok: true,
				value: { progressCommit: "", codeCommitsSince: 0, progressDirty: false, otherDirty: 0 },
			};
		},
		async readPlan(): Promise<HostResult<string | undefined>> {
			return { ok: true, value: undefined };
		},
	};
}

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

	test("loads dispatchPool without herdr, accepts pool.memoryMax fallback, and live-reloads", () => {
		const dir = writeRawConfig({
			dispatchPool: {
				defaultAuto: true,
				probeTimeoutMs: 3000,
				probeTtlMs: 20000,
				localPenalty: 20,
				simpleOffload: true,
				qaOffload: true,
				qaFallbackLocal: false,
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
		expect(loaded.herdr).toBeUndefined();
		expect(loaded.dispatchPool).toEqual({
			defaultAuto: true,
			probeTimeoutMs: 3000,
			probeTtlMs: 20000,
			localPenalty: 20,
			simpleOffload: true,
			qaOffload: true,
			qaFallbackLocal: false,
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

	test("handles SSH failure/timeout, runs probeMany in parallel, caches with TTL, dedupes inflight, and bumps activeWorkers", async () => {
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

		cache.noteWorkerStarted("node2");
		const hit = await cache.probeHost(
			"node2",
			{ ssh: "node2", workDir: "~/work" },
			{ ttlMs: 20_000, run, now: () => now + 5_000 },
		);
		expect(hit.activeWorkers).toBe(2);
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

	test("simple runs count in activeWorkers until they end, surviving a re-probe past the TTL", async () => {
		let now = NOW;
		const run: ProcessRunner = async () => ({
			code: 0,
			stdout: probeStdout({ freeMemGiB: 20, workers: 1 }),
			timedOut: false,
		});
		const cache = createRemoteProbeCache();
		const entry = { ssh: "node2", workDir: "~/work" };
		const first = await cache.probeHost("node2", entry, { ttlMs: 20_000, run, now: () => now });
		expect(first.activeWorkers).toBe(1);

		cache.noteInflightStarted("node2");
		cache.noteInflightStarted("node2");
		const reserved = await cache.probeHost("node2", entry, { ttlMs: 20_000, run, now: () => now + 5_000 });
		expect(reserved.activeWorkers).toBe(3);

		// A fresh probe past the TTL still counts the in-flight simple runs (the probe only sees task units).
		now += 25_000;
		const reprobed = await cache.probeHost("node2", entry, { ttlMs: 20_000, run, now: () => now });
		expect(reprobed.activeWorkers).toBe(3);

		cache.noteInflightEnded("node2");
		const oneLeft = await cache.probeHost("node2", entry, { ttlMs: 20_000, run, now: () => now + 5_000 });
		expect(oneLeft.activeWorkers).toBe(2);
		cache.noteInflightEnded("node2");
		cache.noteInflightEnded("node2"); // ending twice never goes negative
		const done = await cache.probeHost("node2", entry, { ttlMs: 20_000, run, now: () => now + 5_000 });
		expect(done.activeWorkers).toBe(1);
	});

	test("pick-time reservations count in activeWorkers until released, surviving a re-probe past the TTL (r73 F6)", async () => {
		let now = NOW;
		const run: ProcessRunner = async () => ({
			code: 0,
			stdout: probeStdout({ freeMemGiB: 20, workers: 1 }),
			timedOut: false,
		});
		const cache = createRemoteProbeCache();
		const entry = { ssh: "node2", workDir: "~/work" };
		const first = await cache.probeHost("node2", entry, { ttlMs: 20_000, run, now: () => now });
		expect(first.activeWorkers).toBe(1);

		// A [TASK] pick reserves its slot until the worker starts; the next pick sees it.
		cache.noteInflightStarted("node2");
		const reserved = await cache.probeHost("node2", entry, { ttlMs: 20_000, run, now: () => now + 5_000 });
		expect(reserved.activeWorkers).toBe(2);

		// The approval wait outlasts the probe TTL, but the reservation is a separate counter: a fresh
		// probe past the TTL still counts it (the probe only sees units, not the pending worker).
		now += 25_000;
		const reprobed = await cache.probeHost("node2", entry, { ttlMs: 20_000, run, now: () => now });
		expect(reprobed.activeWorkers).toBe(2);

		// A failed/refused start releases the reservation; ending twice never goes negative.
		cache.noteInflightEnded("node2");
		cache.noteInflightEnded("node2");
		const done = await cache.probeHost("node2", entry, { ttlMs: 20_000, run, now: () => now + 5_000 });
		expect(done.activeWorkers).toBe(1);
	});

	test("inflightCount reports the live reservation count and never goes negative (r74 F2)", () => {
		const cache = createRemoteProbeCache();
		expect(cache.inflightCount("node2")).toBe(0);
		cache.noteInflightStarted("node2");
		cache.noteInflightStarted("node2");
		expect(cache.inflightCount("node2")).toBe(2);
		expect(cache.inflightCount("node3")).toBe(0);
		cache.noteInflightEnded("node2");
		expect(cache.inflightCount("node2")).toBe(1);
		cache.noteInflightEnded("node2");
		cache.noteInflightEnded("node2"); // ending twice never goes negative
		expect(cache.inflightCount("node2")).toBe(0);
	});
});

describe("host-picker invariants", () => {
	const baseHosts: Record<string, DispatchHostConfig> = {
		node2: {
			ssh: "node2",
			runtime: "ssh-omp",
			workDir: "/home/worker/work",
			pool: { enabled: true, weight: 10, maxWorkers: 3, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
			repos: { "/home/worker/work/jabbu-pocket": "/home/worker/work/jabbu-pocket" },
		},
		node3: {
			ssh: "node3",
			runtime: "ssh-omp",
			workDir: "/home/worker/work",
			pool: { enabled: true, weight: 25, maxWorkers: 4, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
			repos: { "/home/worker/work/jabbu-pocket": "/remote/node3/jabbu-pocket" },
		},
	};

	test("preserves explicit host/local, keeps defaultAuto=false on local, and pins agy to local with 0 SSH", async () => {
		let sshCalls = 0;
		const run: ProcessRunner = async () => {
			sshCalls += 1;
			return { code: 0, stdout: probeStdout({}), timedOut: false };
		};
		const common = {
			specRepo: "/home/worker/work/jabbu-pocket",
			herdrOn: false,
			localRunnable: true,
			dispatchHosts: baseHosts,
			hostLoad: idleHostLoad(),
			diskHeadroom: () => healthyDisk(),
			probeCache: createRemoteProbeCache(),
			run,
		};

		expect(
			await pickTaskHost({ ...common, requestedHost: "local", dispatchPool: { defaultAuto: true } }),
		).toMatchObject({
			kind: "picked",
			host: null,
			auto: false,
			reason: "explicit:local",
		});
		expect(
			await pickTaskHost({ ...common, requestedHost: "node2", dispatchPool: { defaultAuto: true } }),
		).toMatchObject({
			kind: "picked",
			host: "node2",
			auto: false,
			reason: "explicit:node2",
		});
		// Explicit host maps the repo like the auto path (r67 F1): node3's checkout differs.
		expect(
			await pickTaskHost({ ...common, requestedHost: "node3", dispatchPool: { defaultAuto: true } }),
		).toMatchObject({
			kind: "picked",
			host: "node3",
			repo: "/remote/node3/jabbu-pocket",
			auto: false,
			reason: "explicit:node3",
		});
		expect(
			await pickTaskHost({ ...common, requestedHost: undefined, dispatchPool: { defaultAuto: false } }),
		).toMatchObject({
			kind: "picked",
			host: null,
			auto: false,
			reason: "default:local",
		});
		expect(
			await pickTaskHost({ ...common, requestedHost: "auto", workerKind: "agy", dispatchPool: { defaultAuto: true } }),
		).toMatchObject({
			kind: "picked",
			host: null,
			auto: false,
			reason: "agy:local-only",
		});
		expect(sshCalls).toBe(0);
	});

	test("explicit host without a repo mapping is refused like a lane (r67 F1)", async () => {
		const run: ProcessRunner = async () => ({ code: 0, stdout: probeStdout({}), timedOut: false });
		const common = {
			specRepo: "/home/worker/work/jabbu-pocket",
			herdrOn: false,
			localRunnable: true,
			hostLoad: idleHostLoad(),
			diskHeadroom: () => healthyDisk(),
			probeCache: createRemoteProbeCache(),
			run,
		};
		// Registered host, no mapping for this repo: refused before anything is reserved.
		await expect(
			pickTaskHost({
				...common,
				requestedHost: "node3",
				dispatchPool: { defaultAuto: true },
				dispatchHosts: {
					node3: {
						ssh: "node3",
						runtime: "ssh-omp",
						pool: { enabled: true, weight: 25 },
						repos: { "/other/repo": "/remote/other" },
					},
				},
			}),
		).rejects.toThrow("호스트 node3에 이 저장소의 매핑이 없습니다");
		// Unregistered host keeps the old shape: downstream hostEntryOf refuses it.
		await expect(
			pickTaskHost({ ...common, requestedHost: "node9", dispatchPool: { defaultAuto: true }, dispatchHosts: {} }),
		).resolves.toMatchObject({ kind: "picked", host: "node9", repo: "/home/worker/work/jabbu-pocket" });
		// A registered host with no `repos` at all keeps the same-path convention (the documented herdr
		// setup): the local path is the remote path, so the start proceeds unmapped.
		await expect(
			pickTaskHost({
				...common,
				requestedHost: "node3",
				dispatchPool: { defaultAuto: true },
				dispatchHosts: { node3: { ssh: "node3", runtime: "ssh-omp", pool: { enabled: true, weight: 25 } } },
			}),
		).resolves.toMatchObject({
			kind: "picked",
			host: "node3",
			repo: "/home/worker/work/jabbu-pocket",
			auto: false,
			reason: "explicit:node3",
		});
	});

	test("uses entry.repos and lanes.land remotes fallback, skips unmapped or missing recordsDir without SSH", async () => {
		const probedHosts: string[] = [];
		const run: ProcessRunner = async (cmd) => {
			const sshHost = cmd[cmd.indexOf("--") + 1] ?? "";
			probedHosts.push(sshHost);
			return { code: 0, stdout: probeStdout({ freeMemGiB: 18 }), timedOut: false };
		};
		const node2Host: DispatchHostConfig = {
			ssh: "node2",
			runtime: "ssh-omp",
			pool: { enabled: true, weight: 10 },
			recordsDir: "/home/worker/node2-records",
		};
		const hosts: Record<string, DispatchHostConfig> = {
			node2: node2Host,
			noRecords: {
				ssh: "norec",
				runtime: "ssh-omp",
				pool: { enabled: true, weight: 50 },
				repos: { "/home/worker/work/app": "/srv/app" },
			},
			unmapped: {
				ssh: "unmapped",
				runtime: "ssh-omp",
				pool: { enabled: true, weight: 50 },
				recordsDir: "/srv/records",
			},
			disabledPool: {
				ssh: "disabled",
				runtime: "ssh-omp",
				pool: { enabled: false, weight: 99 },
				repos: { "/home/worker/work/app": "/srv/app" },
				recordsDir: "/srv/records",
			},
		};
		const picked = await pickTaskHost({
			requestedHost: "auto",
			specRepo: "/home/worker/work/app/",
			herdrOn: false,
			localRunnable: true,
			recordsRepo: "/home/worker/records",
			dispatchHosts: hosts,
			lanesLand: {
				"/home/worker/work/app": { mode: "pr", remotes: { node2: "/node2/work/app/" } },
			},
			hostLoad: idleHostLoad(12),
			diskHeadroom: () => healthyDisk(),
			probeCache: createRemoteProbeCache(),
			run,
		});
		expect(probedHosts).toEqual(["node2"]);
		expect(picked).toMatchObject({ kind: "picked", host: "node2", repo: "/node2/work/app", auto: true });
		expect(resolveRemoteRepo("/a/b/", "node2", { repos: { "/a/b": "/r/b/" } })).toBe("/r/b");
	});

	test("skips unreachable node3, orders equal nodes by weight/localPenalty, and spreads bursts via noteWorkerStarted", async () => {
		const cache = createRemoteProbeCache();
		let node3Reachable = false;
		const run: ProcessRunner = async (cmd) => {
			const host = cmd[cmd.indexOf("--") + 1];
			if (host === "node3" && !node3Reachable) {
				return { code: 255, stdout: "", stderr: "Host down", timedOut: false };
			}
			return {
				code: 0,
				stdout: probeStdout({ freeMemGiB: 16, totalMemGiB: 24, load15: 0.4, workers: 0 }),
				timedOut: false,
			};
		};
		const common = {
			requestedHost: undefined,
			specRepo: "/home/worker/work/jabbu-pocket",
			herdrOn: false,
			localRunnable: true,
			dispatchPool: { defaultAuto: true, localPenalty: 20, probeTtlMs: 20_000 } satisfies DispatchPoolConfig,
			dispatchHosts: baseHosts,
			hostLoad: idleHostLoad(16, 0.4),
			diskHeadroom: () => healthyDisk(),
			probeCache: cache,
			run,
			now: () => NOW,
		};

		// node3 unreachable -> node2 wins over local (localPenalty=20 vs node2 weight=+10)
		const first = await pickTaskHost(common);
		expect(first).toMatchObject({ kind: "picked", host: "node2", repo: "/home/worker/work/jabbu-pocket", auto: true });

		// Now bring node3 online with a fresh cache and verify burst spreading: node3 (+25) -> node2 (+10) -> node3 (1 vs 1, +25 wins)
		cache.clear();
		node3Reachable = true;
		const pick1 = await pickTaskHost(common);
		expect(pick1).toMatchObject({ kind: "picked", host: "node3", repo: "/remote/node3/jabbu-pocket" });
		cache.noteWorkerStarted("node3");
		const pick2 = await pickTaskHost(common);
		expect(pick2).toMatchObject({ kind: "picked", host: "node2" });
		cache.noteWorkerStarted("node2");
		cache.noteWorkerStarted("node2");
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
		const run: ProcessRunner = async () => ({
			code: 0,
			stdout: probeStdout({ freeMemGiB: 16, totalMemGiB: 24, workers: 0 }),
			timedOut: false,
		});
		const hosts: Record<string, DispatchHostConfig> = {
			node2: {
				ssh: "node2",
				runtime: "ssh-omp",
				workDir: "/home/worker/work",
				pool: { enabled: true, weight: 10, maxWorkers: 1, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
				repos: { "/home/worker/work/jabbu-pocket": "/home/worker/work/jabbu-pocket" },
			},
		};
		const common = {
			requestedHost: undefined,
			specRepo: "/home/worker/work/jabbu-pocket",
			herdrOn: false,
			localRunnable: false,
			dispatchPool: { defaultAuto: true, probeTtlMs: 20_000 } satisfies DispatchPoolConfig,
			dispatchHosts: hosts,
			probeCache: cache,
			run,
			now: () => NOW,
		};
		const first = await pickTaskHost(common);
		expect(first).toMatchObject({ kind: "picked", host: "node2", auto: true });
		// The dispatch caller reserves the pick until the worker starts (or the start fails).
		cache.noteInflightStarted("node2");
		const second = await pickTaskHost(common);
		expect(second.kind).toBe("refused");
		if (second.kind === "refused") {
			expect(second.reasons.some((r) => r.includes("node2: activeWorkers 1/1"))).toBe(true);
		}
		// A failed start releases the reservation: the slot opens again.
		cache.noteInflightEnded("node2");
		const third = await pickTaskHost(common);
		expect(third).toMatchObject({ kind: "picked", host: "node2", auto: true });
	});

	test("refuses with per-node reasons when all candidates violate capacity floors", async () => {
		const run: ProcessRunner = async (cmd) => {
			const host = cmd[cmd.indexOf("--") + 1];
			if (host === "node3") return { code: 255, stdout: "", stderr: "unreachable", timedOut: false };
			return { code: 0, stdout: probeStdout({ freeMemGiB: 16, totalMemGiB: 24, workers: 3 }), timedOut: false };
		};
		const res = await pickTaskHost({
			requestedHost: "auto",
			specRepo: "/home/worker/work/jabbu-pocket",
			herdrOn: true,
			localRunnable: true,
			dispatchPool: { defaultAuto: true },
			dispatchHosts: baseHosts,
			hostLoad: idleHostLoad(1.5, 0.5), // 1.5/24 = 6.25% < 10%
			diskHeadroom: () => healthyDisk(),
			probeCache: createRemoteProbeCache(),
			run,
		});
		expect(res.kind).toBe("refused");
		if (res.kind !== "refused") return;
		expect(res.reasons.some((r) => r.includes("node3: unreachable"))).toBe(true);
		expect(res.reasons.some((r) => r.includes("node2: activeWorkers 3/3"))).toBe(true);
		expect(res.reasons.some((r) => r.includes("local: 호스트 메모리 여유"))).toBe(true);
		expect(res.fallback).toEqual({ host: "node2", repo: "/home/worker/work/jabbu-pocket" });

		// Also reject remote disk/mem floors and localRunnable=false
		const lowDiskRun: ProcessRunner = async (cmd) => {
			const host = cmd[cmd.indexOf("--") + 1];
			if (host === "node3") {
				return { code: 0, stdout: probeStdout({ freeMemGiB: 2, totalMemGiB: 24, freeDiskGiB: 30 }), timedOut: false };
			}
			return { code: 0, stdout: probeStdout({ freeMemGiB: 16, freeDiskGiB: 5, totalDiskGiB: 100 }), timedOut: false };
		};
		const lowRes = await pickTaskHost({
			requestedHost: "auto",
			specRepo: "/home/worker/work/jabbu-pocket",
			herdrOn: false,
			localRunnable: false,
			dispatchPool: { defaultAuto: true },
			dispatchHosts: baseHosts,
			probeCache: createRemoteProbeCache(),
			run: lowDiskRun,
		});
		expect(lowRes.kind).toBe("refused");
		if (lowRes.kind === "refused") {
			expect(lowRes.reasons.some((r) => r.includes("node3: 여유 메모리"))).toBe(true);
			expect(lowRes.reasons.some((r) => r.includes("node2: 여유 디스크"))).toBe(true);
			expect(lowRes.reasons.some((r) => r.includes("local: 로컬 워커 런타임 없음"))).toBe(true);
		}
	});

	test("herdr host: omp rpc sessions count as workers, so a busy herdr host trips maxWorkers (r72 F2)", () => {
		const probe = parseRemoteProbeOutput(
			"nodeH",
			"nodeH",
			`${probeStdout({ freeMemGiB: 20, workers: 0 })}\nSESSIONS 3`,
			NOW,
		);
		expect(probe.activeWorkers).toBe(0);
		expect(probe.ompSessions).toBe(3);
		const entry: DispatchHostConfig = {
			ssh: "nodeH",
			runtime: "herdr",
			pool: { enabled: true, weight: 0, maxWorkers: 3, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
		};
		const { eval: ev } = evaluateRemote("nodeH", entry, "/remote/repo", probe, 20);
		expect(ev.activeWorkers).toBe(3);
		expect(ev.passed).toBe(false);
		expect(ev.reason).toContain("activeWorkers 3/3");
	});

	test("herdr host below the cap still passes, and ssh-omp hosts do not count sessions (r72 F2)", () => {
		const probe = parseRemoteProbeOutput(
			"nodeH",
			"nodeH",
			`${probeStdout({ freeMemGiB: 20, workers: 0 })}\nSESSIONS 2`,
			NOW,
		);
		const herdrEntry: DispatchHostConfig = {
			ssh: "nodeH",
			runtime: "herdr",
			pool: { enabled: true, weight: 0, maxWorkers: 3, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
		};
		const herdr = evaluateRemote("nodeH", herdrEntry, "/remote/repo", probe, 20).eval;
		expect(herdr.activeWorkers).toBe(2);
		expect(herdr.passed).toBe(true);
		// The same probe without sessions scores 50 points higher (2 workers × 25): sessions penalise the score.
		const idle = evaluateRemote(
			"nodeH",
			herdrEntry,
			"/remote/repo",
			parseRemoteProbeOutput("nodeH", "nodeH", probeStdout({ freeMemGiB: 20, workers: 0 }), NOW),
			20,
		).eval;
		expect(idle.score ?? 0).toBeCloseTo((herdr.score ?? 0) + 50, 5);
		// ssh-omp hosts run their workers as units: sessions are not workers there.
		const sshEntry: DispatchHostConfig = { ...herdrEntry, runtime: "ssh-omp" };
		const ssh = evaluateRemote("nodeH", sshEntry, "/remote/repo", probe, 20).eval;
		expect(ssh.activeWorkers).toBe(0);
		expect(ssh.passed).toBe(true);
	});


	test("herdr host without a runtime still counts omp sessions (r73 F1)", () => {
		const probe = parseRemoteProbeOutput(
			"nodeH",
			"nodeH",
			`${probeStdout({ freeMemGiB: 20, workers: 0 })}\nSESSIONS 3`,
			NOW,
		);
		// No `runtime` key: the guide's default is herdr, so the #1672 fold must apply here too.
		const entry: DispatchHostConfig = {
			ssh: "nodeH",
			pool: { enabled: true, weight: 0, maxWorkers: 3, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
		};
		const { eval: ev } = evaluateRemote("nodeH", entry, "/remote/repo", probe, 20);
		expect(ev.activeWorkers).toBe(3);
		expect(ev.passed).toBe(false);
		expect(ev.reason).toContain("activeWorkers 3/3");
	});
});

describe("buildDispatchTool integration with dispatchPool", () => {
	const specInput = {
		title: "3노드 자동 분배 테스트",
		risk: "L2",
		goal: "자동 호스트 선택 검증",
		scope: ["src/a.ts"],
		exclusions: ["없음"],
		acceptance: ["통과"],
		repo: "/home/worker/work/jabbu-pocket",
	};

	function makeToolRig(opts: {
		pool?: DispatchPoolConfig;
		hosts?: Record<string, DispatchHostConfig>;
		run?: ProcessRunner;
		hostLoad?: Partial<HostLoadReader>;
		approve?: (summary: string) => Promise<"approved" | "denied">;
		headless?: boolean;
	}) {
		const db = new Database(":memory:", { strict: true });
		const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => NOW } });
		const transport = new FakeDiscordTransport();
		const origins = new Set<string>();
		const probeCache = createRemoteProbeCache();
		const logs: string[] = [];
		const tool = buildDispatchTool({
			originKey: "discord/ch/100",
			ompExecutable: "/usr/bin/omp",
			homeDir: "/tmp/jabbu-pool-test",
			workspaceDir: "/tmp/jabbu-pool-ws",
			dispatchPool: () => opts.pool,
			dispatchHosts: () => opts.hosts,
			...(opts.approve !== undefined
				? {
						approve: async (summary) => {
							const fn = opts.approve;
							return fn ? fn(summary) : "denied";
						},
					}
				: {}),
			tasks: {
				ledger,
				threadRef: () => "100:200",
				rootText: () => "작업 요청",
				channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
				now: () => NOW,
				timezone: "Asia/Seoul",
				hostOps: () => makeFakeHostOps(),
				hostLoad: opts.hostLoad ?? idleHostLoad(12),
				diskHeadroom: () => healthyDisk(),
				...(opts.headless
					? {
							headless: {
								sessionDirFor: (origin) => `/tmp/${origin}`,
								ensureOrigin: (origin) => {
									origins.add(origin);
								},
								hasOrigin: (origin) => origins.has(origin),
								async route() {},
								busy: () => false,
								sessionFile: () => undefined,
								lastAgyAnswer: () => undefined,
								async pauseTurn() {
									return { busy: false, settled: true };
								},
								async stopWhenIdle() {},
								async resumePending() {},
							},
						}
					: {}),
			},
			probeCache,
			run:
				opts.run ??
				(async (cmd) => {
					if (cmd.join(" ").includes("realpath --"))
						return { code: 0, stdout: "/node2/jabbu-pocket-t-20261203-01\n", timedOut: false };
					return { code: 0, stdout: probeStdout({ freeMemGiB: 18, workers: 0 }), timedOut: false };
				}),
			log: { info: (e) => logs.push(e), warn: (e) => logs.push(e) },
		});
		return { tool, ledger, probeCache, logs };
	}

	const node2Config: DispatchHostConfig = {
		ssh: "node2",
		runtime: "ssh-omp",
		workDir: "/home/worker/work",
		pool: { enabled: true, weight: 10, maxWorkers: 3 },
		repos: { "/home/worker/work/jabbu-pocket": "/node2/jabbu-pocket" },
	};
	const node3Config: DispatchHostConfig = {
		ssh: "node3",
		runtime: "ssh-omp",
		workDir: "/home/worker/work",
		pool: { enabled: true, weight: 25, maxWorkers: 3 },
		repos: { "/home/worker/work/jabbu-pocket": "/node3/jabbu-pocket" },
	};
	const hosts: Record<string, DispatchHostConfig> = { node2: node2Config, node3: node3Config };

	test("auto-picks node2 when defaultAuto=true, maps remote repo, records ssh-omp, and spreads next task", async () => {
		const run: ProcessRunner = async (cmd) => {
			const host = cmd[cmd.indexOf("--") + 1];
			if (host === "node3" && cmd.join(" ").includes("/proc/meminfo")) {
				return { code: 255, stdout: "", stderr: "down", timedOut: false };
			}
			if (cmd.join(" ").includes("realpath --")) {
				return { code: 0, stdout: "/node2/jabbu-pocket-t-20261203-01\n", timedOut: false };
			}
			return { code: 0, stdout: probeStdout({ freeMemGiB: 18, workers: 0 }), timedOut: false };
		};
		const { tool, ledger, logs } = makeToolRig({
			pool: { defaultAuto: true },
			hosts,
			run,
			headless: true,
		});

		const out1 = await tool.execute(
			{ task: "원격으로 처리", taskSpec: specInput },
			{ signal: new AbortController().signal },
		);
		expect(out1).toContain("T-20261203-01 등록·시작했습니다 (워크트리 node2:/node2/jabbu-pocket-t-20261203-01");
		expect(ledger.require("T-20261203-01").runtime).toBe("ssh-omp");
		expect(ledger.require("T-20261203-01").repo).toBe("/node2/jabbu-pocket");
		expect(logs).toContain("dispatch_pool_picked");

		// Explicit host:"local" overrides defaultAuto=true
		const out2 = await tool.execute(
			{ host: "local", task: "로컬에서 처리", taskSpec: specInput },
			{ signal: new AbortController().signal },
		);
		expect(out2).toContain("T-20261203-02 등록·시작했습니다 (워크트리 local:");
		expect(ledger.require("T-20261203-02").runtime).toBe("headless");
	});

	test("supports explicit host:auto when defaultAuto=false, and enforces host:auto/local guards", async () => {
		const { tool, ledger } = makeToolRig({
			pool: { defaultAuto: false },
			hosts: { node2: node2Config },
			headless: true,
		});

		const autoPicked = await tool.execute(
			{ host: "auto", task: "자동 선택 실행", taskSpec: specInput },
			{ signal: new AbortController().signal },
		);
		expect(autoPicked).toContain("T-20261203-01 등록·시작했습니다 (워크트리 node2:");

		const localStarted = await tool.execute(
			{ host: "local", task: "로컬 실행", taskSpec: specInput },
			{ signal: new AbortController().signal },
		);
		expect(localStarted).toContain("T-20261203-02 등록·시작했습니다 (워크트리 local:");
		expect(ledger.require("T-20261203-02").host).toBeNull();

		// Resume with host:"local" succeeds on local task, fails on remote task; host:"auto" is rejected on resume and non-taskSpec
		const resumedLocal = await tool.execute(
			{ host: "local", task: "이어서 해", taskSpec: { id: "T-20261203-02" } },
			{ signal: new AbortController().signal },
		);
		expect(resumedLocal).toContain("T-20261203-02:");
		await expect(
			tool.execute(
				{ host: "local", task: "틀림", taskSpec: { id: "T-20261203-01" } },
				{ signal: new AbortController().signal },
			),
		).rejects.toThrow("host 불일치");
		await expect(
			tool.execute(
				{ host: "auto", task: "재개", taskSpec: { id: "T-20261203-01" } },
				{ signal: new AbortController().signal },
			),
		).rejects.toThrow("taskSpec 재개에는 host: auto를 쓸 수 없습니다");
		await expect(
			tool.execute({ host: "auto", name: "a1", task: "조사" }, { signal: new AbortController().signal }),
		).rejects.toThrow("host: auto는 taskSpec 신규 등록에서만 쓸 수 있습니다");

		// Non-taskSpec worker read with host:"local" routes to local worker
		const readLocal = await tool.execute(
			{ host: "local", name: "t-20261203-02" },
			{ signal: new AbortController().signal },
		);
		expect(readLocal).toContain("▸ t-20261203-02 최근 출력:");
	});

	test("handles pool refusal and single force approval card", async () => {
		let approveCalls = 0;
		const run: ProcessRunner = async (cmd) => {
			if (cmd.join(" ").includes("/proc/meminfo")) {
				return { code: 0, stdout: probeStdout({ freeMemGiB: 16, workers: 3 }), timedOut: false };
			}
			if (cmd.join(" ").includes("realpath --")) {
				return { code: 0, stdout: "/node2/jabbu-pocket-t-20261203-01\n", timedOut: false };
			}
			return { code: 0, stdout: "", timedOut: false };
		};
		const rigDenied = makeToolRig({
			pool: { defaultAuto: true },
			hosts: { node2: node2Config },
			hostLoad: idleHostLoad(1),
			run,
			headless: true,
			approve: async () => {
				approveCalls += 1;
				return "denied";
			},
		});

		const refused = await rigDenied.tool.execute(
			{ task: "강행 없이 요청", taskSpec: specInput },
			{ signal: new AbortController().signal },
		);
		expect(refused).toContain("시작 거부:");
		expect(refused).toContain("node2: activeWorkers 3/3");
		expect(approveCalls).toBe(0);

		const forcedDenied = await rigDenied.tool.execute(
			{ task: "강행 거부", force: true, taskSpec: specInput },
			{ signal: new AbortController().signal },
		);
		expect(forcedDenied).toContain("시작 거부:");
		expect(approveCalls).toBe(1);

		let forceApprovedCalls = 0;
		const rigApproved = makeToolRig({
			pool: { defaultAuto: true },
			hosts: { node2: node2Config },
			hostLoad: idleHostLoad(1),
			run,
			headless: true,
			approve: async () => {
				forceApprovedCalls += 1;
				return "approved";
			},
		});
		const forcedOk = await rigApproved.tool.execute(
			{ task: "강행 승인", force: true, taskSpec: specInput },
			{ signal: new AbortController().signal },
		);
		expect(forceApprovedCalls).toBe(1);
		expect(forcedOk).toContain("T-20261203-01 등록·시작했습니다 (워크트리 node2:");
	});
});

describe("dashboard dispatchPool snapshot and card rendering", () => {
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
			timezone: "Asia/Seoul",
			path: join(home.dir, "jabbu.db"),
			clock: { now: () => NOW },
			redact: (text) => text,
		});
		store.close();
		return home;
	}

	test("omits dispatchPool on single-node config and renders pool card on multi-node config", async () => {
		const home = createDashboardHome();
		let sshCalls = 0;
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") {
				sshCalls += 1;
				const host = cmd[cmd.indexOf("--") + 1];
				if (host === "node3") return { code: 255, stdout: "", stderr: "Connection refused", timedOut: false };
				// Full probe (LAVG): a legacy LOAD-only answer leaves load1 null, so the rail would show
				// "리소스 데이터 없음" instead of the metrics body asserted below (r57 F6).
				return {
					code: 0,
					stdout: probeStdout({ freeMemGiB: 20, totalMemGiB: 24, workers: 2, lavg: [1.6, 0.9, 0.4] }),
					timedOut: false,
				};
			}
			return { code: 0, stdout: "", timedOut: false };
		};

		const singleSnap = await buildSnapshot({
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
			hostOps: () => makeFakeHostOps(),
			usageLimits: true,
		});
		expect(singleSnap.dispatchPool).toBeUndefined();
		expect(sshCalls).toBe(0);

		const multiSnap = await buildSnapshot({
			homeDir: home.dir,
			repoDir: home.dir,
			config: {
				...home.config,
				dispatchPool: { defaultAuto: true, localPenalty: 20 },
				dispatchHosts: {
					node2: { ssh: "node2", runtime: "ssh-omp", pool: { enabled: true, maxWorkers: 3 } },
					node3: { ssh: "node3", runtime: "ssh-omp", pool: { enabled: true, maxWorkers: 4 } },
				},
			},
			timezone: "Asia/Seoul",
			now: () => NOW,
			callDaemon: async () => {
				throw new Error("offline");
			},
			run,
			ompVersion: async () => "omp 19.4.1",
			hostOps: () => makeFakeHostOps(),
			usageLimits: true,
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

		const html = renderDashboardMain(multiSnap, undefined, NOW, { view: "system" });
		expect(html).toContain('data-card="pool"');
		expect(html).toContain("워커 풀 · 자동");
		expect(html).toContain("node2");
		expect(html).toContain("워커 2/3");
		expect(html).toContain("node3");
		expect(html).toContain("연결 불가");

		const inboxHtml = renderDashboardMain(multiSnap, undefined, NOW, { view: "inbox" });
		expect(inboxHtml).toContain('class="dash-rail"');
		// Multi-node rail: one equal card per host instead of the single-host system card.
		expect(inboxHtml).toContain('aria-label="local"');
		expect(inboxHtml).toContain("node2 · 4코어");
		expect(inboxHtml).toContain("가용 20.0 GB / 24.0 GB");
		expect(inboxHtml).toContain("브라우저 데이터 없음");
		expect(inboxHtml).toContain("node3 · 연결 불가");
		expect(inboxHtml).toContain("워커 2/3");
		expect(inboxHtml).not.toContain("30초 주기");
		expect(inboxHtml).toContain('aria-label="워커 풀"');
		expect(inboxHtml).toContain("워커 풀 · 자동 · 20초 주기");

		const singleInbox = renderDashboardMain({ ...multiSnap, dispatchPool: undefined }, undefined, NOW, {
			view: "inbox",
		});
		expect(singleInbox).toContain("시스템 · 30초 주기");
		expect(singleInbox).not.toContain('aria-label="워커 풀"');

		const errInbox = renderDashboardMain(
			{ ...multiSnap, dispatchPool: { ok: false, error: "probe failed" } },
			undefined,
			NOW,
			{ view: "inbox" },
		);
		expect(errInbox).toContain('aria-label="워커 풀"');
		expect(errInbox).toContain("probe failed");
	});

	test("dashboard pool counts in-flight simple runs through the shared probe cache, surviving a re-probe", async () => {
		let now = NOW;
		const cache = createRemoteProbeCache();
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh")
				return {
					code: 0,
					stdout: probeStdout({ freeMemGiB: 20, workers: 1, lavg: [1.6, 0.9, 0.4] }),
					timedOut: false,
				};
			return { code: 0, stdout: "", timedOut: false };
		};
		const config: { dispatchPool: DispatchPoolConfig; dispatchHosts: Record<string, DispatchHostConfig> } = {
			dispatchPool: { defaultAuto: true, localPenalty: 20, probeTtlMs: 20_000 },
			dispatchHosts: {
				node2: { ssh: "node2", runtime: "ssh-omp", pool: { enabled: true, maxWorkers: 3 } },
			},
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
				return {
					code: 0,
					stdout: probeStdout({ freeMemGiB: 20, workers: 1, lavg: [1.6, 0.9, 0.4] }),
					timedOut: false,
				};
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

	test("a partial remote probe renders '리소스 데이터 없음' instead of zero-filled metrics", async () => {
		const home = createDashboardHome();
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh")
				// Legacy LOAD only: load1/load5 stay null, so the node carries no `hm` (r57 F6).
				return { code: 0, stdout: probeStdout({ freeMemGiB: 20, totalMemGiB: 24, workers: 2 }), timedOut: false };
			return { code: 0, stdout: "", timedOut: false };
		};
		const snap = await buildSnapshot({
			homeDir: home.dir,
			repoDir: home.dir,
			config: {
				...home.config,
				dispatchPool: { defaultAuto: true, localPenalty: 20 },
				dispatchHosts: {
					node2: { ssh: "node2", runtime: "ssh-omp", pool: { enabled: true, maxWorkers: 3 } },
				},
			},
			timezone: "Asia/Seoul",
			now: () => NOW,
			callDaemon: async () => {
				throw new Error("offline");
			},
			run,
			ompVersion: async () => "omp 19.4.1",
			hostOps: () => makeFakeHostOps(),
			usageLimits: true,
		});
		expect(snap.dispatchPool?.ok).toBe(true);
		if (snap.dispatchPool?.ok) {
			const node2 = snap.dispatchPool.nodes.find((node) => node.host === "node2");
			expect(node2?.reachable).toBe(true);
			expect(node2?.hm).toBeUndefined();
		}
		const inboxHtml = renderDashboardMain(snap, undefined, NOW, { view: "inbox" });
		expect(inboxHtml).toContain("리소스 데이터 없음");
		expect(inboxHtml).not.toContain("가용 0.0 GB");
		expect(inboxHtml).not.toContain("0.00 / 4코어");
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
		const snapPromise = buildSnapshot({
			homeDir: home.dir,
			repoDir: home.dir,
			config: { ...home.config },
			timezone: "Asia/Seoul",
			now: () => NOW,
			callDaemon: () => daemonGate.promise,
			run,
			ompVersion: async () => "omp 19.4.1",
			hostOps: () => makeFakeHostOps(),
			usageLimits: true,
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

describe("resolveRemoteRepo linked worktree fallback", () => {
	const temps: string[] = [];
	afterEach(() => {
		for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const makeTempRoot = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-host-picker-wt-"));
		temps.push(dir);
		return dir;
	};

	test("maps a linked git worktree through its main checkout in entry.repos and lanes.land", async () => {
		const root = makeTempRoot();
		const mainRepo = join(root, "my-wiki");
		const wtDir = join(root, "my-wiki-plan-dashboard");
		const wtGitDir = join(mainRepo, ".git", "worktrees", "my-wiki-plan-dashboard");
		mkdirSync(wtGitDir, { recursive: true });
		mkdirSync(wtDir, { recursive: true });
		writeFileSync(join(wtGitDir, "commondir"), "../..\n");
		writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`);

		expect(resolveRemoteRepo(wtDir, "oci2", { repos: { [mainRepo]: "/remote/my-wiki/" } })).toBe("/remote/my-wiki");
		expect(
			resolveRemoteRepo(wtDir, "oci2", {}, { [mainRepo]: { mode: "pr", remotes: { oci2: "/remote/land/my-wiki" } } }),
		).toBe("/remote/land/my-wiki");
		expect(
			resolveRemoteRepo(wtDir, "oci2", {
				repos: { [mainRepo]: "/remote/my-wiki", [wtDir]: "/remote/explicit-wt" },
			}),
		).toBe("/remote/explicit-wt");

		const run: ProcessRunner = async () => ({
			code: 0,
			stdout: probeStdout({ freeMemGiB: 20, totalMemGiB: 24, load15: 0.3, workers: 0 }),
			stderr: "",
			timedOut: false,
		});
		const picked = await pickTaskHost({
			requestedHost: undefined,
			specRepo: wtDir,
			herdrOn: false,
			localRunnable: true,
			dispatchPool: { defaultAuto: true, localPenalty: 20 } satisfies DispatchPoolConfig,
			dispatchHosts: {
				oci2: {
					ssh: "oci2",
					runtime: "ssh-omp",
					workDir: "/remote",
					pool: { enabled: true, weight: 10, maxWorkers: 3 },
					repos: { [mainRepo]: "/remote/my-wiki" },
				},
			},
			hostLoad: idleHostLoad(16, 1.0),
			diskHeadroom: () => healthyDisk(),
			probeCache: createRemoteProbeCache(),
			run,
			now: () => NOW,
		});
		expect(picked).toMatchObject({ kind: "picked", host: "oci2", repo: "/remote/my-wiki", auto: true });
	});

	test("maps a linked worktree of a --separate-git-dir main repo, and a bare git dir maps to nothing", () => {
		const root = makeTempRoot();
		const mainRepo = join(root, "sepwork");
		const sepGit = join(root, "sep.git");
		const wtDir = join(root, "sepwork-plan");
		git(root, "init", "-q", "--separate-git-dir", sepGit, "sepwork");
		writeFileSync(join(mainRepo, "README.md"), "hello\n");
		git(mainRepo, "add", "--", "README.md");
		git(mainRepo, "commit", "-q", "-m", "init");
		git(mainRepo, "worktree", "add", "-q", wtDir);
		// git does not write core.worktree on --separate-git-dir (verified on git 2.43.0): the checkout is named
		// there by configuration, which is what the fix reads.
		git(mainRepo, "config", "core.worktree", mainRepo);

		const entry = { repos: { [mainRepo]: "/remote/sepwork" } };
		expect(resolveRemoteRepo(wtDir, "oci2", entry)).toBe("/remote/sepwork");
		// The main checkout itself is not a linked worktree (its git dir carries no commondir file).
		expect(resolveWorktreeMainRepo(mainRepo)).toBeUndefined();

		// Without core.worktree the main checkout is undiscoverable from the common dir (even `git worktree list`
		// reports the git dir as the main worktree): the mapping stays undefined, local-only, as before.
		const mainRepo2 = join(root, "sepwork2");
		const wtDir2 = join(root, "sepwork2-plan");
		git(root, "init", "-q", "--separate-git-dir", join(root, "sep2.git"), "sepwork2");
		writeFileSync(join(mainRepo2, "README.md"), "hello\n");
		git(mainRepo2, "add", "--", "README.md");
		git(mainRepo2, "commit", "-q", "-m", "init");
		git(mainRepo2, "worktree", "add", "-q", wtDir2);
		expect(resolveRemoteRepo(wtDir2, "oci2", { repos: { [mainRepo2]: "/remote/sepwork2" } })).toBeUndefined();

		// A bare git dir has no core.worktree: a linked worktree pointing at it maps to nothing, not to the git dir.
		const bareGit = join(root, "bare.git");
		const bareWtGitDir = join(bareGit, "worktrees", "wt1");
		const bareWt = join(root, "bare-wt");
		mkdirSync(bareWtGitDir, { recursive: true });
		mkdirSync(bareWt, { recursive: true });
		writeFileSync(join(bareGit, "config"), "[core]\n\tbare = true\n");
		writeFileSync(join(bareWtGitDir, "commondir"), "../..\n");
		writeFileSync(join(bareWt, ".git"), `gitdir: ${bareWtGitDir}\n`);
		expect(resolveRemoteRepo(bareWt, "oci2", entry)).toBeUndefined();
		expect(resolveWorktreeMainRepo(bareWt)).toBeUndefined();
	});

	test("r70 F6: a duplicate core.worktree keeps the last value, under a commented [core] header", () => {
		const root = makeTempRoot();
		const mainRepo = join(root, "sepwork-dup");
		const sepGit = join(root, "sep-dup.git");
		const wtDir = join(root, "sepwork-dup-plan");
		git(root, "init", "-q", "--separate-git-dir", sepGit, "sepwork-dup");
		writeFileSync(join(mainRepo, "README.md"), "hello\n");
		git(mainRepo, "add", "--", "README.md");
		git(mainRepo, "commit", "-q", "-m", "init");
		git(mainRepo, "worktree", "add", "-q", wtDir);
		git(mainRepo, "config", "core.worktree", mainRepo);
		// Hand-edit the config the way a moved checkout leaves it: a stale line above the corrected one,
		// and a trailing comment on the [core] header. The first value would map to the stale checkout.
		const configPath = join(sepGit, "config");
		const edited = readFileSync(configPath, "utf8")
			.replace("[core]", "[core] # moved checkout")
			.replace(`\tworktree = ${mainRepo}\n`, `\tworktree = /stale/old\n\tworktree = ${mainRepo}\n`);
		writeFileSync(configPath, edited);
		expect(resolveRemoteRepo(wtDir, "oci2", { repos: { [mainRepo]: "/remote/sepwork-dup" } })).toBe(
			"/remote/sepwork-dup",
		);
	});

	test("does not falsely match a submodule or a non-worktree look-alike directory", () => {
		const root = makeTempRoot();
		const mainRepo = join(root, "my-wiki");
		const subDir = join(mainRepo, "vendor", "sub");
		const subGitDir = join(mainRepo, ".git", "modules", "sub");
		const lookAlike = join(root, "my-wiki-lookalike");
		mkdirSync(subGitDir, { recursive: true });
		mkdirSync(subDir, { recursive: true });
		mkdirSync(lookAlike, { recursive: true });
		writeFileSync(join(subDir, ".git"), `gitdir: ${subGitDir}\n`);

		const entry = { repos: { [mainRepo]: "/remote/my-wiki" } };
		expect(resolveRemoteRepo(subDir, "oci2", entry)).toBeUndefined();
		expect(resolveRemoteRepo(lookAlike, "oci2", entry)).toBeUndefined();
	});

	test("core.worktree: case-insensitive key, quoted values with escapes, and trailing comments (r69 F3)", () => {
		const root = makeTempRoot();
		const main = join(root, "main");
		const spaced = join(root, "with space");
		const quoted = join(root, 'a"b');
		const backslash = join(join(root, "main.git"), "C:\\repo");
		const mainGit = join(root, "main.git");
		const wtGit = join(root, "wt-git");
		const wt = join(root, "wt");
		mkdirSync(mainGit, { recursive: true });
		mkdirSync(wtGit, { recursive: true });
		mkdirSync(wt, { recursive: true });
		writeFileSync(join(wtGit, "commondir"), "../main.git\n");
		writeFileSync(join(wt, ".git"), `gitdir: ${wtGit}\n`);
		const entry = {
			repos: {
				[main]: "/remote/main",
				[spaced]: "/remote/spaced",
				[quoted]: "/remote/quoted",
				[backslash]: "/remote/backslash",
			},
		};
		/** A git-config quoting of a path: backslashes and quotes escaped, the value wrapped in quotes. */
		const quote = (path: string): string => `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
		const resolve = (config: string): string | undefined => {
			writeFileSync(join(mainGit, "config"), config);
			return resolveRemoteRepo(wt, "oci2", entry);
		};

		// The key is case-insensitive (git config keys are); a relative value resolves against the git dir.
		expect(resolve(`[core]\n\tWorktree = ${main}\n`)).toBe("/remote/main");
		expect(resolve("[core]\n\tworktree = ../main\n")).toBe("/remote/main");
		// A quoted value keeps its space; an escaped quote inside it unescapes; a trailing comment is ignored.
		expect(resolve(`[core]\n\tworktree = ${quote(spaced)}\n`)).toBe("/remote/spaced");
		expect(resolve(`[core]\n\tworktree = ${quote(quoted)} # the checkout\n`)).toBe("/remote/quoted");
		// An unquoted value still ends at the comment (the old behaviour).
		expect(resolve(`[core]\n\tworktree = ${main} ; a comment\n`)).toBe("/remote/main");
		// A doubled backslash inside quotes is one backslash (a Windows-style path).
		expect(resolve(`[core]\n\tworktree = ${quote("C:\\repo")}\n`)).toBe("/remote/backslash");
		// Outside [core] the key means nothing.
		expect(resolve(`[other]\n\tworktree = ${main}\n`)).toBeUndefined();
	});
});
