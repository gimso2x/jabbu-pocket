import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mentionToken } from "../src/channel/port";
import {
	COMPACTION_BARRIER_STALE_MS,
	coalescePendingCompacts,
	compactCommand,
	createCompactionBarrierPersistence,
	PreCompactionBarrier,
} from "../src/core/mailbox-compaction-barrier";
import { RefusalFallbackTracker } from "../src/core/mailbox-fallback";
import { chargeSessionWindow } from "../src/core/mailbox-ledger";
import {
	assertSessionCreateAllowed,
	clearSessionCreateBudget,
	dispatchFailureOutcome,
	isPresetAbandoned,
	isSessionCreateHeld,
	openOriginWithBudget,
	PRESET_MAX_NON_TRANSIENT_FAILURES,
	PRESET_MAX_TRANSIENT_FAILURES,
	readSessionCreateBudget,
	recordSessionCreateFailure,
	releaseSessionCreateBudgetForRetry,
	SESSION_CREATE_MAX_FAILURES,
	SessionCreateHeldError,
	SessionLeaseHeldError,
} from "../src/core/mailbox-session-guard";
import { applyOriginSettings } from "../src/core/mailbox-settings";
import { COMPACTION_FAILED_REFRESH_MAX } from "../src/core/mailbox-stall";
import type { MailboxDeps, MailboxHost } from "../src/core/mailbox-types";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { readSessionEntriesSince } from "../src/core/tool-free-recovery";
import { COMMAND_TEXT, type InboundRecord, STALL_MS } from "../src/core/types";
import { NamespacedDriver } from "../src/daemon/opref";
import { createLogger } from "../src/log";
import { OmpDriverError, type OmpEvent, type OmpSessionDriver, type OmpState } from "../src/omp/driver";
import { RpcOmpDriver } from "../src/omp/rpc-driver";
import type { SessionLeaseCheck } from "../src/omp/session-lease";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { localDay } from "../src/time";
import { formatChargedCursor } from "../src/turn/cost-cap";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { ListeningDriver } from "./helpers/listening-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("mailbox-session-guard", () => {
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
			store = openBotStore(dbPath, clock);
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
			store = openBotStore(dbPath, clock);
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

			const apply = (driver: OmpSessionDriver, originKey = ORIGIN, row = origin) =>
				applyOriginSettings({ driver, store, originKey, origin: row, defaultModel: undefined, log: log() });

			// Two non-transient failures abandon the model and thinking guards.
			const narrow: FakeOmpDriverOptions = {
				models: ["fake/alpha"],
				thinkingLevels: ["off", "low"],
			};
			const d1 = await started(new FakeOmpDriver(narrow));
			await apply(d1);
			await apply(d1);
			expect(lines.some((l) => l.includes("preset_apply_abandoned") && l.includes("kind=model"))).toBe(true);
			expect(lines.some((l) => l.includes("preset_apply_abandoned") && l.includes("kind=thinking"))).toBe(true);

			// 3rd spawn skips setThinking and the model warnings completely.
			lines = [];
			const spyDriver = await started(new GuardTestDriver(narrow));
			let setThinkingCalls = 0;
			spyDriver.setThinking = async () => {
				setThinkingCalls += 1;
			};
			await apply(spyDriver);
			expect(setThinkingCalls).toBe(0);
			expect(lines.some((l) => l.includes("thinking_apply_failed"))).toBe(false);
			expect(lines.some((l) => l.includes("model_apply_unavailable"))).toBe(false);

			// An explicit /model clears its preset abandonment guard; the thinking one stays until a preset is picked.
			nextDriverConfig = () => ({ models: ["fake/alpha", "fake/beta"], thinkingLevels: ["off", "high"] });
			await router.route(msg(`${COMMAND_TEXT.model} fake/beta`));
			const refreshed = store.getOrigin(ORIGIN);
			expect(refreshed?.model).toBe("fake/beta");
			expect(isPresetAbandoned(store, ORIGIN, "model", "fake/removed")).toBe(false);
			expect(isPresetAbandoned(store, ORIGIN, "thinking", "xhigh")).toBe(true);
			await router.mailbox(ORIGIN).stopWhenIdle();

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

			const refusal = {
				type: "retry_fallback_applied",
				from: "fake/alpha",
				to: "fake/beta",
				reason: "Refusal",
			} as const;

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

		test("PreCompactionBarrier excludes proved-nothing failures from escalation budget", async () => {
			const barrier = new PreCompactionBarrier();
			const d = await started(new GuardTestDriver());
			const deps = barrierDeps();
			for (const message of [
				"429 rate limit exceeded",
				"401 unauthorized: invalid api key",
				"529 overloaded_error",
				"Request timed out",
				"compaction aborted by host",
			]) {
				d.compactError = new Error(message);
				expect(barrier.arm("pre", clock.now())).toEqual({ queued: true, status: "armed" });
				expect(await runBarrier(barrier, d, deps)).toBe("failed");
				expect(barrier.unresolved).toBe(0);
				expect(barrier.escalated).toBe(false);
			}
			// Normal generic failures still escalate in 2 attempts.
			d.compactError = new Error("corrupt summary payload");
			expect(barrier.arm("gen-1", clock.now()).queued).toBe(true);
			expect(await runBarrier(barrier, d, deps)).toBe("failed");
			expect(barrier.unresolved).toBe(1);
			expect(barrier.arm("gen-2", clock.now()).queued).toBe(true);
			expect(await runBarrier(barrier, d, deps)).toBe("escalated");
			expect(barrier.escalated).toBe(true);
		});

		test("PreCompactionBarrier persists unresolved count and escalation across restart within the same epoch", async () => {
			store.ensureOrigin(ORIGIN, join(dir, "sessions", "e1"));
			const persistence = createCompactionBarrierPersistence(store, ORIGIN);
			const d = await started(new GuardTestDriver());
			const deps = barrierDeps();
			const first = new PreCompactionBarrier(persistence);
			d.compactError = new Error("corrupt summary payload");

			// 1 counted failure persists unresolved=1.
			first.arm("fail-1", clock.now());
			expect(await runBarrier(first, d, deps)).toBe("failed");
			const restored1 = new PreCompactionBarrier(persistence);
			expect(restored1.unresolved).toBe(1);
			expect(restored1.escalated).toBe(false);

			// 2nd failure on the rebuilt instance escalates and persists escalated=true.
			restored1.arm("fail-2", clock.now());
			expect(await runBarrier(restored1, d, deps)).toBe("escalated");
			const restored2 = new PreCompactionBarrier(persistence);
			expect(restored2.unresolved).toBe(2);
			expect(restored2.escalated).toBe(true);

			// New epoch ignores prior epoch's persisted cursor.
			store.newEpoch(ORIGIN, join(dir, "sessions", "e2"));
			const nextEpoch = new PreCompactionBarrier(persistence);
			expect(nextEpoch.unresolved).toBe(0);
			expect(nextEpoch.escalated).toBe(false);

			// Clean turn clears persisted state on current epoch.
			nextEpoch.arm("fail-e2", clock.now());
			expect(await runBarrier(nextEpoch, d, deps)).toBe("failed");
			expect(new PreCompactionBarrier(persistence).unresolved).toBe(1);
			nextEpoch.markTurnCompleted();
			expect(new PreCompactionBarrier(persistence).unresolved).toBe(0);

			// Clean barrier never writes deleteCursor on markTurnCompleted().
			let deletes = 0;
			const spy = {
				load: () => undefined,
				save: () => undefined,
				clear: () => {
					deletes += 1;
				},
				currentEpoch: () => 2,
			};
			const clean = new PreCompactionBarrier(spy);
			clean.markTurnCompleted();
			clean.reset();
			expect(deletes).toBe(0);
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

		test("compactCommand: a blank summary fails without marking compacted and logs a warning", async () => {
			for (const summary of ["", " \t "]) {
				const d = await started(new GuardTestDriver({ sessionFile: join(dir, "blank-compact.jsonl") }));
				d.compact = async () => ({ summary, tokensBefore: 500 });
				let marked = 0;
				const host = {
					deps: { originKey: ORIGIN, clock, log: log(), store, timezone: "Asia/Seoul" } as unknown as MailboxDeps,
					ensureDriver: async () => d,
					markCompacted: () => {
						marked += 1;
					},
				} as unknown as MailboxHost;
				await expect(compactCommand(host, "", "compact:blank", "th:blank")).rejects.toMatchObject({
					name: "OmpDriverError",
					code: "rpc_error",
				});
				expect(marked).toBe(0);
				expect(lines.some((l) => l.includes("event=compact_empty_summary"))).toBe(true);
				expect(lines.some((l) => l.includes("event=compacted"))).toBe(false);
			}
		});

		test("runIfPending: a blank summary counts as a compaction failure without marking cache compacted", async () => {
			const barrier = new PreCompactionBarrier();
			const d = await started(new GuardTestDriver({ sessionFile: join(dir, "blank-barrier.jsonl") }));
			d.compact = async () => ({ summary: "  \n", tokensBefore: 500 });
			const deps = barrierDeps(store);
			let marked = 0;
			const mark = () => {
				marked += 1;
			};

			barrier.arm("blank-1", clock.now());
			expect(await barrier.runIfPending(d, deps, () => false, mark)).toBe("failed");
			expect(marked).toBe(0);
			expect(barrier.unresolved).toBe(1);

			barrier.arm("blank-2", clock.now());
			expect(await barrier.runIfPending(d, deps, () => false, mark)).toBe("escalated");
			expect(marked).toBe(0);
			expect(barrier.unresolved).toBe(2);
			expect(barrier.escalated).toBe(true);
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
			store = openBotStore(join(dir, "jabbu.db"), clock);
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

			const peer = dispatchFailureOutcome(
				failure,
				{ userId: "300000000000000009", fromFailureNotice: false },
				undefined,
			);
			expect(peer.code).toBe("session_lease_held");
			expect(peer.notice).toContain(mentionToken("300000000000000009"));
			expect(peer.notice).not.toBe(owner.notice);
		});
	});

	describe("fresh session persistence before first prompt", () => {
		test("calls ensureSessionOnDisk after launchRefusal and before setTodos/prompt, ignores failure, and forwards through NamespacedDriver", async () => {
			const dir = tempDir("jabbu-fresh-persist-");
			const clock = new FakeClock();
			const store = openBotStore(join(dir, "jabbu.db"), clock);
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
				const plain = new NamespacedDriver(
					new FakeOmpDriver({ sessionDir: join(dir, "plain"), store: sessions }),
					"ns2",
				);
				expect(plain.ensureSessionOnDisk).toBeUndefined();
			} finally {
				await router.close();
				store.close();
			}
		});
	});
});

describe("mailbox-compaction-events", () => {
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
				// Blank summaries must not count as compaction success or consume an armed barrier.
				{ type: "auto_compaction_end", aborted: false, result: { summary: "", tokensBefore: 100 } },
				{ type: "auto_compaction_end", aborted: false, result: { summary: " \n\t ", tokensBefore: 100 } },
			];
			for (const end of ends) expect(observe(end)).toEqual({ compacting: false, marked: 0 });
		});

		test("a blank summary end leaves an armed barrier pending", () => {
			for (const summary of ["", " \n\t "]) {
				const barrier = new PreCompactionBarrier();
				barrier.arm("context_overflow", 1000);
				let marked = 0;
				const compacting = barrier.observeEvent(
					{ type: "auto_compaction_end", aborted: false, result: { summary, tokensBefore: 100 } },
					() => {
						marked += 1;
					},
				);
				expect(compacting).toBe(false);
				expect(marked).toBe(0);
				expect(barrier.pending).toBeDefined();
			}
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
			store = openBotStore(join(dir, "jabbu.db"), clock);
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
			const compactCalls = (d: FakeOmpDriver | undefined): number =>
				d?.calls.filter((c) => c === "compact").length ?? 0;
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
});

// Round 51 (quota & fallback): `chargeSessionWindow` and the session-file tail reader, tested directly
// against a real store instead of through the mailbox harness.
describe("mailbox-ledger", () => {
	const tempDir = useTempDirs();

	const ORIGIN = "discord/dm/200000000000000009";

	const ts = (ms: number): string => new Date(ms).toISOString();

	function writeJsonl(file: string, records: readonly unknown[]): void {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	}

	/** A priced assistant call in the main session file. */
	const mainCall = (id: string, at: number, cost: number): Record<string, unknown> => ({
		id,
		type: "message",
		timestamp: ts(at),
		message: { role: "assistant", usage: { cost: { total: cost } } },
	});

	/** A priced call in a sub-agent transcript beside the session file. */
	const subCall = (at: number, cost: number): Record<string, unknown> => ({
		id: `sub-${at}`,
		type: "model_usage",
		timestamp: ts(at),
		usage: { cost: { total: cost } },
	});

	describe("chargeSessionWindow", () => {
		let dir: string;
		let clock: FakeClock;
		let store: Store;
		let deps: MailboxDeps;
		let charged: Array<{ cost: number; calls: number }>;
		/** The session file under test, and the turn's start (the clock's start). */
		let file: string;
		let from: number;

		beforeEach(() => {
			dir = tempDir("jabbu-ledger-");
			file = join(dir, "session.jsonl");
			clock = new FakeClock(Date.UTC(2026, 10, 10, 12, 0, 0));
			from = clock.now();
			store = openStore({ path: join(dir, "jabbu.db"), clock, redact });
			deps = {
				originKey: ORIGIN,
				store,
				clock,
				timezone: "Asia/Seoul",
				log: createLogger({ sink: () => {}, clock, redact }),
			} as unknown as MailboxDeps;
			charged = [];
			const realAdd = store.addDailyUsage.bind(store);
			store.addDailyUsage = (input) => {
				charged.push({ cost: input.cost, calls: input.calls });
				realAdd(input);
			};
		});

		afterEach(() => {
			store.close();
		});

		const stubDriver = (state: () => Promise<OmpState>): OmpSessionDriver => ({ state }) as unknown as OmpSessionDriver;
		/** A child whose `driver.state()` fails. */
		const failingDriver = stubDriver(() => Promise.reject(new Error("child gone")));
		/** A live, idle child on `file` with `messageCount` entries. */
		const liveDriver = (messageCount: number) =>
			stubDriver(() =>
				Promise.resolve({
					sessionId: "s1",
					sessionFile: file,
					idle: true,
					settled: true,
					queuedMessageCount: 0,
					messageCount,
				}),
			);
		/** A charge whose `driver.state()` fails: the live `fallbackCost` and `file` are all it has. */
		const chargeWithoutState = (input: {
			opRef: string;
			fallbackAfterEntryId: string | null;
			from: number;
			fallbackCost: number;
		}) => chargeSessionWindow(deps, { driver: failingDriver, sessionFile: file, ...input });

		/** Writes `file`: the session header, the user entry u0 and a $1 call a1, then `later`. */
		const writeSessionThroughA1 = (...later: unknown[]) =>
			writeJsonl(file, [
				{ type: "session", version: 3, id: "s1", timestamp: ts(from) },
				{ id: "u0", type: "message", timestamp: ts(from), message: { role: "user", content: [] } },
				mainCall("a1", from + 1_000, 1),
				...later,
			]);

		/** Turn 1 after u0, a $1 call a1 and a trailing $0.50 usage record, charged live: the cursor moves past both. */
		async function chargeTurnOne(opRef: string): Promise<void> {
			writeJsonl(file, [
				{ id: "u0", type: "message", timestamp: ts(from), message: { role: "user" } },
				mainCall("a1", from + 1_000, 1),
				{ type: "model_usage", timestamp: ts(from + 2_000), usage: { cost: { total: 0.5 } } },
			]);
			clock.advance(60_000);
			await chargeSessionWindow(deps, { driver: liveDriver(3), opRef, fallbackAfterEntryId: "u0", from });
			expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${file}\ta1\t1`);
		}

		test("F3: when the live total wins on cost, the file's main-session calls are still counted", async () => {
			writeJsonl(file, [
				{ type: "session", version: 3, id: "s1", timestamp: ts(from) },
				mainCall("e1", from + 1_000, 0.1),
				mainCall("e2", from + 2_000, 0.1),
				mainCall("e3", from + 3_000, 0.1),
			]);
			// Two sub-agent calls beside the session file (the window already includes them).
			writeJsonl(join(dir, "session", "sub.jsonl"), [subCall(from + 1_500, 0.05), subCall(from + 2_500, 0.05)]);
			clock.advance(60_000);
			await chargeWithoutState({ opRef: "op-f3", fallbackAfterEntryId: null, from, fallbackCost: 10 });
			// File cost 0.4 (3 x 0.1 main + 2 x 0.05 sub) loses to the live total 10.1, so cost is the live
			// total — but calls are the file window's 5, not 1 + 2 sub-agent calls.
			expect(charged).toHaveLength(1);
			expect(charged[0]?.cost).toBeCloseTo(10.1, 6);
			expect(charged[0]?.calls).toBe(5);
			expect(store.dailyCost(localDay(clock.now(), "Asia/Seoul"), ORIGIN)).toBeCloseTo(10.1, 6);
		});

		test("F6: a side-tagged cursor reads the window from the bare entry id", async () => {
			writeJsonl(file, [
				{ type: "session", version: 3, id: "s1", timestamp: ts(from) },
				{ id: "e1", type: "model_change", timestamp: ts(from) },
				mainCall("e2", from + 1_000, 0.4),
				mainCall("e3", from + 2_000, 0.6),
			]);
			clock.advance(60_000);
			await chargeSessionWindow(deps, {
				driver: liveDriver(3),
				opRef: "op-f6",
				// What the fallback wrapper hands over: `driver.leafId()` carries the `fallback:` side tag.
				fallbackAfterEntryId: "fallback:e1",
				from,
			});
			expect(charged).toEqual([{ cost: 1, calls: 2 }]);
			expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${file}\te3`);
		});

		test("F1 (r74): a fallback re-read starts at the charged cursor, not the turn's entry cursor", async () => {
			await chargeTurnOne("op-r74-f1");
			// Turn 1 settles the trailing $0.50 and moves the cursor past it.
			expect(charged).toEqual([{ cost: 1.5, calls: 2 }]);
			// Turn 2 writes one more call, then its charge hits a failing driver.state().
			appendFileSync(file, `${JSON.stringify(mainCall("a2", from + 3_000, 0.25))}\n`);
			clock.advance(60_000);
			await chargeWithoutState({
				opRef: "op-r74-f1-fallback",
				fallbackAfterEntryId: "a1",
				from: clock.now(),
				fallbackCost: 0.25,
			});
			// Only the new $0.25: the $0.50 trailing usage turn 1 settled is not charged a second time.
			expect(charged).toEqual([
				{ cost: 1.5, calls: 2 },
				{ cost: 0.25, calls: 1 },
			]);
			expect(store.dailyCost(localDay(clock.now(), "Asia/Seoul"), ORIGIN)).toBeCloseTo(1.75, 6);
		});

		test("F1 (r74): a fallback re-read retries from the turn's cursor when the charged entry is gone", async () => {
			await chargeTurnOne("op-r74-f1b");
			// Compaction rewrote the file without the charged entry; the new leaf is a2, with a3 after it.
			writeJsonl(file, [
				{ id: "u0", type: "message", timestamp: ts(from), message: { role: "user" } },
				mainCall("a2", from + 3_000, 0.25),
				mainCall("a3", from + 4_000, 0.75),
			]);
			clock.advance(60_000);
			await chargeWithoutState({
				opRef: "op-r74-f1b-fallback",
				fallbackAfterEntryId: "a2",
				from: clock.now(),
				fallbackCost: 0.25,
			});
			// The charged entry is gone, so the re-read falls back to the turn's cursor and charges a3's $0.75
			// (more than the live $0.25) instead of failing the re-read outright.
			expect(charged).toEqual([
				{ cost: 1.5, calls: 2 },
				{ cost: 0.75, calls: 1 },
			]);
		});

		test("F1 (r70): a failed state() with no fallback keeps the charged cursor for retry", async () => {
			writeJsonl(file, [
				{ type: "session", version: 3, id: "s1", timestamp: ts(from) },
				{ id: "e1", type: "model_change", timestamp: ts(from) },
				{ id: "m1", type: "model_usage", timestamp: ts(from + 1_000), usage: { cost: { total: 0.5 } } },
				{ id: "m2", type: "model_usage", timestamp: ts(from + 2_000), usage: { cost: { total: 0.7 } } },
			]);
			// The barrier already charged through e1; the compaction spend after it is uncharged.
			store.setCursor(`charged:${ORIGIN}`, `${file}\te1`);
			clock.advance(60_000);
			// Barrier-shaped call: no fallbackCost, no sessionFile, and driver.state() throws.
			await chargeSessionWindow(deps, {
				driver: failingDriver,
				opRef: "op-r70-f1",
				fallbackAfterEntryId: "e1",
				from,
			});
			// Nothing was read and nothing was charged, so the cursor must survive for the retry.
			expect(charged).toEqual([]);
			expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${file}\te1`);
			// The retry reads the window from the kept cursor and charges the compaction spend.
			await chargeSessionWindow(deps, {
				driver: liveDriver(4),
				opRef: "op-r70-f1-retry",
				fallbackAfterEntryId: "e1",
				from,
			});
			expect(charged).toEqual([{ cost: 1.2, calls: 2 }]);
			expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${file}\tm2`);
		});

		test("F5 (r74): a first charge that lands nothing parks the cursor at the failed window's start", async () => {
			writeSessionThroughA1();
			writeJsonl(join(dir, "session", "sub.jsonl"), [subCall(from + 2_000, 2)]);
			clock.advance(60_000);
			// The first charge's store write fails once: nothing lands and no cursor is saved.
			const realCharge = store.chargeDailyUsage.bind(store);
			let failedOnce = false;
			store.chargeDailyUsage = (input, cursorKey, cursorValue) => {
				if (!failedOnce) {
					failedOnce = true;
					throw new Error("store write failed");
				}
				realCharge(input, cursorKey, cursorValue);
			};
			const driver = liveDriver(3);
			await chargeSessionWindow(deps, { driver, opRef: "op-r74-f5", fallbackAfterEntryId: "u0", from });
			// Nothing of the $3 window landed, but the park writes a $0 row that moves the cursor.
			expect(charged).toEqual([{ cost: 0, calls: 0 }]);
			expect(store.dailyCost(localDay(clock.now(), "Asia/Seoul"), ORIGIN)).toBe(0);
			// The cursor is parked at the failed window's start instead of staying absent.
			expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${file}\tu0`);
			// The next turn writes its own call and charges: the failed turn's $1 is recovered through the
			// parked cursor, plus its own $0.25 and the $2 sub-agent spend (r72 F1).
			writeSessionThroughA1(mainCall("a2", from + 3_000, 0.25));
			clock.advance(60_000);
			await chargeSessionWindow(deps, { driver, opRef: "op-r74-f5-retry", fallbackAfterEntryId: "a1", from });
			expect(charged).toEqual([
				{ cost: 0, calls: 0 },
				{ cost: 3.25, calls: 3 },
			]);
			expect(store.dailyCost(localDay(clock.now(), "Asia/Seoul"), ORIGIN)).toBeCloseTo(3.25, 6);
			// The charged sub-agent marks ride in the cursor (r73 C2 F1): the $2 sub record is marked charged.
			expect(store.getCursor(`charged:${ORIGIN}`)).toBe(
				formatChargedCursor(file, "a2", undefined, [{ file: join(dir, "session", "sub.jsonl"), records: 1 }]),
			);
		});

		/** After a landed $1 charge for a1, the next turn adds a $0.25 call a2 and charges only that. */
		async function expectNextTurnChargesOnlyA2(driver: OmpSessionDriver, opRef: string): Promise<void> {
			writeSessionThroughA1(mainCall("a2", from + 3_000, 0.25));
			clock.advance(60_000);
			await chargeSessionWindow(deps, { driver, opRef, fallbackAfterEntryId: "a1", from });
			expect(charged).toEqual([
				{ cost: 1, calls: 1 },
				{ cost: 0.25, calls: 1 },
			]);
			expect(store.dailyCost(localDay(clock.now(), "Asia/Seoul"), ORIGIN)).toBeCloseTo(1.25, 6);
			expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${file}\ta2`);
		}

		test("F5 (r74): a landed first charge does not park the cursor, so the retry charges only its own spend", async () => {
			writeSessionThroughA1();
			// No sub-agent spend in this control: the retry re-reads timestamp-windowed sub spend at this base
			// (pre-#1680: no cursorAt anchor), so a sub fixture would double-count here and mask the park
			// assertion. The sub-agent interaction is covered by the main F5 test above.
			clock.advance(60_000);
			const driver = liveDriver(3);
			await chargeSessionWindow(deps, { driver, opRef: "op-r74-f5-ok", fallbackAfterEntryId: "u0", from });
			expect(charged).toEqual([{ cost: 1, calls: 1 }]);
			expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${file}\ta1`);
			await expectNextTurnChargesOnlyA2(driver, "op-r74-f5-ok-retry");
		});

		test("F5 (r74): a fallback charge that lands deletes the cursor, so the next turn charges only its own spend", async () => {
			writeSessionThroughA1();
			// No sub-agent spend here; see the landed-charge control above.
			clock.advance(60_000);
			await chargeWithoutState({ opRef: "op-r74-f5-fallback", fallbackAfterEntryId: "u0", from, fallbackCost: 1 });
			expect(charged).toEqual([{ cost: 1, calls: 1 }]);
			expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
			await expectNextTurnChargesOnlyA2(liveDriver(4), "op-r74-f5-fallback-retry");
		});
	});

	describe("readSessionEntriesSince", () => {
		test("F6: side-tagged cursors read from the bare entry id", () => {
			const dir = tempDir("jabbu-tail-");
			const file = join(dir, "session.jsonl");
			writeJsonl(file, [
				{ id: "e1", type: "message", timestamp: ts(1_000), message: { role: "user", content: [] } },
				{ id: "e2", type: "message", timestamp: ts(2_000), message: { role: "assistant", content: [] } },
				{ id: "e3", type: "message", timestamp: ts(3_000), message: { role: "assistant", content: [] } },
			]);
			expect(readSessionEntriesSince(file, "fallback:e1")?.map((entry) => entry.id)).toEqual(["e2", "e3"]);
			expect(readSessionEntriesSince(file, "agy:e1")?.map((entry) => entry.id)).toEqual(["e2", "e3"]);
			expect(readSessionEntriesSince(file, "e1")?.map((entry) => entry.id)).toEqual(["e2", "e3"]);
			expect(readSessionEntriesSince(file, null)?.map((entry) => entry.id)).toEqual(["e1", "e2", "e3"]);
		});
	});
});

describe("releaseSessionCreateBudgetForRetry", () => {
	const log = createLogger({ sink: () => {}, clock: { now: () => 0 }, redact });
	const open = () => openBotStore(":memory:", { now: () => 0 });

	test("forgives one failure, lifts the hold, and one more failure re-locks", () => {
		const store = open();
		for (let i = 0; i < SESSION_CREATE_MAX_FAILURES; i++) recordSessionCreateFailure(store, "o1", "boom", i, log);
		expect(isSessionCreateHeld(store, "o1")?.failures).toBe(SESSION_CREATE_MAX_FAILURES);
		releaseSessionCreateBudgetForRetry(store, "o1");
		expect(isSessionCreateHeld(store, "o1")).toBeUndefined();
		expect(readSessionCreateBudget(store, "o1")).toMatchObject({
			failures: SESSION_CREATE_MAX_FAILURES - 1,
			exhausted: false,
			reason: "boom",
		});
		recordSessionCreateFailure(store, "o1", "again", 9, log);
		expect(isSessionCreateHeld(store, "o1")).toMatchObject({ failures: SESSION_CREATE_MAX_FAILURES, exhausted: true });
		store.close();
	});

	test("is a no-op without a budget or with zero failures", () => {
		const store = open();
		releaseSessionCreateBudgetForRetry(store, "none");
		expect(readSessionCreateBudget(store, "none")).toBeUndefined();
		store.setCursor(
			"session_create_budget:zero",
			JSON.stringify({ failures: 0, exhausted: false, reason: "", updatedAt: 1 }),
		);
		releaseSessionCreateBudgetForRetry(store, "zero");
		expect(readSessionCreateBudget(store, "zero")).toEqual({
			failures: 0,
			exhausted: false,
			reason: "",
			updatedAt: 1,
		});
		store.close();
	});
});
