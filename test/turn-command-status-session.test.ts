import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_ROTATE_MAX_BYTES } from "../src/core/mailbox-cold-resume";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { applyOriginPreset } from "../src/core/presets";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { ColdResumeHarness, MIN, MODEL, msg, ORIGIN, usageEvent } from "./helpers/cold-resume-harness";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

/** A saved session file whose last assistant call, at `at`, left a large cache. */
function saveSession(dir: string, id: string, at: number): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `2026-11-27T00-00-00-000Z_${id}.jsonl`);
	const timestamp = new Date(at).toISOString();
	const usage = { input: 3, output: 5, cacheRead: 159_000, cacheWrite: 1_000, cost: { cacheWrite: 0.006 } };
	const records = [
		{ type: "session", id, timestamp },
		{ type: "message", timestamp, message: { role: "user", content: [{ type: "text", text: "옛 질문" }] } },
		{
			type: "message",
			timestamp,
			message: { role: "assistant", content: [], provider: "anthropic", model: MODEL, usage },
		},
	];
	writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	return file;
}

describe("a session picked with !resume is kept until a model ran in it", () => {
	const LARGE = usageEvent(159_000, 1_000);
	let h: ColdResumeHarness;
	let picked: number | undefined;
	let file: string;
	const epoch = () => h.store.getOrigin(ORIGIN)?.epoch;

	beforeEach(async () => {
		h = new ColdResumeHarness({ tokens: 150_000 });
		h.events = [LARGE];
		await h.turn("첫 질문");
		await h.router.route(msg("!new"));
		file = saveSession(h.sessionDir(ORIGIN, 1), "cafe0001", h.clock.now() - 180 * MIN);
		h.events = [];
		await h.router.route(msg("!resume cafe0001"));
		picked = epoch();
		expect(h.store.getOrigin(ORIGIN)?.sessionFile).toBe(file);
	});

	afterEach(async () => {
		await h.close();
	});

	test("a turn that called no model does not spend the pick", async () => {
		await h.turn("/session info");
		h.clock.advance(61 * MIN);
		h.rebuild({ tokens: 150_000 });

		await h.turn("이어서");

		expect(h.rotated).toHaveLength(0);
		expect(epoch()).toBe(picked);
	});

	test("once a model answered in it, a quiet hour rotates it as before", async () => {
		h.events = [LARGE];
		h.rebuild({ tokens: 150_000 });
		await h.turn("이어서");
		h.clock.advance(61 * MIN);

		await h.turn("또 이어서");

		expect(h.rotated).toHaveLength(1);
	});

	test("the size ceiling still rotates it after a turn that called no model", async () => {
		await h.turn("/session info");
		truncateSync(file, SESSION_ROTATE_MAX_BYTES);

		await h.turn("이어서");

		expect(h.logs("epoch_new").filter((line) => line.includes("reason=session_size"))).toHaveLength(1);
	});
});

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
	/** Set: `switchSession` waits here after `switching` resolved. */
	switchGate: Promise<void> | undefined;
	readonly switching = Promise.withResolvers<void>();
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
				const switchSession = driver.switchSession.bind(driver);
				driver.switchSession = async (path) => {
					this.switching.resolve();
					await this.switchGate;
					return switchSession(path);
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

	/** Recorded in the ledger at once and then handed to the mailbox, as the daemon does with a chat message. */
	arrive(record: InboundRecord): Promise<void> {
		const { platformMessageId, originKey, threadRef, text } = record;
		this.store.recordInbound({ platformMessageId, originKey, threadRef, textRef: text });
		return this.router.mailbox(originKey).resumePending();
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
	/** How often `text` reached omp, as a prompt or steered into a running turn. */
	sends = (text: string): number =>
		this.drivers
			.flatMap((driver) => driver.calls)
			.filter((call) => /^(prompt|steer):/.test(call) && call.includes(text)).length;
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

describe("messages around !resume", () => {
	const saved = () => {
		rig.store.ensureOrigin(CHAT, sessionDirFor(rig.sessionsRoot, CHAT, 1));
		return saveSession(sessionDirFor(rig.sessionsRoot, CHAT, 1), "cafe0001", rig.clock.now());
	};

	test("one sent while the session is opening runs once in it; one sent before the command is dropped with it", async () => {
		const file = saved();
		const gate = Promise.withResolvers<void>();
		rig.switchGate = gate.promise;
		const before = rig.record("명령 전에 보낸 글");
		const resume = rig.record("!resume cafe0001");
		const running = rig.router.route(resume);
		await rig.switching.promise;
		const during = rig.record("여는 중에 보낸 글");
		const routed = [rig.arrive(before), rig.arrive(during)];
		gate.resolve();
		await Promise.all([running, ...routed]);
		await rig.router.mailbox(CHAT).sweepIdle();
		expect(rig.store.getOrigin(CHAT)?.sessionFile).toBe(file);
		expect(rig.state(during)).toBe("dispatched");
		expect(rig.state(before)).toBe("discarded");
		expect(rig.store.getInbound(before.platformMessageId)?.opRef).toBe(`resume:${resume.platformMessageId}`);
		await rig.endTurn();
		expect(rig.sends("명령 전에 보낸 글")).toBe(0);
		expect(rig.sends("여는 중에 보낸 글")).toBe(1);
	});

	test("a session that does not open leaves the epoch and every waiting message as they were", async () => {
		saved();
		const gate = Promise.withResolvers<void>();
		rig.switchGate = gate.promise;
		const epoch = rig.store.getOrigin(CHAT)?.epoch;
		const before = rig.record("명령 전에 보낸 글");
		const running = rig.router.route(rig.record("!resume cafe0001"));
		await rig.switching.promise;
		const during = rig.record("여는 중에 보낸 글");
		const routed = [rig.arrive(before), rig.arrive(during)];
		gate.reject(new OmpDriverError("rpc_error", "cannot open"));
		rig.switchGate = undefined;
		await Promise.all([running, ...routed]);
		await rig.router.mailbox(CHAT).sweepIdle();
		expect(rig.store.getOrigin(CHAT)?.epoch).toBe(epoch);
		await rig.endTurn();
		expect([rig.state(before), rig.state(during)]).not.toContain("discarded");
		expect(rig.sends("명령 전에 보낸 글")).toBe(1);
		expect(rig.sends("여는 중에 보낸 글")).toBe(1);
	});
});
