import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateSweep } from "../src/daemon/daemon-sweeps";
import { STAMP_FILE } from "../src/ops/backup";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import { localDay } from "../src/time";
import { alertConfig, bootSweep, gateIncident } from "./helpers/gate-sweep-rig";
import { makeGateSweep, seedLedger, writeStampAt } from "./helpers/gates-ledger";

/**
 * r50 F7: the gate sweep judges the SQL windows on a jump-guarded now. A forward wall step must not open
 * `lanes_stuck` for a lane that is fresh in monotonic time; once the monotonic clock also advances past the
 * 24 h window, the same lane genuinely is stuck and the gate opens. The sweep itself only runs once the
 * monotonic throttle (r48) passes, so each step advances `mono` past `gateSweepMs` — the guard, not the
 * throttle, is what keeps the window from jumping.
 */
describe("GateSweep jump-guarded SQL windows", () => {
	const DAY = 24 * 60 * 60_000;
	let home: string;
	let now: number;
	let mono: number;
	let store: Store;
	let notices: string[];
	let config: Record<string, unknown>;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-clock-jump-"));
		now = Date.now();
		mono = 1_000;
		// A fresh backup stamp so only the jump itself can open a gate on the later sweeps.
		mkdirSync(join(home, "backups"), { recursive: true });
		writeFileSync(join(home, "backups", "jabbu-x.db"), "x");
		writeFileSync(
			join(home, "backups", STAMP_FILE),
			`ts=${new Date(now).toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
		);
		// One working lane, fresh at the anchor time: no running turn, no pending approval, no history column,
		// so its activity is `updated_at` and nothing exempts it once it genuinely ages past a day.
		seedLedger(home, (db) => {
			db.run("INSERT INTO lanes (name, status, created_at, updated_at) VALUES ('L-1', 'working', ?, ?)", [now, now]);
		});
		store = new Store({ path: ":memory:", clock: { now: () => now }, timezone: "UTC", redact });
		notices = [];
		config = alertConfig(home);
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const boot = (): GateSweep =>
		bootSweep({ config, store, clock: { now: () => now }, monoNow: () => mono, notices, quietHost: true });

	const lanesStuckNotices = () => notices.filter((text) => text.includes("lanes_stuck"));

	test("a forward wall jump with only seconds of monotonic time does not open lanes_stuck", async () => {
		const sweep = boot();
		await sweep.sweep(); // anchors the guard and the throttle at (wall now, mono)
		expect(lanesStuckNotices()).toHaveLength(0);
		now += 37 * 60 * 60_000; // the wall jumps 37 h...
		mono += 2_000; // ...while only 2 s of monotonic time pass: the throttle (1 s) lets the sweep run,
		// but the guard clamps its window to ~7 s after the anchor, so the lane is not stuck.
		await sweep.sweep();
		// The sweep really evaluated: the raw-wall backup_age gate opens on the 37 h-old stamp (36 h max).
		expect(notices.some((text) => text.includes("backup_age"))).toBe(true);
		expect(lanesStuckNotices()).toHaveLength(0);
	});

	test("once the monotonic clock also advances past the window, lanes_stuck opens", async () => {
		const sweep = boot();
		await sweep.sweep(); // anchors the guard at (wall now, mono)
		expect(lanesStuckNotices()).toHaveLength(0);
		now += DAY + 60_000; // wall jump only: the lane only looks stuck
		mono += 2_000; // throttle passes (2 s > 1 s gateSweepMs); the guard still clamps the window
		await sweep.sweep();
		expect(lanesStuckNotices()).toHaveLength(0);
		mono += DAY + 60_000; // the monotonic clock catches up: the lane genuinely is a day old
		await sweep.sweep();
		expect(lanesStuckNotices()).toHaveLength(1);
		expect(lanesStuckNotices()[0]).toContain("working_old=1");
	});
});

/** The gate sweep judges an open lane's repo disk: a repo disk filling up mid-run opens `disk_low` (r47 L-F4). */
describe("GateSweep disk_low for lane repos", () => {
	let home: string;
	let now: number;
	let repoFreeGib: number;
	let store: Store;
	let notices: string[];
	let config: Record<string, unknown>;
	let sweep: GateSweep;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-disk-low-"));
		now = Date.now();
		repoFreeGib = 1;
		// A fresh backup stamp so only disk_low opens on the first sweep (a missing stamp opens backup_age).
		writeStampAt(home, new Date(now));
		seedLedger(home, (db) => {
			db.run("ALTER TABLE lanes ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'");
			db.run("ALTER TABLE lanes ADD COLUMN cwd TEXT NOT NULL DEFAULT ''");
			db.run(
				"INSERT INTO lanes (name, status, created_at, updated_at, meta, cwd) VALUES ('L-1', 'working', ?, ?, ?, ?)",
				[now, now, JSON.stringify({ repo: "/repo" }), "/repo"],
			);
		});
		notices = [];
		config = alertConfig(home);
		({ store, sweep } = makeGateSweep(
			config,
			{ now: () => now },
			{
				loadavg: () => [0, 0, 0],
				// The lane repo is tight; every other filesystem is roomy.
				statfs: (path: string) => {
					const freeGib = path === "/repo" ? repoFreeGib : 50;
					return { bavail: freeGib * 262_144, blocks: 100 * 262_144, bsize: 4096 };
				},
			},
			notices,
		));
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const diskLowRow = () => gateIncident(store, "disk_low");

	test("a low lane-repo disk alerts once, and recovery posts one notice then resolves the incident", async () => {
		await sweep.sweep();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("게이트 disk_low 열림");
		expect(notices[0]).toContain("/repo");
		expect(diskLowRow()).toMatchObject({ status: "alerted" });

		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(1);

		repoFreeGib = 50;
		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("게이트 disk_low 회복");
		expect(diskLowRow()).toMatchObject({ status: "alerted" });

		for (let i = 0; i < 2; i++) {
			now += 2000;
			await sweep.sweep();
		}
		expect(notices).toHaveLength(2);
		expect(diskLowRow()).toMatchObject({ status: "resolved" });
	});
});

/**
 * `host_pressure` flapping (r61 monitor-gates F1): a flap is notification episodes — an open that freshly
 * notifies, a close, and the incident resolving before the next open. Three such episodes in an hour flap
 * once, then stay quiet; a suppressed reopen's close never counts (one recovery DM per alerted open).
 */
describe("GateSweep host_pressure flapping", () => {
	let home: string;
	let now: number;
	let load15: number;
	let store: Store;
	let notices: string[];
	let sweep: GateSweep;
	let flapFailsLeft = 0;

	const failFlapOnce = (text: string): boolean => {
		if (!text.includes("플래핑") || flapFailsLeft <= 0) return false;
		flapFailsLeft -= 1;
		return true;
	};

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-flap-"));
		now = Date.now();
		load15 = 100;
		flapFailsLeft = 0;
		// A fresh backup stamp so only host_pressure opens on the first sweep (a missing stamp opens backup_age).
		writeStampAt(home, new Date(now));
		notices = [];
		({ store, sweep } = makeGateSweep(
			alertConfig(home),
			{ now: () => now },
			{ loadavg: () => [0, 0, load15], statfs: ROOMY_STATFS },
			notices,
			failFlapOnce,
		));
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const hostPressureRow = () => gateIncident(store, "host_pressure");

	const tick = async () => {
		now += 2000;
		await sweep.sweep();
	};

	const openGate = async () => {
		load15 = 100;
		await tick();
	};

	const closeGate = async () => {
		load15 = 0;
		await tick();
	};

	/** One notification episode: a fresh open, a close, and two more closed sweeps so the incident resolves. */
	const cycle = async () => {
		await openGate();
		await closeGate();
		await tick(); // closedSweeps=2
		await tick(); // closedSweeps=3 -> incident resolved
	};

	test("three notification episodes in an hour mark the gate flapping: one flapping notice, then per-cycle notices stop and the incident stays standing", async () => {
		// Episode 1: open notice + recovery DM, the ordinary path; the incident resolves.
		await cycle();
		expect(notices).toHaveLength(2);
		expect(notices[0]).toContain("게이트 host_pressure 열림");
		expect(notices[1]).toContain("게이트 host_pressure 회복");
		expect(hostPressureRow()).toMatchObject({ status: "resolved" });

		// Episode 2: a fresh open after the resolve alerts again, then a recovery DM.
		await cycle();
		expect(notices).toHaveLength(4);
		expect(notices[2]).toContain("게이트 host_pressure 열림");
		expect(notices[3]).toContain("게이트 host_pressure 회복");
		expect(hostPressureRow()).toMatchObject({ status: "resolved" });

		// Episode 3: the open still alerts, but the close completes the third episode in the window —
		// one flapping notice instead of a recovery DM, and the incident stays standing.
		await openGate();
		expect(notices).toHaveLength(5);
		expect(notices[4]).toContain("게이트 host_pressure 열림");
		await closeGate();
		expect(notices).toHaveLength(6);
		expect(notices[5]).toContain("게이트 host_pressure 플래핑");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		// Two more episodes while flapping: no open notice, no recovery DM, incident still standing.
		await cycle();
		await cycle();
		expect(notices).toHaveLength(6);
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });
	});

	test("a full quiet window after flapping posts one recovery DM and resolves the incident", async () => {
		await cycle();
		await cycle();
		await openGate();
		await closeGate();
		expect(notices).toHaveLength(6);
		expect(notices[5]).toContain("게이트 host_pressure 플래핑");

		// The gate stays closed for over an hour: the episode ends — one recovery DM, then the incident resolves.
		now += 61 * 60_000;
		await sweep.sweep();
		expect(notices).toHaveLength(7);
		expect(notices[6]).toContain("게이트 host_pressure 회복");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		await tick();
		expect(notices).toHaveLength(7);
		expect(hostPressureRow()).toMatchObject({ status: "resolved" });
	});

	test("a failed flapping notice retries on the next close instead of entering flapping silently", async () => {
		await cycle();
		await cycle();
		await openGate();
		expect(notices).toHaveLength(5);
		flapFailsLeft = 1;
		await closeGate();
		// The notice failed, so the cycle is not recorded: no flapping notice, entry still open for a retry.
		expect(notices).toHaveLength(5);
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		await tick(); // still closed: the close retries, the flapping notice lands
		expect(notices).toHaveLength(6);
		expect(notices[5]).toContain("게이트 host_pressure 플래핑");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });
	});
});

/**
 * `turns_failing` flapping (r69 F4): a window gate's closes stay silent like its recoveries, so a flap must not
 * post a flapping notice either. The gate is driven by three `[turn failed]` deliveries in the file ledger;
 * aging them out of the window closes it (the flap window itself is an hour, the ticks are seconds).
 */
describe("GateSweep turns_failing flapping", () => {
	let home: string;
	let now: number;
	let store: Store;
	let notices: string[];
	let sweep: GateSweep;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-flap-window-"));
		now = Date.now();
		writeStampAt(home, new Date(now));
		notices = [];
		seedLedger(home, (db) => {
			const insert =
				"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at) VALUES ('discord/dm/200000000000000001', ?, 0, 't', ?, 'confirmed', ?, ?)";
			for (const op of ["op1", "op2", "op3"]) {
				db.run(insert, [op, "[turn failed] rpc_error — 다시 보내 주세요", now, now]);
			}
		});
		({ store, sweep } = makeGateSweep(
			alertConfig(home),
			{ now: () => now },
			{ loadavg: () => [0, 0, 0], statfs: ROOMY_STATFS },
			notices,
		));
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const turnsRow = () => gateIncident(store, "turns_failing");

	/** Whether the three failure notices count as recent: open reads them, closed ages them out of the window. */
	const setFailuresRecent = (recent: boolean): void => {
		const db = new Database(join(home, "jabbu.db"), { strict: true });
		db.run("UPDATE deliveries SET created_at = ?", [recent ? now : now - 2 * 3_600_000]);
		db.close();
	};

	const tick = async () => {
		now += 2000;
		await sweep.sweep();
	};

	/** One notification episode: a fresh open, a close, and two more closed sweeps so the incident resolves. */
	const cycle = async () => {
		setFailuresRecent(true);
		await tick(); // open
		setFailuresRecent(false);
		await tick(); // close
		await tick(); // closedSweeps=2
		await tick(); // closedSweeps=3 -> incident resolved
	};

	test("a window gate that flaps gets no flapping notice: its closes stay silent like its recoveries", async () => {
		// Episodes 1–2: an open notice each, no recovery DM — window gates close silently.
		await cycle();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("게이트 turns_failing 열림");
		expect(turnsRow()).toMatchObject({ status: "resolved" });

		await cycle();
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("게이트 turns_failing 열림");
		expect(turnsRow()).toMatchObject({ status: "resolved" });

		// Episode 3: the open still alerts, but the close completes the third episode in the window —
		// no flapping notice (a window gate's close stays silent), and the incident stays standing.
		setFailuresRecent(true);
		await tick();
		expect(notices).toHaveLength(3);
		expect(notices[2]).toContain("게이트 turns_failing 열림");
		setFailuresRecent(false);
		await tick();
		expect(notices).toHaveLength(3);
		expect(notices.some((n) => n.includes("플래핑"))).toBe(false);
		expect(turnsRow()).toMatchObject({ status: "alerted" });
	});
});

/** `host_pressure` alerts and recovers through the ordinary gate path: open notice, recovery notice, incident resolved. */
describe("GateSweep host_pressure", () => {
	let home: string;
	let now: number;
	let load15: number;
	let store: Store;
	let notices: string[];
	let config: Record<string, unknown>;
	let sweep: GateSweep;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-handover-"));
		now = Date.now();
		load15 = 100;
		// A fresh backup stamp so only host_pressure opens on the first sweep (a missing stamp opens backup_age).
		writeStampAt(home, new Date(now));
		notices = [];
		config = alertConfig(home);
		({ store, sweep } = makeGateSweep(
			config,
			{ now: () => now },
			{ loadavg: () => [0, 0, load15], statfs: ROOMY_STATFS },
			notices,
		));
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const hostPressureRow = () => gateIncident(store, "host_pressure");
	const costCapRow = () => gateIncident(store, "cost_cap");
	const ledgerUnreadableRow = () => gateIncident(store, "ledger_unreadable");

	test("an open gate alerts once, quiet repeats stay silent, and recovery posts one notice then resolves the incident", async () => {
		await sweep.sweep();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("게이트 host_pressure 열림");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(1);

		load15 = 0;
		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("게이트 host_pressure 회복");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		for (let i = 0; i < 2; i++) {
			now += 2000;
			await sweep.sweep();
		}
		expect(notices).toHaveLength(2);
		expect(hostPressureRow()).toMatchObject({ status: "resolved" });
	});

	const seedCostCap = () => {
		seedLedger(home, (db) => {
			db.run(
				"CREATE TABLE usage_daily (day TEXT NOT NULL, origin_key TEXT NOT NULL, cost REAL NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY(day, origin_key))",
			);
			db.run(
				"INSERT INTO usage_daily (day, origin_key, cost, calls) VALUES (?, 'discord/dm/200000000000000001', 12.5, 3)",
				[localDay(now, "UTC")],
			);
		});
	};

	test("after a restart, an alerted gate this process never evaluates resolves silently; one still open stays alerted", async () => {
		// The previous process alerted both; this home has no herdr-health stamp, so herdr_unreachable is never judged.
		store.recordAlertIncident("gate:herdr_unreachable", "open", now - 60_000);
		store.recordAlertIncident("gate:host_pressure", "open", now - 60_000);
		await sweep.sweep();
		expect(gateIncident(store, "herdr_unreachable")).toMatchObject({ status: "resolved" });
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });
		expect(notices.some((notice) => notice.includes("herdr_unreachable"))).toBe(false);
	});

	test("a gate that stops being evaluated has its incident resolved silently, with no recovery DM", async () => {
		seedCostCap();
		config.timezone = "UTC";
		config.costCap = { dailyUsd: 10 };
		await sweep.sweep();
		expect(notices.some((notice) => notice.includes("게이트 cost_cap 열림"))).toBe(true);
		expect(costCapRow()).toMatchObject({ status: "alerted" });

		// The owner removes the cap: the gate vanishes from the evaluation instead of closing.
		delete config.costCap;
		now += 2000;
		await sweep.sweep();
		expect(costCapRow()).toMatchObject({ status: "resolved" });
		expect(notices.some((notice) => notice.includes("게이트 cost_cap 회복"))).toBe(false);

		// A further sweep stays quiet: nothing re-alerts, nothing re-resolves.
		const noticeCount = notices.length;
		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(noticeCount);
		expect(costCapRow()).toMatchObject({ status: "resolved" });
	});

	test("a ledger_unreadable sweep keeps standing ledger-gate incidents and does not re-alert when the ledger returns", async () => {
		seedCostCap();
		config.timezone = "UTC";
		config.costCap = { dailyUsd: 10 };
		await sweep.sweep();
		expect(notices.some((notice) => notice.includes("게이트 cost_cap 열림"))).toBe(true);
		expect(costCapRow()).toMatchObject({ status: "alerted" });

		// The ledger turns unreadable mid-episode: the standing cost_cap incident must survive the sweep, with no recovery DM.
		writeFileSync(join(home, "jabbu.db"), "not a database at all\n".repeat(500));
		now += 2000;
		await sweep.sweep();
		expect(notices.some((notice) => notice.includes("게이트 ledger_unreadable 열림"))).toBe(true);
		expect(costCapRow()).toMatchObject({ status: "alerted" });
		expect(notices.some((notice) => notice.includes("게이트 cost_cap 회복"))).toBe(false);

		// The ledger returns with the cap still breached: no second open DM — the sweep kept the #gateStates entry, so
		// the standing incident re-arms instead of re-alerting; the ledger_unreadable incident resolves silently.
		rmSync(join(home, "jabbu.db"));
		seedCostCap();
		now += 2000;
		const beforeRestore = notices.length;
		await sweep.sweep();
		expect(notices).toHaveLength(beforeRestore);
		expect(costCapRow()).toMatchObject({ status: "alerted" });
		expect(ledgerUnreadableRow()).toMatchObject({ status: "resolved" });

		// Dropping the cap after the unreadable episode still resolves the incident (removal, not unreadability).
		delete config.costCap;
		now += 2000;
		await sweep.sweep();
		expect(costCapRow()).toMatchObject({ status: "resolved" });
		expect(notices.some((notice) => notice.includes("게이트 cost_cap 회복"))).toBe(false);
	});
});

// GateSweep warns about an unroutable owner at most once per throttle window (r55 operator F2): before the
// fix `ownerTarget` ran before the 5-minute throttle, so a fresh home (no owner home yet) logged
// `owner_notice_unroutable` on every 15 s sweep — ~5,760 lines a day — instead of once per window.
describe("GateSweep owner warn throttle", () => {
	let home: string;
	let mono: number;
	let store: Store;
	let logs: string[];
	let config: Record<string, unknown>;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-throttle-warn-"));
		mono = 1_000;
		logs = [];
		// No alert channel and no owner home: every sweep finds the owner unroutable.
		config = { homeDir: home, channels: {} };
		store = new Store({ path: ":memory:", clock: { now: () => Date.now() }, timezone: "UTC", redact });
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const boot = (): GateSweep =>
		bootSweep({ config, store, clock: { now: () => Date.now() }, monoNow: () => mono, logs });

	test("three sweeps inside one throttle window warn about the unroutable owner once", async () => {
		const sweep = boot();
		for (let i = 0; i < 3; i += 1) {
			await sweep.sweep();
			mono += 15_000;
		}
		expect(logs.filter((line) => line.includes("event=owner_notice_unroutable"))).toHaveLength(1);
	});

	test("the warning fires again once the throttle window passes", async () => {
		const sweep = boot();
		await sweep.sweep();
		mono += 15_000;
		await sweep.sweep();
		expect(logs.filter((line) => line.includes("event=owner_notice_unroutable"))).toHaveLength(1);
		mono += 5 * 60_000;
		await sweep.sweep();
		expect(logs.filter((line) => line.includes("event=owner_notice_unroutable"))).toHaveLength(2);
	});
});
