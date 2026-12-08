import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StatusReport } from "../src/daemon/status";
import type { BoardPanel } from "../src/dashboard/board";
import { clearContextLoad, withContextLoad } from "../src/dashboard/context-load";
import {
	clearHostMetricsCache,
	HOST_METRICS_TTL_MS,
	type HostMetricsInfo,
	parseMeminfo,
	readHostMetrics,
} from "../src/dashboard/host-metrics";
import { SCRIPT } from "../src/dashboard/html";
import { contextBar, renderLimitsPop } from "../src/dashboard/load-view";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { fmtContextRatio, renderActiveCards, renderQuotaGrid, renderQuotaSysCard } from "../src/dashboard/p0-renderers";
import { readPeerAlerts } from "../src/dashboard/peer-health";
import type { PeerInstall } from "../src/dashboard/peers";
import type { PoolNodeInfo } from "../src/dashboard/pool-nodes";
import {
	buildRemotePeerProbeScript,
	clearRemotePeerHealthCache,
	parseRemotePeerProbeOutput,
	probeRemotePeerHealth,
} from "../src/dashboard/remote-peer-health";
import type { Section } from "../src/dashboard/section";
import { buildSnapshot, type DashboardSnapshot, type SnapshotDeps } from "../src/dashboard/snapshot";
import { homeChangeStamp } from "../src/dashboard/snapshot-cache";
import type { ThreadInfo } from "../src/dashboard/turn-board";
import type { UsageLimitsInfo } from "../src/dashboard/usage-limits";
import { applyAgyBlockedOverlay, readAgyBlockedOverlay } from "../src/dashboard/usage-limits-agy";
import type { ProcessRunner } from "../src/dispatch/omp";
import { parseBrowserPs, parseMemoryPressure } from "../src/ops/host-signals";
import { openStore } from "../src/store/db";
import { makeHome } from "./helpers/bot-home";

const NOW = Date.parse("2026-11-27T14:00:00+09:00");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let tempDir: string;
beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "jabbu-p0-"));
	clearHostMetricsCache();
	clearContextLoad();
});
afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

const baseSnap = (extra: Partial<DashboardSnapshot> = {}): DashboardSnapshot => ({
	generatedAt: "2026-11-27T14:00:00+09:00",
	timezone: "Asia/Seoul",
	daemon: {
		ok: true,
		running: true,
		ompVersion: "omp/19.2.1",
		origins: 4,
		busy: 1,
		ledger: { pending: 0, inflight: 0, confirmed: 10, ambiguous: 0, expired: 0 },
		inbound: { pending: 0, dispatched: 1, answered: 10, failed_notified: 0, discarded: 0, uncertain: 0 },
		monitors: { count: 1, next: null },
		openGates: [],
		hostSessions: { count: 7, ceiling: 8 },
	},
	turns: { ok: true, items: [], threads: [] },
	tasks: { ok: true, items: [] },
	lanes: { ok: true, items: [] },
	herdr: { ok: true, hosts: [] },
	approvals: {
		ok: true,
		stats: { days: 7, approved: 0, denied: 0, expired: 0, replied: 0, medianAnswerMs: null },
		recent: [],
		items: [],
	},
	monitors: { ok: true, items: [] },
	alerts: { ok: true, items: [] },
	gates: { ok: true, items: [{ name: "daemon", state: "closed", detail: "ok" }] },
	backup: { ok: true, local: { at: "2026-11-27T13:30:00+09:00", ageMs: 1_800_000 }, offsite: null },
	jobs: { ok: true, items: [] },
	...extra,
});

const mkThread = (over: Partial<ThreadInfo> = {}): ThreadInfo => ({
	originKey: "discord/ch/300000000000000001/t/1",
	threadRef: "300000000000000001:1",
	kind: "message",
	title: "활성 작업 스레드",
	column: "working",
	latest: {
		inboundId: 1,
		state: "dispatched",
		createdAt: "2026-11-27T13:50:00+09:00",
		preview: "진행 중",
		ageMs: 600_000,
		silentMs: 10_000,
		stalled: false,
		waitReason: null,
	},
	turnCount: 2,
	openCount: 1,
	runCount: 1,
	pendingCount: 0,
	stalledCount: 0,
	updatedAt: "2026-11-27T13:59:00+09:00",
	recent: [],
	...over,
});

describe("host metrics collection and parsers", () => {
	test("parseMeminfo parses MemAvailable, falls back to MemFree+Buffers+Cached, and clamps", () => {
		const procText = [
			"MemTotal:       24548116 kB",
			"MemFree:         3155892 kB",
			"MemAvailable:   14448720 kB",
			"Buffers:          681748 kB",
			"Cached:          8409212 kB",
			"SwapTotal:       8388604 kB",
			"SwapFree:        5903428 kB",
		].join("\n");
		const parsed = parseMeminfo(procText);
		expect(parsed).toEqual({
			memTotalMb: 23973,
			memAvailMb: 14110,
			memUsedPct: 41,
			memAvailPct: 59,
			swapTotalMb: 8192,
			swapUsedMb: 2427,
		});

		const noAvail = parseMeminfo(
			["MemTotal: 1024000 kB", "MemFree: 204800 kB", "Buffers: 102400 kB", "Cached: 204800 kB"].join("\n"),
		);
		expect(noAvail).toMatchObject({ memTotalMb: 1000, memAvailMb: 500, memAvailPct: 50, memUsedPct: 50 });
		expect(parseMeminfo("MemTotal: 0 kB\n")).toBeUndefined();
		expect(parseMeminfo("unrelated")).toBeUndefined();
	});

	test("parseMemoryPressure classifies normal, some, full, and unknown", () => {
		expect(parseMemoryPressure("some avg10=0.00 avg60=0.01\nfull avg10=0.00 avg60=0.00\n")).toBe("normal");
		expect(parseMemoryPressure("some avg10=12.40 avg60=5.00\nfull avg10=0.50 avg60=0.00\n")).toBe("some");
		expect(parseMemoryPressure("some avg10=20.00 avg60=10.00\nfull avg10=5.10 avg60=2.00\n")).toBe("full");
		expect(parseMemoryPressure("empty")).toBeUndefined();
	});

	test("parseBrowserPs excludes crashpad and preserves exclusive bucket sum === total invariant", () => {
		const psOut = [
			"283192 chrome          /opt/chrome --user-data-dir=/home/u/.hub-browser/profile",
			"159168 chrome          /opt/chrome --type=renderer --headless",
			"102400 headless_shell  /opt/headless_shell --no-sandbox",
			"204800 chrome          /opt/chromium --playwright-browser-args",
			"102400 node            node agent-browser open https://example.test",
			" 20000 chrome_crashpad /opt/chrome_crashpad_handler --monitor-self",
			" 50000 bun             bun src/main.ts",
		].join("\n");
		const br = parseBrowserPs(psOut);
		expect(br.total).toBe(5);
		expect(br.chrome + br.headless + br.playwright + br.agentBrowser).toBe(br.total);
		expect(br).toEqual({
			total: 5,
			rssMb: 832,
			chrome: 1,
			headless: 2,
			playwright: 1,
			agentBrowser: 1,
		});
	});

	test("parseBrowserPs ignores non-browser commands mentioning browser keywords", () => {
		const psOut = [
			" 12000 grep            grep --color=auto playwright",
			" 18000 rg              rg chromium src/",
			" 95000 bun             bun test test/chrome-screenshot.test.ts",
			" 40000 vim             vim playwright.config.ts",
			"102400 node            node /usr/lib/node_modules/playwright-core/cli.js run-driver",
			"204800 chrome          /opt/chrome --type=gpu-process",
		].join("\n");
		const br = parseBrowserPs(psOut);
		expect(br).toEqual({
			total: 2,
			rssMb: 300,
			chrome: 1,
			headless: 0,
			playwright: 1,
			agentBrowser: 0,
		});
	});

	test("readHostMetrics caches for TTL, falls back on ps failure, and skips ps on win32", async () => {
		const memPath = join(tempDir, "meminfo");
		const presPath = join(tempDir, "pressure");
		writeFileSync(memPath, "MemTotal: 10485760 kB\nMemAvailable: 5242880 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n");
		writeFileSync(presPath, "some avg10=0.00\nfull avg10=0.00\n");
		let psCalls = 0;
		let t = NOW;
		const run = async () => {
			psCalls += 1;
			return { code: 0, stdout: "102400 chrome /opt/chrome --headless\n", timedOut: false };
		};
		const opts = {
			platform: "linux" as const,
			meminfoPath: memPath,
			pressurePath: presPath,
			cpus: () => 4,
			loadavg: (): [number, number, number] => [2, 1.5, 1],
			cacheKey: "t1",
		};
		const first = await readHostMetrics(run, () => t, opts);
		expect(first).toEqual({
			ok: true,
			cpuCores: 4,
			load1: 2,
			load5: 1.5,
			load15: 1,
			cpuPct: 50,
			memTotalMb: 10240,
			memAvailMb: 5120,
			memUsedPct: 50,
			memAvailPct: 50,
			swapTotalMb: 0,
			swapUsedMb: 0,
			pressure: "normal",
			browsers: { total: 1, rssMb: 100, chrome: 0, headless: 1, playwright: 0, agentBrowser: 0 },
		});
		t += HOST_METRICS_TTL_MS - 1;
		await readHostMetrics(run, () => t, opts);
		expect(psCalls).toBe(1);
		t += 1;
		await readHostMetrics(run, () => t, opts);
		expect(psCalls).toBe(2);

		const psFail = await readHostMetrics(
			async () => ({ code: 1, stdout: "", timedOut: true }),
			() => NOW,
			{ ...opts, cacheKey: "t2" },
		);
		expect(psFail.ok).toBe(true);
		if (psFail.ok) expect(psFail.browsers.total).toBe(0);

		let winCalls = 0;
		const win = await readHostMetrics(
			async () => {
				winCalls += 1;
				return { code: 0, stdout: "", timedOut: false };
			},
			() => NOW,
			{
				platform: "win32",
				cpus: () => 8,
				loadavg: (): [number, number, number] => [0, 0, 0],
				totalmem: () => 16 * 1024 ** 3,
				freemem: () => 8 * 1024 ** 3,
				cacheKey: "win",
			},
		);
		expect(winCalls).toBe(0);
		expect(win).toMatchObject({ ok: true, cpuCores: 8, memTotalMb: 16384, memAvailMb: 8192, memUsedPct: 50 });
	});
});

describe("AGY blocked overlay and quota grid", () => {
	test("readAgyBlockedOverlay reads primary+peer state, skips secrets paths, and drops expired blocks", () => {
		const own = join(tempDir, "own");
		const peerOk = join(tempDir, "peer-ok");
		const peerSecret = join(tempDir, "peer-secret");
		mkdirSync(own, { recursive: true });
		mkdirSync(peerOk, { recursive: true });
		mkdirSync(peerSecret, { recursive: true });
		const stateFile = join(tempDir, "quota-state.json");
		const secretFile = join(tempDir, "secrets", "q.json");
		mkdirSync(join(tempDir, "secrets"), { recursive: true });
		writeFileSync(
			stateFile,
			JSON.stringify({
				current: "ssukcode",
				blocked: { sgkim: NOW + 2 * HOUR, camelwise: NOW - 1000 },
			}),
		);
		writeFileSync(secretFile, JSON.stringify({ current: "secret-acct", blocked: { evil: NOW + HOUR } }));
		writeFileSync(join(own, "config.json"), JSON.stringify({ dashboard: { port: 7331 } }));
		writeFileSync(join(peerOk, "config.json"), JSON.stringify({ agyAccounts: { statePath: stateFile } }));
		writeFileSync(join(peerSecret, "config.json"), JSON.stringify({ agyAccounts: { statePath: secretFile } }));

		const overlay = readAgyBlockedOverlay(own, [{ home: peerSecret }, { home: peerOk }], NOW);
		expect(overlay).toEqual({
			current: "ssukcode",
			blocked: { sgkim: NOW + 2 * HOUR },
		});

		// Reject symlinks, protected dirs (~/.ssh), and prototype-key entries like toString/constructor.
		const symlinkTarget = join(tempDir, "symlink-target.json");
		const symlinkPath = join(tempDir, "state-link.json");
		writeFileSync(symlinkTarget, JSON.stringify({ current: "linked", blocked: { evil: NOW + HOUR } }));
		symlinkSync(symlinkTarget, symlinkPath);
		const peerSymlink = join(tempDir, "peer-symlink");
		mkdirSync(peerSymlink, { recursive: true });
		writeFileSync(join(peerSymlink, "config.json"), JSON.stringify({ agyAccounts: { statePath: symlinkPath } }));

		const protoFile = join(tempDir, "proto-state.json");
		writeFileSync(
			protoFile,
			`{"current":"ok","blocked":{"toString":${NOW + HOUR},"constructor":${NOW + HOUR},"__proto__":${NOW + HOUR},"safe":${NOW + HOUR}}}`,
		);
		const peerProto = join(tempDir, "peer-proto");
		mkdirSync(peerProto, { recursive: true });
		writeFileSync(join(peerProto, "config.json"), JSON.stringify({ agyAccounts: { statePath: protoFile } }));

		const prevHome = process.env.HOME;
		process.env.HOME = tempDir;
		try {
			const sshDir = join(tempDir, ".ssh");
			mkdirSync(sshDir, { recursive: true });
			const sshFile = join(sshDir, "state.json");
			writeFileSync(sshFile, JSON.stringify({ current: "ssh-leak", blocked: { ssh: NOW + HOUR } }));
			const peerSsh = join(tempDir, "peer-ssh");
			mkdirSync(peerSsh, { recursive: true });
			writeFileSync(join(peerSsh, "config.json"), JSON.stringify({ agyAccounts: { statePath: sshFile } }));

			const hardened = readAgyBlockedOverlay(own, [{ home: peerSymlink }, { home: peerSsh }, { home: peerProto }], NOW);
			expect(hardened.current).toBe("ok");
			expect(hardened.blocked).toEqual({ toString: NOW + HOUR, safe: NOW + HOUR });
			expect(Number.isNaN(hardened.blocked.toString)).toBe(false);
		} finally {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
		}
	});

	test("applyAgyBlockedOverlay does not mutate cached section and renders 차단 in popover + quota grid", () => {
		const cached: Section<UsageLimitsInfo> = {
			ok: true,
			sources: [
				{
					name: "Claude",
					ok: true,
					rows: [
						{ label: "Claude 5 Hour", window: "5h", windowLabel: "5h", remainingPct: 94, resetsAt: NOW + HOUR },
						{
							label: "Claude 7 Day",
							window: "weekly",
							windowLabel: "7d",
							remainingPct: 28,
							resetsAt: NOW + 2 * 86_400_000,
						},
					],
				},
				{
					name: "Antigravity",
					account: "sgkim",
					ok: true,
					rows: [
						{ label: "Gemini Models", window: "5h", windowLabel: "5h", remainingPct: 0, resetsAt: NOW + HOUR },
						{
							label: "Gemini Models",
							window: "weekly",
							windowLabel: "weekly",
							remainingPct: 49,
							resetsAt: NOW + 86_400_000,
						},
						{ label: "Claude and GPT models", window: "5h", windowLabel: "5h", remainingPct: 100 },
						{ label: "Claude and GPT models", window: "weekly", windowLabel: "weekly", remainingPct: 100 },
					],
					accounts: [
						{
							name: "sgkim",
							active: true,
							ok: true,
							rows: [
								{ label: "Gemini Models", window: "5h", windowLabel: "5h", remainingPct: 0, resetsAt: NOW + HOUR },
								{
									label: "Gemini Models",
									window: "weekly",
									windowLabel: "weekly",
									remainingPct: 49,
									resetsAt: NOW + 86_400_000,
								},
								{ label: "Claude and GPT models", window: "5h", windowLabel: "5h", remainingPct: 100 },
								{ label: "Claude and GPT models", window: "weekly", windowLabel: "weekly", remainingPct: 100 },
							],
						},
						{
							name: "ssukcode",
							ok: true,
							rows: [
								{ label: "Gemini Models", window: "5h", windowLabel: "5h", remainingPct: 76, resetsAt: NOW + 2 * HOUR },
								{
									label: "Gemini Models",
									window: "weekly",
									windowLabel: "weekly",
									remainingPct: 49,
									resetsAt: NOW + 86_400_000,
								},
								{ label: "Claude and GPT models", window: "5h", windowLabel: "5h", remainingPct: 100 },
								{ label: "Claude and GPT models", window: "weekly", windowLabel: "weekly", remainingPct: 100 },
							],
						},
					],
				},
			],
		};
		const snap = structuredClone(cached);
		const overlaid = applyAgyBlockedOverlay(cached, { current: "ssukcode", blocked: { sgkim: NOW + HOUR } }, NOW);
		expect(cached).toEqual(snap);
		expect(overlaid.ok).toBe(true);
		if (!overlaid.ok) throw new Error("expected ok");
		const agy = overlaid.sources[1];
		expect(agy?.account).toBe("ssukcode");
		expect(agy?.accounts?.[0]?.active).toBeUndefined();
		expect(agy?.accounts?.[0]).toMatchObject({ name: "sgkim", blockedUntil: NOW + HOUR });
		expect(agy?.accounts?.[1]).toMatchObject({ name: "ssukcode", active: true });

		const pop = renderLimitsPop(overlaid, NOW, (_k, v) => String(v));
		expect(pop).toContain("차단 1h0m");
		expect(pop).toContain("차단 해제까지 1h0m");

		const grid = renderQuotaGrid(overlaid, NOW);
		expect(grid).toContain("quota-card");
		expect(grid).toContain("사용 중");
		expect(grid).toContain("차단 1h0m");
		expect(grid).toContain("Gemini 5시간");
		expect(grid).toContain("Claude·GPT 5시간");
		expect(grid).not.toContain("limit-tile");
		expect(grid).not.toContain('data-card="usage"');
	});
});

describe("peer context load and tokensOnly rendering", () => {
	test("withContextLoad reads peer live IPC and falls back to peer agy transcript.jsonl", async () => {
		const own = join(tempDir, "own");
		const peer = join(tempDir, "peer");
		mkdirSync(own, { recursive: true });
		mkdirSync(peer, { recursive: true });
		const ownDbPath = join(own, "jabbu.db");
		const peerDbPath = join(peer, "jabbu.db");
		openStore({ timezone: "Asia/Seoul", path: ownDbPath, clock: { now: () => NOW }, redact: (s) => s }).close();
		openStore({ timezone: "Asia/Seoul", path: peerDbPath, clock: { now: () => NOW }, redact: (s) => s }).close();

		const ompOrigin = "discord/ch/300000000000000001/t/10";
		const agyOrigin = "discord/ch/300000000000000001/t/20";
		const ompSessDir = join(peer, "sessions", "omp-s");
		const agySessDir = join(peer, "sessions", "agy-s");
		mkdirSync(ompSessDir, { recursive: true });
		mkdirSync(agySessDir, { recursive: true });
		writeFileSync(
			join(agySessDir, "agy-conversation.json"),
			JSON.stringify({ conversationId: "conv-12345678", account: "ssukcode" }),
		);
		const agyLogDir = join(
			tempDir,
			".gemini",
			"antigravity-cli-acct-ssukcode",
			"brain",
			"conv-12345678",
			".system_generated",
			"logs",
		);
		mkdirSync(agyLogDir, { recursive: true });
		writeFileSync(
			join(agyLogDir, "transcript.jsonl"),
			`${JSON.stringify({
				type: "PLANNER_RESPONSE",
				input_tokens: 6569,
				cache_read_tokens: 289331,
				output_tokens: 791,
			})}\n`,
		);

		const pdb = new Database(peerDbPath, { strict: true });
		pdb.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
			ompOrigin,
			ompSessDir,
			NOW,
		]);
		pdb.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
			agyOrigin,
			agySessDir,
			NOW,
		]);
		pdb.close();

		const ownDb = new Database(ownDbPath, { readonly: true, strict: true });
		const prevHome = process.env.HOME;
		process.env.HOME = tempDir;
		try {
			const res = await withContextLoad(
				{
					threads: [
						mkThread({ originKey: `bot-b:${ompOrigin}`, install: "bot-b" }),
						mkThread({ originKey: `bot-a:${agyOrigin}`, install: "bot-a" }),
					],
				},
				ownDb,
				{
					homeDir: own,
					usageLimits: true,
					peers: [
						{ name: "bot-b", home: peer, workspaceDir: peer, timezone: "Asia/Seoul" },
						{ name: "bot-a", home: peer, workspaceDir: peer, timezone: "Asia/Seoul" },
					],
					callDaemon: async (_sock, req) => {
						const r = req as { origin?: string };
						if (r.origin === ompOrigin) {
							return { ok: true, live: { context: { tokens: 54_690, window: 1_000_000, percent: 5.469 } } };
						}
						return { ok: true, live: null };
					},
				},
			);
			expect(res.threads[0]?.context).toEqual({ tokens: 54_690, percent: 5.469 });
			expect(res.threads[1]?.context).toEqual({ tokens: 295_900, percent: 0, tokensOnly: true });
			expect(fmtContextRatio(res.threads[0]?.context)).toBe("54.7k / 1.0M");
			expect(fmtContextRatio(res.threads[1]?.context)).toBe("295.9k");
			expect(contextBar(res.threads[1]?.context, "working")).toContain(">295.9k<");
			expect(contextBar(res.threads[1]?.context, "working")).not.toContain("0%");
			expect(contextBar({ tokens: 120_000, percent: 0, tokensOnly: true }, "done")).toBe("");
		} finally {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			ownDb.close();
		}
	});
});

describe("P0 dashboard main-view rendering and SSR/client parity", () => {
	test("renders live rail, active turns cards, quota section, turns ratio, and system cards identically on server & client", () => {
		const hostMetrics: Section<HostMetricsInfo> = {
			ok: true,
			cpuCores: 4,
			load1: 2.1,
			load5: 1.5,
			load15: 1.2,
			cpuPct: 53,
			memTotalMb: 24576,
			memAvailMb: 14336,
			memUsedPct: 42,
			memAvailPct: 58,
			swapTotalMb: 8192,
			swapUsedMb: 2048,
			pressure: "normal",
			browsers: { total: 12, rssMb: 1536, chrome: 4, headless: 8, playwright: 0, agentBrowser: 0 },
		};
		const usageLimits: Section<UsageLimitsInfo> = {
			ok: true,
			sources: [
				{
					name: "Claude",
					ok: true,
					rows: [{ label: "Claude 5 Hour", window: "5h", windowLabel: "5h", remainingPct: 94, resetsAt: NOW + HOUR }],
				},
				{
					name: "Antigravity",
					account: "ssukcode",
					ok: true,
					rows: [{ label: "Gemini Models", window: "5h", windowLabel: "5h", remainingPct: 76, resetsAt: NOW + HOUR }],
					accounts: [
						{
							name: "ssukcode",
							active: true,
							ok: true,
							rows: [
								{ label: "Gemini Models", window: "5h", windowLabel: "5h", remainingPct: 76, resetsAt: NOW + HOUR },
							],
						},
						{
							name: "sgkim",
							blockedUntil: NOW + HOUR,
							ok: true,
							rows: [
								{ label: "Gemini Models", window: "5h", windowLabel: "5h", remainingPct: 0, resetsAt: NOW + HOUR },
							],
						},
					],
				},
			],
		};
		const snap = baseSnap({
			channelNames: { "300000000000000001": "#루트" },
			hostMetrics,
			usageLimits,
			peerHealth: {
				ok: true,
				items: [
					{
						name: "bot-a",
						running: true,
						discord: "up",
						turns24h: { answered: 10, open: 1, failed: 0 },
						openAlerts: 0,
						agyAccount: { current: "ssukcode", blockedCount: 1 },
					},
				],
			},
			turns: {
				ok: true,
				items: [],
				threads: [
					mkThread({
						title: "본체 작업",
						model: { model: "anthropic/claude-opus-5-5", thinking: "medium", fallback: false },
						context: { tokens: 54_690, percent: 5.469 },
					}),
					mkThread({
						originKey: "bot-a:discord/ch/300000000000000001/t/2",
						install: "bot-a",
						title: "bot-a · 피어 작업",
						context: { tokens: 295_900, percent: 0, tokensOnly: true },
					}),
				],
			},
			tasks: {
				ok: true,
				items: [
					{
						taskId: "T-20261127-04",
						title: "열린 TASK",
						risk: "L2",
						status: "review",
						host: "local",
						agent: "a1",
						runtime: "herdr",
						branch: "task/T-20261127-04",
						open: true,
						updatedAt: "2026-11-27T13:55:00+09:00",
						acTotal: 2,
					},
				],
			},
		});

		const inboxHtml = renderDashboardMain(snap, undefined, NOW, { view: "inbox" });
		expect(inboxHtml).toContain('class="dash-home has-rail"');
		expect(inboxHtml).toContain('class="dash-rail"');
		expect(inboxHtml).toContain('class="active-sec"');
		expect(inboxHtml).toContain('class="active-grid"');
		expect(inboxHtml).toContain("quota-sec");
		expect(inboxHtml).toContain("54.7k / 1.0M (5%)");
		expect(inboxHtml).toContain("295.9k");
		expect(inboxHtml).toContain("#루트");
		expect(inboxHtml).toContain("차단 1h0m");
		// Active cards navigate via href without data-row/data-item so j/k triage and detail view remain scoped cleanly.
		const activeBlock = /<section class="active-sec"[\s\S]*?<\/section>/.exec(inboxHtml)?.[0] ?? "";
		expect(activeBlock).not.toContain("data-row=");
		expect(activeBlock).not.toContain("data-item=");
		expect(activeBlock).toContain('href="?view=turns&amp;item=');
		expect(inboxHtml).not.toMatch(/<main [^>]*>[\s\S]*limit-tile/);
		// The blocked account keeps the quota line; folded, one line until opened.
		expect(inboxHtml).toMatch(
			/<details class="closed quota-sec" id="quota"><summary>계정 토큰 상태 <span class="badge is-danger">위험<\/span><\/summary>/,
		);

		// Nothing blocked or low: the inbox drops the quota line (the grid stays in 시스템).
		const quiet = {
			...snap,
			usageLimits: {
				ok: true,
				sources: [
					{
						name: "Claude",
						ok: true,
						rows: [{ label: "Claude 5 Hour", window: "5h", windowLabel: "5h", remainingPct: 94, resetsAt: NOW + HOUR }],
					},
				],
			} satisfies Section<UsageLimitsInfo>,
		};
		expect(renderDashboardMain(quiet, undefined, NOW, { view: "inbox" })).not.toContain("quota-sec");

		// With a live board the working threads are 진행 중 rows: the active section keeps only the background jobs.
		const jobSnap = {
			...snap,
			jobs: {
				ok: true,
				items: [
					{
						name: "backup",
						title: "백업",
						state: "running",
						updatedAt: "2026-11-27T13:59:00+09:00",
						ageMs: MINUTE,
						health: "ok",
					},
				],
			},
		} satisfies DashboardSnapshot;
		const liveBoard = {
			ok: true,
			generatedAt: NOW,
			machines: [],
			cards: [
				{
					key: "w1",
					local: true,
					machineId: "local",
					machineName: "oci",
					paneId: "w1",
					workspaceId: "w",
					workspaceLabel: "main",
					tabLabel: "t",
					paneLabel: "본체 작업",
					name: "agent-w1",
					agent: "omp",
					status: "working",
					column: "working",
					unknown: false,
					since: NOW - MINUTE,
					cwd: null,
				},
			],
		} satisfies BoardPanel;
		const liveHtml = renderDashboardMain(jobSnap, liveBoard, NOW, { view: "inbox" });
		const jobsBlock = /<section class="active-sec"[^>]*>[\s\S]*?<\/section>/.exec(liveHtml)?.[0] ?? "";
		expect(jobsBlock).toContain("백그라운드 작업");
		expect(jobsBlock).toContain("백업");
		expect(jobsBlock).not.toContain("본체 작업");
		expect(jobsBlock).not.toContain("data-row=");

		const searched = renderDashboardMain(snap, undefined, NOW, { view: "inbox", q: "T-20261127-04" });
		expect(searched).not.toContain('class="dash-rail"');
		expect(searched).not.toContain('class="active-sec"');
		expect(searched).not.toContain("quota-sec");

		const turnsHtml = renderDashboardMain(snap, undefined, NOW, { view: "turns" });
		expect(turnsHtml).toContain('<small class="ctx-ratio">54.7k / 1.0M</small>');

		const sysHtml = renderDashboardMain(snap, undefined, NOW, { view: "system" });
		expect(sysHtml).toContain('data-card="resources"');
		expect(sysHtml).toContain('data-card="quota"');
		expect(sysHtml).not.toContain('data-card="usage"');
		expect(sysHtml).not.toMatch(/<main [^>]*>[\s\S]*limit-tile/);

		const client = new Function("document", "setInterval", `${SCRIPT}\nreturn renderDashboardMain;`)(
			{ getElementById: () => ({}) },
			() => 0,
		) as typeof renderDashboardMain;
		for (const view of ["inbox", "turns", "system"]) {
			expect(client(snap, undefined, NOW, { view })).toBe(renderDashboardMain(snap, undefined, NOW, { view }));
		}
	});

	test("renderQuotaSysCard matches renderQuotaGrid accounts precedence and window filtering", () => {
		const levelOf = (usage: Section<UsageLimitsInfo>): string => {
			let captured = "";
			renderQuotaSysCard(usage, NOW, (_id, _title, level) => {
				captured = level;
			});
			return captured;
		};
		expect(
			levelOf({
				ok: true,
				sources: [
					{
						name: "Antigravity",
						ok: true,
						rows: [{ label: "Stale", window: "5h", windowLabel: "5h", remainingPct: 0 }],
						accounts: [
							{
								name: "acct-a",
								ok: true,
								rows: [
									{ label: "Gemini Models", window: "5h", windowLabel: "5h", remainingPct: 80 },
									{ label: "Other", window: "other", windowLabel: "other", remainingPct: 0 },
								],
							},
						],
					},
				],
			}),
		).toBe("ok");
		expect(
			levelOf({
				ok: true,
				sources: [
					{
						name: "Claude",
						ok: true,
						rows: [
							{ label: "Claude 5h", window: "5h", windowLabel: "5h", remainingPct: 85 },
							{ label: "Claude Extra", window: "other", windowLabel: "other", remainingPct: 0 },
						],
					},
				],
			}),
		).toBe("ok");
		expect(
			levelOf({
				ok: true,
				sources: [
					{
						name: "Custom",
						ok: true,
						rows: [{ label: "Quota", window: "other", windowLabel: "other", remainingPct: 0 }],
					},
				],
			}),
		).toBe("bad");
	});

	test("renderActiveCards clamps context percentages to 0..100 and badges web origins", () => {
		const snap = baseSnap({
			turns: {
				ok: true,
				items: [],
				threads: [
					mkThread({
						originKey: "web/dm/w_abcdefgh",
						title: "웹 대화 음수 클램프",
						context: { tokens: 1_000, percent: -12 },
					}),
					mkThread({
						originKey: "web/ch/w_12345678",
						title: "웹 대화 상한 클램프",
						context: { tokens: 100_000, percent: 145 },
					}),
				],
			},
		});
		const { count, html } = renderActiveCards(
			snap,
			() => "방금",
			() => "1m",
			(text, tone) => `<span class="badge ${tone}">${text}</span>`,
		);
		expect(count).toBe(2);
		expect(html).toContain('<span class="badge ">본체</span>');
		expect(html).toContain('<span class="badge ">웹</span>');
		expect(html).toContain('aria-label="컨텍스트 0%"');
		expect(html).toContain('style="width:0%"');
		expect(html).toContain('aria-label="컨텍스트 100%"');
		expect(html).toContain('style="width:100%"');
		expect(html).toContain("active-ctx is-danger");

		const named = renderActiveCards(
			baseSnap({ botName: "송박", turns: snap.turns }),
			() => "방금",
			() => "1m",
			(text, tone) => `<span class="badge ${tone}">${text}</span>`,
		);
		expect(named.html).toContain('<span class="badge ">송박</span>');
		expect(named.html).not.toContain('<span class="badge ">본체</span>');
	});
});

describe("host session per-bot breakdown", () => {
	const hostMetrics: Section<HostMetricsInfo> = {
		ok: true,
		cpuCores: 4,
		load1: 2.1,
		load5: 1.5,
		load15: 1.2,
		cpuPct: 53,
		memTotalMb: 24576,
		memAvailMb: 14336,
		memUsedPct: 42,
		memAvailPct: 58,
		swapTotalMb: 8192,
		swapUsedMb: 2048,
		pressure: "normal",
		browsers: { total: 12, rssMb: 1536, chrome: 4, headless: 8, playwright: 0, agentBrowser: 0 },
	};

	test("the chip and rail show per-bot counts and the peer card shows session counts", () => {
		const daemon = {
			...baseSnap().daemon,
			hostSessions: {
				count: 3,
				ceiling: 8,
				byInstall: [
					{ name: "송박", count: 2 },
					{ name: "뚱기", count: 1 },
				],
			},
		};
		const snap = baseSnap({
			daemon,
			hostMetrics,
			peerHealth: {
				ok: true,
				items: [
					{ name: "뚱기", running: true, openAlerts: 0, sessions: 1 },
					{ name: "서팍", running: false, openAlerts: 0 },
				],
			},
		});
		const inbox = renderDashboardMain(snap, undefined, NOW, { view: "inbox" });
		expect(inbox).toContain("세션 3/8 (송박 2 · 뚱기 1)"); // top chip
		expect(inbox).toContain("호스트 세션 3/8 (송박 2 · 뚱기 1)"); // right rail resource card
		expect(inbox).toContain("세션 1개"); // peer rail card meta
	});

	test("without the breakdown the chip and rail keep the plain count and no peer session meta appears", () => {
		const inbox = renderDashboardMain(baseSnap({ hostMetrics }), undefined, NOW, { view: "inbox" });
		expect(inbox).toContain("세션 7/8</span>");
		expect(inbox).toContain("호스트 세션 7/8</p>");
		expect(inbox).not.toContain("(송박");
		expect(inbox).not.toContain("세션 1개");
	});
});

const PROBE_STATUS: StatusReport = {
	ompVersion: "omp 9.9.9",
	timezone: "Asia/Seoul",
	daemonRunning: true,
	origins: [{ originKey: "discord/dm/200000000000000001", epoch: 1, ompPid: 42, busy: false }],
	ledger: { pending: 0, inflight: 0, confirmed: 5, ambiguous: 0, expired: 0 },
	inbound: { pending: 0, dispatched: 0, answered: 1, failed_notified: 0, discarded: 0, uncertain: 0 },
	monitors: { count: 0, next: null },
	openGates: [],
};

const remotePeerOf = (home: string): PeerInstall & { ssh: string } => ({
	name: "bot-r",
	home,
	ssh: "bot-r.host",
	workspaceDir: "/opt/bot-r/workspace",
	timezone: "Asia/Seoul",
});

describe("remote peer health probe", () => {
	beforeEach(() => clearRemotePeerHealthCache());
	afterEach(() => clearRemotePeerHealthCache());

	test("buildRemotePeerProbeScript quotes the home and reads lock, heartbeat, db, and sessions", () => {
		const script = buildRemotePeerProbeScript("/opt/my bot", 1_000);
		const lines = script.split("\n");
		expect(lines[0]).toBe("H='/opt/my bot'");
		expect(script).toContain("SINCE=1000");
		expect(script).toContain("jabbu.lock");
		expect(script).toContain("sweep-heartbeat");
		expect(script).toContain("sqlite3");
		expect(script).toContain("omp");
	});

	test("parseRemotePeerProbeOutput maps lock, heartbeat, db rows, and sessions into PeerHealthInfo", () => {
		const hbTs = new Date(NOW - 90_000).toISOString();
		const health = parseRemotePeerProbeOutput(
			"bot-r",
			"bot-r.host",
			["LOCK 1", `HB ts=${hbTs} discord=up draining=0`, "DB 12,2,1 3", "SESSIONS 4", ""].join("\n"),
			NOW,
		);
		expect(health).toEqual({
			name: "bot-r",
			host: "bot-r.host",
			running: true,
			heartbeatAgeMs: 90_000,
			discord: "up",
			turns24h: { answered: 12, open: 2, failed: 1 },
			sessions: 4,
			openAlerts: 3,
		});

		const down = parseRemotePeerProbeOutput(
			"bot-r",
			"bot-r.host",
			["LOCK 0", "HB -", "DB NOFILE", "SESSIONS 0", ""].join("\n"),
			NOW,
		);
		expect(down.running).toBe(false);
		expect(down.turns24h).toBeUndefined();
		expect(down.openAlerts).toBe(0);
		expect(down.sessions).toBe(0);
		expect(down.error).toBeUndefined();

		const dbErr = parseRemotePeerProbeOutput("bot-r", "bot-r.host", ["LOCK 1", "DB ERR", ""].join("\n"), NOW);
		expect(dbErr.running).toBe(true);
		expect(dbErr.error).toBe("jabbu.db를 읽지 못함");
	});

	test("probeRemotePeerHealth caches per ssh target within the TTL and reports timeouts as failed health", async () => {
		let now = NOW;
		let calls = 0;
		const run: ProcessRunner = async () => {
			calls += 1;
			return { code: 0, stdout: ["LOCK 1", "HB -", "DB NOFILE", "SESSIONS 2", ""].join("\n"), timedOut: false };
		};
		const peers = [remotePeerOf("/opt/bot-r")];
		const opts = { run, now: () => now };

		const first = await probeRemotePeerHealth(peers, opts);
		const second = await probeRemotePeerHealth(peers, opts);
		expect(calls).toBe(1);
		expect(first[0]?.sessions).toBe(2);
		expect(second).toEqual(first);

		now = NOW + 19_999;
		const atTtl = await probeRemotePeerHealth(peers, opts);
		expect(calls).toBe(1);
		now = NOW + 20_000;
		const afterTtl = await probeRemotePeerHealth(peers, opts);
		expect(calls).toBe(2);
		expect(afterTtl).toEqual(atTtl);

		const slowRun: ProcessRunner = async () => ({ code: 0, stdout: "", timedOut: true });
		const failed = await probeRemotePeerHealth(peers, { run: slowRun, now: () => NOW });
		expect(failed[0]?.running).toBe(false);
		expect(failed[0]?.error).toBe("timed out");

		clearRemotePeerHealthCache();
		const sshFail: ProcessRunner = async () => ({
			code: 255,
			stdout: "",
			stderr: "connection refused\n",
			timedOut: false,
		});
		const refused = await probeRemotePeerHealth(peers, { run: sshFail, now: () => NOW });
		expect(refused[0]?.running).toBe(false);
		expect(refused[0]?.error).toBe("connection refused");
	});

	test("local-only peer readers skip remote peers without touching the filesystem", () => {
		const remote = remotePeerOf("/opt/definitely-missing");
		expect(
			readPeerAlerts(
				[remote],
				NOW,
				(ms) => new Date(ms).toISOString(),
				() => [],
			),
		).toEqual([]);
		const stampOf = homeChangeStamp(tempDir, [remote]);
		expect(typeof stampOf()).toBe("string");
	});

	test("snapshot merges remote peer health into peerHealth with the host tag", async () => {
		const home = makeHome("jabbu-p0-remote-");
		try {
			openStore({
				timezone: "Asia/Seoul",
				path: join(home.dir, "jabbu.db"),
				clock: { now: () => NOW },
				redact: (text) => text,
			}).close();
			const hbTs = new Date(NOW - 90_000).toISOString();
			const probe = ["LOCK 1", `HB ts=${hbTs} discord=up draining=0`, "DB 12,2,1 3", "SESSIONS 4", ""].join("\n");
			const run: ProcessRunner = async (argv) =>
				argv[0] === "ssh"
					? { code: 0, stdout: probe, timedOut: false }
					: { code: 0, stdout: "abc1234\n", timedOut: false };
			const deps: SnapshotDeps = {
				homeDir: home.dir,
				repoDir: "/srv/jabbu",
				timezone: "Asia/Seoul",
				config: { ompExecutable: home.config.ompExecutable },
				now: () => NOW,
				callDaemon: async () => ({ ok: true, status: PROBE_STATUS }),
				run,
				ompVersion: async () => "omp-stub 0.0.0",
				hostOps: () => {
					throw new Error("no task hosts in this test");
				},
				peers: [remotePeerOf("/opt/bot-r")],
			};
			const snap = await buildSnapshot(deps);
			if (snap.peerHealth === undefined) throw new Error("no peerHealth section");
			if (!snap.peerHealth.ok) throw new Error(snap.peerHealth.error);
			const item = snap.peerHealth.items.find((peer) => peer.name === "bot-r");
			expect(item).toEqual({
				name: "bot-r",
				host: "bot-r.host",
				running: true,
				heartbeatAgeMs: 90_000,
				discord: "up",
				turns24h: { answered: 12, open: 2, failed: 1 },
				sessions: 4,
				openAlerts: 3,
			});
		} finally {
			home.remove();
		}
	});

	test("buildRemotePeerProbeScript expands a ~/ home against the remote $HOME", () => {
		const script = buildRemotePeerProbeScript("~/peer", 1_000);
		const lines = script.split("\n");
		expect(lines[0]).toBe("H='~/peer'");
		expect(script).toContain('case "$H" in ""|"~") H="$HOME"');
		// The strip pattern is quoted: an unquoted `${H#~/}` tilde-expands the pattern to `$HOME/` and never strips.
		expect(script).toContain(`H="$HOME/\${H#'~/'}"`);
	});

	/** Runs a generated probe script under bash with a stubbed `ps` on PATH: the remote side, minus ssh. */
	const runProbeScript = (
		script: string,
		opts: { home: string; psArgs?: string; alivePid?: number; etimes?: string },
	): string => {
		const binDir = join(tempDir, "bin");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(
			join(binDir, "ps"),
			[
				"#!/bin/sh",
				'args="$*"',
				'case "$args" in',
				'  *"-eo args="*) printf \'%s\\n\' "$FAKE_PS_ARGS";;',
				'  *"-o etimes="*)',
				`    pid="\${args##* }"`,
				'    if [ "$pid" = "$FAKE_PS_ALIVE_PID" ]; then printf \'%s\\n\' "$FAKE_PS_ETIMES"; fi;;',
				'  *"-p "*)',
				`    pid="\${args##* }"`,
				'    if [ "$pid" = "$FAKE_PS_ALIVE_PID" ]; then exit 0; else exit 1; fi;;',
				"esac",
				"exit 0",
				"",
			].join("\n"),
		);
		chmodSync(join(binDir, "ps"), 0o755);
		const out = Bun.spawnSync(["bash", "-c", script], {
			env: {
				...process.env,
				PATH: `${binDir}:${process.env.PATH ?? ""}`,
				HOME: opts.home,
				FAKE_PS_ARGS: opts.psArgs ?? "",
				FAKE_PS_ALIVE_PID: opts.alivePid === undefined ? "" : String(opts.alivePid),
				FAKE_PS_ETIMES: opts.etimes ?? "",
			},
		});
		expect(out.exitCode).toBe(0);
		return out.stdout.toString();
	};

	test("remote probe script reads the heartbeat from the expanded ~/ home", () => {
		const home = join(tempDir, "home");
		const peer = join(home, "peer");
		mkdirSync(peer, { recursive: true });
		const hbTs = new Date(NOW - 90_000).toISOString();
		writeFileSync(join(peer, "sweep-heartbeat"), `ts=${hbTs} discord=up draining=0\n`);
		const out = runProbeScript(buildRemotePeerProbeScript("~/peer", 1_000), { home });
		expect(out).toContain(`HB ts=${hbTs} discord=up draining=0`);
	});

	test("remote probe script counts only this home's omp sessions", () => {
		const out = runProbeScript(buildRemotePeerProbeScript("/home/remote/peer", 1_000), {
			home: join(tempDir, "home"),
			psArgs: [
				"/usr/bin/omp --mode rpc --session-dir /home/remote/peer/sessions/abc",
				"/usr/bin/omp --mode rpc --session-dir=/home/remote/peer/sessions/def",
				"omp --mode rpc --session-dir /home/remote/peer",
				"/usr/bin/omp --mode rpc --session-dir /home/remote/other/sessions/ghi",
				"/usr/bin/omp --mode rpc-ui --session-dir /home/remote/peer2/sessions/jkl",
				"omp --mode rpc",
				"/usr/bin/omp --mode rpc --session-dir /home/remote/peer-sessions-evil/sessions/mno",
				"/usr/bin/omp --mode=rpc --session-dir /home/remote/peer/sessions/zzz",
			].join("\n"),
		});
		expect(out).toContain("SESSIONS 3");
	});

	test("remote probe script emits the DB row in the parser's comma form, end to end on a real jabbu.db (r67 F8)", () => {
		const peer = join(tempDir, "home", "peer-f8");
		mkdirSync(peer, { recursive: true });
		openStore({
			timezone: "Asia/Seoul",
			path: join(peer, "jabbu.db"),
			clock: { now: () => NOW },
			redact: (text) => text,
		}).close();
		const db = new Database(join(peer, "jabbu.db"), { strict: true });
		try {
			const row = (id: string, state: string) =>
				db.run(
					"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, last_event_at) VALUES (?, 'discord/dm/200000000000000001', 1, 'x', ?, ?, ?, ?)",
					[id, state, NOW - HOUR, NOW - HOUR, NOW - MINUTE],
				);
			row("m1", "answered");
			row("m2", "answered");
			row("m3", "pending");
			row("m4", "failed_notified");
			db.run(
				"INSERT INTO alert_incidents (scope, signature, status, first_at, last_at, alerted_at) VALUES ('s1', 'a', 'alerted', ?, ?, ?)",
				[NOW - HOUR, NOW - MINUTE, NOW - MINUTE],
			);
			db.run(
				"INSERT INTO alert_incidents (scope, signature, status, first_at, last_at, alerted_at) VALUES ('s2', 'b', 'alerted', ?, ?, ?)",
				[NOW - HOUR, NOW - MINUTE, NOW - MINUTE],
			);
			db.run(
				"INSERT INTO alert_incidents (scope, signature, status, first_at, last_at, alerted_at) VALUES ('s3', 'c', 'resolved', ?, ?, ?)",
				[NOW - HOUR, NOW - MINUTE, NOW - MINUTE],
			);
		} finally {
			db.close();
		}
		const out = runProbeScript(buildRemotePeerProbeScript(peer, 1_000), { home: join(tempDir, "home") });
		// sqlite3's default list separator is `|`; the script must emit the comma form the parser splits on.
		expect(out).toContain("DB 2,1,1 2");
		const health = parseRemotePeerProbeOutput("bot-r", "bot-r.host", out, NOW);
		expect(health.turns24h).toEqual({ answered: 2, open: 1, failed: 1 });
		expect(health.openAlerts).toBe(2);
	});

	test("remote probe script refuses a lock whose pid was reused after the lock was written", () => {
		const home = join(tempDir, "home");
		mkdirSync(home, { recursive: true });
		const lock = (startedAt: number | undefined) =>
			writeFileSync(
				join(home, "jabbu.lock"),
				JSON.stringify({ pid: 1234, bootId: "abc", ...(startedAt === undefined ? {} : { startedAt }) }),
			);
		const now = Date.now();
		const probe = (etimes: string, alivePid = 1234) =>
			runProbeScript(buildRemotePeerProbeScript(home, 1_000), { home, alivePid, etimes });
		// The holder, started a minute ago and still running: the lock holds.
		lock(now - 60_000);
		expect(probe("60")).toContain("LOCK 1");
		// The pid was reused: the lock is an hour old but the process started seconds ago.
		lock(now - 3_600_000);
		expect(probe("5")).toContain("LOCK 0");
		// No startedAt in the lock: the old pid-only check applies.
		lock(undefined);
		expect(probe("5")).toContain("LOCK 1");
		// The start time cannot be read: the pid alone decides, as before.
		lock(now - 3_600_000);
		expect(probe("")).toContain("LOCK 1");
		// A dead pid never holds the lock.
		lock(now - 60_000);
		expect(probe("60", 9999)).toContain("LOCK 0");
	});

	test("probeRemotePeerHealth probes same-ssh peers with different homes separately", async () => {
		let calls = 0;
		const seen: string[] = [];
		const run: ProcessRunner = async (argv) => {
			calls += 1;
			seen.push(argv.join(" "));
			return { code: 0, stdout: ["LOCK 1", "HB -", "DB NOFILE", "SESSIONS 2", ""].join("\n"), timedOut: false };
		};
		const peers = [
			{ ...remotePeerOf("/opt/bot-a"), name: "bot-a", ssh: "shared.host" },
			{ ...remotePeerOf("/opt/bot-b"), name: "bot-b", ssh: "shared.host" },
		];
		const [a, b] = await probeRemotePeerHealth(peers, { run, now: () => NOW });
		expect(calls).toBe(2);
		expect(a?.name).toBe("bot-a");
		expect(b?.name).toBe("bot-b");
		// Each probe carries its own home (the script is single-quoted inside the ssh argv, so match the path).
		expect(seen[0]).toContain("/opt/bot-a");
		expect(seen[0]).not.toContain("/opt/bot-b");
		expect(seen[1]).toContain("/opt/bot-b");
		expect(seen[1]).not.toContain("/opt/bot-a");
	});
});

describe("live rail multi-host equal cards", () => {
	const hostMetrics: Section<HostMetricsInfo> = {
		ok: true,
		cpuCores: 4,
		load1: 2.1,
		load5: 1.5,
		load15: 1.2,
		cpuPct: 53,
		memTotalMb: 24576,
		memAvailMb: 14336,
		memUsedPct: 42,
		memAvailPct: 58,
		swapTotalMb: 8192,
		swapUsedMb: 2048,
		pressure: "normal",
		browsers: { total: 12, rssMb: 1536, chrome: 4, headless: 8, playwright: 0, agentBrowser: 0 },
	};

	const localNode: PoolNodeInfo = {
		host: "local",
		label: "oci",
		runtime: "local",
		reachable: true,
		enabled: true,
		weight: -20,
		activeWorkers: 2,
		maxWorkers: 8,
		freeMemGiB: 14,
		totalMemGiB: 24,
		memUsedPct: 42,
		freeDiskGiB: 55,
		load15: 1.2,
		cpus: 4,
		load1: 2.1,
		load5: 1.5,
		cpuPct: 53,
		swapTotalMb: 8192,
		swapUsedMb: 2048,
		pressure: "normal",
		browsers: { total: 12, rssMb: 1536, chrome: 4, headless: 8, playwright: 0, agentBrowser: 0 },
		hm: {
			cpuCores: 4,
			load1: 2.1,
			load5: 1.5,
			load15: 1.2,
			cpuPct: 53,
			memTotalMb: 24576,
			memAvailMb: 14336,
			memUsedPct: 42,
			memAvailPct: 58,
			swapTotalMb: 8192,
			swapUsedMb: 2048,
			pressure: "normal",
			browsers: { total: 12, rssMb: 1536, chrome: 4, headless: 8, playwright: 0, agentBrowser: 0 },
		},
		ompSessions: 3,
	};

	const remoteNode: PoolNodeInfo = {
		host: "node2",
		runtime: "ssh-omp",
		reachable: true,
		enabled: true,
		weight: 10,
		activeWorkers: 1,
		maxWorkers: 3,
		freeMemGiB: 5.2,
		totalMemGiB: 16,
		memUsedPct: 67,
		freeDiskGiB: 40,
		load15: 0.4,
		cpus: 8,
		load1: 1.6,
		load5: 0.9,
		cpuPct: 20,
		swapTotalMb: 2048,
		swapUsedMb: 512,
		pressure: "some",
		browsers: { total: 3, rssMb: 512, chrome: 1, headless: 2, playwright: 0, agentBrowser: 0 },
		hm: {
			cpuCores: 8,
			load1: 1.6,
			load5: 0.9,
			load15: 0.4,
			cpuPct: 20,
			memTotalMb: 16384,
			memAvailMb: 5325,
			memUsedPct: 67,
			memAvailPct: 33,
			swapTotalMb: 2048,
			swapUsedMb: 512,
			pressure: "some",
			browsers: { total: 3, rssMb: 512, chrome: 1, headless: 2, playwright: 0, agentBrowser: 0 },
		},
		ompSessions: 1,
	};

	const offlineNode: PoolNodeInfo = {
		host: "node3",
		runtime: "ssh-omp",
		reachable: false,
		enabled: true,
		weight: 0,
		activeWorkers: 0,
		maxWorkers: 3,
		freeMemGiB: null,
		totalMemGiB: null,
		memUsedPct: null,
		freeDiskGiB: null,
		load15: null,
		cpus: null,
		load1: null,
		load5: null,
		cpuPct: null,
		swapTotalMb: null,
		swapUsedMb: null,
		ompSessions: null,
		error: "Connection refused",
	};

	test("with a pool and a remote node the rail renders one equal card per host", () => {
		const snap = baseSnap({
			hostMetrics,
			dispatchPool: { ok: true, defaultAuto: true, nodes: [localNode, remoteNode, offlineNode] },
		});
		const inbox = renderDashboardMain(snap, undefined, NOW, { view: "inbox" });
		// Local card: localLabel header, host-metrics body, node summary line.
		expect(inbox).toContain("oci · 4코어");
		expect(inbox).toContain("부하 5분 1.50 · 15분 1.20");
		expect(inbox).toContain("세션 3 · 워커 2/8 · 디스크 55G");
		// Remote card: same shape from the probe-mapped node, with pressure and browser bars.
		expect(inbox).toContain("node2 · 8코어");
		expect(inbox).toContain("1.60 / 8코어 · 20%");
		expect(inbox).toContain("pressure some");
		expect(inbox).toContain("Chrome 1 · headless 2 · Playwright 0 · agent-browser 0");
		expect(inbox).toContain("세션 1 · 워커 1/3 · 디스크 40G");
		// Unreachable remote renders an error card, not a collapsed one-line summary.
		expect(inbox).toContain("node3 · 연결 불가");
		expect(inbox).toContain("Connection refused");
		// The single-host rail (호스트 세션 line) is replaced by the per-host cards.
		expect(inbox).not.toContain("호스트 세션 7/8");
		expect(inbox).not.toContain("로컬 시스템 · 30초 주기");
	});

	test("a local-only pool and a failed pool section keep the single-host rail", () => {
		const localOnly = renderDashboardMain(
			baseSnap({ hostMetrics, dispatchPool: { ok: true, defaultAuto: false, nodes: [localNode] } }),
			undefined,
			NOW,
			{ view: "inbox" },
		);
		expect(localOnly).toContain("로컬 시스템 · 30초 주기");
		expect(localOnly).toContain("호스트 세션 7/8</p>");
		expect(localOnly).not.toContain("· 연결 불가");

		const failedPool = renderDashboardMain(
			baseSnap({ hostMetrics, dispatchPool: { ok: false, error: "pool boom" } }),
			undefined,
			NOW,
			{ view: "inbox" },
		);
		expect(failedPool).toContain("로컬 시스템 · 30초 주기");
		expect(failedPool).toContain("pool boom");
		expect(failedPool).not.toContain("· 4코어");
	});

	test("multi-host rail renders identically on server and client", () => {
		const snap = baseSnap({
			hostMetrics,
			dispatchPool: { ok: true, defaultAuto: true, nodes: [localNode, remoteNode, offlineNode] },
		});
		const client = new Function("document", "setInterval", `${SCRIPT}\nreturn renderDashboardMain;`)(
			{ getElementById: () => ({}) },
			() => 0,
		) as typeof renderDashboardMain;
		expect(client(snap, undefined, NOW, { view: "inbox" })).toBe(
			renderDashboardMain(snap, undefined, NOW, { view: "inbox" }),
		);
	});
});
