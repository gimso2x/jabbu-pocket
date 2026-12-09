import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coalescePendingCompacts, compactCommand, PreCompactionBarrier } from "../src/core/mailbox-compaction-barrier";
import { RefusalFallbackTracker } from "../src/core/mailbox-fallback";
import {
	assertSessionCreateAllowed,
	clearSessionCreateBudget,
	PRESET_MAX_NON_TRANSIENT_FAILURES,
	PRESET_MAX_TRANSIENT_FAILURES,
	readSessionCreateBudget,
	SESSION_CREATE_MAX_FAILURES,
	SessionCreateHeldError,
} from "../src/core/mailbox-session-guard";
import { applyFastSetting, applyOriginSettings, FAST_CURSOR_PREFIX } from "../src/core/mailbox-settings";
import type { MailboxDeps, MailboxHost } from "../src/core/mailbox-types";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { COMMAND_TEXT, type InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { OmpDriverError, type OmpSessionDriver } from "../src/omp/driver";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import { RpcOmpDriver } from "../src/omp/rpc-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { ListeningDriver } from "./helpers/listening-driver";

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

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-session-guard-"));
		dbPath = join(dir, "jabbu.db");
		clock = new FakeClock();
		store = openBotStore(dbPath, clock, "Asia/Seoul");
		sessions = new FakeSessionStore();
		lines = [];
		spawnCount = 0;
		drivers = [];
		seq = 0;
		nextDriverConfig = () => ({});
		router = makeRouter();
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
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

		// Two non-transient failures abandon model, thinking, and fast guards.
		const d1 = new FakeOmpDriver({
			models: ["fake/alpha"],
			thinkingLevels: ["off", "low"],
			fastModeSupported: false,
		});
		await d1.start();
		try {
			await applyOriginSettings({ driver: d1, store, originKey: ORIGIN, origin, defaultModel: undefined, log: log() });
			await applyOriginSettings({ driver: d1, store, originKey: ORIGIN, origin, defaultModel: undefined, log: log() });
			expect(lines.some((l) => l.includes("preset_apply_abandoned") && l.includes("kind=model"))).toBe(true);
			expect(lines.some((l) => l.includes("preset_apply_abandoned") && l.includes("kind=thinking"))).toBe(true);
			expect(lines.some((l) => l.includes("preset_apply_abandoned") && l.includes("kind=fast"))).toBe(true);

			// 3rd spawn skips setThinking/setFastMode/model warnings completely.
			lines = [];
			const spyDriver = new GuardTestDriver({
				models: ["fake/alpha"],
				thinkingLevels: ["off", "low"],
				fastModeSupported: false,
			});
			await spyDriver.start();
			let setThinkingCalls = 0;
			let setFastCalls = 0;
			spyDriver.setThinking = async () => {
				setThinkingCalls += 1;
			};
			spyDriver.setFastMode = async () => {
				setFastCalls += 1;
				return { enabled: true, active: false };
			};
			try {
				await applyOriginSettings({
					driver: spyDriver,
					store,
					originKey: ORIGIN,
					origin,
					defaultModel: undefined,
					log: log(),
				});
				expect(setThinkingCalls).toBe(0);
				expect(setFastCalls).toBe(0);
				expect(lines.some((l) => l.includes("thinking_apply_failed"))).toBe(false);
				expect(lines.some((l) => l.includes("model_apply_unavailable"))).toBe(false);
				expect(lines.some((l) => l.includes("fast_apply_failed"))).toBe(false);
			} finally {
				await spyDriver.stop();
			}
		} finally {
			await d1.stop();
		}

		// Explicit /model, /thinking, /fast commands clear preset abandonment guards.
		nextDriverConfig = () => ({ models: ["fake/alpha", "fake/beta"], thinkingLevels: ["off", "high"] });
		await router.route(msg(`${COMMAND_TEXT.model} fake/beta`));
		await router.route(msg(`${COMMAND_TEXT.thinking} high`));
		await router.route(msg(`${COMMAND_TEXT.fast} off`));
		const refreshed = store.getOrigin(ORIGIN);
		expect(refreshed?.model).toBe("fake/beta");
		expect(refreshed?.thinking).toBe("high");
		await router.mailbox(ORIGIN).stopWhenIdle();
		const fastDriver = new FakeOmpDriver({ models: ["fake/alpha", "fake/beta"] });
		await fastDriver.start();
		try {
			await applyFastSetting(fastDriver, store, ORIGIN, log());
			expect(fastDriver.calls).toContain("setFastMode:false");
		} finally {
			await fastDriver.stop();
		}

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
		for (let i = 0; i < 4; i++) {
			await applyOriginSettings({
				driver: flakyDriver,
				store,
				originKey: transientOrigin,
				origin: tRow,
				defaultModel: undefined,
				log: log(),
			});
		}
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

		expect(
			tracker.observe({ type: "retry_fallback_applied", from: "fake/alpha", to: "fake/beta", reason: "Refusal" }, deps),
		).toBe(true);
		let permCalls = 0;
		const permDriver = {
			setModel: async () => {
				permCalls += 1;
				throw new OmpDriverError("rpc_error", "model removed");
			},
		} as unknown as OmpSessionDriver;
		for (let i = 0; i < PRESET_MAX_NON_TRANSIENT_FAILURES + 1; i++) {
			await tracker.restoreBeforeTurn(permDriver, deps);
		}
		expect(permCalls).toBe(PRESET_MAX_NON_TRANSIENT_FAILURES);
		expect(lines.some((l) => l.includes("refusal_fallback_restore_abandoned"))).toBe(true);

		lines = [];
		expect(
			tracker.observe({ type: "retry_fallback_applied", from: "fake/alpha", to: "fake/beta", reason: "Refusal" }, deps),
		).toBe(true);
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

		// Turn 1 runs and consumes the single pre-compaction barrier before opening prompt.
		const t1 = msg("turn-1");
		const w1 = whenPrompt("turn-1");
		const p1 = router.route(t1);
		await w1;
		expect(drivers[0]?.calls.filter((c) => c === "compact").length).toBe(1);

		// While turn-1 runs, arm a new barrier, then send busy /compact-jabbu (which refuses) -> barrier stays armed.
		expect(mb.requestPreCompaction("after-turn-1")).toEqual({ queued: true, status: "armed" });
		const busyCompact = msg(COMMAND_TEXT.compact);
		await router.route(busyCompact);
		expect(settled(busyCompact.platformMessageId)).toBe("answered");

		drivers[0]?.release();
		await p1;

		// Turn 2 runs and consumes the preserved barrier; meanwhile an idle /compact consumes any armed barrier too.
		const t2 = msg("turn-2");
		const w2 = whenPrompt("turn-2");
		const p2 = router.route(t2);
		await w2;
		expect(drivers[0]?.calls.filter((c) => c === "compact").length).toBe(2);

		// Auto-compaction active while turn 2 runs skips the barrier armed for turn 3.
		expect(mb.requestPreCompaction("during-auto")).toEqual({ queued: true, status: "armed" });
		drivers[0]?.emitEvent({ type: "auto_compaction_start" });
		drivers[0]?.release();
		await p2;

		const t3 = msg("turn-3");
		const w3 = whenPrompt("turn-3");
		const p3 = router.route(t3);
		await w3;
		expect(lines.some((l) => l.includes("compaction_barrier_skipped_auto"))).toBe(true);
		expect(drivers[0]?.calls.filter((c) => c === "compact").length).toBe(2);
		// The auto-compaction ended with a result: it did what the barrier asked, so the barrier is consumed.
		drivers[0]?.emitEvent({ type: "auto_compaction_end", result: { summary: "s", tokensBefore: 1 }, aborted: false });
		drivers[0]?.release();
		await p3;

		// Manual idle /compact-jabbu clears any armed barrier so next turn does not compact a second time.
		expect(mb.requestPreCompaction("before-manual")).toEqual({ queued: true, status: "armed" });
		const manualCompact = msg(COMMAND_TEXT.compact);
		await router.route(manualCompact);
		expect(settled(manualCompact.platformMessageId)).toBe("answered");
		expect(drivers[0]?.calls.filter((c) => c === "compact").length).toBe(3);
		const t4 = msg("turn-4");
		const w4 = whenPrompt("turn-4");
		const p4 = router.route(t4);
		await w4;
		drivers[0]?.release();
		await p4;
		expect(drivers[0]?.calls.filter((c) => c === "compact").length).toBe(3);

		// Unit checks on PreCompactionBarrier: unresolved overflow escalation, noop, agy unsupported, failed escalate.
		const barrier = new PreCompactionBarrier();
		const d = new GuardTestDriver();
		await d.start();
		try {
			const deps = { originKey: ORIGIN, clock, log: log(), store } as unknown as Parameters<
				PreCompactionBarrier["runIfPending"]
			>[1];

			// 2 unresolved overflow->compact->overflow cycles escalate once and block re-arm until clean turn.
			expect(barrier.noteOverflow(deps)).toEqual({ queued: true, escalated: false, status: "armed" });
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("ran");
			expect(barrier.noteOverflow(deps)).toEqual({ queued: true, escalated: false, status: "armed" });
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("ran");
			expect(barrier.noteOverflow(deps)).toEqual({ queued: false, escalated: true, status: "escalated" });
			expect(barrier.arm("after-escalate", clock.now())).toEqual({ queued: false, status: "escalated" });
			barrier.markTurnCompleted();
			expect(barrier.escalated).toBe(false);

			// Nothing-to-compact returns "ran" cleanly; agy unsupported returns "unsupported" cleanly.
			d.compactError = new Error("Nothing to compact (session too small)");
			expect(barrier.arm("small", clock.now()).queued).toBe(true);
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("ran");

			d.compactError = new OmpDriverError("rpc_error", "agy 드라이버는 compact를 지원하지 않습니다");
			expect(barrier.arm("agy", clock.now()).queued).toBe(true);
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("unsupported");

			// The unsupported refusal latches: later arms and overflows report "unsupported" without
			// re-invoking compact() (nothing is queued, so runIfPending has nothing to run), and a clean
			// turn does not clear it — only reset() does (new epoch / driver change).
			expect(barrier.compactUnsupported).toBe(true);
			expect(barrier.arm("after-unsupported", clock.now())).toEqual({ queued: false, status: "unsupported" });
			expect(barrier.noteOverflow(deps)).toEqual({ queued: false, escalated: false, status: "unsupported" });
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("none");
			barrier.markTurnCompleted();
			expect(barrier.arm("after-clean-turn", clock.now())).toEqual({ queued: false, status: "unsupported" });
			barrier.reset();
			expect(barrier.compactUnsupported).toBe(false);
			d.compactError = undefined;
			expect(barrier.arm("after-reset", clock.now()).queued).toBe(true);
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("ran");

			// 2 consecutive generic compact() failures escalate (fresh barrier: the one above latched "unsupported").
			const failures = new PreCompactionBarrier();
			d.compactError = new Error("boom");
			failures.arm("fail-1", clock.now());
			expect(
				await failures.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("failed");
			failures.arm("fail-2", clock.now());
			expect(
				await failures.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("escalated");
		} finally {
			await d.stop();
		}
	});

	test("unsupported latch clears when the driver side changes, then re-arms and re-probes (r56 C-F5)", async () => {
		const barrier = new PreCompactionBarrier();
		const d = new GuardTestDriver();
		d.side = "agy";
		await d.start();
		try {
			const deps = { originKey: ORIGIN, clock, log: log(), store } as unknown as Parameters<
				PreCompactionBarrier["runIfPending"]
			>[1];

			// The agy side refuses compaction: the latch sets and arms report "unsupported".
			d.compactError = new OmpDriverError("rpc_error", "agy 드라이버는 compact를 지원하지 않습니다");
			expect(barrier.arm("agy", clock.now()).queued).toBe(true);
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("unsupported");
			expect(barrier.compactUnsupported).toBe(true);
			expect(barrier.arm("after-unsupported", clock.now())).toEqual({ queued: false, status: "unsupported" });

			// Turns now run on the omp fallback side: the pre-prompt runIfPending sees the side change
			// and clears the latch, so the next overflow re-arms instead of reporting "unsupported".
			d.side = "fallback";
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("none");
			expect(barrier.compactUnsupported).toBe(false);
			expect(barrier.noteOverflow(deps)).toEqual({ queued: true, escalated: false, status: "armed" });
			d.compactError = undefined;
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("ran");

			// A refusal on the fallback side latches again, scoped to that side: returning to agy
			// clears it the same way, and a replaced driver object clears it too.
			d.compactError = new OmpDriverError("rpc_error", "omp 드라이버는 compact를 지원하지 않습니다");
			expect(barrier.arm("fallback", clock.now()).queued).toBe(true);
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("unsupported");
			d.side = "agy";
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("none");
			expect(barrier.compactUnsupported).toBe(false);
		} finally {
			await d.stop();
		}
	});

	test("coalescePendingCompacts merges contiguous pending /compact rows into the finished command", () => {
		store.ensureOrigin(ORIGIN, join(dir, "s-compact"));
		const c1 = msg(COMMAND_TEXT.compact);
		const c2 = msg(COMMAND_TEXT.compact);
		const c3 = msg(COMMAND_TEXT.compact);
		const follow = msg("plain question after compacts");
		for (const row of [c1, c2, c3, follow]) {
			store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: row.platformMessageId,
				textRef: row.text,
				threadRef: row.threadRef,
			});
		}
		store.markDispatched(c1.platformMessageId, { opRef: `compact:${c1.platformMessageId}`, entryCursor: null });
		store.recordAnswer({
			originKey: ORIGIN,
			opRef: `compact:${c1.platformMessageId}`,
			threadRef: c1.threadRef,
			parts: ["🗜 done"],
		});

		expect(coalescePendingCompacts({ store, originKey: ORIGIN, log: log() }, c1.platformMessageId)).toBe(2);
		expect(settled(c2.platformMessageId)).toBe("answered");
		expect(settled(c3.platformMessageId)).toBe("answered");
		expect(settled(follow.platformMessageId)).toBe("pending");
	});

	test("compactCommand: a ledger failure after a successful compact() still returns the compacted summary (r72 F4)", async () => {
		const d = new GuardTestDriver({ sessionFile: join(dir, "r72-f4-session.jsonl") });
		await d.start();
		try {
			// The only throw surface in chargeSessionWindow's main path is the store read
			// (`store.getCursor`): compact() itself succeeds, only the ledger read fails.
			const throwingStore = new Proxy(store, {
				get(target, prop) {
					if (prop === "getCursor")
						return () => {
							throw new Error("store down");
						};
					const value = Reflect.get(target, prop);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const deps = {
				originKey: ORIGIN,
				clock,
				log: log(),
				store: throwingStore,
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
		} finally {
			await d.stop();
		}
	});

	test("runIfPending: a ledger failure after successful compact() is not a compaction failure (r71 F4)", async () => {
		const barrier = new PreCompactionBarrier();
		// state() must report a session file so the charge reads the charged cursor; the throw below
		// fires before the file is ever read, so the path itself can stay nonexistent.
		const d = new GuardTestDriver({ sessionFile: join(dir, "r71-f4-session.jsonl") });
		await d.start();
		try {
			// The only throw surface in chargeSessionWindow's main path is store.getCursor
			// (mailbox-ledger.ts): the compact() itself succeeds, only the ledger read fails.
			const throwingStore = new Proxy(store, {
				get(target, prop) {
					if (prop === "getCursor")
						return () => {
							throw new Error("store getCursor boom");
						};
					const value = Reflect.get(target, prop);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const deps = { originKey: ORIGIN, clock, log: log(), store: throwingStore } as unknown as Parameters<
				PreCompactionBarrier["runIfPending"]
			>[1];

			// Twice armed, twice "ran": the ledger failure must not consume the barrier's
			// unresolved budget (base: 1st "failed", 2nd "escalated").
			barrier.arm("f4-1", clock.now());
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("ran");
			expect(barrier.unresolved).toBe(0);
			barrier.arm("f4-2", clock.now());
			expect(
				await barrier.runIfPending(
					d,
					deps,
					() => false,
					() => {},
				),
			).toBe("ran");
			expect(barrier.unresolved).toBe(0);
			expect(barrier.escalated).toBe(false);
		} finally {
			await d.stop();
		}
	});

	test("coalescePendingCompacts stops at a running compact row instead of merging past it (r71 F8)", () => {
		store.ensureOrigin(ORIGIN, join(dir, "s-compact-f8"));
		const c1 = msg(COMMAND_TEXT.compact);
		const c2 = msg(COMMAND_TEXT.compact);
		const c3 = msg(COMMAND_TEXT.compact);
		for (const row of [c1, c2, c3]) {
			store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: row.platformMessageId,
				textRef: row.text,
				threadRef: row.threadRef,
			});
		}
		store.markDispatched(c1.platformMessageId, { opRef: `compact:${c1.platformMessageId}`, entryCursor: null });
		store.recordAnswer({
			originKey: ORIGIN,
			opRef: `compact:${c1.platformMessageId}`,
			threadRef: c1.threadRef,
			parts: ["🗜 done"],
		});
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
