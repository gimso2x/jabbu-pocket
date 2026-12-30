import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { MonitorLedger } from "../src/monitors/ledger";
import { CHECK_ERROR_ALERT_STREAK, type CheckErrorAlert } from "../src/store/monitor-settlement";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A ledger with one monitor and one event dispatched as `run-1`, whose stored trigger is then broken. */
function setup() {
	const db = new Database(":memory:", { strict: true });
	cleanups.push(() => db.close());
	const alerts: CheckErrorAlert[] = [];
	const ledger = new MonitorLedger(db, {
		clock: { now: () => 1_700_000_000_000 },
		onCheckErrorAlert: (alert) => alerts.push(alert),
	});
	const { id } = ledger.addMonitor({
		name: "disk",
		trigger: { kind: "cron", schedule: "30 9 * * *", timezone: "UTC", command: ["df"] },
		instruction: "check",
		overlap: "queue",
		enabled: true,
	});
	const { eventId } = ledger.admitManual(id);
	ledger.markDispatched(eventId, "run-1");
	db.query("UPDATE monitors SET trigger_json = '{broken' WHERE id = ?").run(id);
	expect(() => ledger.getMonitor(id)).toThrow();
	return { db, ledger, id, eventId, alerts };
}

describe("a monitor whose stored trigger does not parse", () => {
	test("still counts its check errors and alerts the owner at the threshold", () => {
		const { db, ledger, id, alerts } = setup();
		const streaks = Array.from({ length: CHECK_ERROR_ALERT_STREAK }, () => ledger.recordCheckError(id, "timeout"));
		expect(streaks).toEqual(Array.from({ length: CHECK_ERROR_ALERT_STREAK }, (_, i) => i + 1));
		expect(db.query("SELECT check_error_streak AS n, last_check_error AS e FROM monitors").get()).toEqual({
			n: CHECK_ERROR_ALERT_STREAK,
			e: "timeout",
		});
		expect(alerts).toEqual([
			{ monitorId: id, monitorName: "disk", error: "timeout", streak: CHECK_ERROR_ALERT_STREAK, count: 1 },
		]);
	});

	test("can still be turned off, moved and cleared of its check errors", () => {
		const { db, ledger, id } = setup();
		ledger.recordCheckError(id, "timeout");
		ledger.clearCheckError(id);
		ledger.setCursor(id, 1_700_000_060_000);
		ledger.setEnabled(id, false);
		expect(
			db.query("SELECT enabled, cursor_at, check_error_streak AS n, last_check_error AS e FROM monitors").get(),
		).toEqual({ enabled: 0, cursor_at: 1_700_000_060_000, n: 0, e: null });
	});

	test("drops a command result that belongs to another attempt without reading the monitor", () => {
		const { ledger, eventId } = setup();
		expect(ledger.settleVerbatim(eventId, "run-0", "output")).toBeUndefined();
		expect(ledger.getEvent(eventId)?.stage).toBe("dispatched");
	});
});
