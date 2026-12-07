import { describe, expect, test } from "bun:test";
import { ADAPTER_DOWN_ALERT_MS, AdapterDownAlert } from "../src/daemon/adapter-down-alert";

const T0 = 3_000_000;

describe("AdapterDownAlert", () => {
	test("stays silent for reconnects shorter than the threshold", () => {
		const alert = new AdapterDownAlert();
		expect(alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS - 1)).toBeUndefined();
		expect(alert.beats({ state: "up", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS - 1)).toBeUndefined();
		expect(alert.beats({ state: "up", since: T0 }, T0 + 600_000)).toBeUndefined();
	});

	test("announces the outage once at the boundary, naming minutes and the stamp state", () => {
		const alert = new AdapterDownAlert();
		const down = alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS);
		expect(down?.kind).toBe("down");
		expect(down?.text).toContain("5분째");
		expect(down?.text).toContain("(down)");
		alert.settle("down", true);
		expect(alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS + 60_000)).toBeUndefined();
		const connecting = new AdapterDownAlert();
		expect(connecting.beats({ state: "connecting", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS)?.text).toContain(
			"(connecting)",
		);
	});

	test("a failed post leaves the same line owed so delivery retries", () => {
		const alert = new AdapterDownAlert();
		const owed = alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS);
		alert.settle("down", false);
		expect(alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS)).toEqual(owed);
	});

	test("the recovery line counts from the outage, not the up stamp, and is sent only after a down line went out", () => {
		const alert = new AdapterDownAlert();
		alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS);
		alert.settle("down", true);
		// up stamp since 30s after the flip must NOT shorten the count; now - downSince = 420_000ms = 7분
		const recovered = alert.beats(
			{ state: "up", since: T0 + ADAPTER_DOWN_ALERT_MS + 90_000 },
			T0 + ADAPTER_DOWN_ALERT_MS + 120_000,
		);
		expect(recovered?.kind).toBe("recovered");
		expect(recovered?.text).toContain("7분");
		expect(recovered?.text).not.toContain("1분");
		alert.settle("recovered", true);
		expect(alert.beats({ state: "up", since: T0 }, T0 + 700_000)).toBeUndefined();
	});

	test("a recovery without an announced outage says nothing", () => {
		const alert = new AdapterDownAlert();
		expect(alert.beats({ state: "up", since: T0 }, T0)).toBeUndefined();
		expect(alert.beats({ state: "down", since: T0 }, T0 + 60_000)).toBeUndefined();
		expect(alert.beats({ state: "up", since: T0 }, T0 + 70_000)).toBeUndefined();
	});

	test("a fresh outage re-alerts after a delivered recovery", () => {
		const alert = new AdapterDownAlert();
		alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS);
		alert.settle("down", true);
		alert.beats({ state: "up", since: T0 + 390_000 }, T0 + 420_000);
		alert.settle("recovered", true);
		const again = alert.beats({ state: "down", since: T0 + 540_000 }, T0 + 840_000);
		expect(again?.kind).toBe("down");
		expect(again?.text).toContain("5분째");
	});
});
