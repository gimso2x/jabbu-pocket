import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderLimitInfo, StallEscalation, TurnProgress } from "../src/core/mailbox";
import {
	classifyDriverEvent,
	FIRST_RESPONSE_EVENT_TYPES,
	firstEventStallMs,
	isFirstResponseEvent,
	isTurnWorkEvent,
	monitorFirstEventAbortMs,
	proveCompletedAnswer,
	START_LIFECYCLE_EVENTS,
	shouldResetStallOnRelease,
} from "../src/core/mailbox-stall";
import type { ActiveTurn, StallEscalation as StallEscalationFromMailboxTypes } from "../src/core/mailbox-types";
import { TOP_LEVEL_TS, threadRefOf } from "../src/core/normalize";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { MONITOR_ORIGIN_PREFIX } from "../src/core/origin-prefixes";
import { createToolReceiptLedger } from "../src/core/tool-receipts";
import {
	composeTurnPrompt,
	FIRST_EVENT_STALL_MS,
	type InboundRecord,
	MONITOR_FIRST_EVENT_ABORT_MS,
	MONITOR_STALL_ABORT_MS,
	STALL_MS,
	STALL_NOTIFY_COUNT,
	STALL_RELEASE_MS,
	type TurnTimeouts,
} from "../src/core/types";
import { DiscordChannel } from "../src/discord/channel";
import type { WorkerAgentStatusResult } from "../src/dispatch/worker-status";
import { createLogger } from "../src/log";
import type { OmpEntry, OmpEvent, OmpState } from "../src/omp/driver";
import { TAIL_WAIT_END_EVENT, TAIL_WAIT_START_EVENT } from "../src/omp/rpc-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import type { TaskJudgement } from "../src/tasks/checker";
import { acceptanceItems } from "../src/tasks/docs";
import { TaskLedger } from "../src/tasks/ledger";
import { effectiveStalenessAge } from "../src/tasks/progress-evidence";
import { STALE_NOTICE_MS, TaskSweeper, WORKING_SILENT_NOTICE_MS } from "../src/tasks/sweeper";
import { localIso } from "../src/time";
import { OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { FakeClock } from "./helpers/fake-clock";
import { type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { ListeningDriver } from "./helpers/listening-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("mailbox-stall-guard", () => {
	const tempDir = useTempDirs();

	class GuardDriver extends ListeningDriver {
		failLeafIds = 0;
		stopped = false;

		override async leafId(): Promise<string | null> {
			if (this.failLeafIds > 0 && this.calls.some((c) => c.startsWith("prompt:"))) {
				this.failLeafIds--;
				throw new Error("steer refused");
			}
			return super.leafId();
		}

		override async state(): Promise<OmpState> {
			return super.state();
		}

		override async stop(): Promise<void> {
			this.stopped = true;
			await super.stop();
		}
	}

	function writeJsonl(path: string, lines: readonly (object | string)[]): void {
		mkdirSync(join(path, ".."), { recursive: true });
		const body = `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`;
		writeFileSync(path, body);
	}

	function makeTurn(overrides: Partial<ActiveTurn> = {}): ActiveTurn {
		return {
			opRef: "op-1",
			threadRef: "dm:1",
			rootId: "dm:1",
			peer: undefined,
			startedAt: 1000,
			startedMono: 1000,
			firstResponseAt: undefined,
			costUsd: 0,
			subAgentUsd: 0,
			mainModelUsageUsd: 0,
			subAgentCache: { files: new Map() },
			subAgentSessionFile: undefined,
			costSoftSent: false,
			costStopReason: undefined,
			costRecorded: false,
			entryCursor: null,
			finalArrived: false,
			stallCount: 0,
			stallSilentMs: 0,
			stallShown: false,
			stallClearedAt: 0,
			stallEscalated: false,
			tailWaiting: false,
			providerLimitSeen: false,
			stuck: { receipts: createToolReceiptLedger(), observe: () => null },
			progress: { tools: 0, recentTools: [], steers: 0, retries: 0 },
			live: { feed: () => undefined, view: () => null } as unknown as ActiveTurn["live"],
			interim: [],
			pendingAnswer: undefined,
			capDeferred: new Set(),
			lastInterimDeliveredAt: undefined,
			lastWorkAt: undefined,
			...overrides,
		};
	}

	describe("proveCompletedAnswer unit", () => {
		const userEntry = (id: string, text: string): OmpEntry => ({
			id,
			type: "message",
			message: { role: "user", content: [{ type: "text", text }] },
		});
		const assistantEntry = (
			id: string,
			opts: {
				text?: string;
				stopReason?: string;
				errorMessage?: string;
				toolBlockType?: string;
			} = {},
		): OmpEntry => {
			const content: unknown[] = [];
			if (opts.text !== undefined) content.push({ type: "text", text: opts.text });
			if (opts.toolBlockType !== undefined) content.push({ type: opts.toolBlockType, id: "tc-1", name: "bash" });
			return {
				id,
				type: "message",
				message: {
					role: "assistant",
					content,
					...(opts.stopReason === undefined ? {} : { stopReason: opts.stopReason }),
					...(opts.errorMessage === undefined ? {} : { errorMessage: opts.errorMessage }),
				},
			};
		};

		test("proves completed stop replies for plain and wrapped prompts (lastOnly true/false)", () => {
			const wrapped = composeTurnPrompt(["[이전 맥락] 요약"], "체크해줘");
			const entries: OmpEntry[] = [
				{ id: "s1", type: "session" },
				userEntry("u1", wrapped),
				assistantEntry("a1", { text: "중간 보고", stopReason: "stop" }),
				assistantEntry("a2", { text: "최종 보고", stopReason: "stop" }),
			];
			expect(proveCompletedAnswer(entries, ["체크해줘"], true)).toEqual({
				text: "최종 보고",
				parts: ["최종 보고"],
				assistantEntryId: "a2",
			});
			expect(proveCompletedAnswer(entries, ["체크해줘"], false)).toEqual({
				text: "중간 보고\n\n최종 보고",
				parts: ["중간 보고", "최종 보고"],
				assistantEntryId: "a2",
			});
		});

		test("steered turn succeeds only when every prompt landed in order and last prompt ended with stop", () => {
			const entries: OmpEntry[] = [
				userEntry("u1", "첫 요청"),
				assistantEntry("a1", { text: "첫 답", stopReason: "stop" }),
				userEntry("u2", "추가 지시"),
				assistantEntry("a2", { text: "추가 답", stopReason: "stop" }),
			];
			expect(proveCompletedAnswer(entries, ["첫 요청", "추가 지시"], false)).toEqual({
				text: "첫 답\n\n추가 답",
				parts: ["첫 답", "추가 답"],
				assistantEntryId: "a2",
			});
			expect(proveCompletedAnswer(entries, ["첫 요청", "누락 지시"], false)).toBeUndefined();
			expect(proveCompletedAnswer(entries.slice(0, 3), ["첫 요청", "추가 지시"], false)).toBeUndefined();
			expect(proveCompletedAnswer(entries, [], false)).toBeUndefined();
		});

		test("fails closed for non-stop stopReasons, errors, tool blocks, empty text, or trailing non-assistant", () => {
			for (const reason of [
				"toolUse",
				"error",
				"aborted",
				"refusal",
				"content_filter",
				"length",
				"max_tokens",
				"cancelled",
			]) {
				expect(
					proveCompletedAnswer(
						[userEntry("u1", "go"), assistantEntry("a1", { text: "부분", stopReason: reason })],
						["go"],
						true,
					),
				).toBeUndefined();
			}
			expect(
				proveCompletedAnswer([userEntry("u1", "go"), assistantEntry("a1", { text: "부분" })], ["go"], true),
			).toBeUndefined();
			expect(
				proveCompletedAnswer(
					[userEntry("u1", "go"), assistantEntry("a1", { text: "텍스트", stopReason: "stop", errorMessage: "boom" })],
					["go"],
					true,
				),
			).toBeUndefined();
			expect(
				proveCompletedAnswer(
					[
						userEntry("u1", "go"),
						assistantEntry("a1", { text: "실행", stopReason: "stop", toolBlockType: "toolCall" }),
					],
					["go"],
					true,
				),
			).toBeUndefined();
			expect(
				proveCompletedAnswer(
					[userEntry("u1", "go"), assistantEntry("a1", { text: "   \n ", stopReason: "stop" })],
					["go"],
					true,
				),
			).toBeUndefined();
			expect(
				proveCompletedAnswer(
					[
						userEntry("u1", "go"),
						assistantEntry("a1", { text: "답변", stopReason: "stop" }),
						{ id: "tr1", type: "message", message: { role: "toolResult", content: [{ type: "text", text: "ok" }] } },
					],
					["go"],
					true,
				),
			).toBeUndefined();
		});
	});

	describe("classifyDriverEvent, isTurnWorkEvent, shouldResetStallOnRelease unit", () => {
		test("isolates foreign opRefs, missing/foreign tail_wait, and uncorrelated idle hints", () => {
			const active = makeTurn({ opRef: "op-1", finalArrived: false });
			const settled = makeTurn({ opRef: "op-1", finalArrived: true });

			for (const foreignEvent of [
				{ type: TAIL_WAIT_START_EVENT, opRef: "op-2" },
				{ type: TAIL_WAIT_END_EVENT, opRef: "op-2" },
				{ type: TAIL_WAIT_START_EVENT },
				{ type: TAIL_WAIT_END_EVENT },
				{ type: "message_update", opRef: "op-2" },
				{ type: "tool_execution_start", opRef: "op-2", toolName: "bash" },
				{ type: "agent_end", opRef: "op-2" },
			] satisfies OmpEvent[]) {
				expect(classifyDriverEvent(foreignEvent, active)).toBe("foreign");
				expect(classifyDriverEvent(foreignEvent, undefined)).toBe("foreign");
			}

			expect(classifyDriverEvent({ type: TAIL_WAIT_START_EVENT, opRef: "op-1" }, active)).toBe("activity");
			expect(classifyDriverEvent({ type: TAIL_WAIT_END_EVENT, opRef: "op-1" }, active)).toBe("activity");
			expect(classifyDriverEvent({ type: TAIL_WAIT_START_EVENT, opRef: "op-1" }, settled)).toBe("foreign");

			for (const hintEvent of [
				{ type: "agent_end" },
				{ type: "agent_failed" },
				{ type: "session_settled" },
				{ type: "queue_update" },
				{ type: "notice" },
				{ type: "thinking_level_changed" },
				{ type: "model_changed" },
				{ type: "goal_updated" },
				{ type: "activity", idle: true },
				{ type: "activity", state: "idle" },
				{ type: "activity", opRef: "op-1", idle: true },
				{ type: "message_update", opRef: "op-1" },
			] satisfies OmpEvent[]) {
				const turn = hintEvent.opRef === "op-1" && hintEvent.type === "message_update" ? settled : active;
				expect(classifyDriverEvent(hintEvent, turn)).toBe("hint");
			}

			expect(classifyDriverEvent({ type: "agent_end", opRef: "op-1" }, active)).toBe("activity");
			expect(classifyDriverEvent({ type: "tool_execution_end" }, active)).toBe("activity");
			expect(classifyDriverEvent({ type: "tool_execution_update" }, undefined)).toBe("hint");
		});

		test("identifies turn work events and stall release reset eligibility", () => {
			expect(isTurnWorkEvent({ type: "tool_execution_end" })).toBe(true);
			expect(isTurnWorkEvent({ type: "turn_end" })).toBe(true);
			expect(isTurnWorkEvent({ type: "message_end", message: { role: "assistant" } })).toBe(true);
			expect(isTurnWorkEvent({ type: "message_end", message: { role: "user" } })).toBe(false);
			expect(isTurnWorkEvent({ type: "tool_execution_update" })).toBe(false);

			expect(shouldResetStallOnRelease("discord/dm/1", makeTurn({ lastWorkAt: 500, stallClearedAt: 500 }))).toBe(true);
			expect(shouldResetStallOnRelease("discord/dm/1", makeTurn({ lastWorkAt: 499, stallClearedAt: 500 }))).toBe(false);
			expect(shouldResetStallOnRelease("discord/dm/1", makeTurn({ lastWorkAt: undefined, stallClearedAt: 500 }))).toBe(
				false,
			);
			expect(
				shouldResetStallOnRelease(
					"discord/dm/1",
					makeTurn({ lastWorkAt: 600, stallClearedAt: 500, stallEscalated: true }),
				),
			).toBe(false);
			expect(
				shouldResetStallOnRelease(`${MONITOR_ORIGIN_PREFIX}m1`, makeTurn({ lastWorkAt: 600, stallClearedAt: 500 })),
			).toBe(false);
		});
	});

	describe("OriginRouter stall probe, event isolation, and long-turn progress", () => {
		const ORIGIN = "discord/dm/200000000000000001";
		let dir: string;
		let clock: FakeClock;
		let store: Store;
		let router: OriginRouter;
		let drivers: GuardDriver[];
		let lines: string[];
		let escalations: StallEscalation[];
		let providerLimits: ProviderLimitInfo[];
		let progressEvents: Array<{ originKey: string; threadRef: string; progress: TurnProgress }>;
		let driverOptions: FakeOmpDriverOptions;
		let sessionFileByOrigin: Map<string, string>;
		let protectedPaths: string[];
		let monitorSeq = 0;
		const waiters = new Set<() => void>();

		function lastEventAt(originKey: string): number | null {
			const ro = new Database(join(dir, "jabbu.db"), { readonly: true });
			try {
				const row = ro
					.query("SELECT last_event_at FROM inbound WHERE origin_key = ? ORDER BY inbound_id DESC LIMIT 1")
					.get(originKey) as { last_event_at: number | null } | null;
				return row?.last_event_at ?? null;
			} finally {
				ro.close();
			}
		}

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

		let msgSeq = 0;
		function msg(text: string): InboundRecord {
			const id = `g${++msgSeq}`;
			return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
		}

		function setupMonitor(sessionFile?: string): { monitorId: string; eventId: number; origin: string } {
			const monitor = store.monitors.addMonitor({
				name: `probe-watch-${++monitorSeq}`,
				trigger: { kind: "cron", schedule: "0 0 1 1 *", timezone: "UTC" },
				instruction: "check",
				overlap: "queue",
				enabled: true,
				channel: OWNER_DM,
			});
			const origin = `${MONITOR_ORIGIN_PREFIX}${monitor.id}`;
			if (sessionFile !== undefined) sessionFileByOrigin.set(origin, sessionFile);
			const event = store.monitors.admitManual(monitor.id);
			const id = `monitor:${monitor.id}:${event.eventId}:1`;
			expect(store.monitors.markDispatched(event.eventId, id)).toBe(true);
			void router.route({
				platformMessageId: id,
				originKey: origin,
				ownerVerified: true,
				text: "check",
				threadRef: threadRefOf(OWNER_DM, TOP_LEVEL_TS),
			});
			return { monitorId: monitor.id, eventId: event.eventId, origin };
		}

		beforeEach(() => {
			dir = tempDir("jabbu-stall-guard-");
			clock = new FakeClock();
			store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
			drivers = [];
			lines = [];
			escalations = [];
			providerLimits = [];
			progressEvents = [];
			driverOptions = { holdTurns: true };
			sessionFileByOrigin = new Map();
			protectedPaths = [];
			monitorSeq = 0;
			const sessions = new FakeSessionStore();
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
				},
				onProviderLimit: (info) => providerLimits.push(info),
				onProgress: (info) => {
					progressEvents.push(info);
					notify();
				},
				driverFactory: (origin, sessionDir) => {
					const sessionFile = sessionFileByOrigin.get(origin);
					const driver = new GuardDriver({
						...driverOptions,
						sessionDir,
						store: sessions,
						...(sessionFile === undefined ? {} : { sessionFile }),
					});
					drivers.push(driver);
					notify();
					return driver;
				},
			});
		});

		afterEach(async () => {
			for (const path of protectedPaths) {
				try {
					chmodSync(path, 0o644);
				} catch {
					// ignore if already removed
				}
			}
			await router.close();
			store.close();
		});

		test("RM-02 #1: monitor stall recovers completed reply from session JSONL without abort or failure notice", async () => {
			const sessionFile = join(dir, "monitor-session.jsonl");
			const { monitorId, eventId, origin } = setupMonitor(sessionFile);
			await until(() => lines.some((l) => l.includes("event=turn_start")));
			const first = drivers[0];
			if (!first) throw new Error("no driver started");

			// Queue a second monitor event behind the silent turn to verify wedged driver teardown + next run.
			const nextEvent = store.monitors.admitManual(monitorId);
			const nextId = `monitor:${monitorId}:${nextEvent.eventId}:1`;
			expect(store.monitors.markDispatched(nextEvent.eventId, nextId)).toBe(true);
			first.failLeafIds = 1;
			await router.route({
				platformMessageId: nextId,
				originKey: origin,
				ownerVerified: true,
				text: "check",
				threadRef: threadRefOf(OWNER_DM, TOP_LEVEL_TS),
			});

			writeJsonl(sessionFile, [
				{ id: "s1", type: "session" },
				{ id: "e2", type: "thinking_level_change" },
				{ id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "check" }] } },
				{
					id: "a1",
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: "완료 보고" }], stopReason: "stop" },
				},
			]);

			clock.advance(MONITOR_STALL_ABORT_MS);
			router.sweepStalls();
			await until(() => store.monitors.getEvent(eventId)?.stage === "authored");
			await until(() => drivers[1]?.calls.some((c) => c.startsWith("prompt:")) === true);
			await until(() => first.stopped);

			expect(escalations).toEqual([]);
			expect(first.calls).not.toContain("abort");
			expect(first.stopped).toBe(true);
			expect(lines.some((l) => l.includes("event=stall_abort_recovered"))).toBe(true);
			expect(store.monitors.getEvent(eventId)).toMatchObject({
				stage: "authored",
				answer: "완료 보고",
				error: null,
			});
			expect(drivers[1]?.calls.some((c) => c.startsWith("prompt:"))).toBe(true);
		});

		test("RM-02 #1: monitor stall aborts as failed when JSONL has incomplete toolUse/max_tokens/torn/missing steer", async () => {
			for (const [label, records] of [
				[
					"toolUse",
					[
						{ id: "s1", type: "session" },
						{ id: "e2", type: "thinking_level_change" },
						{ id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "check" }] } },
						{
							id: "a1",
							type: "message",
							message: { role: "assistant", content: [{ type: "text", text: "호출" }], stopReason: "toolUse" },
						},
					],
				],
				[
					"max_tokens",
					[
						{ id: "s1", type: "session" },
						{ id: "e2", type: "thinking_level_change" },
						{ id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "check" }] } },
						{
							id: "a1",
							type: "message",
							message: { role: "assistant", content: [{ type: "text", text: "잘림" }], stopReason: "max_tokens" },
						},
					],
				],
				[
					"torn_json",
					[
						{ id: "s1", type: "session" },
						{ id: "e2", type: "thinking_level_change" },
						{ id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "check" }] } },
						{
							id: "a1",
							type: "message",
							message: { role: "assistant", content: [{ type: "text", text: "완료" }], stopReason: "stop" },
						},
						'{"id":"broken","type":',
					],
				],
				[
					"missing_cursor",
					[
						{ id: "s1", type: "session" },
						{ id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "check" }] } },
						{
							id: "a1",
							type: "message",
							message: { role: "assistant", content: [{ type: "text", text: "커서 누락" }], stopReason: "stop" },
						},
					],
				],
			] as const) {
				const sessionFile = join(dir, `${label}.jsonl`);
				writeJsonl(sessionFile, records);
				const { eventId } = setupMonitor(sessionFile);
				await until(() => lines.some((l) => l.includes("event=turn_start")));
				const driver = drivers.at(-1);
				if (!driver) throw new Error("missing driver");

				clock.advance(MONITOR_STALL_ABORT_MS);
				router.sweepStalls();
				await until(() => store.monitors.getEvent(eventId)?.stage === "failed");
				expect(driver.calls).toContain("abort");
				expect(store.monitors.getEvent(eventId)?.error).toContain("stall_abort");
				lines = [];
			}

			// missing_steer: a 2nd prompt steered into the running monitor turn, but the JSONL only shows the 1st prompt.
			const steerFile = join(dir, "missing-steer.jsonl");
			writeJsonl(steerFile, [
				{ id: "s1", type: "session" },
				{ id: "e2", type: "thinking_level_change" },
				{ id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "check" }] } },
				{
					id: "a1",
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: "첫 답만 완료" }], stopReason: "stop" },
				},
			]);
			const { eventId: steerEventId, origin: steerOrigin } = setupMonitor(steerFile);
			await until(() => lines.some((l) => l.includes("event=turn_start")));
			await router.route({
				platformMessageId: `${steerEventId}:steer`,
				originKey: steerOrigin,
				ownerVerified: true,
				text: "추가 확인도 해줘",
				threadRef: threadRefOf(OWNER_DM, TOP_LEVEL_TS),
			});
			expect(lines.some((l) => l.includes("event=steer_delivered"))).toBe(true);
			clock.advance(MONITOR_STALL_ABORT_MS);
			router.sweepStalls();
			await until(() => store.monitors.getEvent(steerEventId)?.stage === "failed");
			expect(drivers.at(-1)?.calls).toContain("abort");
		});

		test("RM-02 #1: unreadable session file logs stall_probe_failed and falls back to stall_abort", async () => {
			const sessionFile = join(dir, "unreadable.jsonl");
			writeJsonl(sessionFile, [{ id: "s1", type: "session" }]);
			const { eventId } = setupMonitor(sessionFile);
			await until(() => lines.some((l) => l.includes("event=turn_start")));
			chmodSync(sessionFile, 0o000);
			protectedPaths.push(sessionFile);

			clock.advance(MONITOR_STALL_ABORT_MS);
			router.sweepStalls();
			await until(() => store.monitors.getEvent(eventId)?.stage === "failed");
			if (process.geteuid?.() !== 0) {
				expect(lines.some((l) => l.includes("event=stall_probe_failed"))).toBe(true);
			}
			expect(store.monitors.getEvent(eventId)?.error).toContain("stall_abort");
		});

		test("RM-02 #2: foreign opRef and uncorrelated idle hints never clear stall or touch last_event_at", async () => {
			await router.route(msg("long job"));
			await until(() => lines.some((l) => l.includes("event=turn_start")));
			const driver = drivers[0];
			if (!driver) throw new Error("no driver");
			const initialLastEventAt = lastEventAt(ORIGIN);

			clock.advance(STALL_MS);
			expect(router.sweepStalls()).toBe(1);
			expect(lines.filter((l) => l.includes("event=stall_alert"))).toHaveLength(1);

			// Foreign opRef events and uncorrelated idle/lifecycle hints arrive well past EVENT_PERSIST_MS.
			clock.advance(120_000);
			driver.emitEvent({ type: TAIL_WAIT_START_EVENT, opRef: "other-op" });
			driver.emitEvent({ type: TAIL_WAIT_START_EVENT });
			driver.emitEvent({ type: "message_update", opRef: "other-op" });
			driver.emitEvent({ type: "tool_execution_start", opRef: "other-op", toolName: "bash" });
			driver.emitEvent({ type: "agent_end", opRef: "other-op" });
			driver.emitEvent({ type: "agent_end" });
			driver.emitEvent({ type: "agent_failed" });
			driver.emitEvent({ type: "session_settled" });
			driver.emitEvent({ type: "queue_update" });
			driver.emitEvent({ type: "notice" });
			driver.emitEvent({ type: "activity", idle: true });
			driver.emitEvent({ type: "activity", state: "idle" });

			expect(lines.some((l) => l.includes("event=stall_cleared"))).toBe(false);
			expect(progressEvents.every((p) => p.progress.tools === 0)).toBe(true);
			expect(lastEventAt(ORIGIN)).toBe(initialLastEventAt);

			// A monitor turn also aborts on schedule despite uncorrelated broadcasts during silence.
			const { eventId } = setupMonitor();
			await until(() => lines.filter((l) => l.includes("event=turn_start")).length === 2);
			const monitorDriver = drivers[1];
			if (!monitorDriver) throw new Error("no monitor driver");
			clock.advance(STALL_MS);
			router.sweepStalls();
			clock.advance(MONITOR_STALL_ABORT_MS - STALL_MS - 60_000);
			monitorDriver.emitEvent({ type: "agent_end" });
			monitorDriver.emitEvent({ type: "activity", idle: true });
			monitorDriver.emitEvent({ type: "agent_end", opRef: "stale-op" });
			clock.advance(60_000);
			router.sweepStalls();
			await until(() => store.monitors.getEvent(eventId)?.stage === "failed");
			expect(monitorDriver.calls).toContain("abort");

			// Correlated agent_end on the conversation turn clears stall and updates last_event_at.
			const opRef = router.mailbox(ORIGIN).turnOpRef;
			if (!opRef) throw new Error("missing conversation opRef");
			driver.emitEvent({ type: "agent_end", opRef });
			expect(lines.some((l) => l.includes("event=stall_cleared"))).toBe(true);
			expect(lastEventAt(ORIGIN)).toBe(clock.now());
		});

		test("RM-02 #2: tailWaiting preserves interim flush on uncorrelated awaitingAsyncWork agent_end", async () => {
			await router.route(msg("tailed turn"));
			await until(() => lines.some((l) => l.includes("event=turn_start")));
			const driver = drivers[0];
			const opRef = router.mailbox(ORIGIN).turnOpRef;
			if (!driver || !opRef) throw new Error("missing driver or opRef");

			driver.emitEvent({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: "1차 답변" }], stopReason: "stop" },
			});
			driver.emitEvent({ type: TAIL_WAIT_START_EVENT, opRef });
			driver.emitEvent({ type: "agent_end", awaitingAsyncWork: true });
			expect(lines.some((l) => l.includes("event=interim_recorded"))).toBe(true);
		});

		test("RM-02 #3: lastTurnWorkAt tracks real completed work and resets conversation stall count after release", async () => {
			await router.route(msg("long multi-step job"));
			await until(() => lines.some((l) => l.includes("event=turn_start")));
			const mailbox = router.mailbox(ORIGIN);
			const driver = drivers[0];
			const opRef = mailbox.turnOpRef;
			if (!driver || !opRef) throw new Error("missing driver or opRef");

			expect(mailbox.lastTurnWorkAt).toBeUndefined();
			driver.emitEvent({ type: "tool_execution_update" });
			expect(mailbox.lastTurnWorkAt).toBeUndefined();
			driver.emitEvent({ type: "tool_execution_end", opRef: "foreign-op" });
			driver.emitEvent({ type: "agent_end" });
			expect(mailbox.lastTurnWorkAt).toBeUndefined();

			const keepAliveThroughRelease = (d: GuardDriver): void => {
				const steps = Math.ceil(STALL_RELEASE_MS / 60_000);
				for (let step = 0; step < steps; step++) {
					clock.advance(60_000);
					d.emitEvent({ type: "tool_execution_update" });
				}
				router.sweepStalls();
			};

			// Simulate 3 separate 2-min stalls separated by real work + full STALL_RELEASE_MS without re-stalling.
			for (let round = 0; round < STALL_NOTIFY_COUNT; round++) {
				clock.advance(STALL_MS);
				expect(router.sweepStalls()).toBe(1);
				clock.advance(10_000);
				driver.emitEvent({ type: "tool_execution_end" });
				expect(mailbox.lastTurnWorkAt).toBe(clock.now());
				keepAliveThroughRelease(driver);
			}
			expect(lines.filter((l) => l.includes("event=stall_released"))).toHaveLength(STALL_NOTIFY_COUNT);
			expect(escalations).toEqual([]);

			// Successful host tool also updates lastTurnWorkAt.
			clock.advance(10_000);
			await mailbox.trackHostTool(async () => "ok");
			expect(mailbox.lastTurnWorkAt).toBe(clock.now());

			// End turn 1 first so "second job" opens a fresh turn rather than steering turn 1.
			driver.release();
			await until(() => lines.some((l) => l.includes("event=turn_completed")));
			await until(() => mailbox.turnOpRef === undefined);

			// Control: tool_execution_update without real work does NOT reset stall count, so 3rd stall escalates.
			await router.route(msg("second job"));
			await until(() => lines.filter((l) => l.includes("event=turn_start")).length === 2);
			for (let round = 0; round < STALL_NOTIFY_COUNT; round++) {
				clock.advance(STALL_MS);
				expect(router.sweepStalls()).toBe(1);
				if (round < STALL_NOTIFY_COUNT - 1) {
					clock.advance(10_000);
					driver.emitEvent({ type: "tool_execution_update" });
					keepAliveThroughRelease(driver);
				}
			}
			await until(() => escalations.length === 1);
			expect(escalations).toHaveLength(1);
			expect(escalations[0]?.kind).toBe("notify");
		});

		test("r50 F1: a forward wall jump does not abort a healthy monitor turn; the monotonic clock still aborts a real stall", async () => {
			const { eventId } = setupMonitor();
			await until(() => lines.some((l) => l.includes("event=turn_start")));
			const driver = drivers.at(-1);
			if (!driver) throw new Error("missing driver");
			// A-1: output marks the first response, so the turn is judged on the stream clock from here (a monitor turn
			// with no output at all is the first-event phase and stalls at FIRST_EVENT_STALL_MS instead).
			driver.emitEvent({ type: "message_update" });

			// Wall jumps +25 min while only 1 min of real (monotonic) time passes: a healthy, streaming turn.
			clock.advanceWall(25 * 60_000);
			clock.advanceMono(60_000);
			expect(router.sweepStalls()).toBe(0);
			expect(lines.some((l) => l.includes("event=stall_alert"))).toBe(false);
			expect(store.monitors.getEvent(eventId)?.stage).toBe("dispatched");
			expect(driver.calls).not.toContain("abort");

			// The same turn really does stall once the monotonic silence passes the abort threshold.
			clock.advanceMono(MONITOR_STALL_ABORT_MS);
			expect(router.sweepStalls()).toBe(1);
			await until(() => store.monitors.getEvent(eventId)?.stage === "failed");
			expect(driver.calls).toContain("abort");
			expect(store.monitors.getEvent(eventId)?.error).toContain("stall_abort");
		});

		test("r50 F1: a backward wall jump does not suppress stall detection while the monotonic clock advances", async () => {
			await router.route(msg("long job"));
			await until(() => lines.some((l) => l.includes("event=turn_start")));

			// Wall falls back 2 h; 2 min of real (monotonic) time passes with no event: the turn is silent.
			clock.advanceWall(-2 * 60 * 60_000);
			clock.advanceMono(STALL_MS + 1000);
			expect(router.sweepStalls()).toBe(1);
			expect(lines.some((l) => l.includes("event=stall_alert"))).toBe(true);
		});

		test("r50 F1: a wall jump during a real stall is not baked into accumulated silence", async () => {
			const { eventId, origin } = setupMonitor();
			await until(() => lines.some((l) => l.includes("event=turn_start")));
			const mailbox = router.mailbox(origin);
			const driver = drivers.at(-1);
			const opRef = mailbox.turnOpRef;
			if (!driver || !opRef) throw new Error("missing driver or opRef");

			// A genuine 3 min silence stalls the turn.
			clock.advance(3 * 60_000);
			expect(router.sweepStalls()).toBe(1);

			// Wall jumps +25 min (30 s of real time); a correlated event clears the stall.
			clock.advanceWall(25 * 60_000);
			clock.advanceMono(30_000);
			driver.emitEvent({ type: "tool_execution_end", opRef });
			expect(lines.some((l) => l.includes("event=stall_cleared"))).toBe(true);
			// `lastWorkAt` stays a wall stamp: the task sweeper reads it as wall time.
			expect(mailbox.lastTurnWorkAt).toBe(clock.now());
			const cleared = lines.find((l) => l.includes("event=stall_cleared"));
			const silentMs = Number(/silentMs=(\d+)/.exec(cleared ?? "")?.[1] ?? Number.NaN);
			expect(silentMs).toBeGreaterThanOrEqual(3 * 60_000);
			expect(silentMs).toBeLessThan(10 * 60_000);

			// 16 more monotonic minutes of silence: total 3.5 + 16 < 20 min abort threshold, so no abort —
			// with the jumped 25 min baked in, the total would be 44 min and the turn would abort here.
			clock.advanceMono(16 * 60_000);
			expect(router.sweepStalls()).toBe(1);
			expect(driver.calls).not.toContain("abort");
			expect(store.monitors.getEvent(eventId)?.stage).toBe("dispatched");
			expect(escalations).toEqual([]);
		});
	});

	describe("RM-02 #3: effectiveStalenessAge and TaskSweeper single-turn progress", () => {
		const T0 = Date.parse("2026-11-20T01:00:00Z");
		const MIN = 60_000;

		function judgement(over: Partial<TaskJudgement> = {}): TaskJudgement {
			return {
				reached: false,
				acChecked: 0,
				acTotal: 1,
				stepsDone: 0,
				stepsTotal: 1,
				status: "working",
				updatedAt: localIso(T0, "Asia/Seoul"),
				updatedAtMs: T0,
				specChanged: false,
				specKey: "spec1",
				blocked: false,
				needsOwner: false,
				blockedReason: "",
				decision: { question: "", recommend: "", impact: "", fallbackOk: false },
				current: "S1",
				restated: "",
				evidence: {},
				summary: [],
				checks: [],
				integrityWarnings: [],
				reachKey: "k1",
				acceptance: [],
				steps: [],
				problems: [],
				...over,
			};
		}

		test("effectiveStalenessAge clamps future work timestamps and ignores idle/invalid values", () => {
			expect(effectiveStalenessAge(1000, 10_000, true, 8000)).toBe(2000);
			expect(effectiveStalenessAge(1000, 10_000, true, 50_000)).toBe(0);
			expect(effectiveStalenessAge(1000, 10_000, false, 9000)).toBe(9000);
			expect(effectiveStalenessAge(1000, 10_000, true, undefined)).toBe(9000);
			expect(effectiveStalenessAge(1000, 10_000, true, Number.NaN)).toBe(9000);
		});

		test("TaskSweeper withholds 45m/120m stale notices while a working turn advances turnWorkAt, then fires once stopped", async () => {
			const clock = { ms: T0 };
			const db = new Database(":memory:", { strict: true });
			const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => clock.ms } });
			const row = ledger.register({
				title: "장기 단일 턴",
				risk: "L2",
				originKey: "discord/ch/1/t/2",
				threadRef: "1:2",
				host: null,
				repo: "/r/repo",
				acceptance: acceptanceItems(["하나"]),
			});
			const transport = new FakeDiscordTransport();
			const turnWork: { value: number | undefined } = { value: T0 };
			const agent: WorkerAgentStatusResult = { ok: true, status: "working" };
			const sweeper = new TaskSweeper({
				ledger,
				evaluate: async () => ({ ok: true, judgement: judgement() }),
				remind: async () => ({ ok: true }),
				agentStatus: async () => agent,
				readAgent: async () => ({ ok: true, output: "working..." }),
				channels: registryOf(new DiscordChannel(transport, { ownerUserId: "1" })),
				ownerUserId: "1",
				now: () => clock.ms,
				log: { info: () => undefined, warn: () => undefined },
				turnWorkAt: () => turnWork.value,
			});
			const posts = (): FakeDiscordCall[] => transport.calls.filter((c) => c.method === "createMessage");

			await sweeper.sweep();
			expect(ledger.require(row.taskId).progressAt).toBe(T0);

			// Keep advancing turnWorkAt every 15 minutes past 130 minutes: no silent45 or stale2h notice, progressAt stays T0.
			for (const elapsedMin of [15, 30, 45, 60, 75, 90, 105, 120, 130]) {
				clock.ms = T0 + elapsedMin * MIN;
				turnWork.value = clock.ms - 5 * MIN;
				await sweeper.sweep();
			}
			expect(posts()).toHaveLength(0);
			expect(ledger.require(row.taskId).progressAt).toBe(T0);

			// Work stops at T_stop; 45 minutes later silent45 fires, 120 minutes later stale2h fires.
			const stoppedAt = turnWork.value ?? clock.ms;
			clock.ms = stoppedAt + WORKING_SILENT_NOTICE_MS;
			const [silentRes] = await sweeper.sweep();
			expect(silentRes?.actions).toContain("working silent notice");
			expect(posts()).toHaveLength(1);

			clock.ms = stoppedAt + STALE_NOTICE_MS;
			const [staleRes] = await sweeper.sweep();
			expect(staleRes?.actions).toContain("stale notice");
			expect(posts()).toHaveLength(2);
			db.close();
		});

		test("TaskSweeper fires normally when turnWorkAt is undefined or agent is idle", async () => {
			const runCase = async (
				status: Extract<WorkerAgentStatusResult, { ok: true }>["status"],
				turnWorkAt: number | undefined,
			) => {
				const clock = { ms: T0 };
				const db = new Database(":memory:", { strict: true });
				const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => clock.ms } });
				ledger.register({
					title: `검증-${status}`,
					risk: "L2",
					originKey: "discord/ch/1/t/2",
					threadRef: "1:2",
					host: null,
					repo: "/r/repo",
					acceptance: acceptanceItems(["하나"]),
				});
				const transport = new FakeDiscordTransport();
				const reminders: string[] = [];
				const sweeper = new TaskSweeper({
					ledger,
					evaluate: async () => ({ ok: true, judgement: judgement() }),
					remind: async (_row, text) => {
						reminders.push(text);
						return { ok: true };
					},
					agentStatus: async () => ({ ok: true, status }),
					readAgent: async () => ({ ok: true, output: "running" }),
					channels: registryOf(new DiscordChannel(transport, { ownerUserId: "1" })),
					ownerUserId: "1",
					now: () => clock.ms,
					log: { info: () => undefined, warn: () => undefined },
					turnWorkAt: () => (turnWorkAt === undefined ? undefined : clock.ms - MIN),
				});
				await sweeper.sweep();
				clock.ms = T0 + WORKING_SILENT_NOTICE_MS;
				const [silentRes] = await sweeper.sweep();
				clock.ms = T0 + STALE_NOTICE_MS;
				const [staleRes] = await sweeper.sweep();
				const posts = transport.calls.filter((c) => c.method === "createMessage");
				db.close();
				return { silentRes, staleRes, reminders, posts };
			};

			const workingMissing = await runCase("working", undefined);
			expect(workingMissing.silentRes?.actions).toContain("working silent notice");
			expect(workingMissing.staleRes?.actions).toContain("stale notice");
			expect(workingMissing.posts).toHaveLength(2);

			const idleCase = await runCase("idle", T0);
			expect(idleCase.reminders.length).toBeGreaterThanOrEqual(1);
			expect(idleCase.staleRes?.actions).toContain("stale notice");
			expect(idleCase.posts).toHaveLength(1);
		});
	});
});

// A-1 첫 응답(First-Event) vs 스트림 타임아웃 분리: 시작 프레임이 침묵 시계를 되감지 않는 것, first_event 국면의
// stall_alert, 모니터 조기 중단(stallCount===0 가드 우회, totalSilentMs=mono-startedMono), 첫 응답 후 스트림 국면 전환.
describe("mailbox-first-event-stall", () => {
	const tempDir = useTempDirs();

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

	class FiredDriver extends ListeningDriver {
		override async state(): Promise<OmpState> {
			return super.state();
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
		let escalations: StallEscalationFromMailboxTypes[];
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
			dir = tempDir("jabbu-first-event-");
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
			drivers[0]?.emitEvent({ type: "turn_start" });
			drivers[0]?.emitEvent({ type: "message_start" });

			clock.advance(FIRST_EVENT_STALL_MS);
			expect(router.sweepStalls()).toBe(1);
			const alert = lines.find((l) => l.includes("event=stall_alert"));
			expect(alert).toContain("phase=first_event");

			// More start frames during the stall must neither clear it nor restart the clock.
			drivers[0]?.emitEvent({ type: "agent_start" });
			clock.advance(30_000);
			expect(router.sweepStalls()).toBe(0);
			expect(lines.some((l) => l.includes("event=stall_cleared"))).toBe(false);
			expect(escalations).toEqual([]); // a conversation turn is never aborted in this phase

			// The first response marks firstResponseAt and switches later stalls to the stream phase.
			drivers[0]?.emitEvent({ type: "message_update" });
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

			drivers[0]?.emitEvent({ type: "message_update" });
			clock.advance(MONITOR_STALL_ABORT_MS);
			expect(router.sweepStalls()).toBe(1);
			await until(() => store.monitors.getEvent(eventId)?.stage === "failed");
			expect(escalations).toHaveLength(1);
			expect(escalations[0]?.kind).toBe("abort");
			expect(escalations[0]?.phase).toBe("stream");
			expect(escalations[0]?.totalSilentMs).toBeGreaterThanOrEqual(MONITOR_STALL_ABORT_MS);
		});
	});
});
