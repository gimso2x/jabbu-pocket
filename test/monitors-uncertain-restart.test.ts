// A monitor turn whose send parked `uncertain` (the timeout path: the prompt reached the ledger but its outcome
// never came back) must not head-block its monitor forever: `start()` fails the event on the established retry
// path, so the next event can dispatch once the retry settles. The row itself stays `uncertain` — the send may
// already have reached the omp child, so nothing replays it until the owner decides. The same holds when the row
// was `discarded` before the restart (e.g. the boot tool-free closure): the input will never run, so the event
// belongs on the same retry path instead of staying `dispatched` forever.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";

const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
const MINUTE = 60_000;

let rig: MonitorRig;
beforeEach(() => {
	rig = makeMonitorRig("jabbu-monitors-uncertain-restart-", T0);
});
afterEach(() => rig.cleanup());

describe("monitors: restart fails a dispatched event whose inbound row parked uncertain or was discarded", () => {
	test.each([
		{
			name: "the stuck head is failed with backoff and the next event dispatches once the retry settles",
			discard: false,
			// The row only parked `uncertain`; nothing is requeued because the event's inbound row exists.
			finalState: "uncertain",
		},
		{
			name: "a row discarded before restart is failed the same way instead of staying dispatched",
			discard: true,
			// The boot tool-free closure discarded the row after it parked `uncertain`.
			finalState: "discarded",
		},
	])("$name", async ({ discard, finalState }) => {
		const { store, clock } = rig;
		const monitor = store.monitors.addMonitor({
			name: "brief",
			trigger: { kind: "at", at: new Date(T0 + MINUTE).toISOString() },
			instruction: "do it",
			overlap: "queue",
			enabled: true,
		});
		store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
		const first = store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 });
		const second = store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 + MINUTE });
		expect(first.status).toBe("admitted");
		expect(second.status).toBe("admitted");
		if (first.status !== "admitted" || second.status !== "admitted") throw new Error("setup: slots not admitted");
		// The turn dispatched and its send was cut off mid-flight: the inbound row parked `uncertain`.
		const inboundId = `monitor:${monitor.id}:${first.event.eventId}:1`;
		store.ensureOrigin(monitorOrigin(monitor.id), "sess/test");
		store.recordInbound({ originKey: monitorOrigin(monitor.id), platformMessageId: inboundId, textRef: "prompt" });
		expect(store.monitors.markDispatched(first.event.eventId, inboundId)).toBe(true);
		store.markUncertain(inboundId, "send_interrupted");
		if (discard) store.discard(inboundId);
		expect(store.getInbound(inboundId)?.state).toBe(finalState);

		// Restart: a fresh scheduler on the same store. Nothing is requeued: the event's inbound row exists.
		const restarted = rig.makeScheduler({}, false);
		expect(restarted.start()).toBe(0);

		const stages = () => store.monitors.listEvents({ monitorId: monitor.id }).map((event) => event.stage);
		expect(stages()).toEqual(["failed", "admitted"]);
		const failed = store.monitors.listEvents({ monitorId: monitor.id })[0];
		if (failed === undefined) throw new Error("setup: first event missing");
		expect(failed.attempts).toBe(1);
		expect(failed.nextAttemptAt).toBe(T0 + 10 * MINUTE);
		expect(failed.error).toBe("[turn failed] send_interrupted");
		expect(store.getInbound(inboundId)?.state).toBe(finalState);

		// The head is backing off, so nothing dispatches yet.
		expect((await restarted.tick()).dispatched).toBe(0);
		// Past the backoff the retry fires.
		clock.advance(11 * MINUTE);
		expect((await restarted.tick()).dispatched).toBe(1);
		expect(stages()).toEqual(["dispatched", "admitted"]);
		await restarted.idle();
		// Once the retry settles, the next event dispatches.
		expect(store.monitors.settleAnswered(failed.eventId, "report")).toBeDefined();
		expect((await restarted.tick()).dispatched).toBe(1);
		expect(stages()).toEqual(["authored", "dispatched"]);
	});
});
