import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { OriginRouter, openBotStore } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { useTempDirs } from "./helpers/tracked-temp-dir";

/** A child whose abort hangs until `gate` opens, and says when it was entered: the window a `/new` is in flight. */
class GatedAbortDriver extends FakeOmpDriver {
	readonly entered = Promise.withResolvers<void>();
	readonly gate = Promise.withResolvers<void>();
	/** Runs inside the abort window, like another writer recording a row meanwhile. */
	duringAbort: (() => void) | undefined;

	override async abort(): Promise<void> {
		this.duringAbort?.();
		this.entered.resolve();
		await this.gate.promise;
		return super.abort();
	}
}

describe("mailbox /new keeps rows sent after it", () => {
	const tempDir = useTempDirs();
	const ORIGIN = "discord/dm/200000000000000041";

	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let router: OriginRouter | undefined;
	let drivers: GatedAbortDriver[];
	let sentTimes: Map<string, number>;
	let counter = 0;

	function msg(text: string, platformMessageId = `e${++counter}`): InboundRecord {
		return { platformMessageId, originKey: ORIGIN, ownerVerified: true, text, threadRef: platformMessageId };
	}

	function build(): OriginRouter {
		return new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: () => undefined, clock, redact }),
			statusProvider: () => "status: ok",
			sentAt: (id) => sentTimes.get(id),
			driverFactory: (_origin, sessionDir) => {
				const driver = new GatedAbortDriver({ holdTurns: true, sessionDir, store: new FakeSessionStore() });
				drivers.push(driver);
				return driver;
			},
		});
	}

	beforeEach(() => {
		dir = tempDir("jabbu-epoch-");
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		drivers = [];
		sentTimes = new Map();
		router = build();
	});

	afterEach(async () => {
		await router?.close();
		store.close();
	});

	test("a row recorded while the abort is in flight stays pending in the new epoch and runs there", async () => {
		const first = msg("first");
		const command = msg("/new-jabbu");
		const late = msg("arrived during the abort");
		sentTimes.set(first.platformMessageId, 10);
		sentTimes.set(command.platformMessageId, 100);
		sentTimes.set(late.platformMessageId, 200);
		await router?.route(first);
		const old = drivers[0];
		if (old === undefined) throw new Error("missing first child");
		old.duringAbort = () => {
			store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: late.platformMessageId,
				textRef: late.text,
				threadRef: late.threadRef,
				injected: false,
			});
		};
		const newing = router?.route(command);
		await old.entered.promise;
		old.gate.resolve();
		await newing;

		expect(store.getOrigin(ORIGIN)?.epoch).toBe(2);
		expect(store.getInbound(late.platformMessageId)?.state).not.toBe("discarded");
		const fresh = drivers[1];
		expect(fresh?.calls.some((call) => call.startsWith("prompt:") && call.includes(late.text))).toBe(true);
	});

	test("web, lane and slash rows with no send time are judged by ingest time and kept; an earlier row is dropped", async () => {
		const first = msg("first");
		const early = msg("!followup early");
		const command = msg("/new-jabbu");
		sentTimes.set(early.platformMessageId, 20);
		sentTimes.set(command.platformMessageId, 500_000);
		await router?.route(first);
		await router?.route(early);
		const unknownSendTime = [
			msg("!followup web", "w_0123456789abcdef:1"),
			msg("!followup lane", "lane:work:steer:1"),
			msg("!followup slash", "slash:300000000000000001:abcdef"),
		];
		for (const row of unknownSendTime) await router?.route(row);
		const old = drivers[0];
		if (old === undefined) throw new Error("missing first child");
		old.gate.resolve();
		await router?.route(command);

		expect(store.getOrigin(ORIGIN)?.epoch).toBe(2);
		expect(store.getInbound(early.platformMessageId)?.state).toBe("discarded");
		for (const row of unknownSendTime) {
			expect(store.getInbound(row.platformMessageId)?.state).not.toBe("discarded");
		}
	});
});
