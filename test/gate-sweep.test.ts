import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateSweep } from "../src/daemon/daemon-sweeps";
import { createGateSlot, type GateSlot } from "../src/lanes/qa";
import { remoteIdentityOf } from "../src/lanes/qa-remote";
import { currentRuntime, ompMinor, receiptStale } from "../src/lanes/runtime";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { STAMP_FILE } from "../src/ops/backup";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import type { LaneQa, LaneReview } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import { localDay } from "../src/time";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { alertConfig, bootSweep, gateIncident } from "./helpers/gate-sweep-rig";
import { makeGateSweep, seedLedger, writeStampAt } from "./helpers/gates-ledger";
import { git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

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

describe("gate-slots", () => {
	// The gates before an auto-merge: the review slot (two at once) is separate from the QA slot (one at a time), a
	// review whose only fault was a malformed VERDICT line runs once more, and a remote QA receipt records the host it
	// ran on so its OS, machine type and omp are not compared with this daemon's.

	const REVIEW_MODEL = "test/reviewer";
	const QA_MODEL = "zai/test-qa:high";
	const CHECK_A = 'a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]';
	const CLEAR = "스펙 충족\nCONFIDENCE: 0.90\nVERDICT: CLEAR";
	const NO_VERDICT = "확인함\n문제는 없어 보인다";
	const PASS: RunProcessResult = {
		code: 0,
		stdout: `실행함\n${JSON.stringify({ verdict: "PASS", findings: ["bun test 통과"] })}`,
		timedOut: false,
	};

	let home: TestHome;
	let repos: string[];
	let harnesses: LaneHarness[];

	beforeEach(() => {
		home = makeHome("jabbu-gates-slots-");
		repos = [];
		harnesses = [];
	});

	afterEach(() => {
		for (const h of harnesses) h.close();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	/** One macrotask turn: every microtask queued before it (an `await` continuation) has run. */
	async function nextTurn(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}

	/** Resolves once `cond` holds, yielding to the event loop under a deadline (never a fixed wait). */
	async function until(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
		for (const deadline = Date.now() + timeoutMs; !cond() && Date.now() < deadline; ) await nextTurn();
		expect(cond()).toBeTrue();
	}

	const modelOf = (cmd: string[]): string | undefined => cmd[cmd.indexOf("--model") + 1];

	describe("createGateSlot: a bounded FIFO semaphore (AC-1)", () => {
		test("limit 2 lets two in at once, makes the third wait, and a released ticket frees only itself", async () => {
			const slot = createGateSlot(2);
			const first = await slot();
			const second = await slot();
			let thirdIn = false;
			const third = slot().then((free) => {
				thirdIn = true;
				return free;
			});
			await nextTurn();
			expect(thirdIn).toBe(false);
			// Releasing the same ticket twice gives back one place, not two.
			first();
			first();
			await until(() => thirdIn);
			const thirdFree = await third;
			let fourthIn = false;
			const fourth = slot().then((free) => {
				fourthIn = true;
				return free;
			});
			await nextTurn();
			expect(fourthIn).toBe(false);
			second();
			await until(() => fourthIn);
			(await fourth)();
			thirdFree();
		});

		test("limit 1 (the default) keeps the old one-at-a-time order", async () => {
			const slot = createGateSlot();
			const first = await slot();
			let secondIn = false;
			const second = slot().then((free) => {
				secondIn = true;
				free();
			});
			await nextTurn();
			expect(secondIn).toBe(false);
			first();
			await second;
			expect(secondIn).toBe(true);
		});
	});

	/** A harness with the gates' fake `omp -p` and the given slot seams (the daemon's own shapes when omitted). */
	function harness(
		policy: AutoLandPolicy,
		run: ProcessRunner,
		slots: { gateSlot?: GateSlot; qaSlot?: GateSlot },
	): {
		h: LaneHarness;
	} {
		const h = laneHarness(home.dir, {
			autoLandPolicy: () => policy,
			reviewer: {
				ompBin: "/bin/omp-fake",
				systemPromptAppendix: "FLOORS",
				reviewsDir: join(home.dir, "reviews"),
				run,
			},
			qaWorktreesDir: join(home.dir, "qa-worktrees"),
			...slots,
		});
		harnesses.push(h);
		return { h };
	}

	/** Starts a lane, commits `a.txt` and claims it; the review and QA the claim starts keep running in the background. */
	async function startAndClaim(h: LaneHarness, repo: string, title: string, risk: "L2" | "L3"): Promise<LaneRow> {
		const started = await h.manager.start({
			title,
			cwd: repo,
			channel: CHANNEL,
			brief: "a.txt를 만든다",
			acceptance: [CHECK_A],
			risk,
		});
		writeFileSync(join(started.cwd, "a.txt"), "a.txt\n");
		git(started.cwd, "add", "--", "a.txt");
		git(started.cwd, "commit", "-q", "-m", "add a.txt");
		expect(
			await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" }),
		).toContain("검증 통과");
		const lane = h.store.getLane(started.name);
		if (lane === undefined) throw new Error(`no lane ${started.name}`);
		return lane;
	}

	/** Parks every review (or QA) run and remembers how to let it go. */
	function parking(after: () => RunProcessResult): { run: () => Promise<RunProcessResult>; gates: (() => void)[] } {
		const gates: (() => void)[] = [];
		return {
			gates,
			run: async () => {
				const gate = Promise.withResolvers<void>();
				gates.push(gate.resolve);
				await gate.promise;
				return after();
			},
		};
	}

	const reviewPolicy = (repo: string): AutoLandPolicy => ({
		repos: [repo],
		maxRisk: "L2",
		review: { model: REVIEW_MODEL, timeoutMs: 60_000 },
	});

	describe("the review slot and the QA slot are separate (AC-1)", () => {
		test("a review slot of two runs two lanes' reviews at once (the third would wait)", async () => {
			const repoA = makeRepo(repos);
			const repoB = makeRepo(repos);
			const parked = parking(() => ({ code: 0, stdout: CLEAR, timedOut: false }));
			const { h } = harness(
				{ ...reviewPolicy(repoA), repos: [repoA, repoB] },
				async (cmd) => {
					expect(modelOf(cmd)).toBe(REVIEW_MODEL);
					return parked.run();
				},
				{ gateSlot: createGateSlot(2) },
			);
			try {
				const a = await startAndClaim(h, repoA, "gate-a", "L2");
				const b = await startAndClaim(h, repoB, "gate-b", "L2");
				await until(() => parked.gates.length === 2);
				for (const free of parked.gates) free();
				await h.settle();
				expect(h.store.getLane(a.name)?.meta.review?.verdict).toBe("CLEAR");
				expect(h.store.getLane(b.name)?.meta.review?.verdict).toBe("CLEAR");
			} finally {
				for (const free of parked.gates) free();
				await h.settle();
			}
		});

		test("without the daemon's seams one review runs at a time (the default slot)", async () => {
			const repoA = makeRepo(repos);
			const repoB = makeRepo(repos);
			const parked = parking(() => ({ code: 0, stdout: CLEAR, timedOut: false }));
			const { h } = harness({ ...reviewPolicy(repoA), repos: [repoA, repoB] }, () => parked.run(), {});
			try {
				await startAndClaim(h, repoA, "gate-a", "L2");
				await startAndClaim(h, repoB, "gate-b", "L2");
				await until(() => parked.gates.length === 1);
				await nextTurn();
				expect(parked.gates).toHaveLength(1);
				parked.gates[0]?.();
				await until(() => parked.gates.length === 2);
				parked.gates[1]?.();
				await h.settle();
			} finally {
				for (const free of parked.gates) free();
				await h.settle();
			}
		});

		test("a QA holds the QA slot without holding the review slot: another lane's review starts meanwhile", async () => {
			const repoA = makeRepo(repos);
			const repoB = makeRepo(repos);
			const qaParked = parking(() => PASS);
			const reviewParked = parking(() => ({ code: 0, stdout: CLEAR, timedOut: false }));
			const reviews: string[] = [];
			const qas: string[] = [];
			const run: ProcessRunner = async (cmd, opts) => {
				if (modelOf(cmd) === QA_MODEL) {
					qas.push(opts.cwd ?? "");
					return qaParked.run();
				}
				reviews.push(cmd.at(-1) ?? "");
				return reviewParked.run();
			};
			const overlay = join(home.dir, "qa.omp.yml");
			writeFileSync(overlay, "modelRoles:\n  default: zai/test-qa:high\n");
			const policy: AutoLandPolicy = {
				repos: [repoA, repoB],
				maxRisk: "L2",
				review: { model: REVIEW_MODEL, timeoutMs: 60_000, confident: { maxRisk: "L3", minConfidence: 0.8 } },
				qa: { minRisk: "L3", overlay, model: QA_MODEL, timeoutMs: 60_000 },
			};
			const { h } = harness(policy, run, { gateSlot: createGateSlot(), qaSlot: createGateSlot() });
			try {
				const a = await startAndClaim(h, repoA, "gate-a", "L3");
				await until(() => reviewParked.gates.length === 1);
				reviewParked.gates[0]?.();
				await until(() => qaParked.gates.length === 1);
				// A's QA holds the QA slot; B's review must not wait behind it on the review slot.
				const b = await startAndClaim(h, repoB, "gate-b", "L3");
				await until(() => reviewParked.gates.length === 2);
				expect(qaParked.gates).toHaveLength(1);
				reviewParked.gates[1]?.();
				await until(() => h.store.getLane(b.name)?.meta.review?.verdict === "CLEAR");
				// B's QA queues behind A's: the QA slot stays one at a time.
				await nextTurn();
				expect(qaParked.gates).toHaveLength(1);
				qaParked.gates[0]?.();
				await until(() => qaParked.gates.length === 2);
				qaParked.gates[1]?.();
				await h.settle();
				expect(h.store.getLane(a.name)?.meta.qa).toMatchObject({ verdict: "PASS", model: QA_MODEL });
				expect(h.store.getLane(b.name)?.meta.qa).toMatchObject({ verdict: "PASS", model: QA_MODEL });
				expect(qas).toHaveLength(2);
			} finally {
				for (const free of [...reviewParked.gates, ...qaParked.gates]) free();
				await h.settle();
			}
		});
	});

	describe("a malformed VERDICT line is run once more, then the owner is asked (AC-2)", () => {
		test("two runs on the same sha, the second receipt records attempts 2, and the card asks", async () => {
			const repo = makeRepo(repos);
			const calls: string[] = [];
			const { h } = harness(
				reviewPolicy(repo),
				async (cmd) => {
					calls.push(modelOf(cmd) ?? "");
					return { code: 0, stdout: NO_VERDICT, timedOut: false };
				},
				{},
			);
			try {
				const lane = await startAndClaim(h, repo, "retry", "L2");
				await h.settle();
				expect(calls).toHaveLength(2);
				const review = h.store.getLane(lane.name)?.meta.review;
				expect(review).toMatchObject({ verdict: "inconclusive", reason: "VERDICT 없음", attempts: 2 });
				// The retried failure is the owner's now: no third run, no merge.
				await h.manager.tick();
				await h.settle();
				expect(calls).toHaveLength(2);
				expect(h.store.getLane(lane.name)?.meta.land).toMatchObject({ state: "pending" });
				expect(h.store.getLane(lane.name)?.meta.land?.cardTs).toBeDefined();
			} finally {
				await h.settle();
			}
		});

		test("the retry that comes back CLEAR lets the lane land", async () => {
			const repo = makeRepo(repos);
			const calls: string[] = [];
			const { h } = harness(
				reviewPolicy(repo),
				async () => {
					calls.push("review");
					const stdout = calls.length === 1 ? NO_VERDICT : CLEAR;
					return { code: 0, stdout, timedOut: false };
				},
				{},
			);
			try {
				const lane = await startAndClaim(h, repo, "retry-clear", "L2");
				await h.settle();
				expect(calls).toHaveLength(2);
				expect(h.store.getLane(lane.name)?.meta.review).toMatchObject({ verdict: "CLEAR", attempts: 2 });
				expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
			} finally {
				await h.settle();
			}
		});

		test("an inconclusive that is not a format violation is not retried", async () => {
			const repo = makeRepo(repos);
			const calls: string[] = [];
			const { h } = harness(
				reviewPolicy(repo),
				async () => {
					calls.push("review");
					return { code: null, stdout: "", timedOut: true };
				},
				{},
			);
			try {
				const lane = await startAndClaim(h, repo, "no-retry", "L2");
				await h.settle();
				expect(calls).toHaveLength(1);
				expect(h.store.getLane(lane.name)?.meta.review).toMatchObject({ verdict: "inconclusive", attempts: 1 });
			} finally {
				await h.settle();
			}
		});
	});

	describe("a remote QA receipt records the host it ran on (AC-3)", () => {
		const stdout = "JABBU_QA_HEAD=abc\nJABBU_QA_OS=Linux\nJABBU_QA_ARCH=x86_64\nJABBU_QA_OMP=omp 19.4.1\n";

		test("the setup script's lines become the host's own runtime", () => {
			expect(remoteIdentityOf(stdout)).toEqual({
				omp: "omp 19.4.1",
				source: currentRuntime().source,
				os: "linux",
				arch: "x64",
			});
			expect(remoteIdentityOf("JABBU_QA_ARCH=aarch64\n")).toMatchObject({
				omp: "unknown",
				os: "unknown",
				arch: "arm64",
			});
		});

		const sha = "a".repeat(40);
		const local = { omp: "omp 19.4.1", source: "s", os: "linux", arch: "x64" };
		const review: LaneReview = { sha, verdict: "CLEAR", model: "m", at: 1, notes: "" };
		const remoteQa: LaneQa = {
			sha,
			verdict: "PASS",
			findings: [],
			model: "m",
			at: 1,
			runtime: { head: sha, host: "node3", omp: "omp 17.0.0", source: "s", os: "darwin", arch: "arm64" },
		};

		test("another host's omp, OS and arch are not stale against this daemon; model and overlay still are", () => {
			expect(
				receiptStale("qa", remoteQa, local, { model: "m", overlay: "o", gateSourceChanged: false }),
			).toBeUndefined();
			expect(
				receiptStale("qa", remoteQa, local, { model: "m2", overlay: undefined, gateSourceChanged: false }),
			).toContain("모델");
			const oldOverlay: LaneQa = {
				...remoteQa,
				runtime: { head: sha, host: "node3", omp: "omp 19.4.1", source: "s", os: "linux", arch: "x64", overlay: "old" },
			};
			expect(receiptStale("qa", oldOverlay, local, { model: "m", overlay: "new", gateSourceChanged: false })).toBe(
				"오버레이 내용이 바뀜",
			);
		});

		test("a local receipt with another OS or arch is still stale (the local path is unchanged)", () => {
			const localQa: LaneQa = {
				sha,
				verdict: "PASS",
				findings: [],
				model: "m",
				at: 1,
				runtime: { head: sha, omp: "omp 19.4.1", source: "s", os: "darwin", arch: "arm64" },
			};
			expect(receiptStale("qa", localQa, local, { model: "m", overlay: undefined, gateSourceChanged: false })).toBe(
				`OS/arch darwin/arm64 → linux/x64`,
			);
			const olderOmp: LaneReview = {
				...review,
				runtime: { head: sha, omp: "omp 18.1.0", source: "s", os: "linux", arch: "x64" },
			};
			expect(
				receiptStale("review", olderOmp, local, { model: "m", overlay: undefined, gateSourceChanged: false }),
			).toBe(`omp 18.1 → 19.4`);
			expect(ompMinor("omp 19.4.1")).toBe("19.4");
		});
	});
});
