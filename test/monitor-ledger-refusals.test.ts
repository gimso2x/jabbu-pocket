import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { MonitorLedger } from "../src/monitors/ledger";
import { type MonitorSpec, MonitorSpecError } from "../src/monitors/spec";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const spec = (name: string, enabled = true): MonitorSpec => ({
	name,
	trigger: { kind: "cron", schedule: "30 9 * * *", timezone: "UTC" },
	instruction: "check",
	overlap: "queue",
	enabled,
});

/** A ledger with monitors `one` and `two`, one queued event of `two`, and every event its observer hears of. */
function setup() {
	const db = new Database(":memory:", { strict: true });
	cleanups.push(() => db.close());
	const ledger = new MonitorLedger(db, { clock: { now: () => 1_700_000_000_000 } });
	const one = ledger.addMonitor(spec("one"));
	const two = ledger.addMonitor(spec("two"));
	const { eventId } = ledger.admitManual(two.id);
	const heard: number[] = [];
	ledger.subscribe((event) => heard.push(event.eventId));
	const stored = () => [
		db.query("SELECT * FROM monitors ORDER BY id").all(),
		db.query("SELECT * FROM monitor_events ORDER BY event_id").all(),
	];
	return { ledger, one, two, eventId, heard, stored };
}

describe("what the monitor ledger refuses leaves it as it was", () => {
	test("refuses to add a monitor under a taken name", () => {
		const { ledger, stored } = setup();
		const before = stored();
		const add = () => ledger.addMonitor(spec("one"));
		expect(add).toThrow(MonitorSpecError);
		expect(add).toThrow("monitor name already exists: one");
		expect(stored()).toEqual(before);
	});

	test("refuses to rename a monitor to a taken name, and drops none of its queued work", () => {
		const { ledger, two, heard, stored } = setup();
		const before = stored();
		const rename = () => ledger.updateMonitor(two.id, spec("one", false));
		expect(rename).toThrow(MonitorSpecError);
		expect(rename).toThrow("monitor name already exists: one");
		expect(stored()).toEqual(before);
		expect(heard).toEqual([]);
		// Its own name is not a taken one.
		expect(ledger.updateMonitor(two.id, spec("two", false)).enabled).toBe(false);
	});

	test("settles nothing for an event that does not exist or was not dispatched", () => {
		const { ledger, eventId, heard, stored } = setup();
		const before = stored();
		for (const id of [eventId, eventId + 1]) {
			expect(ledger.settleAnswered(id, "answer")).toBeUndefined();
			expect(ledger.settleVerbatim(id, "run-1", "output")).toBeUndefined();
			expect(ledger.settleFailed(id, "boom")).toBeUndefined();
		}
		expect(stored()).toEqual(before);
		expect(heard).toEqual([]);
	});
});
