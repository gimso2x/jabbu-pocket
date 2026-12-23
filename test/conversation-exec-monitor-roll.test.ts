import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { createLogger } from "../src/log";
import { SessionRoller } from "../src/monitors/session-roll";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("a monitor's fresh session while a fire is still waiting", () => {
	const tempDir = useTempDirs();
	const HOUR = 60 * 60 * 1000;
	let clock: FakeClock;
	let store: Store;
	let router: OriginRouter;
	let drivers: FakeOmpDriver[];
	let monitorId: string;
	let key: string;
	let hold: string | undefined;

	beforeEach(() => {
		const dir = tempDir("jabbu-roll-pending-");
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock);
		drivers = [];
		hold = undefined;
		const sessions = new FakeSessionStore();
		router = new OriginRouter({
			store,
			clock,
			timezone: "UTC",
			log: createLogger({ sink: () => undefined, clock, redact }),
			sessionsRoot: join(dir, "sessions"),
			statusProvider: () => "ok",
			quotaHoldReason: () => hold,
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
				drivers.push(driver);
				return driver;
			},
		});
		monitorId = store.monitors.addMonitor({
			name: "watch",
			trigger: { kind: "cron", schedule: "0 0 1 1 *", timezone: "UTC" },
			instruction: "x",
			overlap: "queue",
			enabled: true,
		}).id;
		key = monitorOrigin(monitorId);
	});

	afterEach(async () => {
		await router.close();
		store.close();
	});

	async function fire(id: string): Promise<void> {
		await router.route({ platformMessageId: id, originKey: key, ownerVerified: true, text: id, threadRef: "c:-" });
	}

	const epoch = (): number | undefined => store.getOrigin(key)?.epoch;

	test("keeps the waiting row and its epoch", async () => {
		hold = "quota";
		await fire("held");
		clock.advance(HOUR);
		expect(await router.mailbox(key).newEpochIfIdle()).toBe(false);
		expect(epoch()).toBe(1);
		expect(store.getInbound("held")?.state).toBe("pending");
	});

	test("rolls once the oldest waiting row is more than an hour old", async () => {
		hold = "quota";
		await fire("old");
		clock.advance(HOUR);
		await fire("young");
		clock.advance(1);
		expect(await router.mailbox(key).newEpochIfIdle()).toBe(true);
		expect(epoch()).toBe(2);
		expect(store.getInbound("old")?.state).toBe("discarded");
	});

	test("rolls when nothing waits, and never during a turn", async () => {
		await fire("running");
		expect(await router.mailbox(key).newEpochIfIdle()).toBe(false);
		const driver = drivers[0];
		if (driver === undefined) throw new Error("no driver");
		const final = Promise.withResolvers<void>();
		driver.onFinal(() => final.resolve());
		driver.release();
		await final.promise;
		await router.mailbox(key).sweepIdle();
		expect(await router.mailbox(key).newEpochIfIdle()).toBe(true);
		expect(epoch()).toBe(2);
	});

	test("the size roller waits for the waiting row, then rolls at a later tick", async () => {
		hold = "quota";
		await fire("held");
		const sessionDir = store.getOrigin(key)?.sessionDir ?? "";
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(join(sessionDir, "a.jsonl"), "x".repeat(64));
		const roller = new SessionRoller({ maxBytes: 8 });
		const sweep = (): Promise<void> =>
			roller.sweep(store.monitors.listMonitors(), {
				store,
				router,
				log: createLogger({ sink: () => undefined, clock, redact }),
			});
		await sweep();
		expect(epoch()).toBe(1);
		expect(store.getInbound("held")?.state).toBe("pending");
		clock.advance(HOUR + 1);
		await sweep();
		expect(epoch()).toBe(2);
	});
});
