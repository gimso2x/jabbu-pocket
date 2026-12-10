// A one-shot `at` monitor held by a freeze must fire once after unfreeze even when the daemon was down while the
// freeze was lifted: the in-memory hold (`#heldAt`) does not survive a restart, so the `<home>/unfrozen-at` lift
// stamp is the durable evidence. A slot that came due before the lift effectively came due at the lift, so the
// 24h catch-up age runs from the lift — but only for a day after it, after which the fire is stale like any other.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MonitorScheduler, TickSummary } from "../src/monitors/scheduler";
import { clearFreeze, readFreeze, writeFreeze } from "../src/ops/freeze";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";

const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let rig: MonitorRig;
let dir: string;
let clock: FakeClock;
let store: Store;
let logLines: string[];

function makeScheduler(monoNow?: () => number): MonitorScheduler {
	return rig.makeScheduler({
		...(monoNow === undefined ? {} : { monoNow }),
		// The live scheduler polls the real FROZEN file, so it observes the lift itself (r50 F6); the
		// restart tests below still work because FROZEN is already gone by the time their tick runs.
		frozen: () => readFreeze(dir),
	});
}

beforeEach(() => {
	rig = makeMonitorRig("jabbu-monitors-frozen-hold-", T0);
	({ dir, clock, store, logLines } = rig);
	makeScheduler();
});

afterEach(() => rig.cleanup());

/** A one-shot `at` monitor, by default due a minute after T0. */
function addOneShot(name = "once", at = T0 + MINUTE) {
	return store.monitors.addMonitor({
		name,
		trigger: { kind: "at", at: new Date(at).toISOString() },
		instruction: "do it",
		overlap: "queue",
		enabled: true,
	});
}

/** Freezes now, lets `ms` pass and lifts the freeze (the lift finds FROZEN). */
function freezeFor(ms: number): void {
	writeFreeze(dir, { by: "cli", now: clock.now() });
	clock.advance(ms);
	expect(clearFreeze(dir, clock.now())).toBe(true);
}

/** One tick of `scheduler`, the dispatches it started settled. */
async function settledTick(scheduler: MonitorScheduler): Promise<TickSummary> {
	const summary = await scheduler.tick();
	await scheduler.idle();
	return summary;
}

/** A tick of `scheduler` skips the one-shot's slot as too old to catch up: nothing claimed, the monitor spent. */
async function expectStaleSkip(scheduler: MonitorScheduler, monitorId: string): Promise<void> {
	const summary = await settledTick(scheduler);
	expect(summary.claimed).toBe(0);
	expect(summary.skippedCatchUp).toBe(1);
	expect(store.monitors.listEvents()).toEqual([]);
	expect(store.monitors.listSlots(monitorId).filter((slot) => slot.reason === "catchup_age")).toHaveLength(1);
	expect(store.monitors.getMonitor(monitorId)?.enabled).toBe(false);
}

describe("monitors: frozen one-shot hold across an unfreeze-while-down restart", () => {
	test("a slot due during the freeze fires once after the lift, even though the daemon was down", async () => {
		const monitor = addOneShot();
		// The daemon is down: no tick runs while the slot comes due and the freeze is lifted.
		freezeFor(25 * HOUR);
		// A home to report to, so the claimed fire can dispatch (claiming is what this test pins).
		store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
		// Restart: a fresh process with an empty in-memory hold set.
		const summary = await settledTick(makeScheduler());
		expect(summary.claimed).toBe(1);
		expect(summary.skippedCatchUp).toBe(0);
		expect(summary.dispatched).toBe(1);
		expect(store.monitors.listEvents().map((event) => event.stage)).toEqual(["dispatched"]);
		expect(store.monitors.listSlots(monitor.id).filter((slot) => slot.reason === "catchup_age")).toEqual([]);
		expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);
		expect(logLines.filter((line) => line.includes("event=monitor_slots_skipped"))).toEqual([]);
	});

	test("the hold only lasts a day past the lift: a restart later than that still skips the stale slot", async () => {
		const monitor = addOneShot();
		freezeFor(25 * HOUR);
		clock.advance(25 * HOUR); // the lift itself is now more than a day old
		await expectStaleSkip(makeScheduler(), monitor.id);
	});

	test("a one-shot created after the lift does not get the freeze-lift grace", async () => {
		freezeFor(25 * HOUR);
		clock.advance(23 * HOUR); // still inside the day-after-lift grace window
		// Created after the lift, for a slot inside the freeze window: the freeze never held this monitor.
		const monitor = addOneShot("late", T0 + 12 * HOUR);
		store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
		await expectStaleSkip(makeScheduler(), monitor.id);
	});

	test("a slot that came due after the lift was never held, so it still skips as stale", async () => {
		const monitor = addOneShot();
		freezeFor(0); // lifted at T0, before the slot came due
		clock.advance(25 * HOUR);
		await expectStaleSkip(makeScheduler(), monitor.id);
	});

	test("an unrelated freeze/unfreeze does not resurrect a one-shot stale from before the freeze", async () => {
		const monitor = addOneShot();
		// The daemon is down for 28 h; the slot came due a day ago and was never frozen — it is simply stale.
		clock.advance(28 * HOUR);
		// The owner freezes for 5 minutes of maintenance and unfreezes; the lift is minutes old at the next tick.
		freezeFor(5 * MINUTE);
		store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
		await expectStaleSkip(makeScheduler(), monitor.id);
	});

	test("an unfreeze after an unreadable FROZEN does not resurrect a one-shot stale from before the freeze", async () => {
		const monitor = addOneShot();
		// The daemon is down for 28 h; the slot came due a day ago and was never frozen — it is simply stale.
		clock.advance(28 * HOUR);
		// The owner hand-edits FROZEN into unparsable content, then unfreezes 5 minutes later. Lifting an
		// unreadable FROZEN clears `unfrozen-from` (pinned intentional), so the lift has no start stamp to
		// vouch for the stale slot — the grace must not apply.
		writeFileSync(join(dir, "FROZEN"), "{bad");
		clock.advance(5 * MINUTE);
		expect(clearFreeze(dir, clock.now())).toBe(true);
		store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
		await expectStaleSkip(makeScheduler(), monitor.id);
	});

	test("a forward wall jump after the lift does not void the grace the running daemon observed (r50 F6)", async () => {
		// The monitor is disabled while frozen, so the live scheduler never holds it in memory (`#heldAt`): the
		// grace is its only path to firing, and the wall lift stamp is 25 h old by the time the tick runs.
		const mono = new FakeClock();
		const monitor = addOneShot();
		store.monitors.setEnabled(monitor.id, false);
		writeFreeze(dir, { by: "cli", now: T0 });
		const scheduler = makeScheduler(() => mono.now());
		await scheduler.tick(); // frozen tick: the lift clock sees the freeze on
		clock.advance(25 * HOUR);
		expect(clearFreeze(dir, clock.now())).toBe(true); // lift at T0+25h
		store.monitors.setEnabled(monitor.id, true);
		clock.advance(25 * HOUR); // the forward wall jump: the lift stamp is now 25 h old by wall time
		mono.advance(MINUTE); // almost no monotonic time passed: the lift was observed moments ago
		store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
		const summary = await settledTick(scheduler);
		expect(summary.claimed).toBe(1);
		expect(summary.skippedCatchUp).toBe(0);
		expect(summary.dispatched).toBe(1);
		expect(store.monitors.listSlots(monitor.id).filter((slot) => slot.reason === "catchup_age")).toEqual([]);
		expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);
	});

	test("the grace expires a monotonic day after the observed lift even when the wall lift stamp is fresh (r50 F6)", async () => {
		const mono = new FakeClock();
		const monitor = addOneShot();
		store.monitors.setEnabled(monitor.id, false);
		writeFreeze(dir, { by: "cli", now: T0 });
		const scheduler = makeScheduler(() => mono.now());
		await scheduler.tick(); // frozen tick: the lift clock sees the freeze on
		clock.advance(23 * HOUR);
		expect(clearFreeze(dir, clock.now())).toBe(true); // lift at T0+23h
		await scheduler.tick(); // first unfrozen tick: the lift is observed (monitor still disabled, no claim)
		mono.advance(25 * HOUR); // a monotonic day passes after the observed lift
		clock.advance(2 * HOUR + MINUTE); // wall lift stamp only ~2 h old, but the slot is now 25 h stale
		store.monitors.setEnabled(monitor.id, true);
		store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
		await expectStaleSkip(scheduler, monitor.id);
	});
});
