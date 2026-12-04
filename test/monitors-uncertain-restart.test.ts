// A monitor turn whose send parked `uncertain` (the timeout path: the prompt reached the ledger but its outcome
// never came back) must not head-block its monitor forever: `start()` fails the event on the established retry
// path, so the next event can dispatch once the retry settles. The row itself stays `uncertain` — the send may
// already have reached the omp child, so nothing replays it until the owner decides. The same holds when the row
// was `discarded` before the restart (e.g. the boot tool-free closure): the input will never run, so the event
// belongs on the same retry path instead of staying `dispatched` forever.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, type Logger } from "../src/log";
import { monitorOrigin } from "../src/monitors/ledger";
import { MonitorScheduler } from "../src/monitors/scheduler";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";

const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
const MINUTE = 60_000;

class FakeClock {
	t = T0;
	now(): number {
		return this.t;
	}
	advance(ms: number): void {
		this.t += ms;
	}
}

let dir: string;
let clock: FakeClock;
let store: Store;
let scheduler: MonitorScheduler;
let log: Logger;
let logLines: string[];

function makeScheduler(): MonitorScheduler {
	const fresh = new MonitorScheduler({
		store,
		router: { route: async () => {}, newEpochIfIdle: async () => false },
		clock,
		log,
		scriptsRoot: join(dir, "scripts"),
		workspaceDir: join(dir, "workspace"),
		homeDir: dir,
	});
	fresh.start();
	return fresh;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-monitors-uncertain-restart-"));
	mkdirSync(join(dir, "scripts"));
	mkdirSync(join(dir, "workspace"));
	clock = new FakeClock();
	logLines = [];
	log = createLogger({ sink: (line) => logLines.push(line), clock, redact });
	store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock, redact });
	scheduler = makeScheduler();
});

afterEach(async () => {
	await scheduler.idle();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("monitors: restart fails a dispatched event whose inbound row parked uncertain or was discarded", () => {
	test("the stuck head is failed with backoff and the next event dispatches once the retry settles", async () => {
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
		expect(store.getInbound(inboundId)?.state).toBe("uncertain");

		// Restart: a fresh scheduler on the same store.
		const restarted = new MonitorScheduler({
			store,
			router: { route: async () => {}, newEpochIfIdle: async () => false },
			clock,
			log,
			scriptsRoot: join(dir, "scripts"),
			workspaceDir: join(dir, "workspace"),
			homeDir: dir,
		});
		// Nothing is requeued: the event's inbound row exists, it only parked `uncertain`.
		expect(restarted.start()).toBe(0);
		scheduler = restarted;

		const stages = () => store.monitors.listEvents({ monitorId: monitor.id }).map((event) => event.stage);
		expect(stages()).toEqual(["failed", "admitted"]);
		const failed = store.monitors.listEvents({ monitorId: monitor.id })[0];
		if (failed === undefined) throw new Error("setup: first event missing");
		expect(failed.attempts).toBe(1);
		expect(failed.nextAttemptAt).toBe(T0 + 10 * MINUTE);
		expect(failed.error).toBe("[turn failed] send_interrupted");
		expect(store.getInbound(inboundId)?.state).toBe("uncertain");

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

	test("a row discarded before restart is failed the same way instead of staying dispatched", async () => {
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
		// The turn dispatched and its send was cut off mid-flight, then the boot tool-free closure discarded the row.
		const inboundId = `monitor:${monitor.id}:${first.event.eventId}:1`;
		store.ensureOrigin(monitorOrigin(monitor.id), "sess/test");
		store.recordInbound({ originKey: monitorOrigin(monitor.id), platformMessageId: inboundId, textRef: "prompt" });
		expect(store.monitors.markDispatched(first.event.eventId, inboundId)).toBe(true);
		store.markUncertain(inboundId, "send_interrupted");
		store.discard(inboundId);
		expect(store.getInbound(inboundId)?.state).toBe("discarded");

		// Restart: a fresh scheduler on the same store.
		const restarted = new MonitorScheduler({
			store,
			router: { route: async () => {}, newEpochIfIdle: async () => false },
			clock,
			log,
			scriptsRoot: join(dir, "scripts"),
			workspaceDir: join(dir, "workspace"),
			homeDir: dir,
		});
		// Nothing is requeued: the event's inbound row exists, it only parked `uncertain` and was then discarded.
		expect(restarted.start()).toBe(0);
		scheduler = restarted;

		const stages = () => store.monitors.listEvents({ monitorId: monitor.id }).map((event) => event.stage);
		expect(stages()).toEqual(["failed", "admitted"]);
		const failed = store.monitors.listEvents({ monitorId: monitor.id })[0];
		if (failed === undefined) throw new Error("setup: first event missing");
		expect(failed.attempts).toBe(1);
		expect(failed.nextAttemptAt).toBe(T0 + 10 * MINUTE);
		expect(failed.error).toBe("[turn failed] send_interrupted");
		expect(store.getInbound(inboundId)?.state).toBe("discarded");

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
