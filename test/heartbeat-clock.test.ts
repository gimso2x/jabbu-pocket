import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { GateSweep } from "../src/daemon/daemon-sweeps";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { checkDiscordGateway, checkSweepHeartbeat } from "../src/daemon/doctor-checks";
import { readSweepHeartbeat, SWEEP_HEARTBEAT_FILE, SweepHeartbeatWriter } from "../src/daemon/heartbeat";
import { currentBootId } from "../src/daemon/lock";
import { readPeerHealth } from "../src/dashboard/peer-health";
import type { PeerInstall } from "../src/dashboard/peers";
import { createLogger } from "../src/log";
import { STAMP_FILE } from "../src/ops/backup";
import { BACKUP_FUTURE_TOLERANCE_MS, collectGates, SWEEP_STALLED_MS } from "../src/ops/gates";
import {
	didHeartbeatAdvance,
	HeartbeatObserver,
	JumpGuardedClock,
	judgeSweepHeartbeat,
	MAX_OBSERVED_HOMES,
} from "../src/ops/heartbeat-clock";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { openStore, Store } from "../src/store/db";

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

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test("SweepHeartbeatWriter emits incrementing seq= and readSweepHeartbeat keeps legacy compatibility", () => {
		writeFileSync(join(dir, SWEEP_HEARTBEAT_FILE), `ts=${new Date(baseWall).toISOString()} loop_ms=5 draining=0\n`);
		const legacy = readSweepHeartbeat(dir);
		expect(legacy?.ts.getTime()).toBe(baseWall);
		expect(legacy?.loopMs).toBe(5);
		expect(legacy?.seq).toBeUndefined();

		const writer = new SweepHeartbeatWriter(dir);
		try {
			writer.beat(baseWall + 15_000, { draining: false });
			expect(readSweepHeartbeat(dir)?.seq).toBe(1);
			writer.beat(baseWall + 30_000, { draining: true });
			const latest = readSweepHeartbeat(dir);
			expect(latest?.seq).toBe(2);
			expect(latest?.draining).toBe(true);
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
		const forward = judgeSweepHeartbeat(dir, beat, baseWall + 605_000, { observer, monoNow: 2_000 });
		expect(forward).toEqual({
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
		const jumpedBack = judgeSweepHeartbeat(dir, beat1, baseWall - 7_200_000, { observer, monoNow: 11_000 });
		expect(jumpedBack).toEqual({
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
		mkdirSync(join(dir, "backups"), { recursive: true });
		writeFileSync(join(dir, "backups", "jabbu-x.db"), "x");
		writeFileSync(
			join(dir, "backups", STAMP_FILE),
			`ts=${new Date(baseWall).toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
		);
		const db = new Database(join(dir, "jabbu.db"));
		db.close();
		writeFileSync(
			join(dir, SWEEP_HEARTBEAT_FILE),
			`ts=${new Date(baseWall).toISOString()} loop_ms=2 seq=1 draining=0\n`,
		);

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
		mkdirSync(join(dir, "backups"), { recursive: true });
		writeFileSync(join(dir, "backups", "jabbu-x.db"), "x");
		writeFileSync(
			join(dir, "backups", STAMP_FILE),
			`ts=${new Date(baseWall).toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
		);
		writeFileSync(
			join(dir, SWEEP_HEARTBEAT_FILE),
			`ts=${new Date(baseWall).toISOString()} loop_ms=2 seq=1 draining=0\n`,
		);

		let wall = baseWall + 5_000;
		let mono = 1_000;
		const clock = { now: () => wall };
		const store = new Store({ path: ":memory:", clock, timezone: "UTC", redact });
		const notices: string[] = [];
		const ctx = {
			options: {
				config: { homeDir: dir, channels: { discord: { alertChannelId: "alert-ch" } } } as unknown as JabbuConfig,
				gateSweepMs: 1_000,
				clock,
				monoNow: () => mono,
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
		try {
			const sweep = new GateSweep(ctx);
			await sweep.sweep();
			expect(notices).toEqual([]);

			// Forward NTP jump (+10m wall, +2s mono): backup stamp also refreshed so only sweep_stalled is under test.
			wall += 600_000;
			mono += 2_000;
			writeFileSync(
				join(dir, "backups", STAMP_FILE),
				`ts=${new Date(wall).toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
			);
			await sweep.sweep();
			expect(notices).toEqual([]);

			// Genuine monotonic freeze past SWEEP_STALLED_MS: alert fires once.
			wall += SWEEP_STALLED_MS + 1_000;
			mono += SWEEP_STALLED_MS + 1_000;
			await sweep.sweep();
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain("sweep_stalled");
		} finally {
			store.close();
		}
	});

	/** Heartbeat + backup fixtures frozen at `stampTs`; the backup stamp refreshes to a new wall time. */
	function writeGateStamps(stampTs: number): void {
		mkdirSync(join(dir, "backups"), { recursive: true });
		writeFileSync(join(dir, "backups", "jabbu-x.db"), "x");
		writeFileSync(
			join(dir, "backups", STAMP_FILE),
			`ts=${new Date(stampTs).toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
		);
		writeFileSync(
			join(dir, SWEEP_HEARTBEAT_FILE),
			`ts=${new Date(stampTs).toISOString()} loop_ms=2 seq=1 draining=0\n`,
		);
	}

	function refreshBackupStamp(stampTs: number): void {
		writeFileSync(
			join(dir, "backups", STAMP_FILE),
			`ts=${new Date(stampTs).toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
		);
	}

	function gateSweepCtx(
		wall: () => number,
		monoNow?: () => number,
	): { sweep: GateSweep; notices: string[]; store: Store } {
		const clock = { now: wall };
		const store = new Store({ path: ":memory:", clock, timezone: "UTC", redact });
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

	test("GateSweep without options.monoNow reads the real monotonic clock, so a backward wall jump still opens sweep_stalled (r48 F1)", async () => {
		writeGateStamps(baseWall);
		let wall = baseWall + 5_000;
		let mono = 1_000;
		const { sweep, notices, store } = gateSweepCtx(() => wall);
		// Production wires no monoNow: the only monotonic source is the global performance.now, driven here with a
		// controllable fake (restored below) so the test can advance real time past SWEEP_STALLED_MS at once.
		const realNow = performance.now;
		try {
			performance.now = () => mono;
			await sweep.sweep();
			expect(notices).toEqual([]);

			// Backward wall jump (-2h) with the stamp frozen: the wall falls behind the stamp while the monotonic
			// clock keeps advancing, so the clock-jump escape expires and the dead sweep opens the gate.
			wall -= 7_200_000;
			mono += SWEEP_STALLED_MS + 1_000;
			refreshBackupStamp(wall); // only sweep_stalled is under test
			await sweep.sweep();
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain("sweep_stalled");
		} finally {
			performance.now = realNow;
			store.close();
		}
	});

	test("GateSweep still evaluates gates after a backward wall jump while the monotonic clock advances (r48 F2)", async () => {
		writeGateStamps(baseWall);
		let wall = baseWall + 5_000;
		let mono = 1_000;
		const { sweep, notices, store } = gateSweepCtx(
			() => wall,
			() => mono,
		);
		try {
			await sweep.sweep();
			expect(notices).toEqual([]);

			// Backward wall jump (-2h): the old wall-clock throttle would return early for ~2h; the monotonic
			// throttle lets this sweep evaluate, and the frozen stamp opens sweep_stalled.
			wall -= 7_200_000;
			mono += SWEEP_STALLED_MS + 1_000;
			refreshBackupStamp(wall); // only sweep_stalled is under test
			await sweep.sweep();
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain("sweep_stalled");
		} finally {
			store.close();
		}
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

		checkSweepHeartbeat(dir, (n, d) => sweepWarns.push(`${n}:${d}`), baseWall + 5_000, observer, 1_000);
		checkDiscordGateway(
			dir,
			cfg,
			(ok, _n, detail) => gwReports.push({ ok, detail }),
			baseWall + 5_000,
			observer,
			1_000,
		);
		expect(sweepWarns).toEqual([]);
		expect(gwReports).toHaveLength(1);
		expect(gwReports[0]?.ok).toBe(true);

		// Forward NTP jump (+10m wall, +1s mono): sweep stay silent; backward NTP jump (-2h wall, +2s mono): gateway still reports connected.
		checkSweepHeartbeat(dir, (n, d) => sweepWarns.push(`${n}:${d}`), baseWall + 605_000, observer, 2_000);
		expect(sweepWarns).toEqual([]);

		checkDiscordGateway(
			dir,
			cfg,
			(ok, _n, detail) => gwReports.push({ ok, detail }),
			baseWall - 7_200_000,
			observer,
			3_000,
		);
		expect(gwReports).toHaveLength(2);
		expect(gwReports[1]?.ok).toBe(true);
	});

	test("readPeerHealth fails closed on unproven future beat and tolerates live seq progression or NTP jump", () => {
		const peerJump = join(dir, "peer-jump");
		const peerForged = join(dir, "peer-forged");
		for (const home of [peerJump, peerForged]) {
			mkdirSync(home, { recursive: true });
			openStore({ timezone: "UTC", path: join(home, "jabbu.db"), clock: { now: () => baseWall }, redact }).close();
		}
		writeFileSync(join(peerJump, SWEEP_HEARTBEAT_FILE), `ts=${new Date(baseWall).toISOString()} loop_ms=1 seq=1\n`);
		writeFileSync(
			join(peerForged, SWEEP_HEARTBEAT_FILE),
			`ts=${new Date(baseWall + 300_000).toISOString()} loop_ms=1 seq=1\n`,
		);
		const peers: PeerInstall[] = [
			{ name: "jump", home: peerJump, workspaceDir: join(peerJump, "w"), timezone: "UTC" },
			{ name: "forged", home: peerForged, workspaceDir: join(peerForged, "w"), timezone: "UTC" },
		];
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
		const third = readPeerHealth(peers, baseWall + 620_000, observer, 17_000);
		expect(third[1]?.running).toBe(true);
	});

	test("readPeerHealth does not report a peer as running on a pid reused after its lock's startedAt (r43 F4)", () => {
		const peerHome = join(dir, "peer-reused");
		mkdirSync(peerHome, { recursive: true });
		openStore({ timezone: "UTC", path: join(peerHome, "jabbu.db"), clock: { now: () => baseWall }, redact }).close();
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

describe("JumpGuardedClock (r50 F7)", () => {
	const DAY = 24 * 60 * 60_000;
	const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);

	test("first sight anchors and returns the wall; gradual advance passes through", () => {
		const guard = new JumpGuardedClock();
		let mono = 1_000;
		expect(guard.effectiveNow(T0, () => mono)).toBe(T0);
		mono += 60_000;
		expect(guard.effectiveNow(T0 + 60_000, () => mono)).toBe(T0 + 60_000);
		mono += 60_000;
		expect(guard.effectiveNow(T0 + 120_000, () => mono)).toBe(T0 + 120_000);
	});

	test("a forward wall jump is clamped to monotonic elapsed plus tolerance", () => {
		const guard = new JumpGuardedClock();
		let mono = 1_000;
		expect(guard.effectiveNow(T0, () => mono)).toBe(T0);
		mono += 60_000; // one real minute passes, then the wall jumps a day
		expect(guard.effectiveNow(T0 + DAY, () => mono)).toBe(T0 + 60_000 + 5_000);
		// A later sweep with the wall still jumped stays clamped to the same projection.
		mono += 60_000;
		expect(guard.effectiveNow(T0 + DAY, () => mono)).toBe(T0 + 120_000 + 5_000);
	});

	test("once the monotonic clock catches up, the guarded value tracks the wall again", () => {
		const guard = new JumpGuardedClock();
		let mono = 1_000;
		expect(guard.effectiveNow(T0, () => mono)).toBe(T0);
		mono += DAY;
		expect(guard.effectiveNow(T0 + DAY, () => mono)).toBe(T0 + DAY);
	});

	test("a backward wall step is not clamped: the guarded value follows the wall back", () => {
		const guard = new JumpGuardedClock();
		let mono = 1_000;
		expect(guard.effectiveNow(T0, () => mono)).toBe(T0);
		mono += 60_000;
		expect(guard.effectiveNow(T0 - DAY, () => mono)).toBe(T0 - DAY);
	});

	test("no monotonic source passes the wall through unchanged", () => {
		const guard = new JumpGuardedClock();
		expect(guard.effectiveNow(T0 + DAY, undefined)).toBe(T0 + DAY);
	});
});
