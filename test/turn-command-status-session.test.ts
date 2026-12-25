import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { applyOriginPreset } from "../src/core/presets";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

const CHAT = "discord/dm/200000000000000001";

/** A router with held turns over a real ledger; `boot()` again stands in for a restart. */
class Rig {
	readonly dir = mkdtempSync(join(tmpdir(), "jabbu-queued-model-"));
	readonly clock = new FakeClock(1_800_000_000_000);
	readonly store: Store = openBotStore(join(this.dir, "jabbu.db"), this.clock);
	readonly sessions = new FakeSessionStore();
	readonly sessionsRoot = join(this.dir, "sessions");
	readonly drivers: FakeOmpDriver[] = [];
	readonly warnings: Array<{ threadRef: string; text: string }> = [];
	readonly refused = new Set<string>();
	/** Called with the quota-judged model; a reason holds the turn. */
	quota: () => string | undefined = () => undefined;
	router!: OriginRouter;
	#seq = 0;

	constructor() {
		this.boot();
	}

	boot(): void {
		this.router = new OriginRouter({
			timezone: "Asia/Seoul",
			store: this.store,
			clock: this.clock,
			sessionsRoot: this.sessionsRoot,
			log: createLogger({ sink: () => {}, clock: this.clock, redact }),
			statusProvider: () => "status: ok",
			presets: () => ({ alpha: { model: "fake/alpha" } }),
			quotaHoldReason: () => this.quota(),
			onTurnWarning: ({ threadRef, text }) => this.warnings.push({ threadRef, text }),
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: this.sessions, holdTurns: true });
				const setModel = driver.setModel.bind(driver);
				driver.setModel = async (model) => {
					if (this.refused.has(model)) throw new OmpDriverError("rpc_error", `No API key for ${model}`);
					return setModel(model);
				};
				this.drivers.push(driver);
				return driver;
			},
		});
	}

	record(text: string, over: Partial<InboundRecord> = {}): InboundRecord {
		this.#seq += 1;
		this.clock.advance(1_000);
		const id = `200000000000000001:${700_000_000_000_000_000n + BigInt(this.#seq) * (1n << 32n)}`;
		return { platformMessageId: id, originKey: CHAT, ownerVerified: true, text, threadRef: id, ...over };
	}

	async say(text: string): Promise<InboundRecord> {
		const record = this.record(text);
		await this.router.route(record);
		return record;
	}

	async answer(text: string): Promise<string> {
		const { threadRef } = await this.say(text);
		return this.store
			.listDeliveries({ originKey: CHAT })
			.filter((delivery) => delivery.threadRef === threadRef)
			.map((delivery) => delivery.body)
			.join("\n");
	}

	/** Ends the running turn and what the mailbox does behind it. */
	async endTurn(): Promise<void> {
		const driver = this.driver();
		const { promise, resolve } = Promise.withResolvers<void>();
		const off = driver.onFinal(() => {
			off();
			resolve();
		});
		driver.release();
		await promise;
		await this.router.mailbox(CHAT).sweepIdle();
	}

	/** The process dies with a turn running; the next one settles that row, then starts. */
	async restart(): Promise<void> {
		await this.router.close();
		for (const row of this.store.listInbound({ originKey: CHAT, state: "dispatched" }))
			this.store.discard(row.platformMessageId, "stop:recovery");
		this.boot();
	}

	driver(): FakeOmpDriver {
		const driver = this.drivers.at(-1);
		if (driver === undefined) throw new Error("no driver");
		return driver;
	}

	pin = (): string | null | undefined => this.store.getOrigin(CHAT)?.model;
	state = (record: InboundRecord): string | undefined => this.store.getInbound(record.platformMessageId)?.state;
	models = (): string[] =>
		this.drivers.flatMap((driver) => driver.calls).filter((call) => call.startsWith("setModel:"));

	async close(): Promise<void> {
		await this.router.close();
		this.store.close();
		rmSync(this.dir, { recursive: true, force: true });
	}
}

let rig: Rig;
beforeEach(() => {
	rig = new Rig();
});
afterEach(async () => {
	await rig.close();
});

describe("a !model chosen while a turn runs", () => {
	test("becomes the pin only when the child took it, at the turn's end", async () => {
		await rig.say("긴 작업");
		expect(await rig.answer("!model beta")).toContain("작업이 끝나면 모델을 fake/beta");
		expect(rig.pin()).toBeNull();
		await rig.endTurn();
		expect(rig.pin()).toBe("fake/beta");
		const next = await rig.say("다음 작업");
		expect(rig.state(next)).toBe("dispatched");
		expect(rig.models()).toEqual(["setModel:fake/beta"]);
		expect(rig.warnings).toEqual([]);
	});

	test("over an older pin it is applied once, and neither holds the next turn nor falls back to the old pin", async () => {
		await rig.say("준비");
		await rig.endTurn();
		await rig.answer("!model alpha");
		await rig.say("긴 작업");
		await rig.answer("!model beta");
		expect(rig.pin()).toBe("fake/alpha");
		await rig.endTurn();
		const next = await rig.say("다음 작업");
		expect(rig.state(next)).toBe("dispatched");
		expect(rig.pin()).toBe("fake/beta");
		expect(rig.models()).toEqual(["setModel:fake/alpha", "setModel:fake/beta"]);
		expect(rig.warnings).toEqual([]);
	});

	test("survives a restart before it was applied and goes to the next child once", async () => {
		await rig.say("긴 작업");
		await rig.answer("!model beta");
		await rig.restart();
		expect(rig.pin()).toBeNull();
		const next = await rig.say("다음 작업");
		expect(rig.state(next)).toBe("dispatched");
		expect((await rig.driver().state()).model).toBe("fake/beta");
		expect(rig.pin()).toBe("fake/beta");
		await rig.endTurn();
		await rig.say("그다음 작업");
		expect(rig.models()).toEqual(["setModel:fake/beta"]);
	});

	test("survives a !new before it was applied", async () => {
		await rig.say("긴 작업");
		await rig.answer("!model beta");
		await rig.answer("!new");
		const next = await rig.say("새 대화");
		expect(rig.state(next)).toBe("dispatched");
		expect((await rig.driver().state()).model).toBe("fake/beta");
		expect(rig.pin()).toBe("fake/beta");
	});

	test("refused: the thread is told why, and the old pin goes on", async () => {
		await rig.say("준비");
		await rig.endTurn();
		await rig.answer("!model alpha");
		await rig.say("긴 작업");
		rig.refused.add("fake/beta");
		const command = await rig.say("!model beta");
		await rig.endTurn();
		expect(rig.warnings).toHaveLength(1);
		expect(rig.warnings[0]?.threadRef).toBe(command.threadRef);
		expect(rig.warnings[0]?.text).toContain("fake/beta(으)로 바꾸지 못했습니다");
		expect(rig.warnings[0]?.text).toContain("No API key for fake/beta");
		expect(rig.pin()).toBe("fake/alpha");
		const next = await rig.say("다음 작업");
		expect(rig.state(next)).toBe("dispatched");
		expect((await rig.driver().state()).model).toBe("fake/alpha");
		expect(rig.warnings).toHaveLength(1);
	});

	test("refused by the next process's child: same notice, and the message still runs", async () => {
		await rig.say("긴 작업");
		await rig.answer("!model beta");
		await rig.restart();
		rig.refused.add("fake/beta");
		const next = await rig.say("다음 작업");
		expect(rig.state(next)).toBe("dispatched");
		expect(rig.pin()).toBeNull();
		expect(rig.warnings).toHaveLength(1);
	});

	test.each([
		["a preset", () => applyOriginPreset(rig.store, CHAT, { kind: "preset", name: "alpha" })],
		["another !model", () => rig.answer("!model alpha")],
	])("%s chosen later while idle wins over it", async (_name, choose) => {
		await rig.say("긴 작업");
		await rig.answer("!model beta");
		await rig.restart();
		await choose();
		const next = await rig.say("다음 작업");
		expect(rig.state(next)).toBe("dispatched");
		expect((await rig.driver().state()).model).toBe("fake/alpha");
		expect(rig.models()).not.toContain("setModel:fake/beta");
	});

	test("leaves the old provider's quota hold after a restart; without a choice the hold stays", async () => {
		await rig.say("긴 작업");
		await rig.answer("!model beta");
		await rig.restart();
		rig.quota = () => (rig.pin() === "fake/beta" ? undefined : "한도");
		const next = await rig.say("다음 작업");
		expect(rig.state(next)).toBe("dispatched");
		expect(rig.pin()).toBe("fake/beta");
		await rig.endTurn();
		rig.quota = () => "한도";
		expect(rig.state(await rig.say("또 다음"))).toBe("pending");
	});
});
