import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { openBotStore } from "../src/core/origin";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { GateSweep } from "../src/daemon/daemon-sweeps";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { checkDiscordGateway, checkSweepHeartbeat } from "../src/daemon/doctor-checks";
import { WATCHDOG_STALL_MS, watchdogStallMs } from "../src/daemon/watchdog";
import { readPeerHealth } from "../src/dashboard/peer-health";
import type { PeerInstall } from "../src/dashboard/peers";
import { currentBootId } from "../src/lock";
import { createLogger, type Logger } from "../src/log";
import { STAMP_FILE } from "../src/ops/backup";
import { BACKUP_FUTURE_TOLERANCE_MS, collectGates, SWEEP_STALLED_MS } from "../src/ops/gates";
import { readSweepHeartbeat, SWEEP_HEARTBEAT_FILE, SweepHeartbeatWriter } from "../src/ops/heartbeat";
import {
	didHeartbeatAdvance,
	HeartbeatObserver,
	JumpGuardedClock,
	judgeSweepHeartbeat,
	MAX_OBSERVED_HOMES,
} from "../src/ops/heartbeat-clock";
import { evaluateSlo, SLO_GAP_MS, SLO_TICK_MS, type SloRow } from "../src/ops/slo";
import { SloRecorder, tryCreateSloRecorder } from "../src/ops/slo-recorder";
import { insertSloRow, openSloDb, readSlo } from "../src/ops/slo-store";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { openStore, Store } from "../src/store/db";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { killSpawned, spawnDaemon } from "./helpers/daemon-process";
import { until } from "./helpers/process-wait";

function healthyHostHooks() {
	return {
		hostLoad: {
			loadavg: () => [0, 0, 0] as [number, number, number],
			cpuCount: () => 4,
			meminfo: () => undefined,
			cgroup: () => undefined,
		},
		statfs: ROOMY_STATFS,
	};
}

describe("RM-03 #1: sweep heartbeat seq + wall-clock jump tolerance", () => {
	let dir: string;
	const baseWall = Date.UTC(2026, 11, 3, 12, 0, 0);

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-hb-clock-"));
	});

	const stores: Store[] = [];

	afterEach(() => {
		for (const store of stores.splice(0)) store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("SweepHeartbeatWriter emits incrementing seq= and readSweepHeartbeat keeps legacy compatibility", () => {
		writeFileSync(join(dir, SWEEP_HEARTBEAT_FILE), `ts=${new Date(baseWall).toISOString()} loop_ms=5 draining=0\n`);
		const legacy = readSweepHeartbeat(dir);
		expect(legacy?.ts.getTime()).toBe(baseWall);
		expect(legacy?.loopMs).toBe(5);
		expect(legacy?.seq).toBeUndefined();

		const writer = new SweepHeartbeatWriter(dir);
		writer.beat(baseWall + 15_000, { draining: false });
		expect(readSweepHeartbeat(dir)?.seq).toBe(1);
		writer.beat(baseWall + 30_000, { draining: true });
		const latest = readSweepHeartbeat(dir);
		expect(latest?.seq).toBe(2);
		expect(latest?.draining).toBe(true);
		writer.stop();
	});

	test("a backward wall jump does not suppress heartbeat writes after the elapsed interval", () => {
		const writer = new SweepHeartbeatWriter(dir);
		try {
			writer.beat(baseWall, { draining: false }, 0);
			const wall = baseWall - 7_200_000;
			writer.beat(wall, { draining: false }, 4_999);
			expect(readSweepHeartbeat(dir)?.seq).toBe(1);
			writer.beat(wall + 1, { draining: false }, 5_000);
			const latest = readSweepHeartbeat(dir);
			expect(latest?.seq).toBe(3);
			expect(latest?.ts.getTime()).toBe(wall + 1);
		} finally {
			writer.stop();
		}
	});

	test("judgeSweepHeartbeat tolerates forward NTP jump (+10m) within monotonic window and still trips on genuine monotonic stall", () => {
		const observer = new HeartbeatObserver();
		const beat = { ts: new Date(baseWall), seq: 10, loopMs: 2 };

		// Initial healthy observation seeds monotonic anchor.
		expect(judgeSweepHeartbeat(dir, beat, baseWall + 5_000, { observer, monoNow: 1_000 })).toEqual({
			status: "fresh",
			rawAgeMs: 5_000,
			ageMs: 5_000,
			advanced: false,
			clockJump: false,
		});

		// System wall clock jumps +10m forward while monotonic clock advanced only +1s -> live clock jump, NOT stalled.
		expect(judgeSweepHeartbeat(dir, beat, baseWall + 605_000, { observer, monoNow: 2_000 })).toEqual({
			status: "fresh",
			rawAgeMs: 605_000,
			ageMs: 1_000,
			advanced: false,
			clockJump: true,
		});

		// Real freeze past SWEEP_STALLED_MS on the monotonic clock -> genuine stall opens despite jump tolerance.
		const stalled = judgeSweepHeartbeat(dir, beat, baseWall + 655_000, {
			observer,
			monoNow: 2_000 + SWEEP_STALLED_MS,
		});
		expect(stalled.status).toBe("stalled");
		expect(stalled.clockJump).toBe(false);
	});

	test("judgeSweepHeartbeat tolerates backward NTP jump (-2h) and detects advancing seq across backward jumps", () => {
		const observer = new HeartbeatObserver();
		const beat1 = { ts: new Date(baseWall), seq: 5, loopMs: 1 };
		expect(judgeSweepHeartbeat(dir, beat1, baseWall + 1_000, { observer, monoNow: 10_000 }).status).toBe("fresh");

		// Wall clock jumps backward 2 hours -> old beat appears 2h in the future, tolerated as clockJump while mono is fresh.
		expect(judgeSweepHeartbeat(dir, beat1, baseWall - 7_200_000, { observer, monoNow: 11_000 })).toEqual({
			status: "fresh",
			rawAgeMs: 7_199_000 * -1 - 1_000,
			ageMs: 1_000,
			advanced: false,
			clockJump: true,
		});

		// Even if wall clock is still skewed behind the first stamp's timestamp, an incremented seq proves a fresh sweep.
		const beat2 = { ts: new Date(baseWall - 7_185_000), seq: 6, loopMs: 1 };
		const prev = observer.get(dir);
		expect(prev).toBeDefined();
		if (prev !== undefined) expect(didHeartbeatAdvance(prev, beat2)).toBe(true);
		const recovered = judgeSweepHeartbeat(dir, beat2, baseWall - 7_180_000, { observer, monoNow: 26_000 });
		expect(recovered.status).toBe("fresh");
		expect(recovered.advanced).toBe(true);
	});

	test("unproven future stamp fails closed on first observation and repeated unchanged polls, and missing stamp clears memory", () => {
		const observer = new HeartbeatObserver();
		const forged = { ts: new Date(baseWall + BACKUP_FUTURE_TOLERANCE_MS + 120_000), seq: 1, loopMs: 0 };

		expect(judgeSweepHeartbeat(dir, forged, baseWall, { observer, monoNow: 1_000 })).toMatchObject({
			status: "future",
			advanced: false,
		});
		// Forged future stamp that never advances stays closed even if wall clock shifts slightly.
		expect(judgeSweepHeartbeat(dir, forged, baseWall + 10_000, { observer, monoNow: 11_000 })).toMatchObject({
			status: "future",
			advanced: false,
		});

		// Advancing seq on a skewed host proves active writes.
		const advanced = judgeSweepHeartbeat(
			dir,
			{ ts: new Date(baseWall + BACKUP_FUTURE_TOLERANCE_MS + 135_000), seq: 2, loopMs: 0 },
			baseWall + 15_000,
			{ observer, monoNow: 26_000 },
		);
		expect(advanced).toMatchObject({ status: "fresh", advanced: true, clockJump: true });

		// Missing stamp deletes observation entry.
		expect(judgeSweepHeartbeat(dir, undefined, baseWall + 20_000, { observer, monoNow: 30_000 })).toEqual({
			status: "missing",
			advanced: false,
			clockJump: false,
		});
		expect(observer.get(dir)).toBeUndefined();
	});

	test("HeartbeatObserver bounds stored keys at MAX_OBSERVED_HOMES", () => {
		const observer = new HeartbeatObserver();
		for (let i = 0; i <= MAX_OBSERVED_HOMES; i++) {
			observer.set(`home-${i}`, {
				stampTsMs: baseWall,
				stampSeq: 1,
				observedMonoMs: 1_000,
				observedWallMs: baseWall,
				provenAlive: true,
			});
		}
		expect(observer.get("home-0")).toBeUndefined();
		expect(observer.get(`home-${MAX_OBSERVED_HOMES}`)).toBeDefined();
	});

	test("collectGates keeps sweep_stalled closed during proven NTP jump and opens on genuine monotonic stall", () => {
		writeGateStamps(baseWall);
		const db = new Database(join(dir, "jabbu.db"));
		db.close();

		const observer = new HeartbeatObserver();
		const gates = (now: number, monoNow: number) =>
			collectGates({
				homeDir: dir,
				now,
				heartbeatObserver: observer,
				monoNow,
				...healthyHostHooks(),
			}).find((g) => g.name === "sweep_stalled");

		expect(gates(baseWall + 5_000, 1_000)).toEqual({ name: "sweep_stalled", state: "closed", detail: "seconds=5" });
		// +10m wall jump within 1s mono -> closed with clock_jump=1
		expect(gates(baseWall + 605_000, 2_000)).toEqual({
			name: "sweep_stalled",
			state: "closed",
			detail: "seconds=1 clock_jump=1",
		});
		// Genuine monotonic stall past SWEEP_STALLED_MS -> opens
		expect(gates(baseWall + 655_000, 2_000 + SWEEP_STALLED_MS)?.state).toBe("open");
	});

	test("GateSweep uses options.monoNow so forward NTP wall jump does not trigger false sweep_stalled alert", async () => {
		const { clocks, sweep, notices, expectStalled } = sweepFixture();
		await sweep.sweep();
		expect(notices).toEqual([]);

		// Forward NTP jump (+10m wall, +2s mono): backup stamp also refreshed so only sweep_stalled is under test.
		clocks.move(600_000, 2_000, true);
		await sweep.sweep();
		expect(notices).toEqual([]);

		// Genuine monotonic freeze past SWEEP_STALLED_MS: alert fires once.
		clocks.move(SWEEP_STALLED_MS + 1_000, SWEEP_STALLED_MS + 1_000);
		await expectStalled();
	});

	function refreshBackupStamp(stampTs: number): void {
		const ts = new Date(stampTs).toISOString();
		writeFileSync(
			join(dir, "backups", STAMP_FILE),
			`ts=${ts} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
		);
	}

	/** Heartbeat + backup fixtures frozen at `stampTs`; the backup stamp refreshes to a new wall time. */
	function writeGateStamps(stampTs: number): void {
		mkdirSync(join(dir, "backups"), { recursive: true });
		writeFileSync(join(dir, "backups", "jabbu-x.db"), "x");
		refreshBackupStamp(stampTs);
		writeFileSync(
			join(dir, SWEEP_HEARTBEAT_FILE),
			`ts=${new Date(stampTs).toISOString()} loop_ms=2 seq=1 draining=0\n`,
		);
	}

	function gateSweepCtx(
		wall: () => number,
		monoNow?: () => number,
	): { sweep: GateSweep; notices: string[]; store: Store } {
		const clock = { now: wall };
		const store = new Store({ path: ":memory:", clock, redact });
		const notices: string[] = [];
		const ctx = {
			options: {
				config: { homeDir: dir, channels: { discord: { alertChannelId: "alert-ch" } } } as unknown as JabbuConfig,
				gateSweepMs: 1_000,
				clock,
				...(monoNow === undefined ? {} : { monoNow }),
				...healthyHostHooks(),
			} as unknown as DaemonOptions,
			clock,
			clockFormat: new Intl.DateTimeFormat("en-US", { timeZone: "UTC" }),
			log: createLogger({ sink: () => {}, clock, redact }),
			channels: {},
			adapters: new Map([
				[
					"discord",
					{
						postNotice: async (_ch: string, text: string) => {
							notices.push(text);
							return true;
						},
					},
				],
			]),
			frozen: () => undefined,
			store,
		} as unknown as DaemonContext;
		return { sweep: new GateSweep(ctx), notices, store };
	}

	/** A GateSweep over fixtures frozen at baseWall; `clocks` holds the wall/mono readings the test moves by hand. */
	function sweepFixture(globalMono = false) {
		writeGateStamps(baseWall);
		const clocks = {
			wall: baseWall + 5_000,
			mono: 1_000,
			move(dWall: number, dMono: number, refresh = false) {
				this.wall += dWall;
				this.mono += dMono;
				if (refresh) refreshBackupStamp(this.wall);
			},
		};
		const made = gateSweepCtx(() => clocks.wall, globalMono ? undefined : () => clocks.mono);
		stores.push(made.store);
		const expectStalled = async () => {
			await made.sweep.sweep();
			expect(made.notices).toHaveLength(1);
			expect(made.notices[0]).toContain("sweep_stalled");
		};
		return { ...made, clocks, expectStalled };
	}

	test("GateSweep without options.monoNow reads the real monotonic clock, so a backward wall jump still opens sweep_stalled (r48 F1)", async () => {
		const { clocks, sweep, notices, expectStalled } = sweepFixture(true);
		// Production wires no monoNow: the only monotonic source is the global performance.now, driven here with a
		// controllable fake (restored below) so the test can advance real time past SWEEP_STALLED_MS at once.
		const realNow = performance.now;
		try {
			performance.now = () => clocks.mono;
			await sweep.sweep();
			expect(notices).toEqual([]);

			// Backward wall jump (-2h) with the stamp frozen: the wall falls behind the stamp while the monotonic
			// clock keeps advancing, so the clock-jump escape expires and the dead sweep opens the gate.
			clocks.move(-7_200_000, SWEEP_STALLED_MS + 1_000, true);
			await expectStalled();
		} finally {
			performance.now = realNow;
		}
	});

	test("GateSweep still evaluates gates after a backward wall jump while the monotonic clock advances (r48 F2)", async () => {
		const { clocks, sweep, notices, expectStalled } = sweepFixture();
		await sweep.sweep();
		expect(notices).toEqual([]);

		// Backward wall jump (-2h): the old wall-clock throttle would return early for ~2h; the monotonic
		// throttle lets this sweep evaluate, and the frozen stamp opens sweep_stalled.
		clocks.move(-7_200_000, SWEEP_STALLED_MS + 1_000, true);
		await expectStalled();
	});

	test("doctor checks (checkSweepHeartbeat & checkDiscordGateway) tolerate proven clock jumps", () => {
		writeFileSync(join(dir, "jabbu.db"), "");
		writeFileSync(
			join(dir, SWEEP_HEARTBEAT_FILE),
			`ts=${new Date(baseWall).toISOString()} loop_ms=2 seq=1 discord=up discord_since=${new Date(baseWall - 1_000).toISOString()} draining=0\n`,
		);
		const observer = new HeartbeatObserver();
		const cfg = { channels: { discord: { ownerUserId: "1", botTokenFile: "t" } } } as Pick<JabbuConfig, "channels">;
		const sweepWarns: string[] = [];
		const gwReports: Array<{ ok: boolean; detail: string }> = [];

		const sweepAt = (now: number, mono: number) =>
			checkSweepHeartbeat(dir, (n, d) => sweepWarns.push(`${n}:${d}`), now, observer, mono);
		const gatewayAt = (now: number, mono: number) =>
			checkDiscordGateway(dir, cfg, (ok, _n, detail) => gwReports.push({ ok, detail }), now, observer, mono);

		sweepAt(baseWall + 5_000, 1_000);
		gatewayAt(baseWall + 5_000, 1_000);
		expect(sweepWarns).toEqual([]);
		expect(gwReports).toHaveLength(1);
		expect(gwReports[0]?.ok).toBe(true);

		// Forward NTP jump (+10m wall, +1s mono): sweep stay silent; backward NTP jump (-2h wall, +2s mono): gateway still reports connected.
		sweepAt(baseWall + 605_000, 2_000);
		expect(sweepWarns).toEqual([]);

		gatewayAt(baseWall - 7_200_000, 3_000);
		expect(gwReports).toHaveLength(2);
		expect(gwReports[1]?.ok).toBe(true);
	});

	test("readPeerHealth fails closed on unproven future beat and tolerates live seq progression or NTP jump", () => {
		const peerJump = join(dir, "peer-jump");
		const peerForged = join(dir, "peer-forged");
		for (const home of [peerJump, peerForged]) {
			mkdirSync(home, { recursive: true });
			openStore({ path: join(home, "jabbu.db"), clock: { now: () => baseWall }, redact }).close();
		}
		writeFileSync(join(peerJump, SWEEP_HEARTBEAT_FILE), `ts=${new Date(baseWall).toISOString()} loop_ms=1 seq=1\n`);
		writeFileSync(
			join(peerForged, SWEEP_HEARTBEAT_FILE),
			`ts=${new Date(baseWall + 300_000).toISOString()} loop_ms=1 seq=1\n`,
		);
		const peers = [peerJump, peerForged].map(
			(home, i): PeerInstall => ({
				name: ["jump", "forged"][i] ?? "",
				home,
				workspaceDir: join(home, "w"),
				timezone: "UTC",
			}),
		);
		const observer = new HeartbeatObserver();

		// First poll: jump is alive (5s old), forged is NOT running with unclamped negative age.
		const first = readPeerHealth(peers, baseWall + 5_000, observer, 1_000);
		expect(first[0]?.running).toBe(true);
		expect(first[1]?.running).toBe(false);
		expect(first[1]?.heartbeatAgeMs).toBe(-295_000);

		// NTP jump +10m wall, +1s mono on jump; forged unchanged -> jump stays running, forged stays false.
		const second = readPeerHealth(peers, baseWall + 605_000, observer, 2_000);
		expect(second[0]?.running).toBe(true);
		expect(second[1]?.running).toBe(false);

		// Advancing seq=2 on forged peer proves live heartbeat writes even when its clock is ahead.
		writeFileSync(
			join(peerForged, SWEEP_HEARTBEAT_FILE),
			`ts=${new Date(baseWall + 315_000).toISOString()} loop_ms=1 seq=2\n`,
		);
		expect(readPeerHealth(peers, baseWall + 620_000, observer, 17_000)[1]?.running).toBe(true);
	});

	test("readPeerHealth does not report a peer as running on a pid reused after its lock's startedAt (r43 F4)", () => {
		const peerHome = join(dir, "peer-reused");
		mkdirSync(peerHome, { recursive: true });
		openStore({ path: join(peerHome, "jabbu.db"), clock: { now: () => baseWall }, redact }).close();
		// No sweep heartbeat here: `running` rests on the lock alone.
		const lock = (startedAt: number) =>
			writeFileSync(
				join(peerHome, "jabbu.lock"),
				JSON.stringify({ pid: process.pid, bootId: currentBootId(), startedAt }),
			);
		const peers: PeerInstall[] = [
			{ name: "reused", home: peerHome, workspaceDir: join(peerHome, "w"), timezone: "UTC" },
		];
		// The lock names this very process, but recorded a day before it started: pid reuse, not a live daemon.
		lock(Date.now() - 24 * 60 * 60_000);
		expect(readPeerHealth(peers, Date.now())[0]?.running).toBe(false);
		// Control: the same pid recorded at now is the live holder.
		lock(Date.now());
		expect(readPeerHealth(peers, Date.now())[0]?.running).toBe(true);
	});
});

describe("JumpGuardedClock: elapsed time across wall jumps (r50 F2/F3)", () => {
	const WALL = 1_700_000_000_000;
	const MONO = 5_000;
	const HOUR = 3_600_000;
	/** A guard that has seen the first sample; `step(dWall, dMono)` moves both clocks and guards the new wall. */
	function seeded(withMono = true) {
		const guard = new JumpGuardedClock();
		let wall = WALL;
		let mono = MONO;
		const clock = withMono ? { now: () => wall, monoNow: () => mono } : { now: () => wall };
		const first = guard.guard(wall, clock);
		const step = (dWall: number, dMono: number) => {
			wall += dWall;
			mono += dMono;
			return guard.guard(wall, clock);
		};
		return { first, step };
	}

	test("a forward wall jump adds nothing to the age of an earlier stamp", () => {
		const { first, step } = seeded();
		expect([first.elapsed.since(WALL), first.mono]).toEqual([0, MONO]);
		// +2h wall step with 1s really passing: the stamp is 1s old, not 2h.
		const { elapsed, mono } = step(2 * HOUR, 1_000);
		expect([elapsed.since(WALL), mono]).toEqual([1_000, MONO + 1_000]);
	});

	test("a backward wall jump does not put an earlier stamp in the future", () => {
		expect(
			seeded()
				.step(-2 * HOUR, 1_000)
				.elapsed.since(WALL),
		).toBe(1_000);
	});

	test("without a mono source the guard passes wall time through", () => {
		const { first, step } = seeded(false);
		expect(first.mono).toBe(WALL);
		const { elapsed, mono } = step(2 * HOUR, 0);
		expect([elapsed.since(WALL), mono]).toEqual([2 * HOUR, WALL + 2 * HOUR]);
	});

	test("a jump inside the 5s tolerance passes through", () => {
		expect(seeded().step(4_000, 0).elapsed.since(WALL)).toBe(4_000);
	});
});

const STALL_MS = 1_000;

/**
 * A child bun process using the watchdog: `block` stalls its main thread for good, `idle` keeps an idle event loop
 * for three stall windows, `stopped` stops the watchdog and then stalls for three windows. The surviving modes print
 * `survived` and exit 0 on their own. Real time on purpose: the watchdog thread reads the wall clock of another
 * thread, which fake timers cannot drive; the test only awaits the child's exit. An optional third argument
 * overrides the stall limit and the kill grace (`{ stallMs, killGraceMs }`).
 */
const CHILD = `
import { startWatchdog } from ${JSON.stringify(join(import.meta.dir, "..", "src", "daemon", "watchdog.ts"))};
const [mode, logPath, override] = process.argv.slice(2);
const { stallMs = ${STALL_MS}, killGraceMs } = JSON.parse(override ?? "{}");
const watchdog = startWatchdog({ stallMs, beatMs: 100, logPath, killGraceMs });
console.log("ready");
if (mode === "block") {
	for (;;) {}
}
if (mode === "idle") {
	setTimeout(() => {
		console.log("survived");
		process.exit(0);
	}, 3 * stallMs);
}
if (mode === "stopped") {
	watchdog.stop();
	const until = Date.now() + 3 * stallMs;
	while (Date.now() < until) {}
	console.log("survived");
	process.exit(0);
}
`;

type Mode = "block" | "idle" | "stopped";
const dirs: string[] = [];
const children = new Set<Bun.Subprocess>();

/**
 * Runs one child to its end in a directory of its own (its script and `jabbu.log`: the `block` child's kill line
 * must not reach another child's log). Bounded: a child still running after `limitMs` is killed and reported.
 */
interface ChildResult {
	code: number;
	signal: number | NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	log: string;
	elapsedMs: number;
}

async function runChild(
	mode: Mode,
	limitMs = 15_000,
	fifoLog = false,
	override: { stallMs?: number; killGraceMs?: number } = {},
): Promise<ChildResult> {
	const dir = mkdtempSync(join(tmpdir(), `jabbu-watchdog-${mode}-`));
	dirs.push(dir);
	writeFileSync(join(dir, "child.ts"), CHILD);
	const logPath = join(dir, "jabbu.log");
	// A FIFO nobody reads: opening it for the kill record blocks for good.
	if (fifoLog) expect(Bun.spawnSync(["mkfifo", logPath]).exitCode).toBe(0);
	const child = Bun.spawn(["bun", join(dir, "child.ts"), mode, logPath, JSON.stringify(override)], {
		stdout: "pipe",
		stderr: "pipe",
		stdin: "ignore",
	});
	children.add(child);
	const startedAt = Date.now();
	const limit = setTimeout(() => child.kill("SIGTERM"), limitMs);
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	clearTimeout(limit);
	children.delete(child);
	let log = "";
	try {
		if (!fifoLog) log = readFileSync(logPath, "utf8");
	} catch {
		// no kill line written
	}
	return { code, signal: child.signalCode, stdout, stderr, log, elapsedMs: Date.now() - startedAt };
}

describe("startWatchdog (child bun process)", () => {
	// The three children run at the same time: the file waits for the longest one instead of their sum.
	let results: Record<Mode, ChildResult>;
	beforeAll(async () => {
		const [block, idle, stopped] = await Promise.all([runChild("block"), runChild("idle"), runChild("stopped")]);
		results = { block, idle, stopped };
	}, 20_000);
	afterAll(() => {
		for (const child of children) child.kill("SIGKILL");
		children.clear();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	test("a main thread stuck in a loop is SIGKILLed a few seconds after the stall limit, with watchdog_kill on stderr and in the log", () => {
		const result = results.block;
		expect(result.stdout).toBe("ready\n");
		expect(result.signal).toBe("SIGKILL");
		expect(result.elapsedMs).toBeGreaterThanOrEqual(STALL_MS);
		expect(result.elapsedMs).toBeLessThan(STALL_MS + 8_000);
		const line = JSON.parse(result.stderr.trim().split("\n").at(-1) ?? "{}");
		expect(line).toMatchObject({ level: "error", event: "watchdog_kill" });
		expect(line.stalled_ms).toBeGreaterThanOrEqual(STALL_MS);
		expect(typeof line.host).toBe("object");
		if (process.platform === "linux") expect(line.host.mem_available_kb).toBeGreaterThan(0);
		expect(result.log).toContain('"event":"watchdog_kill"');
	});

	test("a kill record that blocks (log path is a FIFO without reader) still ends in SIGKILL", async () => {
		// The FIFO open never returns, so only the grace ends the record: both are shortened (default 2 s grace).
		const result = await runChild("block", 15_000, true, { stallMs: 200, killGraceMs: 100 });
		expect(result.signal).toBe("SIGKILL");
		expect(result.elapsedMs).toBeLessThan(200 + 8_000);
		expect(result.stderr).toContain('"event":"watchdog_kill"');
	});

	test("an idle but responsive main thread outlives three stall windows", () => {
		const result = results.idle;
		expect(result).toMatchObject({ code: 0, signal: null, stdout: "ready\nsurvived\n", log: "" });
		expect(result.stderr).not.toContain("watchdog_kill");
	});

	test("after stop() a stalled main thread is left alone", () => {
		expect(results.stopped).toMatchObject({ code: 0, signal: null, stdout: "ready\nsurvived\n", log: "" });
	});

	test("the stall limit is 120 s unless the test hooks set it", () => {
		expect(watchdogStallMs({})).toBe(WATCHDOG_STALL_MS);
		expect(WATCHDOG_STALL_MS).toBe(120_000);
		expect(watchdogStallMs({ JABBU_WATCHDOG_STALL_MS: "1000" })).toBe(WATCHDOG_STALL_MS);
		expect(watchdogStallMs({ JABBU_TEST_HOOKS: "1", JABBU_WATCHDOG_STALL_MS: "1000" })).toBe(1_000);
	});
});

describe("runDaemon exit record (real daemon process)", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-exit-");
	});
	afterEach(() => {
		killSpawned();
		home.remove();
	});
	const logFile = () => readFileSync(join(home.dir, "logs", "jabbu.log"), "utf8");
	const expectLog = (has: string[], hasNot: string[] = []) => {
		for (const line of has) expect(logFile()).toContain(line);
		for (const line of hasNot) expect(logFile()).not.toContain(line);
	};
	const boot = (env?: Record<string, string>) => spawnDaemon(home.dir, join(home.dir, "transport.jsonl"), env);

	for (const [hook, kind] of [
		["rejection", "unhandledRejection"],
		["exception", "uncaughtException"],
	] as const) {
		test(`an ${kind} leaves one daemon_fatal line in jabbu.log and exits 1`, async () => {
			const daemon = boot({ JABBU_TEST_FATAL: hook });
			expect(await daemon.exited).toBe(1);
			const fatal = logFile()
				.split("\n")
				.filter((line) => line.includes("event=daemon_fatal"));
			expect(fatal).toHaveLength(1);
			expect(fatal[0]).toContain(`kind=${kind}`);
			expect(fatal[0]).toContain("test_fatal");
			expectLog(["event=daemon_exit code=1"]);
			await daemon.waitLog(/event=daemon_fatal/);
		}, 30_000);
	}

	test("a main thread stuck while the daemon boots is killed by the watchdog too", async () => {
		const daemon = boot({ JABBU_TEST_START_STALL: "1", JABBU_WATCHDOG_STALL_MS: "200" });
		expect(await daemon.waitLog(/watchdog_kill/, 15_000)).toContain("watchdog_kill");
		expect(await daemon.exited).toBe(137);
	}, 30_000);

	test("a SIGTERM stop records daemon_exit code=0", async () => {
		const daemon = boot();
		await daemon.waitLog(/event=daemon_ready/);
		daemon.signal("SIGTERM");
		expect(await daemon.exited).toBe(0);
		expectLog(["event=daemon_exit code=0"], ["daemon_fatal"]);
		await daemon.waitLog(/event=daemon_exit code=0/);
	}, 30_000);

	test("an agy daemon boots without omp (r55 operator F3)", async () => {
		const config = JSON.parse(readFileSync(join(home.dir, "config.json"), "utf8")) as Record<string, unknown>;
		writeFileSync(
			join(home.dir, "config.json"),
			JSON.stringify({ ...config, agent: "agy", ompExecutable: join(home.dir, "no-such-omp") }),
		);
		const daemon = boot();
		await daemon.waitLog(/event=daemon_ready/);
		expectLog([], ["omp_executable_missing"]);
		daemon.signal("SIGTERM");
		expect(await daemon.exited).toBe(0);
	}, 30_000);

	test("a second SIGTERM while the stop stalls force-exits 1 with stop_forced (no daemon_stop)", async () => {
		const daemon = boot({ JABBU_TEST_STOP_STALL_MS: "5000" });
		await daemon.waitLog(/event=daemon_ready/);
		daemon.signal("SIGTERM");
		await daemon.waitLog(/event=signal signal=SIGTERM/);
		daemon.signal("SIGTERM");
		expect(await daemon.exited).toBe(1);
		expectLog(["event=stop_forced signal=SIGTERM", "event=daemon_exit code=1"], ["event=daemon_stop"]);
	}, 30_000);

	test("a stop stalled past the bound exits 1 with stop_timeout (no daemon_stop)", async () => {
		const daemon = boot({ JABBU_TEST_STOP_STALL_MS: "5000", JABBU_TEST_SHUTDOWN_TIMEOUT_MS: "500" });
		await daemon.waitLog(/event=daemon_ready/);
		daemon.signal("SIGTERM");
		expect(await daemon.exited).toBe(1);
		expectLog(["event=stop_timeout boundMs=500", "event=daemon_exit code=1"], ["event=daemon_stop"]);
	}, 30_000);

	test("a SIGTERM while the daemon is still booting exits 0 as an interrupted start, not a start failure", async () => {
		const daemon = boot({ JABBU_TEST_START_DELAY_MS: "250" });
		await daemon.waitLog(/event=runtime_booted/);
		// No log line marks signal-handler installation, which happens a few ms after runtime_booted: the kernel's
		// caught-signal mask does (`SigCgt`), so the SIGTERM goes out inside the start delay and is handled, not fatal.
		const sigterm = 1n << 14n; // SIGTERM is signal 15
		const catchesSigterm = (): boolean => {
			const mask = /^SigCgt:\s*([0-9a-f]+)$/m.exec(readFileSync(`/proc/${daemon.pid}/status`, "utf8"))?.[1];
			return mask !== undefined && (BigInt(`0x${mask}`) & sigterm) !== 0n;
		};
		await until(catchesSigterm, "the daemon's SIGTERM handler");
		daemon.signal("SIGTERM");
		expect(await daemon.exited).toBe(0);
		expectLog(
			["event=daemon_start_interrupted", "event=daemon_exit code=0"],
			["event=daemon_start_failed", "event=daemon_ready"],
		);
	}, 30_000);
});

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Date.UTC(2026, 11, 2);

/** A tick every five minutes from `from` to `to`, skipping the ticks strictly between `holes`. */
function ticks(from: number, to: number, holes: ReadonlyArray<readonly [number, number]> = []): SloRow[] {
	const rows: SloRow[] = [];
	for (let at = from; at <= to; at += SLO_TICK_MS) {
		if (holes.some(([a, b]) => at > a && at < b)) continue;
		rows.push({ at, kind: "alive" });
	}
	return rows;
}

/** Planned-restart windows recorded in `<home>/slo.db`. */
function restartRows(homeDir: string): number {
	const db = new Database(join(homeDir, "slo.db"), { readonly: true, strict: true });
	try {
		return (db.query("SELECT COUNT(*) AS n FROM slo_ledger WHERE kind = 'restart'").get() as { n: number }).n;
	} finally {
		db.close();
	}
}

describe("evaluateSlo", () => {
	test("a ledger with no gap is 100% with no restarts", () => {
		expect(evaluateSlo(ticks(NOW - 7 * DAY, NOW), NOW)).toMatchObject({
			availabilityPct: 100,
			unplannedGaps: 0,
			maxGapMs: 0,
			restarts: 0,
		});
	});

	test("an empty ledger reports no availability", () => {
		expect(evaluateSlo([], NOW)).toMatchObject({ availabilityPct: null, unplannedGaps: 0, restarts: 0 });
	});

	test("an unplanned two-hour gap and a planned restart over seven days", () => {
		const start = NOW - 7 * DAY;
		const lost = NOW - 3 * DAY; // last tick before the crash; the daemon boots again two hours later
		const planned = NOW - 1 * DAY; // apply starts; the daemon is away 25 minutes between two ticks
		const rows: SloRow[] = [
			...ticks(start, NOW, [
				[lost, lost + 120 * MIN],
				[planned, planned + 25 * MIN],
			]),
			{ at: lost + 120 * MIN, kind: "boot" },
			{ at: planned + 25 * MIN, kind: "boot" },
			{ at: planned, kind: "restart" },
		];
		const r = evaluateSlo(rows, NOW);
		expect(r.unplannedGaps).toBe(1);
		expect(r.maxGapMs).toBe(115 * MIN);
		expect(r.restarts).toBe(2);
		expect(r.availabilityPct).toBe(Math.round((1 - (115 * MIN) / (7 * DAY)) * 10_000) / 100);
	});

	test("the same planned gap without its window is counted", () => {
		const planned = NOW - DAY;
		expect(evaluateSlo(ticks(NOW - 7 * DAY, NOW, [[planned, planned + 25 * MIN]]), NOW).unplannedGaps).toBe(1);
	});

	test("a gap shorter than the threshold is not a gap, and a dead daemon's open stretch is", () => {
		const short = NOW - DAY;
		expect(evaluateSlo(ticks(NOW - 7 * DAY, NOW, [[short, short + SLO_GAP_MS]]), NOW).unplannedGaps).toBe(0);
		const dead = evaluateSlo(ticks(NOW - 7 * DAY, NOW - 60 * MIN), NOW);
		expect(dead.unplannedGaps).toBe(1);
		expect(dead.maxGapMs).toBe(55 * MIN);
	});

	test("rows older than the window do not count, and the first boot is not a restart", () => {
		const rows: SloRow[] = [
			{ at: NOW - 9 * DAY, kind: "boot" },
			{ at: NOW - 2 * DAY, kind: "boot" },
			...ticks(NOW - 2 * DAY, NOW),
		];
		const r = evaluateSlo(rows, NOW);
		expect(r.restarts).toBe(1);
		expect(r.unplannedGaps).toBe(1);
		expect(r.availabilityPct).toBeLessThan(100);
	});
});

function seedSlo(home: string, rows: SloRow[]): void {
	const db = openSloDb(home);
	db.run("BEGIN");
	for (const row of rows) insertSloRow(db, row.at, row.kind);
	db.run("COMMIT");
	db.close();
}

describe("readSlo", () => {
	let home: string;
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-slo-window-"));
		openBotStore(join(home, "jabbu.db"), { now: () => NOW }).close();
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	test("a 30-day ledger reports the same as a full scan, including the gap that crosses the window start", () => {
		// The daemon was down from 8 days ago to 6.8 days ago: that gap opens before the 7-day window and ends inside it,
		// so the report has to see the last liveness point before the window, not just the rows in it.
		const rows = ticks(NOW - 30 * DAY, NOW, [
			[NOW - 8 * DAY, NOW - 6.8 * DAY],
			[NOW - 2 * DAY, NOW - 2 * DAY + 40 * MIN],
		]);
		seedSlo(home, rows);
		const full = evaluateSlo(rows, NOW);
		const report = readSlo(home, NOW);
		expect(report.availabilityPct).toBe(full.availabilityPct);
		expect(report.maxGapMs).toBe(full.maxGapMs);
		expect(report.unplannedGaps).toBe(full.unplannedGaps);
		expect(report.availabilityPct).toBeLessThan(100);
	});

	test("a planned restart window that began just before the report start still excuses its gap", () => {
		const restart = NOW - 7 * DAY - 10 * MIN;
		const rows: SloRow[] = [
			...ticks(NOW - 30 * DAY, restart, []),
			{ at: restart, kind: "restart" },
			...ticks(restart + 25 * MIN, NOW, []),
			{ at: restart + 25 * MIN, kind: "boot" },
		];
		seedSlo(home, rows);
		expect(readSlo(home, NOW)).toMatchObject(evaluateSlo(rows, NOW));
	});
});

function writeLock(home: string, fields: { pid: number; bootId?: string }): void {
	const lock = { ...fields, stamp: "20261202-000000", startedAt: new Date(NOW - 2 * MIN).toISOString() };
	writeFileSync(join(home, "apply.lock"), `${JSON.stringify(lock)}\n`);
}

describe("SloRecorder", () => {
	let home: string;
	const log: Logger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-slo-"));
		openBotStore(join(home, "jabbu.db"), { now: () => NOW }).close();
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	test("writes a tick only when five minutes have passed, and a restart window from the held apply lock", () => {
		writeLock(home, { pid: 1 });
		mkdirSync(join(home, "logs"));
		const recorder = new SloRecorder(home, NOW, log);
		expect(recorder.tick(NOW + MIN)).toBe(false);
		expect(recorder.tick(NOW + SLO_TICK_MS)).toBe(true);
		recorder.close();
		// One run so far: its boot is not a restart.
		expect(readSlo(home, NOW + SLO_TICK_MS)).toMatchObject({ availabilityPct: 100, unplannedGaps: 0, restarts: 0 });
		const second = new SloRecorder(home, NOW + 20 * MIN, log);
		second.close();
		// The second boot follows the tick at NOW+5 by 15 minutes: a restart, not a gap; the lock's window was recorded once.
		expect(readSlo(home, NOW + 20 * MIN)).toMatchObject({ unplannedGaps: 0, restarts: 1 });
	});

	test("a tick is one synchronous write that takes under 10 ms", () => {
		const recorder = new SloRecorder(home, NOW, log);
		let worst = 0;
		for (let i = 1; i <= 20; i++) {
			const t0 = performance.now();
			recorder.tick(NOW + i * SLO_TICK_MS);
			worst = Math.max(worst, performance.now() - t0);
		}
		recorder.close();
		expect(worst).toBeLessThan(10);
	});

	test("a corrupt slo.db is quarantined and recreated in the same boot (r43 F1)", () => {
		writeFileSync(join(home, "slo.db"), "not a database\n".repeat(4));
		writeFileSync(join(home, "slo.db-wal"), "stale-wal");
		writeFileSync(join(home, "slo.db-shm"), "stale-shm");
		writeFileSync(join(home, "slo.db-journal"), "stale-journal");
		const warned: string[] = [];
		const capturing = {
			debug() {},
			info() {},
			warn(event: string) {
				warned.push(event);
			},
			error() {},
		} as unknown as Logger;
		const recovered = tryCreateSloRecorder(home, NOW, capturing);
		expect(recovered).toBeDefined();
		try {
			expect(recovered?.readRows(NOW).some((r) => r.kind === "boot")).toBe(true);
		} finally {
			recovered?.close();
		}
		expect(warned).toContain("slo_recorder_recovered");
		expect(warned).not.toContain("slo_recorder_disabled");
		const quarantined = readdirSync(home).filter((n) => n.startsWith("slo.db.corrupt-"));
		expect(quarantined.some((n) => !n.endsWith("-wal") && !n.endsWith("-shm") && !n.endsWith("-journal"))).toBe(true);
		expect(existsSync(join(home, "slo.db"))).toBe(true);
	});

	test("quarantine moves surviving -wal, -shm and -journal sidecars alongside slo.db", () => {
		writeFileSync(join(home, "slo.db"), "corrupt-bytes");
		writeFileSync(join(home, "slo.db-wal"), "stale-wal");
		writeFileSync(join(home, "slo.db-shm"), "stale-shm");
		writeFileSync(join(home, "slo.db-journal"), "stale-journal");
		const warned: string[] = [];
		const capturing = {
			debug() {},
			info() {},
			warn(event: string) {
				warned.push(event);
			},
			error() {},
		} as unknown as Logger;
		let attempts = 0;
		const recovered = tryCreateSloRecorder(home, NOW, capturing, {}, (h, n, l, lv) => {
			attempts += 1;
			if (attempts === 1) {
				throw Object.assign(new Error("database disk image is malformed"), { code: "SQLITE_CORRUPT" });
			}
			return new SloRecorder(h, n, l, lv);
		});
		expect(recovered).toBeDefined();
		try {
			expect(recovered?.readRows(NOW).some((r) => r.kind === "boot")).toBe(true);
		} finally {
			recovered?.close();
		}
		expect(attempts).toBe(2);
		expect(warned).toEqual(["slo_recorder_recovered"]);
		const quarantined = readdirSync(home).filter((n) => n.startsWith("slo.db.corrupt-"));
		expect(quarantined).toHaveLength(4);
		expect(quarantined.some((n) => n.endsWith("-wal"))).toBe(true);
		expect(quarantined.some((n) => n.endsWith("-shm"))).toBe(true);
		expect(quarantined.some((n) => n.endsWith("-journal"))).toBe(true);
	});

	test.each([
		["readonly", "SQLITE_READONLY"],
		["locked", "SQLITE_BUSY"],
		["disk_full", "SQLITE_FULL"],
	])("non-corrupt %s error disables the recorder without quarantining slo.db", (_label, code) => {
		const dbPath = join(home, "slo.db");
		writeFileSync(dbPath, "original-bytes");
		const warned: string[] = [];
		const capturing = {
			debug() {},
			info() {},
			warn(event: string) {
				warned.push(event);
			},
			error() {},
		} as unknown as Logger;
		const fakeError = Object.assign(new Error(`failed with ${code}`), { code });
		const recorder = tryCreateSloRecorder(home, NOW, capturing, {}, () => {
			throw fakeError;
		});
		expect(recorder).toBeUndefined();
		expect(warned).toEqual(["slo_recorder_disabled"]);
		expect(readFileSync(dbPath, "utf8")).toBe("original-bytes");
		expect(readdirSync(home).filter((n) => n.startsWith("slo.db.corrupt-"))).toEqual([]);
	});

	test("a retry failure after quarantining a corrupt slo.db logs slo_recorder_disabled and returns undefined", () => {
		writeFileSync(join(home, "slo.db"), "corrupt-bytes");
		const warned: string[] = [];
		const capturing = {
			debug() {},
			info() {},
			warn(event: string) {
				warned.push(event);
			},
			error() {},
		} as unknown as Logger;
		let attempts = 0;
		const recorder = tryCreateSloRecorder(home, NOW, capturing, {}, () => {
			attempts += 1;
			throw Object.assign(new Error("database disk image is malformed"), { code: "SQLITE_CORRUPT" });
		});
		expect(recorder).toBeUndefined();
		expect(attempts).toBe(2);
		expect(warned).toEqual(["slo_recorder_disabled"]);
		expect(readdirSync(home).filter((n) => n.startsWith("slo.db.corrupt-"))).toHaveLength(1);
	});

	test("a lock held by a dead process plans no restart (r43 F2)", () => {
		writeLock(home, { pid: 999999 });
		const recorder = new SloRecorder(home, NOW, log, { isAlive: () => false });
		recorder.close();
		expect(restartRows(home)).toBe(0);
	});

	test("a lock from a previous boot plans no restart, one from this boot does (r43 F2)", () => {
		writeLock(home, { pid: 1, bootId: "another-boot" });
		const stale = new SloRecorder(home, NOW, log, { isAlive: () => true, bootId: "this-boot" });
		stale.close();
		expect(restartRows(home)).toBe(0);
		writeLock(home, { pid: 1, bootId: "this-boot" });
		const live = new SloRecorder(home, NOW, log, { isAlive: () => true, bootId: "this-boot" });
		live.close();
		expect(restartRows(home)).toBe(1);
	});

	test("more than three receipts in the window all plan their restarts (r43 F2)", () => {
		mkdirSync(join(home, "logs"));
		for (let i = 0; i < 4; i++) {
			writeFileSync(
				join(home, "logs", `apply-20261202-00000${i}.json`),
				JSON.stringify({ startedAt: new Date(NOW - (i + 1) * MIN).toISOString() }),
			);
		}
		const recorder = new SloRecorder(home, NOW, log);
		recorder.close();
		expect(restartRows(home)).toBe(4);
	});
});
