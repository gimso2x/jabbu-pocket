import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { openBotStore } from "../src/core/origin";
import { clearContextLoad, withContextLoad } from "../src/dashboard/context-load";
import {
	clearHostChecksCache,
	HOST_CHECKS_TTL_MS,
	type HostCheckHost,
	type HostChecksInfo,
	readHostChecks,
} from "../src/dashboard/host-checks";
import { type PeerHealthInfo, readPeerAlerts } from "../src/dashboard/peer-health";
import type { PeerInstall } from "../src/dashboard/peers";
import { closeReadDbs } from "../src/dashboard/read-db";
import {
	buildRemotePeerProbeScript,
	clearRemotePeerHealthCache,
	parseRemotePeerProbeOutput,
	probeRemotePeerHealth,
} from "../src/dashboard/remote-peer-health";
import {
	buildSnapshot,
	type DashboardConfig,
	type DashboardSnapshot,
	type SnapshotDeps,
} from "../src/dashboard/snapshot";
import { snapshotReader } from "../src/dashboard/snapshot-assembly";
import { homeChangeStamp } from "../src/dashboard/snapshot-cache";
import type { UsageLimitsInfo, UsageRow } from "../src/dashboard/usage-limits";
import type { ProcessRunner, RunProcessOptions, RunProcessResult } from "../src/omp/process-runner-types";
import type { Gate } from "../src/ops/gates";
import { clearHostMetricsCache, HOST_METRICS_TTL_MS, parseMeminfo, readHostMetrics } from "../src/ops/host-metrics";
import { parseBrowserPs, parseMemoryPressure } from "../src/ops/host-signals";
import type { Section } from "../src/ops/section";
import type { StatusReport } from "../src/ops/status";
import { applyAgyBlockedOverlay, readAgyBlockedOverlay } from "../src/ops/usage-limits-agy";
import { openStore } from "../src/store/db";
import { makeHome } from "./helpers/bot-home";
import { threadMaker } from "./helpers/dashboard-fixtures";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { emptyStatus } from "./helpers/status-report";
import { useTempDirs } from "./helpers/tracked-temp-dir";

afterEach(closeReadDbs);
const makeTempDir = useTempDirs();

describe("dashboard-p0-upgrade", () => {
	const NOW = Date.parse("2026-11-27T14:00:00+09:00");
	const MINUTE = 60_000;
	const HOUR = 60 * MINUTE;

	const ORIGINAL_HOME = process.env.HOME;
	let tempDir: string;
	beforeEach(() => {
		tempDir = makeTempDir("jabbu-p0-");
		clearHostMetricsCache();
		clearContextLoad();
	});
	afterEach(() => {
		// Tests that point HOME at tempDir rely on this restore.
		if (ORIGINAL_HOME === undefined) delete process.env.HOME;
		else process.env.HOME = ORIGINAL_HOME;
	});

	const mkThread = threadMaker({
		title: "활성 작업 스레드",
		turnCount: 2,
		updatedAt: "2026-11-27T13:59:00+09:00",
		latest: {
			createdAt: "2026-11-27T13:50:00+09:00",
			preview: "진행 중",
			ageMs: 600_000,
			silentMs: 10_000,
		},
	});

	const gemini5h = (remainingPct: number, resetsAt: number): UsageRow => ({
		label: "Gemini Models",
		window: "5h",
		windowLabel: "5h",
		remainingPct,
		resetsAt,
	});

	const initStore = (path: string): void =>
		openStore({ path, clock: { now: () => NOW }, redact: (text) => text }).close();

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
			expect(br).toEqual({ total: 5, rssMb: 832, chrome: 1, headless: 2, playwright: 1, agentBrowser: 1 });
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
			expect(br).toEqual({ total: 2, rssMb: 300, chrome: 1, headless: 0, playwright: 1, agentBrowser: 0 });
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

	describe("AGY blocked overlay", () => {
		test("readAgyBlockedOverlay reads primary+peer state, skips secrets paths, and drops expired blocks", () => {
			/** A peer home whose config.json points `agyAccounts.statePath` at `statePath`. */
			const peerWith = (name: string, statePath: string): { home: string } => {
				const home = join(tempDir, name);
				mkdirSync(home, { recursive: true });
				writeFileSync(join(home, "config.json"), JSON.stringify({ agyAccounts: { statePath } }));
				return { home };
			};
			const own = join(tempDir, "own");
			mkdirSync(own, { recursive: true });
			writeFileSync(join(own, "config.json"), JSON.stringify({ dashboard: { port: 7331 } }));
			const stateFile = join(tempDir, "quota-state.json");
			const secretFile = join(tempDir, "secrets", "q.json");
			mkdirSync(join(tempDir, "secrets"), { recursive: true });
			writeFileSync(
				stateFile,
				JSON.stringify({ current: "ssukcode", blocked: { sgkim: NOW + 2 * HOUR, camelwise: NOW - 1000 } }),
			);
			writeFileSync(secretFile, JSON.stringify({ current: "secret-acct", blocked: { evil: NOW + HOUR } }));

			const overlay = readAgyBlockedOverlay(
				own,
				[peerWith("peer-secret", secretFile), peerWith("peer-ok", stateFile)],
				NOW,
			);
			expect(overlay).toEqual({ current: "ssukcode", blocked: { sgkim: NOW + 2 * HOUR } });

			// Reject symlinks, protected dirs (~/.ssh), and prototype-key entries like toString/constructor.
			const symlinkTarget = join(tempDir, "symlink-target.json");
			const symlinkPath = join(tempDir, "state-link.json");
			writeFileSync(symlinkTarget, JSON.stringify({ current: "linked", blocked: { evil: NOW + HOUR } }));
			symlinkSync(symlinkTarget, symlinkPath);
			const protoFile = join(tempDir, "proto-state.json");
			writeFileSync(
				protoFile,
				`{"current":"ok","blocked":{"toString":${NOW + HOUR},"constructor":${NOW + HOUR},"__proto__":${NOW + HOUR},"safe":${NOW + HOUR}}}`,
			);
			process.env.HOME = tempDir;
			mkdirSync(join(tempDir, ".ssh"), { recursive: true });
			const sshFile = join(tempDir, ".ssh", "state.json");
			writeFileSync(sshFile, JSON.stringify({ current: "ssh-leak", blocked: { ssh: NOW + HOUR } }));

			const hardened = readAgyBlockedOverlay(
				own,
				[peerWith("peer-symlink", symlinkPath), peerWith("peer-ssh", sshFile), peerWith("peer-proto", protoFile)],
				NOW,
			);
			expect(hardened.current).toBe("ok");
			expect(hardened.blocked).toEqual({ toString: NOW + HOUR, safe: NOW + HOUR });
			expect(Number.isNaN(hardened.blocked.toString)).toBe(false);
		});

		test("applyAgyBlockedOverlay does not mutate the cached section and marks the blocked account", () => {
			/** An Antigravity account's four rows; only the Gemini 5h row differs between accounts. */
			const agyRows = (pct5h: number, resets5h: number): UsageRow[] => [
				gemini5h(pct5h, resets5h),
				{
					label: "Gemini Models",
					window: "weekly",
					windowLabel: "weekly",
					remainingPct: 49,
					resetsAt: NOW + 86_400_000,
				},
				{ label: "Claude and GPT models", window: "5h", windowLabel: "5h", remainingPct: 100 },
				{ label: "Claude and GPT models", window: "weekly", windowLabel: "weekly", remainingPct: 100 },
			];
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
						rows: agyRows(0, NOW + HOUR),
						accounts: [
							{ name: "sgkim", active: true, ok: true, rows: agyRows(0, NOW + HOUR) },
							{ name: "ssukcode", ok: true, rows: agyRows(76, NOW + 2 * HOUR) },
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
		});
	});

	describe("peer context load and tokensOnly data", () => {
		test("withContextLoad reads peer live IPC and falls back to peer agy transcript.jsonl", async () => {
			const own = join(tempDir, "own");
			const peer = join(tempDir, "peer");
			mkdirSync(own, { recursive: true });
			mkdirSync(peer, { recursive: true });
			const ownDbPath = join(own, "jabbu.db");
			const peerDbPath = join(peer, "jabbu.db");
			initStore(ownDbPath);
			initStore(peerDbPath);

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
			for (const [key, dir] of [
				[ompOrigin, ompSessDir],
				[agyOrigin, agySessDir],
			] as const) {
				pdb.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
					key,
					dir,
					NOW,
				]);
			}
			pdb.close();

			const ownDb = new Database(ownDbPath, { readonly: true, strict: true });
			process.env.HOME = tempDir;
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
			ownDb.close();
			expect(res.threads[0]?.context).toEqual({ tokens: 54_690, percent: 5.469 });
			expect(res.threads[1]?.context).toEqual({ tokens: 295_900, percent: 0, tokensOnly: true });
		});
	});

	const PROBE_STATUS: StatusReport = emptyStatus({
		ompVersion: "omp 9.9.9",
		origins: [{ originKey: "discord/dm/200000000000000001", epoch: 1, ompPid: 42, busy: false }],
		ledger: { pending: 0, inflight: 0, confirmed: 5, ambiguous: 0, expired: 0 },
		inbound: { pending: 0, dispatched: 0, answered: 1, failed_notified: 0, discarded: 0, uncertain: 0 },
	});

	/** A running peer's probe output (heartbeat 90 s old) and the PeerHealthInfo it parses into. */
	const HB_TS = new Date(NOW - 90_000).toISOString();
	const UP_PROBE = ["LOCK 1", `HB ts=${HB_TS} discord=up draining=0`, "DB 12,2,1 3", "SESSIONS 4", ""].join("\n");
	const UP_HEALTH: PeerHealthInfo = {
		name: "bot-r",
		host: "bot-r.host",
		running: true,
		heartbeatAgeMs: 90_000,
		discord: "up",
		turns24h: { answered: 12, open: 2, failed: 1 },
		sessions: 4,
		openAlerts: 3,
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
			const script = buildRemotePeerProbeScript("/opt/my bot", 1_000, NOW);
			expect(script.split("\n")[0]).toBe("H='/opt/my bot'");
			expect(script).toContain("SINCE=1000");
			expect(script).toContain("jabbu.lock");
			expect(script).toContain("sweep-heartbeat");
			expect(script).toContain("sqlite3");
			expect(script).toContain("omp");
		});

		test("parseRemotePeerProbeOutput maps lock, heartbeat, db rows, and sessions into PeerHealthInfo", () => {
			expect(parseRemotePeerProbeOutput("bot-r", "bot-r.host", UP_PROBE, NOW)).toEqual(UP_HEALTH);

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
				initStore(join(home.dir, "jabbu.db"));
				const run: ProcessRunner = async (argv) =>
					argv[0] === "ssh"
						? { code: 0, stdout: UP_PROBE, timedOut: false }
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
					peers: [remotePeerOf("/opt/bot-r")],
				};
				const snap = await buildSnapshot(deps);
				if (snap.peerHealth === undefined) throw new Error("no peerHealth section");
				if (!snap.peerHealth.ok) throw new Error(snap.peerHealth.error);
				expect(snap.peerHealth.items.find((peer) => peer.name === "bot-r")).toEqual(UP_HEALTH);
			} finally {
				home.remove();
			}
		});

		test("buildRemotePeerProbeScript expands a ~/ home against the remote $HOME", () => {
			const script = buildRemotePeerProbeScript("~/peer", 1_000, NOW);
			expect(script.split("\n")[0]).toBe("H='~/peer'");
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
			writeFileSync(join(peer, "sweep-heartbeat"), `ts=${HB_TS} discord=up draining=0\n`);
			const out = runProbeScript(buildRemotePeerProbeScript("~/peer", 1_000, NOW), { home });
			expect(out).toContain(`HB ts=${HB_TS} discord=up draining=0`);
		});

		test("remote probe script counts only this home's omp sessions", () => {
			const out = runProbeScript(buildRemotePeerProbeScript("/home/remote/peer", 1_000, NOW), {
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
			initStore(join(peer, "jabbu.db"));
			const db = new Database(join(peer, "jabbu.db"), { strict: true });
			const row = (id: string, state: string) =>
				db.run(
					"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, last_event_at) VALUES (?, 'discord/dm/200000000000000001', 1, 'x', ?, ?, ?, ?)",
					[id, state, NOW - HOUR, NOW - HOUR, NOW - MINUTE],
				);
			row("m1", "answered");
			row("m2", "answered");
			row("m3", "pending");
			row("m4", "failed_notified");
			const incident = (scope: string, signature: string, status: string) =>
				db.run(
					"INSERT INTO alert_incidents (scope, signature, status, first_at, last_at, alerted_at) VALUES (?, ?, ?, ?, ?, ?)",
					[scope, signature, status, NOW - HOUR, NOW - MINUTE, NOW - MINUTE],
				);
			incident("s1", "a", "alerted");
			incident("s2", "b", "alerted");
			incident("s3", "c", "resolved");
			db.close();
			const out = runProbeScript(buildRemotePeerProbeScript(peer, 1_000, NOW), { home: join(tempDir, "home") });
			// sqlite3's default list separator is `|`; the script must emit the comma form the parser splits on.
			expect(out).toContain("DB 2,1,1 2");
			const health = parseRemotePeerProbeOutput("bot-r", "bot-r.host", out, NOW);
			expect(health.turns24h).toEqual({ answered: 2, open: 1, failed: 1 });
			expect(health.openAlerts).toBe(2);
		});

		/** A peer home with a ledger holding two live pending approvals, one expired pending, one approved and one denied. */
		const peerWithApprovals = (name: string): string => {
			const peer = join(tempDir, "home", name);
			mkdirSync(peer, { recursive: true });
			initStore(join(peer, "jabbu.db"));
			const db = new Database(join(peer, "jabbu.db"), { strict: true });
			const rows: Array<[string, string, number]> = [
				["live-1", "pending", NOW + HOUR],
				["live-2", "pending", NOW + MINUTE],
				["overdue", "pending", NOW - MINUTE],
				["decided", "approved", NOW + HOUR],
				["refused", "denied", NOW + HOUR],
			];
			for (const [id, status, expiresAt] of rows) {
				db.run(
					"INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at) VALUES (?, 'C1', ?, 'push', ?, ?, ?)",
					[`C1:${id}`, id, status, NOW - HOUR, expiresAt],
				);
			}
			db.close();
			return peer;
		};

		/** A snapshot of this home plus one same-host and one ssh peer, the ssh side run by a local bash. */
		const snapshotPeers = async (localHome: string, remoteHome: string): Promise<PeerHealthInfo[]> => {
			const home = makeHome("jabbu-p0-pending-");
			try {
				initStore(join(home.dir, "jabbu.db"));
				const run: ProcessRunner = async (argv) => {
					if (argv[0] !== "ssh") return { code: 1, stdout: "", timedOut: false };
					// ssh hands everything after the host to the remote shell as one command line.
					const out = Bun.spawnSync(["bash", "-c", argv.slice(argv.indexOf("bot-r.host") + 1).join(" ")], {
						env: { ...process.env, HOME: join(tempDir, "home") },
					});
					return { code: out.exitCode, stdout: out.stdout.toString(), timedOut: false };
				};
				const snap = await buildSnapshot(
					stubSnapshotDeps({
						homeDir: home.dir,
						now: () => NOW,
						run,
						peers: [{ ...remotePeerOf(localHome), name: "bot-l", ssh: undefined }, remotePeerOf(remoteHome)],
					}),
				);
				if (!snap.peerHealth?.ok) throw new Error("no peerHealth section");
				return snap.peerHealth.items.filter((peer) => peer.name === "bot-l" || peer.name === "bot-r");
			} finally {
				home.remove();
			}
		};

		test("a same-host bot and an ssh bot count only pending approvals, rejecting expired, approved and denied ones", async () => {
			const bots = await snapshotPeers(peerWithApprovals("local"), peerWithApprovals("remote"));
			expect(bots.map((bot) => [bot.name, bot.pendingApprovals])).toEqual([
				["bot-l", 2],
				["bot-r", 2],
			]);
		});

		test("a ledger without an approvals table has no pending count and keeps every other value", async () => {
			const homes = ["local", "remote"].map((name) => {
				const peer = peerWithApprovals(name);
				const db = new Database(join(peer, "jabbu.db"), { strict: true });
				db.run(
					"INSERT INTO alert_incidents (scope, signature, status, first_at, last_at, alerted_at) VALUES ('s', 'a', 'alerted', ?, ?, ?)",
					[NOW - HOUR, NOW - MINUTE, NOW - MINUTE],
				);
				db.run("DROP TABLE approvals");
				db.close();
				return peer;
			});
			const bots = await snapshotPeers(homes[0] as string, homes[1] as string);
			expect(bots).toHaveLength(2);
			for (const bot of bots) {
				expect(bot).not.toHaveProperty("pendingApprovals");
				expect(bot).not.toHaveProperty("error");
				expect(bot.turns24h).toEqual({ answered: 0, open: 0, failed: 0 });
				expect(bot.openAlerts).toBe(1);
			}
		});

		test("parseRemotePeerProbeOutput takes only a digit APPROVALS line as the pending count", () => {
			const parse = (line: string) => parseRemotePeerProbeOutput("bot-r", "bot-r.host", `${UP_PROBE}${line}\n`, NOW);
			expect(parse("APPROVALS 2")).toEqual({ ...UP_HEALTH, pendingApprovals: 2 });
			expect(parse("APPROVALS 0")).toEqual({ ...UP_HEALTH, pendingApprovals: 0 });
			for (const line of ["", "APPROVALS", "APPROVALS ERR", "APPROVALS 3x", "APPROVALS -1", "APPROVALS 1.5"]) {
				expect(parse(line)).toEqual(UP_HEALTH);
			}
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
				runProbeScript(buildRemotePeerProbeScript(home, 1_000, NOW), { home, alivePid, etimes });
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
});

// T-20261113-23: the system view's "호스트 점검" card from config
// `dashboard.opsStatus` and the module-level 60-second cache of the command.
describe("dashboard-host-checks", () => {
	/** 2026-11-13 17:00 KST. */
	const NOW = Date.parse("2026-11-13T08:00:00Z");
	const COMMAND = ["ops-status", "--json"];
	const SECRET = "secret-repo-a";
	/** The second OCI host's name, put together at run time so the public core carries no host-name literal. */
	const SECOND_OCI_HOST = ["oci", 2].join("");

	let home: string;
	beforeEach(() => {
		home = makeTempDir("jabbu-hostchecks-");
		// The snapshot's 알림·턴·TASK sections read the home database: since qa-z #23 an unreadable section is a briefing
		// line of its own, so these tests get a fresh empty store instead of asserting around "읽지 못함" noise.
		openBotStore(join(home, "jabbu.db"), { now: () => NOW }).close();
		clearHostChecksCache();
	});
	const check = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
		id,
		label: `${id} 점검`,
		ok: state === "ok",
		detail: state === "ok" ? "정상" : `${id} 이상`,
		severity: "alert",
		state,
		requires_host: null,
		...extra,
	});

	/** Three hosts: one alert failure (oci), one skipped check (the second OCI host), the repository check as the notice failure (wsl). */
	const threeHosts = () => ({
		generated: NOW / 1000 - 30,
		hosts: [
			{
				host: "oci",
				label: "OCI",
				ts: NOW / 1000 - 60,
				online: true,
				checks: [check("board-http", "ok"), check("dashboard-http", "ok"), check("timer-kiro", "fail")],
			},
			{
				host: SECOND_OCI_HOST,
				label: SECOND_OCI_HOST,
				ts: NOW / 1000 - 120,
				online: true,
				checks: [
					check("svc-hub", "ok"),
					check("ver-omp", "ok", { severity: "notice" }),
					check("chrome-cdp", "skipped", { severity: "notice", requires_host: "wsl", detail: "의존 호스트 미확인" }),
				],
			},
			{
				host: "wsl",
				label: "WSL",
				ts: NOW / 1000 - 90,
				online: true,
				checks: [
					check("kakao-container", "ok"),
					check("repo-risk", "fail", {
						severity: "notice",
						detail: `${SECRET}(원격 없음), other-repo(안 올린 커밋)`,
						data: {
							repos: [
								{
									name: SECRET,
									branch: `${SECRET}-main`,
									changes: [`?? ${SECRET}/notes.md`],
									remotes: ["origin"],
									local: 2,
									dirty: 3,
									stash: 1,
								},
								{ name: "other-repo", remotes: [], local: 0, dirty: 0, stash: 2 },
							],
							containers: [{ name: `${SECRET}-db` }],
							ports: [{ port: 5432, process: SECRET }],
						},
					}),
				],
			},
		],
	});

	interface FakeRun {
		run: ProcessRunner;
		calls: Array<{ cmd: string[]; opts: RunProcessOptions }>;
	}

	/** Answers the ops-status command with `result`; every other command (git) fails like a bare test home. */
	function fakeRun(result: Partial<RunProcessResult> | (() => Partial<RunProcessResult>)): FakeRun {
		const calls: FakeRun["calls"] = [];
		const run: ProcessRunner = async (cmd, opts) => {
			if (cmd[0] !== COMMAND[0]) return { code: 1, stdout: "", timedOut: false };
			calls.push({ cmd, opts });
			return { code: 0, stdout: "", timedOut: false, ...(typeof result === "function" ? result() : result) };
		};
		return { run, calls };
	}

	const json = (value: unknown): Partial<RunProcessResult> => ({ stdout: JSON.stringify(value) });

	const withOps = (url?: string): DashboardConfig => ({
		dashboard: { port: 7331, opsStatus: { command: COMMAND, ...(url === undefined ? {} : { url }) } },
	});

	function deps(overrides: Partial<SnapshotDeps> = {}): SnapshotDeps {
		return stubSnapshotDeps({ homeDir: home, now: () => NOW, run: fakeRun(json(threeHosts())).run, ...overrides });
	}

	/** The snapshot's hostChecks section, which must have been read successfully. */
	function okChecks(snapshot: DashboardSnapshot): Extract<Section<HostChecksInfo>, { ok: true }> {
		const section = snapshot.hostChecks;
		if (section === undefined || !section.ok) throw new Error("expected an ok hostChecks section");
		return section;
	}

	/** The named host's entry in a successful hostChecks section. */
	function hostOf(snapshot: DashboardSnapshot, host: string): HostCheckHost {
		const found = okChecks(snapshot).hosts.find((entry) => entry.host === host);
		if (found === undefined) throw new Error(`no host ${host}`);
		return found;
	}

	describe("AC-1: without dashboard.opsStatus nothing is run or shown", () => {
		test("no hostChecks, no command run", async () => {
			const fake = fakeRun(json(threeHosts()));
			for (const config of [undefined, { dashboard: { port: 7331 } }] as Array<DashboardConfig | undefined>) {
				const snapshot = await buildSnapshot(deps({ config, run: fake.run }));
				expect("hostChecks" in snapshot).toBe(false);
			}
			expect(fake.calls).toHaveLength(0);
		});
	});

	describe("AC-2: three hosts, counts only, no repository name anywhere", () => {
		test("per-host 정상 n/m and 건너뜀, the two failures as lines, skipped not a line, level bad", async () => {
			const fake = fakeRun(json(threeHosts()));
			const snapshot = await buildSnapshot(deps({ config: withOps("https://hub.example.test/"), run: fake.run }));
			expect(fake.calls).toHaveLength(1);
			expect(fake.calls[0]?.cmd).toEqual(COMMAND);
			const oci = hostOf(snapshot, "oci");
			expect(oci).toMatchObject({ okCount: 2, total: 3, skipped: 0, reportAgeMs: 60_000 });
			expect(oci.issues).toEqual([
				{ id: "timer-kiro", label: "timer-kiro 점검", detail: "timer-kiro 이상", severity: "alert", state: "fail" },
			]);
			expect(hostOf(snapshot, SECOND_OCI_HOST)).toMatchObject({
				okCount: 2,
				total: 3,
				skipped: 1,
				reportAgeMs: 120_000,
				issues: [],
			});
			const wsl = hostOf(snapshot, "wsl");
			expect(wsl).toMatchObject({ okCount: 1, total: 2, reportAgeMs: 90_000 });
			expect(wsl.issues).toHaveLength(1);
			expect(wsl.issues[0]).toMatchObject({
				id: "repo-risk",
				severity: "notice",
				state: "fail",
				detail: "미푸시 2 · 미커밋 1 · stash 3",
			});
			expect(wsl.repoCounts).toEqual({ unpushed: 2, dirty: 1, stash: 3 });
			expect(
				okChecks(snapshot)
					.hosts.flatMap((host) => host.issues)
					.map((issue) => issue.id),
			).toEqual(["timer-kiro", "repo-risk"]);
			expect(JSON.stringify(snapshot)).not.toContain(SECRET);
		});

		test("an ok repository check shows its counts on the host line instead", async () => {
			const report = threeHosts();
			const wslCheck = report.hosts[2]?.checks[1];
			if (wslCheck === undefined) throw new Error("fixture");
			Object.assign(wslCheck, { state: "ok", ok: true });
			const snapshot = await buildSnapshot(deps({ config: withOps(), run: fakeRun(json(report)).run }));
			const wsl = hostOf(snapshot, "wsl");
			expect(wsl).toMatchObject({ okCount: 2, total: 2, issues: [], reportAgeMs: 90_000 });
			expect(wsl.repoCounts).toEqual({ unpushed: 2, dirty: 1, stash: 3 });
			expect(JSON.stringify(snapshot)).not.toContain(SECRET);
		});
	});

	describe("AC-3: offline host and skipped-only", () => {
		test("online:false is 보고 끊김 with its stale checks bundled into one line", async () => {
			const report = {
				generated: NOW / 1000,
				hosts: [
					{ host: "oci", label: "OCI", ts: NOW / 1000 - 60, online: true, checks: [check("board-http", "ok")] },
					{
						host: "wsl",
						label: "WSL",
						ts: NOW / 1000 - 3 * 3600,
						online: false,
						checks: [check("a", "stale"), check("b", "stale", { severity: "notice" }), check("c", "stale")],
					},
				],
			};
			const snapshot = await buildSnapshot(deps({ config: withOps(), run: fakeRun(json(report)).run }));
			const wsl = hostOf(snapshot, "wsl");
			expect(wsl).toMatchObject({ online: false, reportAgeMs: 3 * 3600 * 1000, total: 3, okCount: 0 });
			expect(wsl.issues.map((issue) => issue.state)).toEqual(["stale", "stale", "stale"]);
		});

		test("skipped checks next to ok ones are ok", async () => {
			const report = {
				generated: NOW / 1000,
				hosts: [
					{
						host: SECOND_OCI_HOST,
						label: SECOND_OCI_HOST,
						ts: NOW / 1000 - 60,
						online: true,
						checks: [check("svc-hub", "ok"), check("chrome-cdp", "skipped")],
					},
				],
			};
			const snapshot = await buildSnapshot(deps({ config: withOps(), run: fakeRun(json(report)).run }));
			expect(hostOf(snapshot, SECOND_OCI_HOST)).toMatchObject({ okCount: 1, total: 2, skipped: 1, issues: [] });
		});
	});

	describe("AC-4: an unreadable report", () => {
		const broken: Array<[string, Partial<RunProcessResult>, string]> = [
			[
				"non-zero exit",
				{ code: 2, stdout: "", stderr: `ssh: connect to host ${SECOND_OCI_HOST} port 22: timed out\n` },
				"종료 코드 2",
			],
			["timeout", { code: null, stdout: "", timedOut: true }, "5초 안에 끝나지 않음"],
			["empty output", { stdout: "  \n" }, "빈 출력"],
			["broken JSON", { stdout: '{"hosts": [' }, "JSON이 아닌 출력"],
			["hosts not an array", json({ hosts: {} }), "응답 형식 오류: hosts"],
			[
				"a host field of the wrong type",
				json({ hosts: [{ host: "x", online: "yes", checks: [] }] }),
				"hosts[0].online",
			],
			[
				"an unknown check state",
				json({ hosts: [{ host: "x", online: true, checks: [check("a", "weird")] }] }),
				"hosts[0].checks[0].state",
			],
		];
		test.each(broken)("%s: section bad with the reason", async (_, result, reason) => {
			const gates: Gate[] = [{ name: "discord_disconnected", state: "open", detail: "x" }];
			const snapshot = await buildSnapshot(
				deps({ config: withOps(), run: fakeRun(result).run, collectGates: () => gates }),
			);
			expect(snapshot.hostChecks?.ok).toBe(false);
			if (snapshot.hostChecks === undefined || snapshot.hostChecks.ok) throw new Error("expected a failed section");
			expect(snapshot.hostChecks.error).toContain(reason);
		});
	});

	describe("AC-5: one run per command per 60 seconds, module-wide", () => {
		test.each([
			["success", json(threeHosts())],
			["failure", { code: 1 }],
		] as Array<[string, Partial<RunProcessResult>]>)(
			"%s is cached for 60s and run again after 61s",
			async (_, result) => {
				let clock = NOW;
				const fake = fakeRun(result);
				const first = await readHostChecks(COMMAND, fake.run, () => clock);
				clock += HOST_CHECKS_TTL_MS - 1;
				expect(await readHostChecks(COMMAND, fake.run, () => clock)).toBe(first);
				expect(fake.calls).toHaveLength(1);
				clock = NOW + 61_000;
				await readHostChecks(COMMAND, fake.run, () => clock);
				expect(fake.calls).toHaveLength(2);
				expect(fake.calls[0]?.opts.stdoutCap).toBeGreaterThan(64_000);
				expect(fake.calls[0]?.opts.timeoutMs).toBe(5_000);
			},
		);

		test("a run still going is shared, and a different command is its own entry", async () => {
			const { promise: gate, resolve } = Promise.withResolvers<void>();
			const calls: string[][] = [];
			const run: ProcessRunner = async (cmd) => {
				calls.push(cmd);
				await gate;
				return { code: 0, stdout: JSON.stringify(threeHosts()), timedOut: false };
			};
			const a = readHostChecks(COMMAND, run, () => NOW);
			const b = readHostChecks(COMMAND, run, () => NOW);
			const c = readHostChecks(["ops-status"], run, () => NOW);
			resolve();
			expect(await a).toBe(await b);
			expect((await c).ok).toBe(true);
			expect(calls).toEqual([COMMAND, ["ops-status"]]);
		});

		test("two snapshotReader instances run the command once", async () => {
			const fake = fakeRun(json(threeHosts()));
			const config = { ...withOps(), ompExecutable: "/bin/true", timezone: "Asia/Seoul" } as unknown as JabbuConfig;
			const options = {
				homeDir: home,
				config,
				now: () => NOW,
				run: fake.run,
				repoDir: "/srv/jabbu",
				callDaemon: async () => {
					throw new Error("no daemon");
				},
			};
			const one = await snapshotReader(options)();
			const two = await snapshotReader(options)();
			expect(one.hostChecks?.ok).toBe(true);
			expect(two.hostChecks).toEqual(one.hostChecks as Section<HostChecksInfo>);
			expect(fake.calls).toHaveLength(1);
		});
	});
});
