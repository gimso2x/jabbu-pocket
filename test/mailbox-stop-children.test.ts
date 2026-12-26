import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { NOTHING_TO_STOP_TEXT, OWNER_STOPPED_TEXT, STALE_STOP_TEXT } from "../src/core/mailbox-notices";
import { OriginRouter, openBotStore } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { OmpDriverError, type OmpState } from "../src/omp/driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

/**
 * An omp abort ends only the main run: sub-agents and shell `&` jobs die with the omp process alone. So `!stop` and a
 * lane pause take the child down, and what comes next resumes the same session on a new one.
 */
class ChildDriver extends FakeOmpDriver {
	failAbort = false;
	failStop = false;
	failState = false;
	pendingWork = false;
	stops = 0;
	/** Runs inside the abort call, before it resolves. */
	duringAbort: (() => Promise<void>) | undefined;

	override async abort(): Promise<void> {
		if (this.failAbort) throw new OmpDriverError("rpc_error", "abort timed out");
		if (this.duringAbort === undefined) return super.abort();
		this.calls.push("abort");
		await this.duringAbort();
	}
	override async abortAndClearQueue(): Promise<void> {
		if (this.failAbort) throw new OmpDriverError("rpc_error", "abort timed out");
		if (this.duringAbort === undefined) return super.abortAndClearQueue();
		this.calls.push("abortAndClearQueue");
		await this.duringAbort();
	}
	override async state(): Promise<OmpState> {
		if (this.failState) throw new OmpDriverError("request_timeout", "get_state timed out");
		return { ...(await super.state()), pendingWork: this.pendingWork };
	}
	override async stop(): Promise<void> {
		this.stops += 1;
		if (this.failStop) throw new Error("kill refused");
		await super.stop();
	}
}

describe("mailbox: a stop takes the child's background work down with it", () => {
	const tempDir = useTempDirs();
	const ORIGIN = "discord/dm/200000000000000041";

	let store: Store;
	let router: OriginRouter;
	let drivers: ChildDriver[];
	let logs: string[];
	let held: boolean;
	let sentAt: Map<string, number>;
	let counter = 0;

	beforeEach(() => {
		const dir = tempDir("jabbu-stop-children-");
		const clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock);
		drivers = [];
		logs = [];
		held = false;
		sentAt = new Map();
		const sessions = new FakeSessionStore();
		router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			statusProvider: () => "status",
			isHeld: () => held,
			sentAt: (id) => sentAt.get(id),
			driverFactory: (_origin, sessionDir) => {
				const driver = new ChildDriver({ holdTurns: true, sessionDir, store: sessions });
				drivers.push(driver);
				return driver;
			},
		});
	});

	afterEach(async () => {
		for (const driver of drivers) driver.failStop = false;
		await router.close();
		store.close();
	});

	/** A message sent at `at` (absent: the send time is unknown). */
	function msg(text: string, at?: number): InboundRecord {
		const id = `m${++counter}`;
		if (at !== undefined) sentAt.set(id, at);
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
	}
	const mailbox = () => router.mailbox(ORIGIN);
	const child = (index: number): ChildDriver => {
		const driver = drivers[index];
		if (driver === undefined) throw new Error(`no driver ${index}`);
		return driver;
	};
	const bodies = (): string[] => store.listDeliveries({ originKey: ORIGIN }).map((row) => row.body);
	const prompts = (index: number): string[] =>
		drivers[index]?.calls.filter((call) => call.startsWith("prompt:")).map((call) => call.split("\n").at(-1) ?? "") ??
		[];
	const logged = (event: string): boolean => logs.some((line) => line.includes(`event=${event}`));

	/** Ends the held turn of child `index` normally; resolves once the mailbox settled it. */
	async function finish(index: number): Promise<void> {
		const ended = mailbox().whenTurnEnds();
		child(index).release();
		await ended;
		await mailbox().sweepIdle();
	}
	/** A child whose only turn completed, so no turn runs on it. */
	async function idleChild(at?: number): Promise<ChildDriver> {
		await router.route(msg("일", at));
		await finish(0);
		expect(mailbox().state).toMatchObject({ driverRunning: true, busy: false });
		return child(0);
	}
	/** The next message runs on a second child that resumed the first one's session. */
	async function expectResumedOnNewChild(sessionId: string, text: string): Promise<void> {
		expect(drivers).toHaveLength(2);
		expect(child(0).stops).toBe(1);
		expect(prompts(1)).toEqual([text]);
		expect((await child(1).state()).sessionId).toBe(sessionId);
		expect(store.getOrigin(ORIGIN)?.epoch).toBe(1);
	}

	describe("!stop with a turn running", () => {
		for (const failAbort of [false, true]) {
			const when = failAbort ? "the abort failed" : "the abort worked";
			test(`${when}: the child goes down and the next message resumes the session on a new one`, async () => {
				await router.route(msg("긴 작업"));
				const { sessionId } = await child(0).state();
				child(0).failAbort = failAbort;
				await router.route(msg("!stop"));
				expect(mailbox().state).toMatchObject({ driverRunning: false, busy: false });
				expect(child(0).stops).toBe(1);
				expect(bodies()).toEqual([OWNER_STOPPED_TEXT]);

				await router.route(msg("이어서"));
				await expectResumedOnNewChild(sessionId, "이어서");
			});

			test(`${when}: a waiting message the stop does not cancel runs on the new child`, async () => {
				await router.route(msg("긴 작업", 10));
				const { sessionId } = await child(0).state();
				const late = msg("!followup 나중 일", 300);
				await router.route(late);
				child(0).failAbort = failAbort;
				await router.route(msg("!stop", 200));
				expect(store.getInbound(late.platformMessageId)?.state).toBe("dispatched");
				await expectResumedOnNewChild(sessionId, "나중 일");
			});
		}

		test("a `!model` queued during the stopped turn is applied to the new child", async () => {
			await router.route(msg("긴 작업"));
			await router.route(msg("!model fake/beta"));
			await router.route(msg("!stop"));
			await router.route(msg("이어서"));
			expect(prompts(1)).toEqual(["이어서"]);
			expect((await child(1).state()).model).toBe("fake/beta");
		});
	});

	describe("the turn ends on its own during the abort", () => {
		/** The abort loses the race: the turn completes first and its final is already in when the abort resolves. */
		function completeDuringAbort(driver: ChildDriver): void {
			driver.duringAbort = () => {
				const final = Promise.withResolvers<void>();
				driver.onFinal(() => final.resolve());
				driver.release();
				return final.promise;
			};
		}

		test("no next turn yet: the child goes down, and the waiting message starts on the new one", async () => {
			await router.route(msg("긴 작업", 10));
			await router.route(msg("!followup 나중 일", 300));
			completeDuringAbort(child(0));
			await router.route(msg("!stop", 200));
			await mailbox().sweepIdle(); // the completed final queued behind the stop
			expect(child(0).stops).toBe(1);
			expect(prompts(0)).toEqual(["긴 작업"]);
			expect(prompts(1)).toEqual(["나중 일"]);
			expect(child(1).stops).toBe(0);
			expect(mailbox().state).toMatchObject({ driverRunning: true, busy: true });
			expect(bodies()).toEqual([OWNER_STOPPED_TEXT]);
		});

		test("the next message's turn already runs, so the stop is late: its child is left alone", async () => {
			await router.route(msg("긴 작업", 10));
			await router.route(msg("!followup 나중 일", 300));
			const driver = child(0);
			const ended = mailbox().whenTurnEnds();
			driver.release();
			await ended;
			await router.route(msg("!stop", 200));
			expect(prompts(0)).toEqual(["긴 작업", "나중 일"]);
			expect(driver.stops).toBe(0);
			expect(driver.calls.filter((call) => call.startsWith("abort"))).toEqual([]);
			expect(mailbox().state.busy).toBe(true);
			expect(bodies().at(-1)).toBe(STALE_STOP_TEXT);
		});
	});

	describe("!stop with no turn running", () => {
		for (const [what, prepare] of [
			["background work left", (driver: ChildDriver) => (driver.pendingWork = true)],
			// omp woke itself: a run of its own, with no turn of ours.
			["omp working on its own", (driver: ChildDriver) => driver.prompt("하위 결과")],
		] as const) {
			test(`${what}: the child goes down and the answer says it stopped`, async () => {
				const driver = await idleChild();
				const { sessionId } = await driver.state();
				await prepare(driver);
				await router.route(msg("!stop"));
				expect(driver.stops).toBe(1);
				expect(mailbox().state.driverRunning).toBe(false);
				expect(bodies().at(-1)).toBe(OWNER_STOPPED_TEXT);

				await router.route(msg("이어서"));
				await expectResumedOnNewChild(sessionId, "이어서");
			});
		}

		test("omp reports nothing left: the child still goes down, the answer stays '멈출 작업이 없습니다.'", async () => {
			// After an abort omp reports settled with no pending work while its sub-agents go on: the state cannot tell.
			const driver = await idleChild();
			await router.route(msg("!stop"));
			expect(driver.stops).toBe(1);
			expect(mailbox().state.driverRunning).toBe(false);
			expect(bodies().at(-1)).toBe(NOTHING_TO_STOP_TEXT);
		});

		test("a child that does not answer its state goes down too", async () => {
			const driver = await idleChild();
			driver.failState = true;
			await router.route(msg("!stop"));
			expect(driver.stops).toBe(1);
			expect(mailbox().state.driverRunning).toBe(false);
			expect(logged("owner_stop_state_failed")).toBe(true);
		});

		test("a stop sent before the last turn's first message leaves the child alone", async () => {
			const driver = await idleChild(200);
			driver.pendingWork = true;
			await router.route(msg("!stop", 100));
			expect(driver.stops).toBe(0);
			expect(mailbox().state.driverRunning).toBe(true);
			expect(bodies().at(-1)).toBe(STALE_STOP_TEXT);
		});

		test("a stop sent after the last turn's first message takes the child down", async () => {
			const driver = await idleChild(100);
			await router.route(msg("!stop", 200));
			expect(driver.stops).toBe(1);
		});

		for (const turn of [true, false]) {
			test(`${turn ? "a running turn" : "no turn"}, the child does not stop: the next stop tries it again`, async () => {
				if (turn) await router.route(msg("긴 작업"));
				else await idleChild();
				child(0).failStop = true;
				await router.route(msg("!stop")).catch(() => undefined);
				expect(child(0).stops).toBe(1);
				child(0).failStop = false;
				await router.route(msg("!stop"));
				expect(child(0).stops).toBe(2);
				expect(bodies().at(-1)).toBe(OWNER_STOPPED_TEXT);

				await router.route(msg("!stop"));
				expect(child(0).stops).toBe(2);
				expect(bodies().at(-1)).toBe(NOTHING_TO_STOP_TEXT);
			});
		}

		test("no child at all: only the answer", async () => {
			await router.route(msg("!stop"));
			expect(drivers).toHaveLength(0);
			expect(bodies()).toEqual([NOTHING_TO_STOP_TEXT]);
		});
	});

	describe("pauseTurn", () => {
		for (const failAbort of [false, true]) {
			test(`a running turn, abort ${failAbort ? "failed" : "worked"}: the child goes down, the resume keeps the session`, async () => {
				await router.route(msg("긴 작업"));
				const { sessionId } = await child(0).state();
				child(0).failAbort = failAbort;
				held = true;
				await expect(mailbox().pauseTurn()).resolves.toEqual({ busy: false, settled: true });
				expect(mailbox().state.driverRunning).toBe(false);
				await router.route(msg("이어서"));
				expect(drivers).toHaveLength(1);

				held = false;
				await mailbox().resumePending();
				await expectResumedOnNewChild(sessionId, "이어서");
			});
		}

		test("no turn, background work left: the child goes down", async () => {
			const driver = await idleChild();
			driver.pendingWork = true;
			held = true;
			await expect(mailbox().pauseTurn()).resolves.toEqual({ busy: false, settled: true });
			expect(driver.stops).toBe(1);
			expect(mailbox().state.driverRunning).toBe(false);
		});

		for (const turn of [true, false]) {
			test(`${turn ? "a running turn" : "no turn"}, the child does not stop: unsettled until a repeated pause stops it`, async () => {
				if (turn) await router.route(msg("긴 작업"));
				else await idleChild();
				child(0).failStop = true;
				held = true;
				await expect(mailbox().pauseTurn()).resolves.toEqual({ busy: false, settled: false });
				expect(logged("pause_stop_failed")).toBe(true);
				await expect(mailbox().pauseTurn()).resolves.toEqual({ busy: false, settled: false });
				expect(child(0).stops).toBe(2);
				child(0).failStop = false;
				await expect(mailbox().pauseTurn()).resolves.toEqual({ busy: false, settled: true });
				expect(child(0).stops).toBe(3);
			});
		}
	});
});
