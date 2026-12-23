// After a wall-clock jump, elapsed time keeps being judged by the time that really passed: rows stored before the jump
// neither age by it nor hide behind it, and rows stored after it age normally. Without a jump nothing changes.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { PendingDispatchSweep } from "../src/daemon/daemon-pending-sweep";
import { RETRY_BACKOFF_MS } from "../src/monitors/ledger";
import { ORIGIN_SILENT_MS } from "../src/ops/gate-thresholds";
import { collectGates } from "../src/ops/gates";
import { JumpGuardedClock } from "../src/ops/heartbeat-clock";
import { alertConfig, bootSweep } from "./helpers/gate-sweep-rig";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";

const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const ORIGIN = "discord/ch/1";
/** Both directions, each longer than every window judged below. */
const JUMPS = [
	["forward", 8 * HOUR],
	["backward", -8 * HOUR],
] as const;

let rig: MonitorRig;
beforeEach(() => {
	rig = makeMonitorRig("jabbu-clock-jump-", T0);
});
afterEach(() => rig.cleanup());

function pendingRow(id: string, origin = ORIGIN): void {
	rig.store.ensureOrigin(origin, `s-${origin}`);
	rig.store.recordInbound({ originKey: origin, platformMessageId: id, textRef: "hi", threadRef: "1:1" });
}

describe("gate sweep", () => {
	/** Beats the sweep heartbeat, runs one gate sweep and returns the named gate. */
	function sweeper() {
		const { dir, clock, store } = rig;
		const sweep = bootSweep({
			config: alertConfig(dir),
			store,
			clock,
			monoNow: clock.monoNow,
			notices: [],
			quietHost: true,
		});
		return async (name = "origin_silent") => {
			clock.advance(2 * SECOND); // past the rig's 1 s sweep throttle
			const ts = new Date(clock.now()).toISOString();
			writeFileSync(join(dir, "sweep-heartbeat"), `ts=${ts} loop_ms=0 draining=0\n`, { mode: 0o600 });
			return (await sweep.sweep())?.find((gate) => gate.name === name);
		};
	}

	test.each(JUMPS)(
		"a %s jump does not age a fresh pending row, and a later stall still opens origin_silent",
		async (_, jump) => {
			const gate = sweeper();
			pendingRow("before");
			expect((await gate())?.state).toBe("closed");
			rig.clock.advanceWall(jump);
			expect((await gate())?.state).toBe("closed"); // the row is seconds old, whatever the wall says
			rig.store.discard("before");
			pendingRow("after");
			rig.clock.advance(5 * MINUTE);
			expect((await gate())?.state).toBe("closed");
			rig.clock.advance(55 * MINUTE);
			expect(await gate()).toMatchObject({ state: "open", detail: "waiting=1 origins=1 oldest_min=60" });
		},
	);

	test.each(JUMPS)(
		"a row waiting since before a %s jump opens origin_silent once its time really passed",
		async (_, jump) => {
			const gate = sweeper();
			pendingRow("before");
			rig.clock.advance(10 * MINUTE);
			expect((await gate())?.state).toBe("closed");
			rig.clock.advanceWall(jump);
			expect((await gate())?.state).toBe("closed");
			rig.clock.advance(10 * MINUTE);
			expect(await gate()).toMatchObject({ state: "open", detail: "waiting=1 origins=1 oldest_min=20" });
		},
	);

	test("a wall clock that jumps ahead and is set back leaves rows of every period with their real age", async () => {
		const gate = sweeper();
		pendingRow("before");
		await gate();
		rig.clock.advanceWall(8 * HOUR);
		await gate();
		pendingRow("during", "discord/ch/2");
		rig.clock.advance(5 * MINUTE);
		await gate();
		rig.clock.advanceWall(-8 * HOUR);
		expect((await gate())?.state).toBe("closed");
		rig.clock.advance(9 * MINUTE);
		expect((await gate())?.state).toBe("closed");
		rig.clock.advance(6 * MINUTE);
		expect(await gate()).toMatchObject({ state: "open", detail: "waiting=2 origins=2 oldest_min=20" });
	});

	test("without a jump origin_silent opens exactly at its threshold", async () => {
		const gate = sweeper();
		await gate();
		pendingRow("row");
		rig.clock.advance(ORIGIN_SILENT_MS - 2 * SECOND - 1);
		expect((await gate())?.state).toBe("closed");
		pendingRow("other", "discord/ch/2");
		rig.store.discard("row");
		rig.clock.advance(ORIGIN_SILENT_MS - 2 * SECOND);
		expect((await gate())?.state).toBe("open");
	});
});

describe("pending dispatch sweep", () => {
	/** A sweep whose router only counts the re-runs it asks for; the rows stay pending. */
	function sweeper() {
		const { clock, store } = rig;
		const resumed: string[] = [];
		const mailbox = (origin: string) => ({
			state: { busy: false },
			resumePending: async () => void resumed.push(origin),
		});
		const sweep = new PendingDispatchSweep({
			options: { pendingRetryMs: MINUTE, monoNow: clock.monoNow },
			clock,
			store,
			router: { draining: false, mailbox },
			frozen: () => undefined,
			adapters: new Map(),
			channels: {},
			log: { warn() {}, info() {}, error() {} },
		} as unknown as DaemonContext);
		return () => {
			sweep.sweep();
			return resumed.length;
		};
	}

	test.each(JUMPS)(
		"a %s jump neither retries a fresh row at once nor delays the retry of old and new rows",
		(_, jump) => {
			const retries = sweeper();
			pendingRow("before");
			rig.clock.advance(SECOND);
			expect(retries()).toBe(0);
			rig.clock.advanceWall(jump);
			expect(retries()).toBe(0);
			pendingRow("after", "discord/ch/2");
			rig.clock.advance(MINUTE - SECOND);
			expect(retries()).toBe(1); // the row from before the jump: a minute old
			rig.clock.advance(SECOND);
			expect(retries()).toBe(2); // the row stored after it: a minute old too
			expect(rig.store.listInbound({ state: "pending" })).toHaveLength(2);
		},
	);

	test("without a jump a row is retried exactly at the interval", () => {
		const retries = sweeper();
		pendingRow("row");
		rig.clock.advance(MINUTE - 1);
		expect(retries()).toBe(0);
		rig.clock.advance(1);
		expect(retries()).toBe(1);
	});
});

describe("monitor retry backoff", () => {
	const BACKOFF = RETRY_BACKOFF_MS[0] as number;
	const due = () => rig.store.monitors.dispatchable(rig.clock.now()).map((event) => event.eventId);

	/** An event whose first attempt just failed: it waits out the first backoff. */
	function failedEvent(name: string): number {
		const { monitors } = rig.store;
		const monitor = monitors.addMonitor({
			name,
			trigger: { kind: "cron", schedule: "0 0 1 1 *", timezone: "UTC" },
			instruction: "x",
			overlap: "queue",
			enabled: true,
		});
		const { eventId } = monitors.admitManual(monitor.id, "p");
		monitors.markDispatched(eventId, `monitor:${monitor.id}:${eventId}:1`);
		rig.store.failMonitorEvent(eventId, "[turn failed] boom");
		return eventId;
	}

	test.each(JUMPS)("a %s jump neither ends a running backoff nor stretches it", (_, jump) => {
		due();
		const before = failedEvent("before");
		rig.clock.advance(MINUTE);
		expect(due()).toEqual([]);
		rig.clock.advanceWall(jump);
		expect(due()).toEqual([]);
		expect(rig.store.monitors.getEvent(before)).toMatchObject({ stage: "failed", attempts: 1 });
		rig.clock.advance(BACKOFF - MINUTE - 1);
		expect(due()).toEqual([]);
		rig.clock.advance(1);
		expect(due()).toEqual([before]);
	});

	test.each(JUMPS)(
		"a failure after a %s jump waits one backoff and stores its retry time on the wall clock",
		(_, jump) => {
			due();
			rig.clock.advanceWall(jump);
			due();
			const after = failedEvent("after");
			expect(rig.store.monitors.getEvent(after)?.nextAttemptAt).toBe(rig.clock.now() + BACKOFF);
			rig.clock.advance(BACKOFF - 1);
			expect(due()).toEqual([]);
			rig.clock.advance(1);
			expect(due()).toEqual([after]);
		},
	);

	test("without a jump the retry is due exactly at its stored time", () => {
		due();
		const id = failedEvent("plain");
		expect(rig.store.monitors.getEvent(id)?.nextAttemptAt).toBe(T0 + BACKOFF);
		rig.clock.advance(BACKOFF - 1);
		expect(due()).toEqual([]);
		rig.clock.advance(1);
		expect(due()).toEqual([id]);
	});
});

describe("script checks", () => {
	const cursor = (id: string) => rig.store.monitors.getMonitor(id)?.cursorAt;
	/** The gate as the CLI judges it: a one-shot read on the raw wall clock. */
	function cliStalled() {
		const now = rig.clock.now();
		const beat = `ts=${new Date(now).toISOString()} loop_ms=0 draining=0\n`;
		writeFileSync(join(rig.dir, "sweep-heartbeat"), beat, { mode: 0o600 });
		return collectGates({ homeDir: rig.dir, now }).find((gate) => gate.name === "monitors_stalled");
	}
	function quietMonitor(): string {
		return rig.store.monitors.addMonitor({
			name: "chk",
			trigger: { kind: "script", command: [rig.writeScript("quiet.sh", "#!/bin/sh\nexit 1\n")], intervalMs: MINUTE },
			instruction: "x",
			overlap: "queue",
			enabled: true,
		}).id;
	}

	test.each(JUMPS)(
		"a %s jump keeps the check on its interval and its stored check time on the wall clock",
		async (_, jump) => {
			const id = quietMonitor();
			rig.clock.advance(MINUTE);
			await rig.tick();
			const first = rig.clock.now();
			expect(cursor(id)).toBe(first);
			rig.clock.advance(SECOND);
			rig.clock.advanceWall(jump);
			await rig.tick();
			expect(cursor(id)).toBe(first); // a second after the last check: not due yet
			rig.clock.advance(MINUTE - SECOND);
			for (let i = 0; i < 20; i++) {
				await rig.tick();
				expect(cursor(id)).toBe(rig.clock.now());
				rig.clock.advance(MINUTE);
			}
			expect(cliStalled()).toMatchObject({ state: "closed", detail: "overdue=0" });
		},
	);

	test("without a jump a check runs exactly at its interval", async () => {
		const id = quietMonitor();
		rig.clock.advance(MINUTE - 1);
		await rig.tick();
		expect(cursor(id)).toBe(T0);
		rig.clock.advance(1);
		await rig.tick();
		expect(cursor(id)).toBe(T0 + MINUTE);
	});
});

describe("elapsed time of a stored stamp", () => {
	/** Every stamp judged both ways: the SQL conditions the gates use must agree with `since`. */
	function expectSqlAgrees(elapsed: ReturnType<JumpGuardedClock["guard"]>["elapsed"], stamps: number[]): void {
		const db = new Database(":memory:");
		db.run("CREATE TABLE t (at INTEGER)");
		for (const at of stamps) db.run("INSERT INTO t VALUES (?)", [at]);
		const rows = (where: string) =>
			(db.query(`SELECT at FROM t WHERE ${where} ORDER BY rowid`).all() as Array<{ at: number }>).map((row) => row.at);
		for (const ms of [0, MINUTE, 15 * MINUTE, 7 * HOUR, 24 * HOUR]) {
			expect(rows(elapsed.atLeast("at", ms))).toEqual(stamps.filter((at) => elapsed.since(at) >= ms));
			expect(rows(elapsed.under("at", ms))).toEqual(stamps.filter((at) => elapsed.since(at) < ms));
		}
		db.close();
	}
	const around = (centres: number[]) =>
		centres.flatMap((at) => [-25 * HOUR, -HOUR, -MINUTE, -1, 0, 1, MINUTE, HOUR].map((d) => at + d));

	test("without a jump it is the plain wall difference, a slow drift included", () => {
		const guard = new JumpGuardedClock();
		let [wall, mono] = [T0, 5_000.25];
		const clock = { now: () => wall, monoNow: () => mono };
		for (let i = 0; i < 100; i++) {
			wall += MINUTE + 400;
			mono += MINUTE;
			guard.guard(wall, clock);
		}
		const { elapsed } = guard.guard(wall, clock);
		for (const at of around([T0, wall])) expect(elapsed.since(at)).toBe(wall - at);
		expect(elapsed.atLeast("at", MINUTE)).toBe(`at <= ${wall - MINUTE}`);
		expect(elapsed.under("at", MINUTE)).toBe(`at > ${wall - MINUTE}`);
		expectSqlAgrees(elapsed, around([T0, wall]));
	});

	test("the SQL conditions agree with it after jumps in both directions", () => {
		const guard = new JumpGuardedClock();
		const { clock } = rig;
		const seen: number[] = [];
		const observe = () => {
			seen.push(clock.now());
			return guard.guard(clock.now(), clock).elapsed;
		};
		observe();
		for (const jump of [8 * HOUR, -3 * HOUR, 26 * HOUR, -40 * HOUR]) {
			clock.advanceWall(jump);
			observe();
			clock.advance(20 * MINUTE);
			expectSqlAgrees(observe(), around(seen));
		}
	});

	test("a jump inside the 5 s tolerance passes through as wall time", () => {
		const guard = new JumpGuardedClock();
		guard.guard(T0, rig.clock);
		rig.clock.advanceWall(4 * SECOND);
		expect(guard.guard(rig.clock.now(), rig.clock).elapsed.since(T0)).toBe(4 * SECOND);
	});

	test("without a monotonic source the wall clock is trusted", () => {
		const guard = new JumpGuardedClock();
		guard.guard(T0, { now: () => T0 });
		expect(guard.guard(T0 + 2 * HOUR, { now: () => T0 + 2 * HOUR })).toMatchObject({ mono: T0 + 2 * HOUR });
		expect(guard.guard(T0 + 2 * HOUR, { now: () => T0 + 2 * HOUR }).elapsed.since(T0)).toBe(2 * HOUR);
	});
});
