import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OriginMailbox } from "../src/core/mailbox";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { IDLE_STOP_MS } from "../src/core/types";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";

class Clock {
	t = Date.now();
	now(): number {
		return this.t;
	}
}

const ORIGIN = "discord/ch/300000000000000001";
const REF = "300000000000000001:400000000000000222";

function msg(platformMessageId: string, text: string): InboundRecord {
	return { platformMessageId, originKey: ORIGIN, ownerVerified: true, text, threadRef: REF };
}

let dir: string;
let clock: Clock;
let store: Store;
let router: OriginRouter;
let drivers: FakeOmpDriver[];
const sessionStore = new FakeSessionStore();

function buildRouter(): OriginRouter {
	return new OriginRouter({
		timezone: "Asia/Seoul",
		store,
		clock,
		sessionsRoot: join(dir, "sessions"),
		log: createLogger({ sink: () => undefined, clock, redact }),
		statusProvider: () => "status: ok",
		driverFactory: (_origin, sessionDir) => {
			const driver = new FakeOmpDriver({
				sessionDir,
				store: sessionStore,
				holdTurns: true,
				pid: 4242,
			});
			drivers.push(driver);
			return driver;
		},
	});
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-origin-eviction-"));
	clock = new Clock();
	store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
	drivers = [];
	router = buildRouter();
});

afterEach(async () => {
	await router.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("origin mailbox eviction (round-26 perf F1)", () => {
	test("an idle sweep drops a mailbox whose origin row is gone; a later message gets a fresh mailbox", async () => {
		const first = router.mailbox(ORIGIN);
		expect(store.getOrigin(ORIGIN)).toBeUndefined();
		await router.sweepIdle();
		expect(router.mailbox(ORIGIN)).not.toBe(first);
	});

	test("a mailbox with a live origin row survives the sweep", async () => {
		store.ensureOrigin(ORIGIN, sessionDirFor(join(dir, "sessions"), ORIGIN, 1));
		const mailbox = router.mailbox(ORIGIN);
		await router.sweepIdle();
		expect(router.mailbox(ORIGIN)).toBe(mailbox);
	});

	test("a running turn keeps its mailbox even when its origin row is gone", async () => {
		const mailbox = router.mailbox(ORIGIN);
		const routed = router.route(msg("C1:111.222", "첫 질문"));
		// The turn is held by the fake driver; the origin row exists by now.
		await routed;
		expect(drivers[0]).toBeDefined();
		expect(store.getOrigin(ORIGIN)).toBeDefined();
		// The GC deletes the row only when no inbound waits, but a row deleted mid-turn (a late GC race) must
		// not drop the mailbox under the running turn: remove it directly and sweep.
		const raw = new Database(join(dir, "jabbu.db"));
		try {
			raw.query("DELETE FROM origins WHERE origin_key = ?").run(ORIGIN);
		} finally {
			raw.close();
		}
		expect(store.getOrigin(ORIGIN)).toBeUndefined();
		await router.sweepIdle();
		expect(router.mailbox(ORIGIN)).toBe(mailbox);
		// Settle the turn, then the same sweep drops it.
		const driver = drivers[0] as FakeOmpDriver;
		const { promise, resolve } = Promise.withResolvers<void>();
		const off = driver.onFinal(() => {
			off();
			resolve();
		});
		driver.release();
		await promise;
		// The child stays resident after the turn; age it past the idle stop, then one sweep stops it and drops
		// the mailbox (the row is still gone).
		clock.t += IDLE_STOP_MS + 60_000;
		await router.sweepIdle();
		expect(router.mailbox(ORIGIN)).not.toBe(mailbox);
	});
});

describe("mailbox state ompPid (round-26 perf F1)", () => {
	test("state.ompPid reports the live child's pid while a turn runs, and none after it settles", async () => {
		const mailbox: OriginMailbox = router.mailbox(ORIGIN);
		expect(mailbox.state.ompPid).toBeUndefined();
		await router.route(msg("C1:111.222", "첫 질문"));
		expect(mailbox.state.driverRunning).toBe(true);
		expect(mailbox.state.ompPid).toBe(4242);
		const driver = drivers[0] as FakeOmpDriver;
		const { promise, resolve } = Promise.withResolvers<void>();
		const off = driver.onFinal(() => {
			off();
			resolve();
		});
		driver.release();
		await promise;
		// The child stays resident after the turn; only the idle stop drops it (and its pid with it).
		clock.t += IDLE_STOP_MS + 60_000;
		await mailbox.sweepIdle();
		expect(mailbox.state.driverRunning).toBe(false);
		expect(mailbox.state.ompPid).toBeUndefined();
	});
});
