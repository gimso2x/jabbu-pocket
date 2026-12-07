// A-1 첫 응답(First-Event) vs 스트림 타임아웃 분리: 시작 프레임이 침묵 시계를 되감지 않는 것, first_event 국면의
// stall_alert, 모니터 조기 중단(stallCount===0 가드 우회, totalSilentMs=mono-startedMono), 첫 응답 후 스트림 국면 전환.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FIRST_RESPONSE_EVENT_TYPES,
	firstEventStallMs,
	isFirstResponseEvent,
	monitorFirstEventAbortMs,
	START_LIFECYCLE_EVENTS,
} from "../src/core/mailbox-stall";
import type { StallEscalation } from "../src/core/mailbox-types";
import { TOP_LEVEL_TS, threadRefOf } from "../src/core/normalize";
import { OriginRouter, openBotStore } from "../src/core/origin";
import {
	FIRST_EVENT_STALL_MS,
	MONITOR_FIRST_EVENT_ABORT_MS,
	MONITOR_STALL_ABORT_MS,
	STALL_MS,
	type TurnTimeouts,
} from "../src/core/types";
import { createLogger } from "../src/log";
import { MONITOR_ORIGIN_PREFIX } from "../src/monitors/ledger";
import type { OmpEvent, OmpState } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { OWNER_DM } from "./helpers/bot-home";

class FakeClock {
	t = 1_000_000;
	m = 1_000_000;
	now(): number {
		return this.t;
	}
	monoNow(): number {
		return this.m;
	}
	advance(ms: number): void {
		this.t += ms;
		this.m += ms;
	}
}

class FiredDriver extends FakeOmpDriver {
	readonly #listeners = new Set<(event: OmpEvent) => void>();

	override onEvent(listener: (event: OmpEvent) => void): () => void {
		this.#listeners.add(listener);
		const off = super.onEvent(listener);
		return () => {
			this.#listeners.delete(listener);
			off();
		};
	}

	override async state(): Promise<OmpState> {
		return super.state();
	}

	/** Test control: push one driver event through the mailbox's event subscription. */
	fire(event: OmpEvent): void {
		for (const listener of this.#listeners) listener(event);
	}
}

describe("first response event classification", () => {
	test("FIRST_RESPONSE_EVENT_TYPES and START_LIFECYCLE_EVENTS are disjoint and complete", () => {
		for (const start of ["agent_start", "turn_start", "message_start"]) {
			expect(START_LIFECYCLE_EVENTS.has(start)).toBe(true);
			expect(FIRST_RESPONSE_EVENT_TYPES.has(start)).toBe(false);
		}
		for (const response of [
			"message_update",
			"tool_execution_start",
			"tool_execution_update",
			"tool_stream_update",
			"tool_execution_end",
		]) {
			expect(FIRST_RESPONSE_EVENT_TYPES.has(response)).toBe(true);
			expect(START_LIFECYCLE_EVENTS.has(response)).toBe(false);
		}
	});

	test("isFirstResponseEvent counts assistant message_end only", () => {
		expect(isFirstResponseEvent({ type: "message_update" })).toBe(true);
		expect(isFirstResponseEvent({ type: "tool_execution_start", toolName: "bash" })).toBe(true);
		expect(isFirstResponseEvent({ type: "tool_execution_end", toolName: "bash" })).toBe(true);
		expect(isFirstResponseEvent({ type: "message_end", message: { role: "assistant" } })).toBe(true);
		expect(isFirstResponseEvent({ type: "message_end", message: { role: "user" } })).toBe(false);
		expect(isFirstResponseEvent({ type: "agent_start" })).toBe(false);
		expect(isFirstResponseEvent({ type: "turn_start" })).toBe(false);
		expect(isFirstResponseEvent({ type: "message_start" })).toBe(false);
	});

	test("threshold helpers read live turnTimeouts over the defaults", () => {
		expect(firstEventStallMs(undefined)).toBe(FIRST_EVENT_STALL_MS);
		expect(monitorFirstEventAbortMs(undefined)).toBe(MONITOR_FIRST_EVENT_ABORT_MS);
		const timeouts: TurnTimeouts = { firstEventSeconds: 10, monitorFirstEventAbortSeconds: 30 };
		expect(firstEventStallMs(timeouts)).toBe(10_000);
		expect(monitorFirstEventAbortMs(timeouts)).toBe(30_000);
	});
});

describe("first-event stall phase on a live mailbox", () => {
	const ORIGIN = "discord/dm/200000000000001001";
	let dir: string;
	let clock: FakeClock;
	let lines: string[];
	let escalations: StallEscalation[];
	let drivers: FiredDriver[];
	let router: OriginRouter;
	let store: ReturnType<typeof openBotStore>;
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

	function harness(turnTimeouts?: () => TurnTimeouts | undefined): void {
		dir = mkdtempSync(join(tmpdir(), "jabbu-first-event-"));
		clock = new FakeClock();
		lines = [];
		escalations = [];
		drivers = [];
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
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
			onStallEscalate: (info) => {
				escalations.push(info);
				notify();
				return true;
			},
			...(turnTimeouts === undefined ? {} : { turnTimeouts }),
			driverFactory: () => {
				const driver = new FiredDriver({
					holdTurns: true,
					sessionDir: join(dir, "sessions"),
					store: new FakeSessionStore(),
				});
				drivers.push(driver);
				notify();
				return driver;
			},
		});
	}

	function setupMonitor(): { eventId: number; origin: string } {
		const monitor = store.monitors.addMonitor({
			name: `first-event-${lines.length}`,
			trigger: { kind: "cron", schedule: "0 0 1 1 *", timezone: "UTC" },
			instruction: "check",
			overlap: "queue",
			enabled: true,
			channel: OWNER_DM,
		});
		const origin = `${MONITOR_ORIGIN_PREFIX}${monitor.id}`;
		const event = store.monitors.admitManual(monitor.id);
		expect(store.monitors.markDispatched(event.eventId, `monitor:${monitor.id}:${event.eventId}:1`)).toBe(true);
		void router.route({
			platformMessageId: `monitor:${monitor.id}:${event.eventId}:1`,
			originKey: origin,
			ownerVerified: true,
			text: "check",
			threadRef: threadRefOf(OWNER_DM, TOP_LEVEL_TS),
		});
		return { eventId: event.eventId, origin };
	}

	beforeEach(() => {
		harness();
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("conversation: lifecycle frames do not refresh clocks; the first stall carries phase first_event", async () => {
		await router.route({
			platformMessageId: "m1",
			originKey: ORIGIN,
			ownerVerified: true,
			text: "long job",
			threadRef: "m1",
		});
		await until(() => lines.some((l) => l.includes("event=turn_start")));

		// prompt() already emitted agent_start; two more start frames inside the first-event wait change nothing.
		drivers[0]?.fire({ type: "turn_start" });
		drivers[0]?.fire({ type: "message_start" });

		clock.advance(FIRST_EVENT_STALL_MS);
		expect(router.sweepStalls()).toBe(1);
		const alert = lines.find((l) => l.includes("event=stall_alert"));
		expect(alert).toContain("phase=first_event");

		// More start frames during the stall must neither clear it nor restart the clock.
		drivers[0]?.fire({ type: "agent_start" });
		clock.advance(30_000);
		expect(router.sweepStalls()).toBe(0);
		expect(lines.some((l) => l.includes("event=stall_cleared"))).toBe(false);
		expect(escalations).toEqual([]); // a conversation turn is never aborted in this phase

		// The first response marks firstResponseAt and switches later stalls to the stream phase.
		drivers[0]?.fire({ type: "message_update" });
		expect(lines.some((l) => l.includes("event=stall_cleared"))).toBe(true);
		clock.advance(STALL_MS);
		expect(router.sweepStalls()).toBe(1);
		const repeat = lines.filter((l) => l.includes("event=stall_repeat")).at(-1);
		expect(repeat).toContain("phase=stream");
		expect(escalations).toEqual([]);
	});

	test("monitor: no output at all aborts at the first-event ceiling with totalSilentMs from turn start", async () => {
		const { eventId } = setupMonitor();
		await until(() => lines.some((l) => l.includes("event=turn_start")));

		clock.advance(MONITOR_FIRST_EVENT_ABORT_MS);
		expect(router.sweepStalls()).toBe(1);
		await until(() => store.monitors.getEvent(eventId)?.stage === "failed");
		expect(drivers[0]?.calls).toContain("abort");
		expect(escalations).toHaveLength(1);
		expect(escalations[0]?.kind).toBe("abort");
		expect(escalations[0]?.phase).toBe("first_event");
		// mono - startedMono, not 0: the pre-A-1 bug recorded totalSilentMs=0 for a guard-blocked judgement.
		expect(escalations[0]?.totalSilentMs).toBe(MONITOR_FIRST_EVENT_ABORT_MS);
		const escalated = lines.find((l) => l.includes("event=stall_escalated"));
		expect(escalated).toContain("phase=first_event");
	});

	test("monitor: the stallCount===0 guard is bypassed when the configured first-event stall is later than the abort", async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
		harness(() => ({ firstEventSeconds: 600, monitorFirstEventAbortSeconds: 30 }));

		const { eventId } = setupMonitor();
		await until(() => lines.some((l) => l.includes("event=turn_start")));

		clock.advance(MONITOR_FIRST_EVENT_ABORT_MS);
		expect(router.sweepStalls()).toBe(0); // no stall_alert yet: the first-event stall begins at 600s
		await until(() => escalations.length > 0); // …but the judge aborts anyway: the guard is bypassed in this phase
		await until(() => store.monitors.getEvent(eventId)?.stage === "failed");
		expect(escalations[0]?.count).toBe(0);
		expect(escalations[0]?.phase).toBe("first_event");
		expect(escalations[0]?.totalSilentMs).toBe(MONITOR_FIRST_EVENT_ABORT_MS);
	});

	test("monitor: after the first response the usual stream abort applies", async () => {
		const { eventId } = setupMonitor();
		await until(() => lines.some((l) => l.includes("event=turn_start")));

		drivers[0]?.fire({ type: "message_update" });
		clock.advance(MONITOR_STALL_ABORT_MS);
		expect(router.sweepStalls()).toBe(1);
		await until(() => store.monitors.getEvent(eventId)?.stage === "failed");
		expect(escalations).toHaveLength(1);
		expect(escalations[0]?.kind).toBe("abort");
		expect(escalations[0]?.phase).toBe("stream");
		expect(escalations[0]?.totalSilentMs).toBeGreaterThanOrEqual(MONITOR_STALL_ABORT_MS);
	});
});
