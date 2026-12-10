import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { COMPACTION_BARRIER_STALE_MS, PreCompactionBarrier } from "../src/core/mailbox-compaction-barrier";
import { COMPACTION_FAILED_REFRESH_MAX } from "../src/core/mailbox-stall";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { type InboundRecord, STALL_MS } from "../src/core/types";
import { createLogger } from "../src/log";
import type { OmpEvent } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

const ORIGIN = "discord/dm/200000000000000001";
const RESULT = { summary: "요약", tokensBefore: 120_000 };

describe("PreCompactionBarrier.observeEvent: omp's compaction events", () => {
	const observe = (event: OmpEvent): { compacting: boolean | undefined; marked: number } => {
		let marked = 0;
		const compacting = new PreCompactionBarrier().observeEvent(event, () => {
			marked += 1;
		});
		return { compacting, marked };
	};

	test('a start turns "compacting" on, an end turns it off, anything else leaves it', () => {
		expect(observe({ type: "auto_compaction_start", reason: "threshold", action: "context-full" })).toEqual({
			compacting: true,
			marked: 0,
		});
		expect(observe({ type: "manual_compaction_start" })).toEqual({ compacting: true, marked: 0 });
		expect(observe({ type: "manual_compaction_end" })).toEqual({ compacting: false, marked: 0 });
		expect(observe({ type: "turn_end" })).toEqual({ compacting: undefined, marked: 0 });
	});

	test("an end with a result marks the cache compacted", () => {
		expect(observe({ type: "auto_compaction_end", action: "context-full", result: RESULT, aborted: false })).toEqual({
			compacting: false,
			marked: 1,
		});
	});

	test('an aborted, skipped or failed end turns "compacting" off but marks nothing', () => {
		const ends: OmpEvent[] = [
			{ type: "auto_compaction_end", aborted: true, willRetry: false },
			{ type: "auto_compaction_end", aborted: false, skipped: true, willRetry: false },
			{ type: "auto_compaction_end", aborted: false, willRetry: false, errorMessage: "trying the next method" },
			{ type: "auto_compaction_end", result: RESULT, aborted: true },
			// A `skipped` end never counts as a success even when it carries a `result`.
			{ type: "auto_compaction_end", aborted: false, skipped: true, willRetry: false, result: RESULT },
		];
		for (const end of ends) expect(observe(end)).toEqual({ compacting: false, marked: 0 });
	});
});

describe("mailbox with a fake omp child: compaction events", () => {
	const usage = (cacheRead: number, cacheWrite: number): OmpEvent => ({
		type: "message_end",
		message: {
			role: "assistant",
			content: [],
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage: { input: 3, output: 5, cacheRead, cacheWrite, cost: { cacheWrite: cacheWrite * 6.25e-6 } },
		},
	});
	let dir: string;
	let store: Store;
	let router: OriginRouter;
	let lines: string[];
	let events: OmpEvent[];
	let clock: FakeClock;
	let driver: FakeOmpDriver | undefined;
	let drivers: FakeOmpDriver[];
	let seq = 0;

	beforeEach(() => {
		dir = tempDir("jabbu-compaction-events-");
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		const sessions = new FakeSessionStore();
		lines = [];
		events = [];
		driver = undefined;
		drivers = [];
		router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			statusProvider: () => "status",
			driverFactory: (_origin, sessionDir) => {
				driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true, events });
				drivers.push(driver);
				return driver;
			},
		});
	});

	afterEach(async () => {
		await router.close();
		store.close();
	});

	/** One finished turn whose model calls report `turnEvents`. */
	async function turn(turnEvents: OmpEvent[]): Promise<void> {
		events.splice(0, events.length, ...turnEvents);
		const id = `ce-${++seq}`;
		const record: InboundRecord = {
			platformMessageId: id,
			originKey: ORIGIN,
			ownerVerified: true,
			text: id,
			threadRef: `t-${id}`,
		};
		await router.route(record);
		const current = driver;
		if (current === undefined) throw new Error("no driver");
		const seen = Promise.withResolvers<void>();
		const off = current.onFinal(() => {
			off();
			seen.resolve();
		});
		current.release();
		await seen.promise;
		await router.mailbox(ORIGIN).sweepIdle(); // runs behind the final handler on the actor's chain
	}

	describe("a compaction that omp reports explains the next prompt cache miss", () => {
		const missReasons = (): string[] =>
			lines.filter((line) => line.includes("event=cache_miss")).map((line) => /reason=(\S+)/.exec(line)?.[1] ?? "");

		test("a compaction with a result before the miss logs reason=compaction", async () => {
			await turn([usage(300_000, 30_000)]);
			expect(missReasons()).toEqual([]);
			await turn([
				{ type: "auto_compaction_start", reason: "threshold", action: "context-full" },
				{ type: "auto_compaction_end", action: "context-full", result: RESULT, aborted: false, willRetry: false },
				usage(0, 30_000),
			]);
			expect(missReasons()).toEqual(["compaction"]);
		});

		test("an aborted, skipped or failed compaction does not explain the miss", async () => {
			await turn([usage(300_000, 30_000)]);
			await turn([
				{ type: "auto_compaction_start", reason: "threshold", action: "context-full" },
				{ type: "auto_compaction_end", action: "context-full", aborted: true, willRetry: false },
				{ type: "auto_compaction_start", reason: "threshold", action: "context-full" },
				{ type: "auto_compaction_end", action: "context-full", aborted: false, skipped: true, willRetry: false },
				{ type: "auto_compaction_start", reason: "threshold", action: "context-full" },
				{ type: "auto_compaction_end", action: "context-full", aborted: false, willRetry: false, errorMessage: "x" },
				{ type: "auto_compaction_start", reason: "threshold", action: "context-full" },
				{
					type: "auto_compaction_end",
					action: "context-full",
					aborted: false,
					skipped: true,
					willRetry: false,
					result: RESULT,
				},
				// Nothing was compacted: the whole 330k context is written again, so no shrink explains it either.
				usage(0, 330_000),
			]);
			expect(missReasons()).toEqual(["unexplained"]);
		});
	});

	describe("the pre-compaction barrier while omp compacts on its own", () => {
		const AUTO_START: OmpEvent = { type: "auto_compaction_start", reason: "threshold", action: "context-full" };
		const FAILED_END: OmpEvent = { type: "auto_compaction_end", aborted: false, willRetry: false, errorMessage: "x" };
		const compactCalls = (d: FakeOmpDriver | undefined): number => d?.calls.filter((c) => c === "compact").length ?? 0;
		const logged = (event: string): number => lines.filter((line) => line.includes(`event=${event}`)).length;

		/** Starts one turn on the lane; the child holds it until `finishTurn`. */
		async function startTurn(): Promise<FakeOmpDriver> {
			const id = `bar-${++seq}`;
			await router.route({
				platformMessageId: id,
				originKey: ORIGIN,
				ownerVerified: true,
				text: id,
				threadRef: `t-${id}`,
			});
			const current = driver;
			if (current === undefined) throw new Error("no driver");
			return current;
		}

		async function finishTurn(): Promise<void> {
			const current = driver;
			if (current === undefined) throw new Error("no driver");
			const seen = Promise.withResolvers<void>();
			const off = current.onFinal(() => {
				off();
				seen.resolve();
			});
			current.release();
			await seen.promise;
			await router.mailbox(ORIGIN).sweepIdle();
		}

		/** Turn 1 (no barrier yet) with omp's auto-compaction started in it and the barrier armed, then finished. */
		async function armedWhileAutoCompacting(): Promise<FakeOmpDriver> {
			const first = await startTurn();
			expect(router.mailbox(ORIGIN).requestPreCompaction("threshold").queued).toBe(true);
			first.emitTestEvent(AUTO_START);
			await finishTurn();
			return first;
		}

		const ENDS: Array<[string, OmpEvent]> = [
			["aborted", { type: "auto_compaction_end", aborted: true, willRetry: false }],
			["skipped", { type: "auto_compaction_end", aborted: false, skipped: true, willRetry: false }],
			["errorMessage only", FAILED_END],
			// A `skipped` end with a `result` still did nothing: the barrier is not consumed by it.
			[
				"skipped with a result",
				{ type: "auto_compaction_end", aborted: false, skipped: true, willRetry: false, result: RESULT },
			],
		];

		for (const [label, end] of ENDS) {
			test(`a barrier passed over during auto-compaction still runs after it ended ${label}`, async () => {
				const first = await armedWhileAutoCompacting();
				await startTurn();
				expect(logged("compaction_barrier_skipped_auto")).toBe(1);
				expect(compactCalls(first)).toBe(0);
				first.emitTestEvent(end);
				await finishTurn();
				await startTurn();
				expect(compactCalls(first)).toBe(1);
				expect(logged("compaction_barrier_done")).toBe(1);
				expect(logged("compaction_barrier_skipped_auto")).toBe(1);
				await finishTurn();
			});
		}

		test("a barrier passed over during auto-compaction is consumed by an end with a result", async () => {
			const first = await armedWhileAutoCompacting();
			await startTurn();
			expect(logged("compaction_barrier_skipped_auto")).toBe(1);
			first.emitTestEvent({ type: "auto_compaction_end", result: RESULT, aborted: false, willRetry: false });
			await finishTurn();
			await startTurn();
			expect(compactCalls(first)).toBe(0);
			expect(logged("compaction_barrier_skipped_auto")).toBe(1);
			await finishTurn();
		});

		test("a compacting flag whose end never came holds the barrier for two turn starts, then it runs", async () => {
			const first = await armedWhileAutoCompacting();
			for (const expected of [1, 2]) {
				await startTurn();
				expect(logged("compaction_barrier_skipped_auto")).toBe(expected);
				expect(compactCalls(first)).toBe(0);
				await finishTurn();
			}
			// The end never came and the start is now stale, so the barrier force-runs.
			clock.advance(COMPACTION_BARRIER_STALE_MS + 1);
			await startTurn();
			expect(logged("compaction_barrier_skipped_auto")).toBe(2);
			expect(compactCalls(first)).toBe(1);
			await finishTurn();
		});

		test("a fresh auto-compaction start keeps the barrier waiting past the cap, a stale one runs", async () => {
			const first = await armedWhileAutoCompacting();
			for (const expected of [1, 2, 3]) {
				await startTurn();
				expect(logged("compaction_barrier_skipped_auto")).toBe(expected);
				expect(compactCalls(first)).toBe(0);
				await finishTurn();
			}
			// The start is now stale: the next turn start force-runs the barrier.
			clock.advance(COMPACTION_BARRIER_STALE_MS + 1);
			await startTurn();
			expect(logged("compaction_barrier_skipped_auto")).toBe(3);
			expect(compactCalls(first)).toBe(1);
			await finishTurn();
		});

		test("a child that died mid-compaction does not hold the next barrier", async () => {
			const first = await armedWhileAutoCompacting();
			first.crash();
			await router.mailbox(ORIGIN).sweepIdle();
			await startTurn();
			const second = drivers[1];
			expect(second).not.toBe(first);
			expect(logged("compaction_barrier_skipped_auto")).toBe(0);
			expect(compactCalls(second)).toBe(1);
			await finishTurn();
		});

		test("a child stopped mid-compaction does not hold the next barrier", async () => {
			const first = await armedWhileAutoCompacting();
			await router.mailbox(ORIGIN).stopWhenIdle();
			await startTurn();
			const second = drivers[1];
			expect(second).not.toBe(first);
			expect(logged("compaction_barrier_skipped_auto")).toBe(0);
			expect(compactCalls(second)).toBe(1);
			await finishTurn();
		});
	});

	describe("compaction events and the stall clock", () => {
		const AUTO_START: OmpEvent = { type: "auto_compaction_start", reason: "threshold", action: "context-full" };
		const FAILED_END: OmpEvent = { type: "auto_compaction_end", aborted: false, willRetry: false, errorMessage: "x" };
		const stalls = (): number => lines.filter((line) => line.includes("event=stall_alert")).length;

		/** A running turn that already produced output, so the stream silence clock (not the first-event one) applies. */
		async function streamingTurn(): Promise<FakeOmpDriver> {
			await router.route({
				platformMessageId: `st-${++seq}`,
				originKey: ORIGIN,
				ownerVerified: true,
				text: "long job",
				threadRef: `t-st-${seq}`,
			});
			const current = driver;
			if (current === undefined) throw new Error("no driver");
			current.emitTestEvent({ type: "message_end", message: { role: "assistant", content: [] } });
			return current;
		}

		test("a compaction event during a turn restarts the silence clock", async () => {
			const current = await streamingTurn();
			clock.advance(STALL_MS - 20_000);
			current.emitTestEvent(AUTO_START);
			clock.advance(STALL_MS - 20_000);
			expect(router.sweepStalls()).toBe(0);
			clock.advance(20_000);
			expect(router.sweepStalls()).toBe(1);
			expect(stalls()).toBe(1);
			// A compaction that ends with a result is progress too: it clears the stall.
			current.emitTestEvent({ type: "auto_compaction_end", result: RESULT, aborted: false, willRetry: false });
			expect(lines.some((line) => line.includes("event=stall_cleared"))).toBe(true);
		});

		test("compaction attempts that keep failing stop restarting the silence clock", async () => {
			const current = await streamingTurn();
			for (let i = 0; i < COMPACTION_FAILED_REFRESH_MAX; i++) {
				clock.advance(STALL_MS - 20_000);
				current.emitTestEvent(AUTO_START);
				current.emitTestEvent(FAILED_END);
				expect(router.sweepStalls()).toBe(0);
			}
			// The attempts past the cap are hints: the silence runs on from the last one that counted.
			clock.advance(STALL_MS - 20_000);
			current.emitTestEvent(AUTO_START);
			current.emitTestEvent(FAILED_END);
			clock.advance(20_000);
			expect(router.sweepStalls()).toBe(1);
			expect(stalls()).toBe(1);
		});

		test("a skipped end that carries a result still counts as a failed compaction for the stall clock", async () => {
			const current = await streamingTurn();
			const skippedWithResult: OmpEvent = {
				type: "auto_compaction_end",
				aborted: false,
				skipped: true,
				willRetry: false,
				result: RESULT,
			};
			for (let i = 0; i < COMPACTION_FAILED_REFRESH_MAX; i++) {
				clock.advance(STALL_MS - 20_000);
				current.emitTestEvent(AUTO_START);
				current.emitTestEvent(skippedWithResult);
				expect(router.sweepStalls()).toBe(0);
			}
			// The attempts past the cap are hints: the silence runs on from the last one that counted.
			clock.advance(STALL_MS - 20_000);
			current.emitTestEvent(AUTO_START);
			current.emitTestEvent(skippedWithResult);
			clock.advance(20_000);
			expect(router.sweepStalls()).toBe(1);
			expect(stalls()).toBe(1);
		});
	});
});
