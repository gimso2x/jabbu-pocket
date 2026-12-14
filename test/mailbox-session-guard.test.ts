import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { mentionToken } from "../src/channel/port";
import { coalescePendingCompacts, compactCommand, PreCompactionBarrier } from "../src/core/mailbox-compaction-barrier";
import { RefusalFallbackTracker } from "../src/core/mailbox-fallback";
import {
	assertSessionCreateAllowed,
	clearSessionCreateBudget,
	dispatchFailureOutcome,
	openOriginWithBudget,
	PRESET_MAX_NON_TRANSIENT_FAILURES,
	PRESET_MAX_TRANSIENT_FAILURES,
	readSessionCreateBudget,
	SESSION_CREATE_MAX_FAILURES,
	SessionCreateHeldError,
	SessionLeaseHeldError,
} from "../src/core/mailbox-session-guard";
import { applyFastSetting, applyOriginSettings, FAST_CURSOR_PREFIX } from "../src/core/mailbox-settings";
import type { MailboxDeps, MailboxHost } from "../src/core/mailbox-types";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { COMMAND_TEXT, type InboundRecord } from "../src/core/types";
import { NamespacedDriver } from "../src/daemon/opref";
import { createLogger } from "../src/log";
import { OmpDriverError, type OmpSessionDriver } from "../src/omp/driver";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import { RpcOmpDriver } from "../src/omp/rpc-driver";
import type { SessionLeaseCheck } from "../src/omp/session-lease";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { ListeningDriver } from "./helpers/listening-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

class GuardTestDriver extends ListeningDriver {
	openError: Error | undefined;
	compactError: Error | undefined;
	/** The compaction side this driver reports; `undefined` when it reports none. */
	side: string | undefined;
	readonly #onPrompt?: (prompt: string) => void;

	constructor(
		options: FakeOmpDriverOptions & {
			openError?: Error;
			compactError?: Error;
			onPrompt?: (prompt: string) => void;
		} = {},
	) {
		super(options);
		this.openError = options.openError;
		this.compactError = options.compactError;
		this.#onPrompt = options.onPrompt;
	}

	override async openSession() {
		if (this.openError !== undefined) throw this.openError;
		return super.openSession();
	}

	override async prompt(text: string): Promise<string> {
		const opRef = await super.prompt(text);
		this.#onPrompt?.(text);
		return opRef;
	}

	override async compact(instructions?: string) {
		if (this.compactError !== undefined) throw this.compactError;
		return super.compact(instructions);
	}

	compactSide(): string | undefined {
		return this.side;
	}
}

describe("RM-03 #2 & #3: session/preset failure caps and single pre-compaction barrier", () => {
	const ORIGIN = "discord/dm/200000000000000001";
	let dir: string;
	let dbPath: string;
	let clock: FakeClock;
	let store: Store;
	let sessions: FakeSessionStore;
	let lines: string[];
	let router: OriginRouter;
	let spawnCount: number;
	let drivers: GuardTestDriver[];
	/** Stops for drivers a test started by hand, run in `afterEach` (last started first). */
	let stops: (() => Promise<void>)[];
	let promptWaiter: { match: string; resolve: () => void } | undefined;
	let nextDriverConfig: (
		origin: string,
		sessionDir: string,
	) => FakeOmpDriverOptions & {
		openError?: Error;
		compactError?: Error;
	};
	let seq = 0;

	const log = () => createLogger({ sink: (line) => lines.push(line), clock, redact });

	const whenPrompt = (match: string): Promise<void> => {
		const { promise, resolve } = Promise.withResolvers<void>();
		promptWaiter = { match, resolve };
		return promise;
	};

	const makeRouter = (): OriginRouter =>
		new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: log(),
			statusProvider: () => "status",
			driverFactory: (origin, sessionDir) => {
				spawnCount += 1;
				const driver = new GuardTestDriver({
					sessionDir,
					store: sessions,
					onPrompt: (text) => {
						if (promptWaiter && text.includes(promptWaiter.match)) {
							const wake = promptWaiter.resolve;
							promptWaiter = undefined;
							wake();
						}
					},
					...nextDriverConfig(origin, sessionDir),
				});
				drivers.push(driver);
				return driver;
			},
		});

	const msg = (text: string, originKey = ORIGIN): InboundRecord => {
		const id = `sg-${++seq}`;
		return { platformMessageId: id, originKey, ownerVerified: true, text, threadRef: `th:${id}` };
	};

	const settled = (id: string) => store.getInbound(id)?.state;

	/** `driver`, started; it stops in `afterEach`. */
	async function started<T extends { start(): Promise<unknown>; stop(): Promise<void> }>(driver: T): Promise<T> {
		await driver.start();
		stops.push(() => driver.stop());
		return driver;
	}

	type BarrierDeps = Parameters<PreCompactionBarrier["runIfPending"]>[1];
	const barrierDeps = (over: Store = store) =>
		({ originKey: ORIGIN, clock, log: log(), store: over }) as unknown as BarrierDeps;
	/** One pre-prompt pass of `barrier`: the turn is not aborted and progress goes nowhere. */
	const runBarrier = (barrier: PreCompactionBarrier, driver: GuardTestDriver, deps: BarrierDeps) =>
		barrier.runIfPending(
			driver,
			deps,
			() => false,
			() => {},
		);

	/** The test store, except `getCursor` throws `message`: the ledger read fails while compact() itself succeeds. */
	const storeFailingGetCursor = (message: string): Store =>
		new Proxy(store, {
			get(target, prop) {
				if (prop === "getCursor")
					return () => {
						throw new Error(message);
					};
				const value = Reflect.get(target, prop);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});

	/** Records `finished` and the `pending` rows after it, then finishes `finished` as a /compact with its answer. */
	function recordAfterFinishedCompact(finished: InboundRecord, ...pending: InboundRecord[]): void {
		for (const row of [finished, ...pending]) {
			store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: row.platformMessageId,
				textRef: row.text,
				threadRef: row.threadRef,
			});
		}
		const opRef = `compact:${finished.platformMessageId}`;
		store.markDispatched(finished.platformMessageId, { opRef, entryCursor: null });
		store.recordAnswer({ originKey: ORIGIN, opRef, threadRef: finished.threadRef, parts: ["🗜 done"] });
	}

	beforeEach(() => {
		dir = tempDir("jabbu-session-guard-");
		dbPath = join(dir, "jabbu.db");
		clock = new FakeClock();
		store = openBotStore(dbPath, clock, "Asia/Seoul");
		sessions = new FakeSessionStore();
		lines = [];
		spawnCount = 0;
		drivers = [];
		stops = [];
		seq = 0;
		nextDriverConfig = () => ({});
		router = makeRouter();
	});

	afterEach(async () => {
		for (const stop of stops.toReversed()) await stop();
		await router.close();
		store.close();
	});

	test("session.create budget holds spawning after 3 consecutive failures, persists across restart, and resets on healthy open", async () => {
		nextDriverConfig = () => ({ startError: new OmpDriverError("omp_executable_missing", "omp binary missing") });

		for (let i = 1; i <= SESSION_CREATE_MAX_FAILURES; i++) {
			const m = msg(`fail-${i}`);
			await router.route(m);
			expect(settled(m.platformMessageId)).toBe("failed_notified");
		}
		expect(spawnCount).toBe(SESSION_CREATE_MAX_FAILURES);
		expect(readSessionCreateBudget(store, ORIGIN)).toMatchObject({
			failures: SESSION_CREATE_MAX_FAILURES,
			exhausted: true,
		});
		expect(lines.some((l) => l.includes("session_create_budget_exhausted"))).toBe(true);

		// Persisted across a fresh OriginRouter on the same SQLite store: 4th dispatch is held before driverFactory.
		await router.close();
		store.close();
		store = openBotStore(dbPath, clock, "Asia/Seoul");
		router = makeRouter();

		const blocked = msg("held-prompt");
		await router.route(blocked);
		expect(spawnCount).toBe(SESSION_CREATE_MAX_FAILURES);
		expect(lines.some((l) => l.includes("session_create_held"))).toBe(true);
		expect(settled(blocked.platformMessageId)).toBe("failed_notified");

		// Healthy open after 2 failures (below cap) resets the budget counter to zero.
		const otherOrigin = "discord/dm/200000000000000002";
		nextDriverConfig = () => ({ openError: new OmpDriverError("rpc_error", "open_session timeout") });
		await router.route(msg("o1", otherOrigin));
		await router.route(msg("o2", otherOrigin));
		expect(readSessionCreateBudget(store, otherOrigin)?.failures).toBe(2);

		nextDriverConfig = () => ({});
		const ok = msg("o3", otherOrigin);
		await router.route(ok);
		await router.mailbox(otherOrigin).whenTurnEnds();
		await router.mailbox(otherOrigin).sweepIdle();
		expect(settled(ok.platformMessageId)).toBe("answered");
		expect(readSessionCreateBudget(store, otherOrigin)).toBeUndefined();
	});

	test("switchSession failure consumes budget; monitor newEpochIfIdle preserves hold while /new and clear restore spawning", async () => {
		nextDriverConfig = () => ({ openError: new OmpDriverError("rpc_error", "open error") });
		for (let i = 0; i < SESSION_CREATE_MAX_FAILURES; i++) {
			await router.route(msg(`open-fail-${i}`));
		}
		expect(spawnCount).toBe(SESSION_CREATE_MAX_FAILURES);

		// Automatic rotation (`newEpochIfIdle`) must NOT clear an exhausted session_create budget.
		expect(await router.mailbox(ORIGIN).newEpochIfIdle()).toBe(true);
		expect(() => assertSessionCreateAllowed(store, ORIGIN, log())).toThrow(SessionCreateHeldError);

		// Explicit /new-jabbu clears budget so the next turn spawns normally.
		nextDriverConfig = () => ({});
		await router.route(msg(COMMAND_TEXT.new));
		expect(readSessionCreateBudget(store, ORIGIN)).toBeUndefined();
		const afterNew = msg("hello after new");
		await router.route(afterNew);
		await router.mailbox(ORIGIN).whenTurnEnds();
		await router.mailbox(ORIGIN).sweepIdle();
		expect(settled(afterNew.platformMessageId)).toBe("answered");

		// SwitchSession failure consumes budget; explicit resume clear restores spawning.
		await router.mailbox(ORIGIN).stopWhenIdle();
		store.newEpoch(ORIGIN, join(dir, "sessions", "pinned"), undefined, join(dir, "pinned.jsonl"));
		nextDriverConfig = () => ({ switchError: new OmpDriverError("rpc_error", "bad pinned session") });
		for (let i = 0; i < SESSION_CREATE_MAX_FAILURES; i++) {
			await router.route(msg(`switch-fail-${i}`));
		}
		const beforeClearCount = spawnCount;
		await router.route(msg("blocked-pinned"));
		expect(spawnCount).toBe(beforeClearCount);
		clearSessionCreateBudget(store, ORIGIN);
		nextDriverConfig = () => ({});
		const afterResumeClear = msg("resume-ok");
		await router.route(afterResumeClear);
		await router.mailbox(ORIGIN).whenTurnEnds();
		await router.mailbox(ORIGIN).sweepIdle();
		expect(settled(afterResumeClear.platformMessageId)).toBe("answered");
	});

	test("non-transient preset failures abandon after 2 attempts, commands clear guard, and transient errors preserve preset", async () => {
		store.ensureOrigin(ORIGIN, join(dir, "s"));
		const origin = store.setOriginSettings(ORIGIN, { model: "fake/removed", thinking: "xhigh" });
		store.setCursor(`${FAST_CURSOR_PREFIX}${ORIGIN}`, "on");

		const apply = (driver: OmpSessionDriver, originKey = ORIGIN, row = origin) =>
			applyOriginSettings({ driver, store, originKey, origin: row, defaultModel: undefined, log: log() });

		// Two non-transient failures abandon model, thinking, and fast guards.
		const narrow: FakeOmpDriverOptions = {
			models: ["fake/alpha"],
			thinkingLevels: ["off", "low"],
			fastModeSupported: false,
		};
		const d1 = await started(new FakeOmpDriver(narrow));
		await apply(d1);
		await apply(d1);
		expect(lines.some((l) => l.includes("preset_apply_abandoned") && l.includes("kind=model"))).toBe(true);
		expect(lines.some((l) => l.includes("preset_apply_abandoned") && l.includes("kind=thinking"))).toBe(true);
		expect(lines.some((l) => l.includes("preset_apply_abandoned") && l.includes("kind=fast"))).toBe(true);

		// 3rd spawn skips setThinking/setFastMode/model warnings completely.
		lines = [];
		const spyDriver = await started(new GuardTestDriver(narrow));
		let setThinkingCalls = 0;
		let setFastCalls = 0;
		spyDriver.setThinking = async () => {
			setThinkingCalls += 1;
		};
		spyDriver.setFastMode = async () => {
			setFastCalls += 1;
			return { enabled: true, active: false };
		};
		await apply(spyDriver);
		expect(setThinkingCalls).toBe(0);
		expect(setFastCalls).toBe(0);
		expect(lines.some((l) => l.includes("thinking_apply_failed"))).toBe(false);
		expect(lines.some((l) => l.includes("model_apply_unavailable"))).toBe(false);
		expect(lines.some((l) => l.includes("fast_apply_failed"))).toBe(false);

		// Explicit /model, /thinking, /fast commands clear preset abandonment guards.
		nextDriverConfig = () => ({ models: ["fake/alpha", "fake/beta"], thinkingLevels: ["off", "high"] });
		await router.route(msg(`${COMMAND_TEXT.model} fake/beta`));
		await router.route(msg(`${COMMAND_TEXT.thinking} high`));
		await router.route(msg(`${COMMAND_TEXT.fast} off`));
		const refreshed = store.getOrigin(ORIGIN);
		expect(refreshed?.model).toBe("fake/beta");
		expect(refreshed?.thinking).toBe("high");
		await router.mailbox(ORIGIN).stopWhenIdle();
		const fastDriver = await started(new FakeOmpDriver({ models: ["fake/alpha", "fake/beta"] }));
		await applyFastSetting(fastDriver, store, ORIGIN, log());
		expect(fastDriver.calls).toContain("setFastMode:false");

		// Transient failures (timeout / 429) must NOT abandon persisted model presets.
		const transientOrigin = "discord/dm/200000000000000003";
		store.ensureOrigin(transientOrigin, join(dir, "s2"));
		const tRow = store.setOriginSettings(transientOrigin, { model: "fake/alpha" });
		let attempts = 0;
		const flakyDriver = {
			availableModels: async () => ["fake/alpha", "fake/beta"],
			setModel: async () => {
				attempts += 1;
				throw new OmpDriverError("request_timeout", "429 rate limited");
			},
			thinkingLevels: async () => ["medium"],
			setThinking: async () => {},
			state: async () => ({
				sessionId: "s",
				idle: true,
				settled: true,
				queuedMessageCount: 0,
				messageCount: 1,
				model: "fake/beta",
			}),
		} as unknown as OmpSessionDriver;
		for (let i = 0; i < 4; i++) await apply(flakyDriver, transientOrigin, tRow);
		expect(attempts).toBe(4);
		expect(lines.some((l) => l.includes(`origin=${transientOrigin}`) && l.includes("preset_apply_abandoned"))).toBe(
			false,
		);
	});

	test("RefusalFallbackTracker caps non-transient failures at 2 and transient failures at 3", async () => {
		const tracker = new RefusalFallbackTracker();
		store.ensureOrigin(ORIGIN, join(dir, "s"));
		const deps = {
			store,
			originKey: ORIGIN,
			clock,
			log: log(),
			defaultModel: undefined,
			defaultThinking: undefined,
		};

		const refusal = { type: "retry_fallback_applied", from: "fake/alpha", to: "fake/beta", reason: "Refusal" } as const;

		expect(tracker.observe(refusal, deps)).toBe(true);
		let permCalls = 0;
		const permDriver = {
			setModel: async () => {
				permCalls += 1;
				throw new OmpDriverError("rpc_error", "model removed");
			},
		} as unknown as OmpSessionDriver;
		for (let i = 0; i < PRESET_MAX_NON_TRANSIENT_FAILURES + 1; i++) await tracker.restoreBeforeTurn(permDriver, deps);
		expect(permCalls).toBe(PRESET_MAX_NON_TRANSIENT_FAILURES);
		expect(lines.some((l) => l.includes("refusal_fallback_restore_abandoned"))).toBe(true);

		lines = [];
		expect(tracker.observe(refusal, deps)).toBe(true);
		let tempCalls = 0;
		const tempDriver = {
			setModel: async () => {
				tempCalls += 1;
				throw new OmpDriverError("request_timeout", "503 unavailable");
			},
		} as unknown as OmpSessionDriver;
		for (let i = 0; i < PRESET_MAX_TRANSIENT_FAILURES; i++) {
			await tracker.restoreBeforeTurn(tempDriver, deps);
			expect(tempCalls).toBe(i + 1);
		}
		expect(lines.some((l) => l.includes("refusal_fallback_restore_abandoned"))).toBe(true);
		await tracker.restoreBeforeTurn(tempDriver, deps);
		expect(tempCalls).toBe(PRESET_MAX_TRANSIENT_FAILURES);
	});

	test("PreCompactionBarrier arms once, skips auto-compaction, preserves on busy /compact, and handles agy/escalation", async () => {
		nextDriverConfig = () => ({ holdTurns: true, respond: (p) => `ok:${p}` });
		const mb = router.mailbox(ORIGIN);
		expect(mb.requestPreCompaction("threshold")).toEqual({ queued: true, status: "armed" });
		expect(mb.requestPreCompaction("threshold-dup")).toEqual({ queued: false, status: "already_pending" });
		/** Routes `text` and returns once its prompt reached the driver, with the route still running. */
		const startTurn = async (text: string) => {
			const prompted = whenPrompt(text);
			const routed = router.route(msg(text));
			await prompted;
			return { routed };
		};
		const compacts = () => drivers[0]?.calls.filter((c) => c === "compact").length;

		// Turn 1 runs and consumes the single pre-compaction barrier before opening prompt.
		const turn1 = await startTurn("turn-1");
		expect(compacts()).toBe(1);

		// While turn-1 runs, arm a new barrier, then send busy /compact-jabbu (which refuses) -> barrier stays armed.
		expect(mb.requestPreCompaction("after-turn-1")).toEqual({ queued: true, status: "armed" });
		const busyCompact = msg(COMMAND_TEXT.compact);
		await router.route(busyCompact);
		expect(settled(busyCompact.platformMessageId)).toBe("answered");

		drivers[0]?.release();
		await turn1.routed;

		// Turn 2 runs and consumes the preserved barrier; meanwhile an idle /compact consumes any armed barrier too.
		const turn2 = await startTurn("turn-2");
		expect(compacts()).toBe(2);

		// Auto-compaction active while turn 2 runs skips the barrier armed for turn 3.
		expect(mb.requestPreCompaction("during-auto")).toEqual({ queued: true, status: "armed" });
		drivers[0]?.emitEvent({ type: "auto_compaction_start" });
		drivers[0]?.release();
		await turn2.routed;

		const turn3 = await startTurn("turn-3");
		expect(lines.some((l) => l.includes("compaction_barrier_skipped_auto"))).toBe(true);
		expect(compacts()).toBe(2);
		// The auto-compaction ended with a result: it did what the barrier asked, so the barrier is consumed.
		drivers[0]?.emitEvent({ type: "auto_compaction_end", result: { summary: "s", tokensBefore: 1 }, aborted: false });
		drivers[0]?.release();
		await turn3.routed;

		// Manual idle /compact-jabbu clears any armed barrier so next turn does not compact a second time.
		expect(mb.requestPreCompaction("before-manual")).toEqual({ queued: true, status: "armed" });
		const manualCompact = msg(COMMAND_TEXT.compact);
		await router.route(manualCompact);
		expect(settled(manualCompact.platformMessageId)).toBe("answered");
		expect(compacts()).toBe(3);
		const turn4 = await startTurn("turn-4");
		drivers[0]?.release();
		await turn4.routed;
		expect(compacts()).toBe(3);

		// Unit checks on PreCompactionBarrier: unresolved overflow escalation, noop, agy unsupported, failed escalate.
		const barrier = new PreCompactionBarrier();
		const d = await started(new GuardTestDriver());
		const deps = barrierDeps();

		// 2 unresolved overflow->compact->overflow cycles escalate once and block re-arm until clean turn.
		expect(barrier.noteOverflow(deps)).toEqual({ queued: true, escalated: false, status: "armed" });
		expect(await runBarrier(barrier, d, deps)).toBe("ran");
		expect(barrier.noteOverflow(deps)).toEqual({ queued: true, escalated: false, status: "armed" });
		expect(await runBarrier(barrier, d, deps)).toBe("ran");
		expect(barrier.noteOverflow(deps)).toEqual({ queued: false, escalated: true, status: "escalated" });
		expect(barrier.arm("after-escalate", clock.now())).toEqual({ queued: false, status: "escalated" });
		barrier.markTurnCompleted();
		expect(barrier.escalated).toBe(false);

		// Nothing-to-compact returns "ran" cleanly; agy unsupported returns "unsupported" cleanly.
		d.compactError = new Error("Nothing to compact (session too small)");
		expect(barrier.arm("small", clock.now()).queued).toBe(true);
		expect(await runBarrier(barrier, d, deps)).toBe("ran");

		d.compactError = new OmpDriverError("rpc_error", "agy 드라이버는 compact를 지원하지 않습니다");
		expect(barrier.arm("agy", clock.now()).queued).toBe(true);
		expect(await runBarrier(barrier, d, deps)).toBe("unsupported");

		// The unsupported refusal latches: later arms and overflows report "unsupported" without
		// re-invoking compact() (nothing is queued, so runIfPending has nothing to run), and a clean
		// turn does not clear it — only reset() does (new epoch / driver change).
		expect(barrier.compactUnsupported).toBe(true);
		expect(barrier.arm("after-unsupported", clock.now())).toEqual({ queued: false, status: "unsupported" });
		expect(barrier.noteOverflow(deps)).toEqual({ queued: false, escalated: false, status: "unsupported" });
		expect(await runBarrier(barrier, d, deps)).toBe("none");
		barrier.markTurnCompleted();
		expect(barrier.arm("after-clean-turn", clock.now())).toEqual({ queued: false, status: "unsupported" });
		barrier.reset();
		expect(barrier.compactUnsupported).toBe(false);
		d.compactError = undefined;
		expect(barrier.arm("after-reset", clock.now()).queued).toBe(true);
		expect(await runBarrier(barrier, d, deps)).toBe("ran");

		// 2 consecutive generic compact() failures escalate (fresh barrier: the one above latched "unsupported").
		const failures = new PreCompactionBarrier();
		d.compactError = new Error("boom");
		failures.arm("fail-1", clock.now());
		expect(await runBarrier(failures, d, deps)).toBe("failed");
		failures.arm("fail-2", clock.now());
		expect(await runBarrier(failures, d, deps)).toBe("escalated");
	});

	test("unsupported latch clears when the driver side changes, then re-arms and re-probes (r56 C-F5)", async () => {
		const barrier = new PreCompactionBarrier();
		const d = new GuardTestDriver();
		d.side = "agy";
		await started(d);
		const deps = barrierDeps();

		// The agy side refuses compaction: the latch sets and arms report "unsupported".
		d.compactError = new OmpDriverError("rpc_error", "agy 드라이버는 compact를 지원하지 않습니다");
		expect(barrier.arm("agy", clock.now()).queued).toBe(true);
		expect(await runBarrier(barrier, d, deps)).toBe("unsupported");
		expect(barrier.compactUnsupported).toBe(true);
		expect(barrier.arm("after-unsupported", clock.now())).toEqual({ queued: false, status: "unsupported" });

		// Turns now run on the omp fallback side: the pre-prompt runIfPending sees the side change
		// and clears the latch, so the next overflow re-arms instead of reporting "unsupported".
		d.side = "fallback";
		expect(await runBarrier(barrier, d, deps)).toBe("none");
		expect(barrier.compactUnsupported).toBe(false);
		expect(barrier.noteOverflow(deps)).toEqual({ queued: true, escalated: false, status: "armed" });
		d.compactError = undefined;
		expect(await runBarrier(barrier, d, deps)).toBe("ran");

		// A refusal on the fallback side latches again, scoped to that side: returning to agy
		// clears it the same way, and a replaced driver object clears it too.
		d.compactError = new OmpDriverError("rpc_error", "omp 드라이버는 compact를 지원하지 않습니다");
		expect(barrier.arm("fallback", clock.now()).queued).toBe(true);
		expect(await runBarrier(barrier, d, deps)).toBe("unsupported");
		d.side = "agy";
		expect(await runBarrier(barrier, d, deps)).toBe("none");
		expect(barrier.compactUnsupported).toBe(false);
	});

	test("coalescePendingCompacts merges contiguous pending /compact rows into the finished command", () => {
		store.ensureOrigin(ORIGIN, join(dir, "s-compact"));
		const c1 = msg(COMMAND_TEXT.compact);
		const c2 = msg(COMMAND_TEXT.compact);
		const c3 = msg(COMMAND_TEXT.compact);
		const follow = msg("plain question after compacts");
		recordAfterFinishedCompact(c1, c2, c3, follow);

		expect(coalescePendingCompacts({ store, originKey: ORIGIN, log: log() }, c1.platformMessageId)).toBe(2);
		expect(settled(c2.platformMessageId)).toBe("answered");
		expect(settled(c3.platformMessageId)).toBe("answered");
		expect(settled(follow.platformMessageId)).toBe("pending");
	});

	test("compactCommand: a ledger failure after a successful compact() still returns the compacted summary (r72 F4)", async () => {
		const d = await started(new GuardTestDriver({ sessionFile: join(dir, "r72-f4-session.jsonl") }));
		// The only throw surface in chargeSessionWindow's main path is the store read
		// (`store.getCursor`): compact() itself succeeds, only the ledger read fails.
		const deps = {
			originKey: ORIGIN,
			clock,
			log: log(),
			store: storeFailingGetCursor("store down"),
			timezone: "Asia/Seoul",
		} as unknown as MailboxDeps;
		const host = {
			deps,
			ensureDriver: async () => d,
			markCompacted: () => {},
		} as unknown as MailboxHost;
		const summary = await compactCommand(host, "", "compact:r72-f4", "th:r72-f4");
		expect(summary).toContain("🗜 컨텍스트를 압축했습니다");
		expect(lines.some((l) => l.includes("usage_daily_failed"))).toBe(true);
	});

	test("runIfPending: a ledger failure after successful compact() is not a compaction failure (r71 F4)", async () => {
		const barrier = new PreCompactionBarrier();
		// state() must report a session file so the charge reads the charged cursor; the throw below
		// fires before the file is ever read, so the path itself can stay nonexistent.
		const d = await started(new GuardTestDriver({ sessionFile: join(dir, "r71-f4-session.jsonl") }));
		// The only throw surface in chargeSessionWindow's main path is store.getCursor
		// (mailbox-ledger.ts): the compact() itself succeeds, only the ledger read fails.
		const deps = barrierDeps(storeFailingGetCursor("store getCursor boom"));

		// Twice armed, twice "ran": the ledger failure must not consume the barrier's
		// unresolved budget (base: 1st "failed", 2nd "escalated").
		barrier.arm("f4-1", clock.now());
		expect(await runBarrier(barrier, d, deps)).toBe("ran");
		expect(barrier.unresolved).toBe(0);
		barrier.arm("f4-2", clock.now());
		expect(await runBarrier(barrier, d, deps)).toBe("ran");
		expect(barrier.unresolved).toBe(0);
		expect(barrier.escalated).toBe(false);
	});

	test("coalescePendingCompacts stops at a running compact row instead of merging past it (r71 F8)", () => {
		store.ensureOrigin(ORIGIN, join(dir, "s-compact-f8"));
		const c1 = msg(COMMAND_TEXT.compact);
		const c2 = msg(COMMAND_TEXT.compact);
		const c3 = msg(COMMAND_TEXT.compact);
		recordAfterFinishedCompact(c1, c2, c3);
		// c2 is dispatched — its compact() is still running — with c3 pending behind it.
		store.markDispatched(c2.platformMessageId, { opRef: `compact:${c2.platformMessageId}`, entryCursor: null });

		// "Immediately after" means the running row ends the run: nothing merges past it
		// (base: merges c3 into c1 and records the "merged" answer for it).
		expect(coalescePendingCompacts({ store, originKey: ORIGIN, log: log() }, c1.platformMessageId)).toBe(0);
		expect(settled(c2.platformMessageId)).toBe("dispatched");
		expect(settled(c3.platformMessageId)).toBe("pending");
	});
	test("RpcOmpDriver.compact coalesces concurrent calls and clears slot on error and stop()", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("compact", () => "hold");
		const driver = new RpcOmpDriver({
			ompExecutable: fakeOmpExecutable(dir),
			cwd: dir,
			sessionDir: join(dir, "rpc-s"),
			spawn: peer.spawn,
		});
		await driver.start();
		try {
			const p1 = driver.compact("focus");
			const p2 = driver.compact("focus");
			const cmd = await peer.command((c) => c.type === "compact");
			expect(peer.commands.filter((c) => c.type === "compact")).toHaveLength(1);
			peer.respond(cmd, { data: { summary: "s", firstKeptEntryId: "e1", tokensBefore: 1234 } });
			const [r1, r2] = await Promise.all([p1, p2]);
			expect(r1).toMatchObject({ summary: "s", tokensBefore: 1234 });
			expect(r2).toEqual(r1);

			// Subsequent rejection clears the single-flight slot so a later retry issues a new RPC request.
			peer.replies.set("compact", () => ({ error: "nothing to compact" }));
			await expect(driver.compact()).rejects.toThrow("nothing to compact");
			peer.replies.set("compact", () => ({ data: { summary: "ok", firstKeptEntryId: "e2", tokensBefore: 500 } }));
			await expect(driver.compact()).resolves.toMatchObject({ tokensBefore: 500 });
		} finally {
			await driver.stop();
		}
	});
});

describe("fresh session persistence before first prompt", () => {
	test("calls ensureSessionOnDisk after launchRefusal and before setTodos/prompt, ignores failure, and forwards through NamespacedDriver", async () => {
		const dir = tempDir("jabbu-fresh-persist-");
		const clock = new FakeClock();
		const store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		const sessions = new FakeSessionStore();
		const lines: string[] = [];
		const events: string[] = [];
		let refuse: string | undefined;
		let persistError: Error | undefined;
		class PersistTestDriver extends FakeOmpDriver {
			#persisted: string | undefined;
			async ensureSessionOnDisk(): Promise<string | undefined> {
				events.push("ensureSessionOnDisk");
				if (persistError !== undefined) throw persistError;
				const persisted = join(dir, "persisted.jsonl");
				this.#persisted = persisted;
				this.calls.push(`ensureSessionOnDisk:${persisted}`);
				return persisted;
			}
			override async state() {
				const base = await super.state();
				return this.#persisted === undefined ? base : { ...base, sessionFile: this.#persisted };
			}
			override async setTodos(phases: Parameters<FakeOmpDriver["setTodos"]>[0]) {
				events.push("setTodos");
				return super.setTodos(phases);
			}
			override async prompt(text: string) {
				events.push("prompt");
				return super.prompt(text);
			}
		}
		const router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			statusProvider: () => "status",
			launchRefusal: () => (refuse === undefined ? undefined : Promise.resolve(refuse)),
			initialTodos: () => [{ name: "Phase 1", tasks: [{ content: "Do work", status: "pending" }] }],
			driverFactory: (_origin, sessionDir) =>
				new NamespacedDriver(new PersistTestDriver({ sessionDir, store: sessions, holdTurns: false }), "ns1"),
		});
		try {
			// 1. launchRefusal rejects before ensureSessionOnDisk runs.
			refuse = "bad model";
			await router.route({
				platformMessageId: "fp-1",
				originKey: "discord/dm/200000000000000001",
				ownerVerified: true,
				text: "refused kickoff",
				threadRef: "th:fp-1",
			});
			expect(events).toEqual([]);

			// 2. modelHold holds before ensureSessionOnDisk runs.
			refuse = undefined;
			const holdOrigin = "discord/dm/200000000000000002";
			store.ensureOrigin(holdOrigin, join(dir, "sessions", "hold"));
			store.setOriginSettings(holdOrigin, { model: "fake/missing" });
			await router.route({
				platformMessageId: "fp-2",
				originKey: holdOrigin,
				ownerVerified: true,
				text: "held kickoff",
				threadRef: "th:fp-2",
			});
			expect(events).toEqual([]);

			// 3. Normal fresh kickoff runs ensureSessionOnDisk before setTodos and prompt.
			const normalOrigin = "discord/dm/200000000000000003";
			await router.route({
				platformMessageId: "fp-3",
				originKey: normalOrigin,
				ownerVerified: true,
				text: "normal kickoff",
				threadRef: "th:fp-3",
			});
			expect(events).toEqual(["ensureSessionOnDisk", "setTodos", "prompt"]);
			expect(await router.mailbox(normalOrigin).openSessionFile()).toBe(join(dir, "persisted.jsonl"));

			// 4. Failure in ensureSessionOnDisk warns and still delivers the prompt.
			events.length = 0;
			persistError = new Error("disk full");
			await router.route({
				platformMessageId: "fp-4",
				originKey: "discord/dm/200000000000000004",
				ownerVerified: true,
				text: "fallback kickoff",
				threadRef: "th:fp-4",
			});
			expect(events).toEqual(["ensureSessionOnDisk", "setTodos", "prompt"]);
			expect(lines.some((line) => line.includes("fresh_session_persist_failed"))).toBe(true);

			// 5. NamespacedDriver omits ensureSessionOnDisk when the inner driver does not support it.
			const plain = new NamespacedDriver(new FakeOmpDriver({ sessionDir: join(dir, "plain"), store: sessions }), "ns2");
			expect(plain.ensureSessionOnDisk).toBeUndefined();
		} finally {
			await router.close();
			store.close();
		}
	});
});

describe("session lease guard before spawning a driver", () => {
	const ORIGIN = "discord/dm/200000000000000001";
	const EXPECTED = "/sessions/resume-target.jsonl";
	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let sessions: FakeSessionStore;
	let spawned: number;
	let leaseCalls: number;
	let driver: FakeOmpDriver | undefined;

	beforeEach(() => {
		dir = tempDir("jabbu-lease-guard-");
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		sessions = new FakeSessionStore();
		spawned = 0;
		leaseCalls = 0;
		driver = undefined;
	});

	afterEach(async () => {
		await driver?.stop();
		store.close();
	});

	const depsWith = (lease: SessionLeaseCheck) => {
		return {
			store,
			originKey: ORIGIN,
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			driverFactory: (_origin: string, sessionDir: string) => {
				spawned += 1;
				driver = new FakeOmpDriver({ sessionDir, store: sessions });
				return driver;
			},
			checkSessionLease: async () => {
				leaseCalls += 1;
				return lease;
			},
		};
	};

	for (const status of ["held", "unknown", "timed_out"] as const) {
		test(`${status}: throws SessionLeaseHeldError before spawning and leaves the create budget clean`, async () => {
			const origin = store.ensureOrigin(ORIGIN, join(dir, "s"));
			await expect(
				openOriginWithBudget(depsWith({ status, detail: "probe detail" }), origin, EXPECTED),
			).rejects.toBeInstanceOf(SessionLeaseHeldError);
			expect(leaseCalls).toBe(1);
			expect(spawned).toBe(0);
			expect(readSessionCreateBudget(store, ORIGIN)).toBeUndefined();
		});
	}

	test("free: spawns and starts the driver, budget stays clean", async () => {
		const origin = store.ensureOrigin(ORIGIN, join(dir, "s"));
		const opened = await openOriginWithBudget(depsWith({ status: "free" }), origin, EXPECTED);
		expect(opened.driver).toBe(driver as OmpSessionDriver);
		expect(leaseCalls).toBe(1);
		expect(spawned).toBe(1);
		expect(readSessionCreateBudget(store, ORIGIN)).toBeUndefined();
	});

	test("no expected session: the lease query is skipped and the driver still starts", async () => {
		const origin = store.ensureOrigin(ORIGIN, join(dir, "s"));
		await openOriginWithBudget(depsWith({ status: "held" }), origin, undefined);
		expect(leaseCalls).toBe(0);
		expect(spawned).toBe(1);
	});

	test("dispatchFailureOutcome maps the lease error to session_lease_held, with and without a peer", () => {
		const failure = new SessionLeaseHeldError("held");
		const owner = dispatchFailureOutcome(failure, undefined, undefined);
		expect(owner.code).toBe("session_lease_held");
		expect(owner.rawReason).toBe(failure.message);
		expect(owner.notice).toBe(`[turn failed] ${failure.message}`);
		expect(owner.notice).toContain("다른 omp 터미널이 이 세션을 잡고 있어");

		const peer = dispatchFailureOutcome(failure, { userId: "300000000000000009", fromFailureNotice: false }, undefined);
		expect(peer.code).toBe("session_lease_held");
		expect(peer.notice).toContain(mentionToken("300000000000000009"));
		expect(peer.notice).not.toBe(owner.notice);
	});
});
