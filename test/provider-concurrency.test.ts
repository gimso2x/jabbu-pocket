// A-2 프로바이더별 동시 턴 상한: 트래커 단위 동작(획득·멱등 해제·FIFO·사유·스냅샷), agy 기본 해석,
// 라우터 연동(유휴 턴 보류, steer 무차단, #onFinal/#onExit/#newEpoch/close 해제와 연쇄 깨움, 선두 대기자 이탈).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueText } from "../src/core/mailbox-commands";
import { ConcurrencySlot } from "../src/core/mailbox-concurrency";
import type { MailboxHost } from "../src/core/mailbox-types";
import { OriginRouter, openBotStore } from "../src/core/origin";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { effectiveProviderOfOrigin, wakeConcurrencyWaiters } from "../src/daemon/provider-resolve";
import type { StatusReport } from "../src/daemon/status";
import { renderStatusText } from "../src/daemon/status-render";
import { createLogger } from "../src/log";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { ProviderConcurrencyTracker } from "../src/turn/provider-concurrency";

describe("ProviderConcurrencyTracker", () => {
	test("acquire is capped and idempotent; release reports what it freed", () => {
		const tracker = new ProviderConcurrencyTracker(() => ({ anthropic: 2 }));
		expect(tracker.tryAcquire("anthropic", "a")).toBe(true);
		expect(tracker.tryAcquire("anthropic", "a")).toBe(true); // already held: idempotent
		expect(tracker.tryAcquire("anthropic", "b")).toBe(true);
		expect(tracker.tryAcquire("anthropic", "c")).toBe(false); // full: c waits
		expect(tracker.tryAcquire("anthropic", "c")).toBe(false); // deduped waiter
		expect(tracker.snapshot().anthropic).toEqual({ inFlight: 2, limit: 2, waiting: 1 });
		expect(tracker.release("anthropic", "c")).toBe(false); // c held nothing
		expect(tracker.release("anthropic", "a")).toBe(true);
		expect(tracker.release("anthropic", "a")).toBe(false);
		expect(tracker.hasCapacity("anthropic")).toBe(true);
		expect(tracker.popNextWaiter("anthropic")).toBe("c");
		expect(tracker.popNextWaiter("anthropic")).toBeUndefined();
		expect(tracker.snapshot().anthropic).toEqual({ inFlight: 1, limit: 2, waiting: 0 });
	});

	test("popNextWaiter respects capacity and holdReason describes the queue position", () => {
		const tracker = new ProviderConcurrencyTracker(() => ({ anthropic: 1 }));
		expect(tracker.tryAcquire("anthropic", "a")).toBe(true);
		expect(tracker.tryAcquire("anthropic", "b")).toBe(false);
		expect(tracker.popNextWaiter("anthropic")).toBeUndefined(); // no capacity: nothing pops
		const reason = tracker.holdReason("anthropic", "b");
		expect(reason).toContain("anthropic");
		expect(reason).toContain("1/1");
		expect(reason).toContain("1번째");
		expect(tracker.holdReason("anthropic", "a")).toBeUndefined(); // the holder is not waiting
		expect(tracker.release("anthropic", "a")).toBe(true);
		expect(tracker.holdReason("anthropic", "b")).toBeUndefined(); // open: no wait text
	});

	test("unconfigured providers are unlimited and leave no state", () => {
		const tracker = new ProviderConcurrencyTracker(() => ({ anthropic: 2 }));
		expect(tracker.tryAcquire("openai", "a")).toBe(true);
		expect(tracker.tryAcquire("openai", "b")).toBe(true);
		expect(tracker.release("openai", "a")).toBe(false);
		expect(tracker.snapshot()).toEqual({ anthropic: { inFlight: 0, limit: 2, waiting: 0 } });
	});

	test("limits are read live per call, so a reload applies at once", () => {
		let limits: Record<string, number> | undefined = { anthropic: 1 };
		const tracker = new ProviderConcurrencyTracker(() => limits);
		expect(tracker.tryAcquire("anthropic", "a")).toBe(true);
		expect(tracker.tryAcquire("anthropic", "b")).toBe(false);
		limits = { anthropic: 2 };
		expect(tracker.tryAcquire("anthropic", "b")).toBe(true);
		limits = undefined;
		expect(tracker.hasCapacity("anthropic")).toBe(true);
		expect(tracker.snapshot()).toEqual({});
	});
});

describe("effectiveProviderOfOrigin", () => {
	const ctxOf = (config: Record<string, unknown>): DaemonContext =>
		({
			options: { config },
			store: undefined,
			log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
		}) as unknown as DaemonContext;

	test("agy agent defaults to agy unless an explicit non-agy model is set", () => {
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy" }), "discord/dm/1")).toBe("agy");
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy", model: "agy/gemini-3" }), "discord/dm/1")).toBe("agy");
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy", model: "anthropic/claude-x" }), "discord/dm/1")).toBe(
			"anthropic",
		);
	});

	test("a non-agy agent resolves the plain provider and stays undefined without a model", () => {
		expect(effectiveProviderOfOrigin(ctxOf({ model: "openai/gpt-5" }), "discord/dm/1")).toBe("openai");
		expect(effectiveProviderOfOrigin(ctxOf({}), "discord/dm/1")).toBeUndefined();
	});
});

describe("provider concurrency on the live router", () => {
	const A = "discord/dm/200000000000002001";
	const B = "discord/dm/200000000000002002";
	const C = "discord/dm/200000000000002003";
	let dir: string;
	let clock: { t: number; now(): number };
	let lines: string[];
	let drivers: FakeOmpDriver[];
	let router: OriginRouter;
	let store: ReturnType<typeof openBotStore>;
	let tracker: ProviderConcurrencyTracker;
	let driverOptions: FakeOmpDriverOptions;
	const waiters = new Set<() => void>();

	const notify = (): void => {
		for (const wake of waiters) wake();
	};
	function until(predicate: () => boolean): Promise<void> {
		if (predicate()) return Promise.resolve();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const check = (): void => {
			if (!predicate()) return;
			clearTimeout(timer);
			waiters.delete(check);
			resolve();
		};
		// sleep-ok: bounded 5s failure timeout for event-driven waiter
		const timer = setTimeout(() => {
			waiters.delete(check);
			reject(new Error("timed out waiting for condition"));
		}, 5_000);
		waiters.add(check);
		return promise;
	}

	const turnStarted = (origin: string): boolean =>
		lines.some((l) => l.includes("event=turn_start") && l.includes(origin));

	function harness(): void {
		dir = mkdtempSync(join(tmpdir(), "jabbu-provider-conc-"));
		clock = { t: 1_000_000, now: () => clock.t };
		lines = [];
		drivers = [];
		driverOptions = { holdTurns: true };
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		tracker = new ProviderConcurrencyTracker(() => ({ anthropic: 1 }));
		// The daemon builds this port in `providerConcurrencyPort`; the test uses the same tracker and the real wake chain.
		const ctx = { router, providerConcurrency: tracker, log: createLogger({ sink: () => {}, clock, redact }) };
		router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({
				sink: (line) => {
					lines.push(line);
					notify();
				},
				clock,
				redact,
			}),
			statusProvider: () => "status",
			turnTimeouts: () => undefined,
			providerConcurrency: {
				providerOf: () => "anthropic",
				tryAcquire: (provider, originKey) => tracker.tryAcquire(provider, originKey),
				release: (provider, originKey) => tracker.release(provider, originKey),
				holdReason: (provider, originKey) => tracker.holdReason(provider, originKey),
				wake: (provider) => wakeConcurrencyWaiters(ctx as unknown as DaemonContext, provider),
			},
			driverFactory: () => {
				const driver = new FakeOmpDriver({
					...driverOptions,
					sessionDir: join(dir, "sessions"),
					store: new FakeSessionStore(),
				});
				drivers.push(driver);
				notify();
				return driver;
			},
		});
		ctx.router = router;
	}

	const route = (id: string, origin: string, text: string): void => {
		void router.route({ platformMessageId: id, originKey: origin, ownerVerified: true, text, threadRef: id });
	};

	beforeEach(harness);

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("an idle turn waits at the cap while the running turn steers unblocked; the slot frees on final", async () => {
		route("a1", A, "long job");
		await until(() => turnStarted(A));
		expect(tracker.snapshot().anthropic).toEqual({ inFlight: 1, limit: 1, waiting: 0 });

		route("b1", B, "queued work");
		await until(() => lines.some((l) => l.includes("event=provider_concurrency_held") && l.includes(B)));
		expect(turnStarted(B)).toBe(false);
		expect(tracker.snapshot().anthropic?.waiting).toBe(1);
		await until(() => lines.filter((l) => l.includes("event=provider_concurrency_held")).length >= 1);

		// The running turn's steer never consults the slot: A is full by definition.
		route("a2", A, "빨리 해줘");
		await until(() => lines.some((l) => l.includes("event=steer_delivered")));

		// The slot frees on the final path and the chain wake starts B.
		drivers[0]?.release();
		await until(() => turnStarted(B));
		expect(tracker.snapshot().anthropic).toEqual({ inFlight: 1, limit: 1, waiting: 0 });
	});

	test("a head waiter that left its row does not starve the next one", async () => {
		route("a1", A, "long job");
		await until(() => turnStarted(A));
		route("b1", B, "queued work");
		await until(() => tracker.snapshot().anthropic?.waiting === 1);
		route("c1", C, "also queued");
		await until(() => tracker.snapshot().anthropic?.waiting === 2);

		// B drops out (`/queue drop` equivalent) before the slot frees.
		expect(store.discard("b1", "dropped-by-test")?.state).toBe("discarded");

		drivers[0]?.release();
		await until(() => turnStarted(C));
		expect(turnStarted(B)).toBe(false);
	});

	test("a child exit frees the slot and wakes the next waiter", async () => {
		route("a1", A, "long job");
		await until(() => turnStarted(A));
		route("b1", B, "queued work");
		await until(() => tracker.snapshot().anthropic?.waiting === 1);

		drivers[0]?.crash();
		await until(() => lines.some((l) => l.includes("event=turn_failed") && l.includes(A)));
		await until(() => turnStarted(B));
		expect(tracker.snapshot().anthropic?.inFlight).toBe(1);
	});

	test("`/new` frees the slot through the epoch path and wakes the waiter", async () => {
		route("a1", A, "long job");
		await until(() => turnStarted(A));
		route("b1", B, "queued work");
		await until(() => tracker.snapshot().anthropic?.waiting === 1);

		route("a-new", A, "!new");
		await until(() => lines.some((l) => l.includes("event=epoch_new") && l.includes(A)));
		await until(() => turnStarted(B));
	});

	test("close() releases the slot without waking or dispatching waiters", async () => {
		route("a1", A, "long job");
		await until(() => turnStarted(A));
		route("b1", B, "queued work");
		await until(() => tracker.snapshot().anthropic?.waiting === 1);

		await router.close();
		expect(tracker.snapshot().anthropic).toEqual({ inFlight: 0, limit: 1, waiting: 1 });
		expect(turnStarted(B)).toBe(false);
		expect(store.listInbound({ originKey: B, state: "pending" })).toHaveLength(1);
	});

	test("a slot-less mailbox (no port) never blocks open", async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
		harness();
		const slot = new ConcurrencySlot({
			originKey: A,
			store,
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
		} as never);
		expect(slot.acquire()).toBe(true); // no providerConcurrency port: always open
		expect(slot.holdReason()).toBeUndefined();
		slot.release();
	});
});

describe("hold and status display", () => {
	test("queueText carries the provider wait line", async () => {
		const now = 1_000_000;
		const host = {
			deps: {
				originKey: "discord/dm/1",
				clock: { now: () => now },
				store: { listInbound: () => [] },
			},
			turn: () => undefined,
			driver: () => undefined,
			quotaHoldReason: () => undefined,
			concurrencyHoldReason: () =>
				"프로바이더(anthropic) 동시 턴 상한(1) 대기 중 — 실행 중 1/1, 대기 1번째. 앞 턴이 끝나면 자동 시작합니다.",
		} as unknown as MailboxHost;
		const text = await queueText(host);
		expect(text).toContain("⏳ 프로바이더(anthropic) 동시 턴 상한(1)");
		expect(text).toContain("대기 1번째");
	});

	test("status renders the provider concurrency snapshot", () => {
		const report = {
			ompVersion: "1.0",
			timezone: "Asia/Seoul",
			daemonRunning: true,
			origins: [],
			ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
			inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
			monitors: { count: 0, next: null },
			openGates: [],
			providerConcurrency: { anthropic: { inFlight: 1, limit: 2, waiting: 3 } },
		} as StatusReport;
		const text = renderStatusText(report);
		expect(text).toContain("프로바이더 동시 턴: anthropic 1/2 실행 · 대기 3");
	});
});
