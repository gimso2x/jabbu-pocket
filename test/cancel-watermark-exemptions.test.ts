import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { OriginMailbox } from "../src/core/mailbox";
import { readCancelWatermark } from "../src/core/mailbox-stop";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { discordSentAt } from "../src/discord/backfill";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();
const CHANNEL = "200000000000000021";
const ORIGIN = `discord/dm/${CHANNEL}`;
const PEER = "100000000000000077";
/** A platform message id whose send time grows with `n`. */
const idOf = (n: number): string => `${CHANNEL}:${740_000_000_000_000_000n + BigInt(n)}`;

const rigs: Rig[] = [];
afterEach(async () => {
	for (const rig of rigs.splice(0)) await rig.close();
});

/** One origin's mailbox over a real store; `restart` replaces the mailbox, so only the store remembers. */
class Rig {
	readonly #dir = tempDir("jabbu-cancel-exempt-");
	readonly #clock = new FakeClock();
	readonly store: Store = openBotStore(join(this.#dir, "jabbu.db"), this.#clock);
	readonly #sessions = new FakeSessionStore();
	readonly #drivers: FakeOmpDriver[] = [];
	#mailbox = this.#open();
	/** New turns wait (a provider quota hold): pending rows stay pending. */
	held = false;
	frozen = false;
	steerFails = false;

	constructor() {
		rigs.push(this);
	}

	#open(): OriginMailbox {
		return new OriginMailbox({
			timezone: "Asia/Seoul",
			originKey: ORIGIN,
			store: this.store,
			clock: this.#clock,
			log: createLogger({ sink: () => undefined, clock: this.#clock, redact }),
			statusProvider: () => "ok",
			sentAt: discordSentAt,
			isFrozen: () => this.frozen,
			quotaHoldReason: () => (this.held ? "한도 대기" : undefined),
			sessionDirFor: (key, epoch) => sessionDirFor(join(this.#dir, "sessions"), key, epoch),
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ holdTurns: true, sessionDir, store: this.#sessions });
				const steer = driver.steer.bind(driver);
				driver.steer = async (text) => {
					if (this.steerFails) throw new Error("pipe broke");
					return steer(text);
				};
				this.#drivers.push(driver);
				return driver;
			},
		});
	}

	/** The owner sends `text` at moment `n`; calls may come out of send order, like a backfill. */
	async say(n: number, text: string): Promise<void> {
		const id = idOf(n);
		await this.#mailbox.enqueue({ platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id });
	}

	/** An autonomous row recorded the way the daemon records it: a peer bot's request or an automatic report. */
	async autonomous(n: number, text: string, kind: "peer" | "auto"): Promise<void> {
		this.store.ensureOrigin(ORIGIN, sessionDirFor(join(this.#dir, "sessions"), ORIGIN, 1));
		this.store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: idOf(n),
			textRef: kind === "auto" ? `[자동 후속] 작업 끝남: ${text}` : text,
			threadRef: idOf(n),
			...(kind === "auto" ? { injected: true } : { peerUserId: PEER }),
		});
		await this.resume();
	}

	resume(): Promise<void> {
		return this.#mailbox.resumePending();
	}

	async release(): Promise<void> {
		for (const driver of this.#drivers) driver.release();
		await this.#mailbox.whenTurnEnds();
		await this.resume();
	}

	async restart(): Promise<void> {
		await this.#mailbox.close();
		this.#mailbox = this.#open();
	}

	/** How many times the model was given `text`. */
	sent(text: string): number {
		return this.#drivers.flatMap((driver) => driver.calls).filter((call) => call.includes(text)).length;
	}

	state(n: number): string | undefined {
		return this.store.getInbound(idOf(n))?.state;
	}

	/** State of the `cut-` row that resumes the turn of moment `n`. */
	resumeState(n: number): string | undefined {
		return this.store.getInbound(`cut-${idOf(n)}`)?.state;
	}

	/** The daemon restarts during the turn of moment `n`: that row is closed and a `cut-` row resumes it, like boot recovery. */
	async cutByRestart(n: number): Promise<void> {
		const row = this.store.getInbound(idOf(n));
		if (row?.state !== "dispatched" || row.opRef === null) throw new Error(`moment ${n} has no running turn`);
		await this.restart();
		this.store.recordContinuation({
			originKey: ORIGIN,
			opRef: row.opRef,
			threadRef: row.threadRef,
			notice: "restarted",
			platformMessageId: `cut-${row.platformMessageId}`,
			textRef: "resume-text",
			peerUserId: row.peerUserId,
			injected: row.injected,
		});
	}

	async close(): Promise<void> {
		for (const driver of this.#drivers) driver.release();
		await this.#mailbox.close();
		this.store.close();
	}
}

/** A row whose delivery is uncertain: `uncertain-text`, sent at moment 2, its steer into the turn of moment 1 failed. */
async function uncertainRig(): Promise<Rig> {
	const rig = new Rig();
	await rig.say(1, "first");
	rig.steerFails = true;
	await rig.say(2, "uncertain-text");
	expect(rig.state(2)).toBe("uncertain");
	rig.steerFails = false;
	return rig;
}

describe("!queue retry against !stop and !new", () => {
	test.each(["!stop", "!new"])("%s, then retry: the row goes out once", async (cancel) => {
		const rig = await uncertainRig();
		await rig.say(3, cancel);
		await rig.say(4, "!queue retry 1");
		expect(rig.sent("uncertain-text")).toBe(1);
		expect(rig.state(2)).toBe("dispatched");
		await rig.release();
		expect(rig.sent("uncertain-text")).toBe(1);
	});

	test.each(["!stop", "!new"])("%s, retry, restart before it went out: still sent, once", async (cancel) => {
		const rig = await uncertainRig();
		await rig.say(3, cancel);
		rig.held = true;
		await rig.say(4, "!queue retry 1");
		expect(rig.state(2)).toBe("pending");
		await rig.restart();
		rig.held = false;
		await rig.resume();
		await rig.release();
		expect(rig.sent("uncertain-text")).toBe(1);
	});

	test.each(["!stop", "!new"])("a %s sent after the retry cancels that row too", async (cancel) => {
		const rig = await uncertainRig();
		await rig.say(3, "!stop");
		rig.held = true;
		await rig.say(4, "!queue retry 1");
		await rig.say(5, cancel);
		expect(rig.state(2)).toBe("discarded");
		rig.held = false;
		await rig.restart();
		await rig.resume();
		expect(rig.sent("uncertain-text")).toBe(0);
	});

	describe.each([true, false])("with an earlier !stop: %s", (stopped) => {
		test.each(["!stop", "!new"])("a %s sent before the retry but read after it spares the row", async (cancel) => {
			const rig = await uncertainRig();
			if (stopped) await rig.say(3, "!stop");
			rig.held = true;
			await rig.say(6, "!queue retry 1");
			await rig.say(5, cancel);
			expect(rig.state(2)).toBe("pending");
			await rig.restart();
			rig.held = false;
			await rig.resume();
			await rig.release();
			expect(rig.sent("uncertain-text")).toBe(1);
		});
	});

	test("only the retried row is spared: a late row from before the !stop is still cancelled", async () => {
		const rig = await uncertainRig();
		await rig.say(4, "!stop");
		await rig.say(5, "!queue retry 1");
		await rig.say(3, "late-text");
		expect(rig.state(3)).toBe("discarded");
		expect(rig.sent("late-text")).toBe(0);
		expect(rig.sent("uncertain-text")).toBe(1);
	});

	test("a retried row cut by a restart keeps its exemption when it is resumed", async () => {
		const rig = await uncertainRig();
		await rig.say(3, "!stop");
		await rig.say(4, "!queue retry 1");
		await rig.restart();
		rig.store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: `cut-${idOf(2)}`,
			textRef: "resume-text",
			threadRef: idOf(2),
		});
		await rig.resume();
		expect(rig.sent("resume-text")).toBe(1);
	});
});

const CANCELS = ["!stop", "!new"] as const;

/** `uncertain-text` (moment 2) was retried at moment 6 and its turn runs; with `stopped`, after a `!stop` of moment 3. */
async function retriedTurnRig(stopped: boolean): Promise<Rig> {
	const rig = await uncertainRig();
	if (stopped) await rig.say(3, "!stop");
	else await rig.release();
	await rig.say(6, "!queue retry 1");
	expect(rig.state(2)).toBe("dispatched");
	expect(rig.sent("uncertain-text")).toBe(1);
	return rig;
}

describe.each(CANCELS)("a late %s against the running turn of a retried row", (cancel) => {
	describe.each([true, false])("with an earlier !stop: %s", (stopped) => {
		test("sent before the retry: the turn goes on in its session", async () => {
			const rig = await retriedTurnRig(stopped);
			const epoch = rig.store.getOrigin(ORIGIN)?.epoch;
			await rig.say(5, cancel);
			expect(rig.state(2)).toBe("dispatched");
			expect(rig.store.getOrigin(ORIGIN)?.epoch).toBe(epoch);
			await rig.release();
			expect(rig.state(2)).toBe("answered");
			expect(rig.sent("uncertain-text")).toBe(1);
		});

		test("sent after the retry: the turn is cancelled", async () => {
			const rig = await retriedTurnRig(stopped);
			await rig.say(7, cancel);
			expect(rig.state(2)).toBe("discarded");
		});
	});
});

describe.each(CANCELS)("a late %s against a retried row resumed after a restart", (cancel) => {
	describe.each([true, false])("with an earlier !stop: %s", (stopped) => {
		test("waiting, sent before the retry: the resume row runs once", async () => {
			const rig = await retriedTurnRig(stopped);
			rig.held = true;
			await rig.cutByRestart(2);
			await rig.say(5, cancel);
			expect(rig.resumeState(2)).toBe("pending");
			await rig.restart();
			rig.held = false;
			await rig.resume();
			await rig.release();
			expect(rig.resumeState(2)).toBe("answered");
			expect(rig.sent("resume-text")).toBe(1);
		});

		test("waiting, sent after the retry: the resume row is cancelled", async () => {
			const rig = await retriedTurnRig(stopped);
			rig.held = true;
			await rig.cutByRestart(2);
			await rig.say(7, cancel);
			expect(rig.resumeState(2)).toBe("discarded");
			rig.held = false;
			await rig.resume();
			expect(rig.sent("resume-text")).toBe(0);
		});

		test("running, sent before the retry: the resumed turn goes on", async () => {
			const rig = await retriedTurnRig(stopped);
			await rig.cutByRestart(2);
			await rig.resume();
			await rig.say(5, cancel);
			expect(rig.resumeState(2)).toBe("dispatched");
			await rig.release();
			expect(rig.resumeState(2)).toBe("answered");
			expect(rig.sent("resume-text")).toBe(1);
		});

		test("running, sent after the retry: the resumed turn is cancelled", async () => {
			const rig = await retriedTurnRig(stopped);
			await rig.cutByRestart(2);
			await rig.resume();
			await rig.say(7, cancel);
			expect(rig.resumeState(2)).toBe("discarded");
		});
	});
});

/** The turn of moment 2 was cut by a restart and the delivery of its `cut-` resume row is uncertain. */
async function uncertainResumeRig(): Promise<Rig> {
	const rig = new Rig();
	await rig.say(2, "cut-text");
	await rig.cutByRestart(2);
	rig.store.markUncertain(`cut-${idOf(2)}`, "send_interrupted");
	return rig;
}

describe.each(CANCELS)("!queue retry of a resume row against %s", (cancel) => {
	test("sent before the retry: the row runs once", async () => {
		const rig = await uncertainResumeRig();
		await rig.say(3, cancel);
		await rig.say(4, "!queue retry 1");
		expect(rig.resumeState(2)).toBe("dispatched");
		await rig.release();
		expect(rig.sent("resume-text")).toBe(1);
	});

	test("sent before the retry but read after it: the row runs once", async () => {
		const rig = await uncertainResumeRig();
		rig.held = true;
		await rig.say(4, "!queue retry 1");
		await rig.say(3, cancel);
		expect(rig.resumeState(2)).toBe("pending");
		await rig.restart();
		rig.held = false;
		await rig.resume();
		await rig.release();
		expect(rig.sent("resume-text")).toBe(1);
	});

	test("sent after the retry: the row is cancelled", async () => {
		const rig = await uncertainResumeRig();
		rig.held = true;
		await rig.say(4, "!queue retry 1");
		await rig.say(5, cancel);
		expect(rig.resumeState(2)).toBe("discarded");
	});

	test("an exemption stored under the cut- id is still honoured", async () => {
		const rig = await uncertainResumeRig();
		const id = `cut-${idOf(2)}`;
		const stored = { id: idOf(3), opRef: "stop:x", exempt: [{ id, retryId: idOf(6) }] };
		rig.store.setCursor(`cancel:${ORIGIN}`, JSON.stringify(stored));
		rig.store.retryUncertain(id);
		rig.held = true;
		await rig.say(5, cancel);
		expect(rig.resumeState(2)).toBe("pending");
		rig.held = false;
		await rig.resume();
		expect(rig.sent("resume-text")).toBe(1);
	});
});

test("retrying another row keeps the exemption of a waiting resume row", async () => {
	const rig = await retriedTurnRig(true);
	rig.held = true;
	await rig.cutByRestart(2);
	await rig.say(4, "other-text");
	rig.store.markUncertain(idOf(4), "send_interrupted");
	await rig.say(8, "!queue retry 2");
	expect(rig.state(4)).toBe("pending");
	await rig.say(5, "!stop");
	expect(rig.resumeState(2)).toBe("pending");
	expect(rig.state(4)).toBe("pending");
	rig.held = false;
	await rig.resume();
	expect(rig.sent("resume-text")).toBe(1);
});

test("a resume row the freeze holds outlives a !stop like the row it resumes", async () => {
	const rig = new Rig();
	await rig.autonomous(1, "peer-text", "peer");
	rig.frozen = true;
	await rig.cutByRestart(1);
	await rig.say(2, "!stop");
	expect(rig.resumeState(1)).toBe("pending");
	rig.frozen = false;
	await rig.resume();
	expect(rig.sent("resume-text")).toBe(1);
});

describe("!stop against rows a freeze holds", () => {
	describe.each(["peer", "auto"] as const)("%s row", (kind) => {
		test.each([false, true])("frozen, !stop, lifted: it runs once (restart between: %s)", async (restart) => {
			const rig = new Rig();
			rig.frozen = true;
			await rig.autonomous(1, "frozen-text", kind);
			await rig.say(2, "!stop");
			expect(rig.state(1)).toBe("pending");
			if (restart) await rig.restart();
			rig.frozen = false;
			await rig.resume();
			await rig.release();
			expect(rig.sent("frozen-text")).toBe(1);
		});

		test("a second !stop during the same freeze spares it again", async () => {
			const rig = new Rig();
			rig.frozen = true;
			await rig.autonomous(1, "frozen-text", kind);
			await rig.say(2, "!stop");
			await rig.say(3, "!stop");
			rig.frozen = false;
			await rig.resume();
			expect(rig.sent("frozen-text")).toBe(1);
		});

		test("a !stop after the freeze lifted cancels it while it still waits", async () => {
			const rig = new Rig();
			rig.frozen = true;
			await rig.autonomous(1, "frozen-text", kind);
			await rig.say(2, "!stop");
			rig.held = true;
			rig.frozen = false;
			await rig.say(3, "!stop");
			expect(rig.state(1)).toBe("discarded");
			rig.held = false;
			await rig.resume();
			expect(rig.sent("frozen-text")).toBe(0);
		});

		test("not frozen: a row waiting behind a turn is cancelled as before", async () => {
			const rig = new Rig();
			await rig.say(1, "first");
			await rig.autonomous(2, "waiting-text", kind);
			await rig.say(3, "!stop");
			expect(rig.state(2)).toBe("discarded");
			rig.frozen = true;
			await rig.resume();
			rig.frozen = false;
			await rig.release();
			expect(rig.sent("waiting-text")).toBe(0);
		});

		test("!new still drops it", async () => {
			const rig = new Rig();
			rig.frozen = true;
			await rig.autonomous(1, "frozen-text", kind);
			await rig.say(2, "!new");
			rig.frozen = false;
			await rig.resume();
			expect(rig.state(1)).toBe("discarded");
			expect(rig.sent("frozen-text")).toBe(0);
		});
	});

	test("an owner row waiting during the freeze is cancelled, the frozen row is not", async () => {
		const rig = new Rig();
		rig.frozen = true;
		rig.held = true;
		await rig.autonomous(1, "frozen-text", "peer");
		await rig.say(2, "owner-text");
		await rig.say(3, "!stop");
		expect(rig.state(2)).toBe("discarded");
		rig.frozen = false;
		rig.held = false;
		await rig.resume();
		await rig.release();
		expect(rig.sent("owner-text")).toBe(0);
		expect(rig.sent("frozen-text")).toBe(1);
	});

	test("a frozen row and a retried row survive the same !stop independently", async () => {
		const rig = await uncertainRig();
		rig.frozen = true;
		await rig.autonomous(3, "frozen-text", "peer");
		await rig.say(4, "!stop");
		await rig.say(5, "!queue retry 1");
		expect(rig.sent("uncertain-text")).toBe(1);
		rig.frozen = false;
		await rig.release();
		expect(rig.sent("frozen-text")).toBe(1);
		expect(rig.sent("uncertain-text")).toBe(1);
	});
});

test("malformed exemptions in the stored watermark are ignored, the watermark itself stays", () => {
	const rig = new Rig();
	rig.store.setCursor(
		`cancel:${ORIGIN}`,
		JSON.stringify({ id: idOf(3), opRef: "stop:x", exempt: [1, null, { id: 2 }] }),
	);
	expect(readCancelWatermark(rig.store, ORIGIN)).toEqual({ id: idOf(3), opRef: "stop:x" });
});
