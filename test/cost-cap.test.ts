import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as nodeFs from "node:fs";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TurnFailureEscalation } from "../src/core/mailbox";
import { OriginRouter } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { OmpDriverError, type OmpEvent, type OmpTurnUsage } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { localDay } from "../src/time";
import {
	createSubAgentCostCache,
	EntryNotFoundError,
	formatChargedCursor,
	parseChargedCursor,
	sessionWindowCost,
	subAgentWindowCost,
} from "../src/turn/cost-cap";
import { mainModelUsageCost } from "../src/turn/main-model-usage";

const ORIGIN = "discord/dm/200000000000000009";

class FakeClock {
	t = Date.UTC(2026, 10, 10, 12, 0, 0);
	now(): number {
		return this.t;
	}
	advance(ms: number): void {
		this.t += ms;
	}
}

/** A `message_end` carrying one assistant call's cost, as omp reports it inside a turn. */
const usageEvent = (total: number): OmpEvent => ({
	type: "message_end",
	message: { role: "assistant", content: [], usage: { input: 10, output: 1, cost: { total } } },
});

let dir: string;
let clock: FakeClock;
let store: Store;
let router: OriginRouter;
let drivers: FakeOmpDriver[];
let logLines: string[];
let escalations: TurnFailureEscalation[];
let capWarnings: Array<{ originKey: string; threadRef: string; text: string }>;
let costCap: { turnUsd?: number; dailyUsd?: number } | undefined;
let escalateAfter: number | undefined;
let sessionStore: FakeSessionStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-cost-cap-"));
	clock = new FakeClock();
	store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock, redact });
	drivers = [];
	logLines = [];
	escalations = [];
	capWarnings = [];
	costCap = undefined;
	escalateAfter = undefined;
	sessionStore = new FakeSessionStore();
	router = buildRouter();
});

/** A router over the current store/clock; `beforeEach` builds one, and a test may build another before routing. */
function buildRouter(options: { sessionFile?: string; turnUsage?: () => OmpTurnUsage } = {}): OriginRouter {
	return new OriginRouter({
		timezone: "Asia/Seoul",
		store,
		clock,
		log: createLogger({ sink: (line) => logLines.push(line), clock, redact }),
		sessionsRoot: join(dir, "sessions"),
		statusProvider: () => "status: ok",
		costCap: () => costCap,
		...(escalateAfter === undefined ? {} : { escalateAfter }),
		onEscalate: (info) => escalations.push(info),
		onTurnWarning: (info) => capWarnings.push(info),
		driverFactory: (_origin, sessionDir) => {
			const driver = new FakeOmpDriver({
				holdTurns: true,
				sessionDir,
				store: sessionStore,
				...(options.sessionFile === undefined ? {} : { sessionFile: options.sessionFile }),
				...(options.turnUsage === undefined ? {} : { turnUsage: options.turnUsage }),
			});
			drivers.push(driver);
			return driver;
		},
	});
}

afterEach(async () => {
	await router.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

let counter = 0;
function msg(text: string): InboundRecord {
	const id = `m${++counter}`;
	return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
}

/** Starts a held turn; `route` resolves once the mailbox recorded it and prompted the (fake, held) child. */
async function startTurn(text: string): Promise<FakeOmpDriver> {
	await router.route(msg(text));
	const driver = drivers.at(-1);
	if (driver === undefined) throw new Error("the mailbox started no driver");
	return driver;
}

const jsonl = (records: readonly unknown[]): string => `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

const assistantEntry = (id: string, ms: number, total: number) => ({
	id,
	type: "message",
	timestamp: new Date(ms).toISOString(),
	message: { role: "assistant", usage: { cost: { total } } },
});

function seedSessionFile(
	file: string,
	baseMs: number,
	extra: readonly unknown[] = [],
	offsets: [number, number] = [-60_000, -30_000],
): void {
	mkdirSync(dirname(file), { recursive: true });
	const seed = [
		{ id: "e1", type: "model_change", timestamp: new Date(baseMs + offsets[0]).toISOString() },
		{ id: "e2", type: "thinking_level_change", timestamp: new Date(baseMs + offsets[1]).toISOString() },
	];
	writeFileSync(file, jsonl([...seed, ...extra]));
}

function nextFinal(driver: FakeOmpDriver): Promise<void> {
	const settled = Promise.withResolvers<void>();
	const off = driver.onFinal(() => {
		off();
		settled.resolve();
	});
	return settled.promise;
}

/** Five seconds into the turn the driver reports `usd` of spend and the sweep re-reads the sub-agent files. */
async function spendAndSweep(driver: FakeOmpDriver, usd: number): Promise<void> {
	clock.advance(5_000);
	driver.emitTestEvent(usageEvent(usd));
	await router.mailbox(ORIGIN).sweepIdle();
}

/** The fallback driver cleared its omp child: state() now succeeds but carries no session file. */
function clearSessionFile(driver: FakeOmpDriver): void {
	driver.state = async () => ({
		sessionId: "fallback-agy",
		idle: true,
		settled: true,
		queuedMessageCount: 0,
		messageCount: 0,
		model: "agy",
		thinking: "low",
		fastModeEnabled: false,
		fastModeActive: false,
	});
}

/** Lets a held turn finish and waits for the mailbox's final path (the ledger write happens inside it). */
async function finishTurn(driver: FakeOmpDriver): Promise<void> {
	const settled = nextFinal(driver);
	driver.release();
	await settled;
	await router.mailbox(ORIGIN).sweepIdle();
}

const bodies = (): string[] => store.listDeliveries({ originKey: ORIGIN }).map((row) => row.body);

describe("AC-1: per-turn cost cap", () => {
	test("turnUsd=1: $0.6+$0.5 warns the thread once, never steers, and the turn goes on past 1.5x", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startTurn("비싼 작업");
		driver.emitTestEvent(usageEvent(0.6));
		expect(capWarnings).toHaveLength(0);
		driver.emitTestEvent(usageEvent(0.5));
		expect(capWarnings).toHaveLength(1);
		expect(capWarnings[0]).toMatchObject({ originKey: ORIGIN });
		expect(capWarnings[0]?.threadRef).toBe(`m${counter}`);
		expect(capWarnings[0]?.text).toContain("턴 상한 $1.00");
		expect(capWarnings[0]?.text).toContain("$3.00에서 멈춥니다");
		// $1.1 -> $2.0 is past 1.5x and still below 3x: no second warning, no steer, no abort.
		driver.emitTestEvent(usageEvent(0.9));
		await router.mailbox(ORIGIN).sweepIdle();
		expect(capWarnings).toHaveLength(1);
		expect(driver.calls.filter((call) => call.startsWith("steer:"))).toHaveLength(0);
		expect(driver.calls).not.toContain("abort");
		expect(logLines.some((line) => line.includes("event=cost_cap_turn_soft"))).toBe(true);
		driver.release();
		await router.mailbox(ORIGIN).sweepIdle();
	});

	test("reaching 3x aborts the turn: one `cost_cap` failure notice, no consecutive-failure escalation", async () => {
		costCap = { turnUsd: 1 };
		// With escalateAfter=1 any counted failure escalates at once: the exclusion is what keeps this at zero.
		// It is read when a mailbox is built, so the router is rebuilt before the first message is routed.
		escalateAfter = 1;
		await router.close();
		router = buildRouter();
		const driver = await startTurn("폭주하는 작업");
		const settled = nextFinal(driver);
		driver.emitTestEvent(usageEvent(3.2));
		await settled;
		await router.mailbox(ORIGIN).sweepIdle();
		expect(driver.calls).toContain("abort");
		expect(bodies()).toHaveLength(1);
		expect(bodies()[0]).toContain("비용 상한 $1.00의 3배를 넘어 턴을 멈췄습니다");
		expect(bodies()[0]).toContain("이번 턴 $3.20");
		expect(escalations).toHaveLength(0);
		expect(logLines.some((line) => line.includes("event=turn_failures_escalated"))).toBe(false);
	});

	test("a 3x abort whose abort throws still settles as cost_cap and stops the child", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startTurn("폭주하는 작업");
		driver.abort = async () => {
			driver.calls.push("abort-rejected");
			throw new OmpDriverError("rpc_error", "abort timed out");
		};
		driver.emitTestEvent(usageEvent(3.2));
		await router.mailbox(ORIGIN).sweepIdle();
		expect(driver.calls).toContain("abort-rejected");
		expect(router.mailbox(ORIGIN).state.driverRunning).toBe(false);
		expect(bodies()).toHaveLength(1);
		expect(bodies()[0]).toContain("비용 상한 $1.00의 3배를 넘어 턴을 멈췄습니다");
		// The next message opens a fresh driver instead of prompting the wedged one.
		await router.route(msg("다음 작업"));
		expect(drivers).toHaveLength(2);
	});

	test("without `costCap` a turn never warns nor aborts", async () => {
		const driver = await startTurn("평범한 작업");
		driver.emitTestEvent(usageEvent(9.9));
		driver.emitTestEvent(usageEvent(9.9));
		expect(capWarnings).toHaveLength(0);
		expect(driver.calls.filter((call) => call.startsWith("steer:"))).toHaveLength(0);
		expect(driver.calls).not.toContain("abort");
		driver.release();
		await router.mailbox(ORIGIN).sweepIdle();
	});
});

/**
 * Sub-agent spend inside the turn window is part of the turn's total for `costCap.turnUsd`: the session's own
 * assistant calls alone can stay under the ceiling while a `task` child spends past it.
 */
describe("AC-3: sub-agent cost in the turn total", () => {
	/** A session path whose `<stem>/` directory holds one sub-agent transcript written by `lines`. */
	function sessionWithSubAgent(name: string, lines: string[]): string {
		const sessionFile = join(dir, "sessions", `${name}.jsonl`);
		const subFile = join(dir, "sessions", name, "sub-1.jsonl");
		mkdirSync(dirname(subFile), { recursive: true });
		writeFileSync(subFile, `${lines.join("\n")}\n`);
		return sessionFile;
	}

	const usageLine = (ms: number, total: number): string =>
		JSON.stringify({ type: "model_usage", timestamp: new Date(ms).toISOString(), usage: { cost: { total } } });

	/** A session file holding `lines` after the `e1`/`e2` seed entries the fake store reports as the turn's cursor. */
	function sessionWithModelUsage(name: string, turnStart: number, lines: string[]): string {
		const sessionFile = join(dir, "sessions", `${name}.jsonl`);
		seedSessionFile(sessionFile, turnStart);
		if (lines.length > 0) appendFileSync(sessionFile, `${lines.join("\n")}\n`);
		return sessionFile;
	}

	test("own $0.5 stays under turnUsd=1, but + in-window sub-agent $0.6 crosses it: one warning with the summed total", async () => {
		costCap = { turnUsd: 1 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		router = buildRouter({ sessionFile: sessionWithSubAgent("sub-warn", [usageLine(turnStart + 2_000, 0.6)]) });
		const driver = await startTurn("하위를 돌리는 턴");
		clock.advance(5_000);
		driver.emitTestEvent(usageEvent(0.5));
		expect(capWarnings).toHaveLength(0);
		await router.mailbox(ORIGIN).sweepIdle();
		expect(capWarnings).toHaveLength(1);
		expect(capWarnings[0]?.text).toContain("이번 턴 비용 $1.10");
		expect(capWarnings[0]?.text).toContain("턴 상한 $1.00");
		expect(driver.calls).not.toContain("abort");
		driver.release();
		await router.mailbox(ORIGIN).sweepIdle();
	});

	test("own $0.2 + in-window sub-agent $3.0 reaches 3x turnUsd=1: the turn stops as cost_cap", async () => {
		costCap = { turnUsd: 1 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		router = buildRouter({ sessionFile: sessionWithSubAgent("sub-stop", [usageLine(turnStart + 2_000, 3)]) });
		const driver = await startTurn("폭주하는 하위를 돌리는 턴");
		const settled = nextFinal(driver);
		clock.advance(5_000);
		driver.emitTestEvent(usageEvent(0.2));
		await settled;
		await router.mailbox(ORIGIN).sweepIdle();
		expect(driver.calls).toContain("abort");
		expect(bodies()).toHaveLength(1);
		expect(bodies()[0]).toContain("비용 상한 $1.00의 3배를 넘어 턴을 멈췄습니다");
		expect(bodies()[0]).toContain("이번 턴 $3.20");
	});

	test("a sub-agent record from before the turn start is not added: own $0.5 + in-window $0.1 stays under", async () => {
		costCap = { turnUsd: 1 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		router = buildRouter({
			sessionFile: sessionWithSubAgent("sub-before", [
				usageLine(turnStart - 7_200_000, 5),
				usageLine(turnStart + 2_000, 0.1),
			]),
		});
		const driver = await startTurn("앞선 턴의 하위 기록이 있는 턴");
		await spendAndSweep(driver, 0.5);
		expect(capWarnings).toHaveLength(0);
		expect(driver.calls).not.toContain("abort");
		driver.release();
		await router.mailbox(ORIGIN).sweepIdle();
	});

	test("a `task` tool result re-reads the sub-agents: the warning lands without a later assistant message", async () => {
		costCap = { turnUsd: 1 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		// The transcript holds only a pre-turn record at first, so the message alone leaves the turn under the cap.
		const sessionFile = sessionWithSubAgent("sub-task-end", [usageLine(turnStart - 7_200_000, 5)]);
		router = buildRouter({ sessionFile });
		const driver = await startTurn("하위 결과를 기다리는 턴");
		await spendAndSweep(driver, 0.4);
		expect(capWarnings).toHaveLength(0);
		// The child's spend lands in the transcript; only the `task` result re-reads it before the next message.
		writeFileSync(join(dir, "sessions", "sub-task-end", "sub-1.jsonl"), `${usageLine(turnStart + 2_000, 0.7)}\n`, {
			flag: "a",
		});
		driver.emitTestEvent({ type: "tool_execution_end", toolCallId: "t1", toolName: "task", result: "ok" });
		await router.mailbox(ORIGIN).sweepIdle();
		expect(capWarnings).toHaveLength(1);
		expect(capWarnings[0]?.text).toContain("이번 턴 비용 $1.10");
		driver.release();
		await router.mailbox(ORIGIN).sweepIdle();
	});

	test("usage_daily counts the sub-agent part once: own $1 + in-window $2 with the cap judging the same $3", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = sessionWithSubAgent("sub-ledger", [usageLine(turnStart + 2_000, 2)]);
		// The turn's own call sits in its session file after the cursor the fake store reports as its leaf (`e2`).
		seedSessionFile(sessionFile, turnStart, [assistantEntry("a1", turnStart + 1_000, 1)]);
		router = buildRouter({ sessionFile });
		const driver = await startTurn("장부를 두 번 세지 않는 턴");
		await spendAndSweep(driver, 1);
		expect(capWarnings).toHaveLength(0);
		await finishTurn(driver);

		const day = localDay(clock.now(), "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3, 6);
	});

	test("a 3x crossing found after the final was queued still settles as cost_cap", async () => {
		costCap = { turnUsd: 1 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		router = buildRouter({ sessionFile: sessionWithSubAgent("sub-race", [usageLine(turnStart + 2_000, 3)]) });
		const driver = await startTurn("마지막에 끝나는 하위 턴");
		const settled = nextFinal(driver);
		clock.advance(5_000);
		driver.emitTestEvent(usageEvent(0.2));
		// The child finishes while the sub-agent re-read is still in flight: the final queues behind the refresh.
		driver.release();
		await settled;
		await router.mailbox(ORIGIN).sweepIdle();
		// The abort lost the race (the settlement already happened) — but the settlement carries the reason.
		expect(driver.calls).not.toContain("abort");
		expect(bodies()).toHaveLength(1);
		expect(bodies()[0]).toContain("비용 상한 $1.00의 3배를 넘어 턴을 멈췄습니다");
		expect(bodies()[0]).toContain("이번 턴 $3.20");
	});

	test("a turn whose sub-agent spends while the child is quiet is stopped by the sweep", async () => {
		costCap = { turnUsd: 1 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		router = buildRouter({ sessionFile: sessionWithSubAgent("sub-quiet", [usageLine(turnStart + 2_000, 3)]) });
		const driver = await startTurn("조용히 하위를 돌리는 턴");
		const settled = nextFinal(driver);
		clock.advance(5_000);
		// No omp event at all: the sub-agent works while the child is silent, so only the sweep can judge.
		expect(router.sweepStalls()).toBe(0);
		await settled;
		await router.mailbox(ORIGIN).sweepIdle();
		expect(driver.calls).toContain("abort");
		expect(bodies()).toHaveLength(1);
		expect(bodies()[0]).toContain("비용 상한 $1.00의 3배를 넘어 턴을 멈췄습니다");
		expect(bodies()[0]).toContain("이번 턴 $3.00");
	});

	test("a turn whose own session gains in-window model_usage is stopped by the sweep", async () => {
		costCap = { turnUsd: 1 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = sessionWithModelUsage("main-usage-stop", turnStart, []);
		router = buildRouter({ sessionFile });
		const driver = await startTurn("도중에 압축되는 턴");
		const settled = nextFinal(driver);
		await spendAndSweep(driver, 0.5);
		expect(capWarnings).toHaveLength(0);
		// The compaction spend lands in the session file after the last message: only the sweep's re-read sees it.
		appendFileSync(sessionFile, `${usageLine(turnStart + 2_000, 2.6)}\n`);
		expect(router.sweepStalls()).toBe(0);
		await settled;
		await router.mailbox(ORIGIN).sweepIdle();
		expect(driver.calls).toContain("abort");
		expect(bodies()).toHaveLength(1);
		expect(bodies()[0]).toContain("비용 상한 $1.00의 3배를 넘어 턴을 멈췄습니다");
		expect(bodies()[0]).toContain("이번 턴 $3.10");
	});

	test("a model_usage record from before the turn start is not added: own $0.5 + in-window $0.1 stays under", async () => {
		costCap = { turnUsd: 1 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		router = buildRouter({
			sessionFile: sessionWithModelUsage("main-usage-before", turnStart, [
				usageLine(turnStart - 7_200_000, 5),
				usageLine(turnStart + 2_000, 0.1),
			]),
		});
		const driver = await startTurn("앞선 턴의 압축 기록이 있는 턴");
		await spendAndSweep(driver, 0.5);
		expect(capWarnings).toHaveLength(0);
		expect(driver.calls).not.toContain("abort");
		driver.release();
		await router.mailbox(ORIGIN).sweepIdle();
	});

	test("a tail-waiting turn whose sub-agent spends is still stopped by the sweep", async () => {
		costCap = { turnUsd: 1 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		router = buildRouter({ sessionFile: sessionWithSubAgent("sub-tail", [usageLine(turnStart + 2_000, 3)]) });
		const record = msg("꼬리 대기 중 하위를 돌리는 턴");
		await router.route(record);
		const driver = drivers.at(-1);
		if (driver === undefined) throw new Error("the mailbox started no driver");
		const opRef = store.getInbound(record.platformMessageId)?.opRef;
		if (opRef === undefined) throw new Error("the turn has no opRef");
		const settled = nextFinal(driver);
		clock.advance(5_000);
		// The prompt yielded and the driver entered its tail wait: the silence is expected, so no stall begins —
		// but the sweep still re-reads the sub-agent spend and judges the turn cap.
		driver.emitTestEvent({ type: "tail_wait_start", opRef });
		expect(router.sweepStalls()).toBe(0);
		await settled;
		await router.mailbox(ORIGIN).sweepIdle();
		expect(driver.calls).toContain("abort");
		expect(bodies()).toHaveLength(1);
		expect(bodies()[0]).toContain("비용 상한 $1.00의 3배를 넘어 턴을 멈췄습니다");
		expect(bodies()[0]).toContain("이번 턴 $3.00");
	});

	test("a turn aborted at 3x still delivers the complete answer it had already written", async () => {
		costCap = { turnUsd: 1 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		router = buildRouter({ sessionFile: sessionWithSubAgent("sub-abort-answer", [usageLine(turnStart + 2_000, 3)]) });
		const record = msg("답을 쓰고 멈추는 턴");
		await router.route(record);
		const driver = drivers.at(-1);
		if (driver === undefined) throw new Error("the mailbox started no driver");
		const opRef = store.getInbound(record.platformMessageId)?.opRef;
		if (opRef === undefined) throw new Error("the turn has no opRef");
		const settled = nextFinal(driver);
		const answer = "배포 완료: 단계 12개를 모두 확인했고 오류는 없습니다.";
		// A stop-ended answer is held as pendingAnswer until the next flush event; the cost-cap abort that
		// follows comes from the sub-agent re-read, with no message_end in between to flush it.
		clock.advance(5_000);
		driver.emitTestEvent({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" },
		});
		await settled;
		await router.mailbox(ORIGIN).sweepIdle();
		expect(driver.calls).toContain("abort");
		const rows = store.listDeliveries({ originKey: ORIGIN }).map((d) => [d.opRef, d.body]);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toEqual([`${opRef}:interim:0`, answer]);
		expect(rows[1]).toEqual([opRef, expect.stringContaining("비용 상한 $1.00의 3배를 넘어 턴을 멈췄습니다")]);
	});

	test("a wedged turn still charges in-window sub-agent spend from the cached session file", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = sessionWithSubAgent("sub-wedged", [usageLine(turnStart + 2_000, 2)]);
		router = buildRouter({ sessionFile });
		const driver = await startTurn("하위 지출이 있는 멈춘 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file and reads sub-agent $2
		// The owner's !stop aborts, and the abort throws: the turn settles wedged.
		driver.abort = async () => {
			driver.calls.push("abort-rejected");
			throw new OmpDriverError("rpc_error", "abort timed out");
		};
		await router.route(msg("!stop"));
		await router.mailbox(ORIGIN).sweepIdle();
		const day = localDay(clock.now(), "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(2.5, 6); // live $0.5 + sub-agent $2
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});

	test("a wedged turn still charges the session file's unaccrued model_usage, not just the live total", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = sessionWithSubAgent("sub-wedged-usage", [usageLine(turnStart + 2_000, 2)]);
		// The turn's own call sits after the cursor the fake store reports as its leaf (`e2`); the
		// `model_usage` record after it never produced a `message_end`, so the live total misses it.
		seedSessionFile(sessionFile, turnStart, [
			assistantEntry("a1", turnStart + 1_000, 0.5),
			{
				id: "mu1",
				type: "model_usage",
				timestamp: new Date(turnStart + 2_000).toISOString(),
				usage: { cost: { total: 0.7 } },
			},
		]);
		router = buildRouter({ sessionFile });
		const driver = await startTurn("파일에만 남은 지출이 있는 멈춘 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file and reads sub-agent $2
		// The owner's !stop aborts, and the abort throws: the turn settles wedged. `abortForStop` prefers
		// `abortAndClearQueue`, so that is the one that must throw — overriding `abort` alone never reaches
		// the wedged branch.
		driver.abortAndClearQueue = async () => {
			driver.calls.push("abort-rejected");
			throw new OmpDriverError("rpc_error", "abort timed out");
		};
		await router.route(msg("!stop"));
		await router.mailbox(ORIGIN).sweepIdle();
		const day = localDay(clock.now(), "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3.2, 6); // live $0.5 + sub-agent $2 + model_usage $0.7
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});

	test("a wedged turn still charges file spend with no turn cap configured", async () => {
		// costCap stays undefined: the refresh must cache the session file anyway, or the wedged charge
		// sees only the live total.
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = sessionWithSubAgent("sub-wedged-nocap", [usageLine(turnStart + 2_000, 2)]);
		seedSessionFile(sessionFile, turnStart, [
			assistantEntry("a1", turnStart + 1_000, 0.5),
			{
				id: "mu1",
				type: "model_usage",
				timestamp: new Date(turnStart + 2_000).toISOString(),
				usage: { cost: { total: 0.7 } },
			},
		]);
		router = buildRouter({ sessionFile });
		const driver = await startTurn("상한 없이 멈춘 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file and reads sub-agent $2
		driver.abortAndClearQueue = async () => {
			driver.calls.push("abort-rejected");
			throw new OmpDriverError("rpc_error", "abort timed out");
		};
		await router.route(msg("!stop"));
		await router.mailbox(ORIGIN).sweepIdle();
		const day = localDay(clock.now(), "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3.2, 6); // live $0.5 + sub-agent $2 + model_usage $0.7
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});

	test("a failed /new abort charges from live + file spend without asking the wedged child", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = sessionWithSubAgent("sub-new-wedged", [usageLine(turnStart + 2_000, 2)]);
		seedSessionFile(sessionFile, turnStart, [
			assistantEntry("a1", turnStart + 1_000, 0.5),
			{
				id: "mu1",
				type: "model_usage",
				timestamp: new Date(turnStart + 2_000).toISOString(),
				usage: { cost: { total: 0.7 } },
			},
		]);
		router = buildRouter({ sessionFile });
		const driver = await startTurn("멈춘 턴에서 새 대화");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file and reads sub-agent $2
		// `#newEpoch` aborts with `abort()`, not `abortAndClearQueue`: that is the one that must throw.
		driver.abort = async () => {
			driver.calls.push("abort-rejected");
			throw new OmpDriverError("rpc_error", "abort timed out");
		};
		let stateCalls = 0;
		driver.state = async () => {
			stateCalls += 1;
			throw new OmpDriverError("rpc_error", "state timed out");
		};
		await router.route(msg("/new-jabbu"));
		await router.mailbox(ORIGIN).sweepIdle();
		expect(stateCalls).toBe(0); // the wedged charge never asks the unresponsive child for its state
		const day = localDay(clock.now(), "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3.2, 6); // live $0.5 + sub-agent $2 + model_usage $0.7
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});

	test("a state-read failure still charges in-window sub-agent spend from the cached session file", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = sessionWithSubAgent("sub-state-failed", [usageLine(turnStart + 2_000, 2)]);
		router = buildRouter({ sessionFile });
		const driver = await startTurn("상태 조회가 실패하는 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file and reads sub-agent $2
		// The settlement's state() read now fails: the fallback charges the live total plus the sub-agent files.
		driver.state = async () => {
			throw new OmpDriverError("rpc_error", "state failed");
		};
		await finishTurn(driver);
		const day = localDay(clock.now(), "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(2.5, 6); // live $0.5 + sub-agent $2
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});

	test("a state-read failure charges the session file's unaccrued model_usage, not just the live total", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = sessionWithSubAgent("sub-fallback-file", [usageLine(turnStart + 2_000, 2)]);
		// The turn's own call sits after the cursor the fake store reports as its leaf (`e2`); the
		// `model_usage` record after it never produced a `message_end`, so the live total misses it.
		seedSessionFile(sessionFile, turnStart, [
			assistantEntry("a1", turnStart + 1_000, 0.5),
			{
				id: "mu1",
				type: "model_usage",
				timestamp: new Date(turnStart + 2_000).toISOString(),
				usage: { cost: { total: 0.7 } },
			},
		]);
		router = buildRouter({ sessionFile });
		const driver = await startTurn("파일에만 남은 지출이 있는 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file and reads sub-agent $2
		// The settlement's state() read now fails: the fallback reads the cached session file instead of
		// charging only the live total ($0.5 + sub-agent $2 = $2.5).
		driver.state = async () => {
			throw new OmpDriverError("rpc_error", "state failed");
		};
		await finishTurn(driver);
		const day = localDay(clock.now(), "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3.2, 6); // file $0.5 + $0.7 + sub-agent $2
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});

	test("a state read with no session file still charges the live total plus cached sub-agent spend", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = sessionWithSubAgent("sub-no-file", [usageLine(turnStart + 2_000, 2)]);
		router = buildRouter({ sessionFile });
		const driver = await startTurn("세션 파일 없는 상태로 끝나는 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file and reads sub-agent $2
		clearSessionFile(driver);
		await finishTurn(driver);
		const day = localDay(clock.now(), "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(2.5, 6); // live $0.5 + sub-agent $2
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});

	test("a state read with no session file charges the cached file's unaccrued model_usage", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = sessionWithSubAgent("sub-no-file-usage", [usageLine(turnStart + 2_000, 2)]);
		// The turn's own call sits after the cursor the fake store reports as its leaf (`e2`); the
		// `model_usage` record after it never produced a `message_end`, so the live total misses it.
		seedSessionFile(sessionFile, turnStart, [
			assistantEntry("a1", turnStart + 1_000, 0.5),
			{
				id: "mu1",
				type: "model_usage",
				timestamp: new Date(turnStart + 2_000).toISOString(),
				usage: { cost: { total: 0.7 } },
			},
		]);
		router = buildRouter({ sessionFile });
		const driver = await startTurn("파일에만 남은 지출이 있는 폴백 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file and reads sub-agent $2
		clearSessionFile(driver);
		await finishTurn(driver);
		const day = localDay(clock.now(), "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3.2, 6); // file $0.5 + $0.7 + sub-agent $2
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});

	test("state reports the running turn's live spend for the council daily-cap gate", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		router = buildRouter({ sessionFile: sessionWithSubAgent("sub-state-live", [usageLine(turnStart + 2_000, 2)]) });
		const driver = await startTurn("진행 중 지출이 있는 턴");
		await spendAndSweep(driver, 0.5); // live $0.5 + sub-agent $2 re-read
		expect(router.mailbox(ORIGIN).state.liveCostUsd).toBeCloseTo(2.5, 6);
		driver.release();
		await router.mailbox(ORIGIN).sweepIdle();
	});
});

describe("AC-2: daily ledger", () => {
	test("addDailyUsage accumulates one row per day and origin, and KST midnight starts a new row", () => {
		// 2026-11-10T14:59:00Z is 23:59 KST; one minute later is the next KST day (same UTC date).
		clock.t = Date.parse("2026-11-10T14:59:00Z");
		const late = localDay(clock.now(), "Asia/Seoul");
		store.addDailyUsage({ day: late, originKey: ORIGIN, cost: 1.5, calls: 2 });
		store.addDailyUsage({ day: late, originKey: ORIGIN, cost: 0.5, calls: 1 });
		store.addDailyUsage({ day: late, originKey: "monitor/daily", cost: 2, calls: 1 });
		expect(store.dailyCost(late)).toBe(4);
		expect(store.dailyCost(late, ORIGIN)).toBe(2);

		clock.advance(60_000);
		const next = localDay(clock.now(), "Asia/Seoul");
		expect(next).not.toBe(late);
		expect(store.dailyCost(next)).toBe(0);
		store.addDailyUsage({ day: next, originKey: ORIGIN, cost: 3, calls: 1 });
		expect(store.dailyCost(next)).toBe(3);
		expect(store.dailyCost(late)).toBe(4);
	});

	test("a finished turn adds its session-window cost: own $1 + in-window sub-agent $2, out-of-window $5 skipped", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = join(dir, "sessions", "session.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		// The turn's own call sits after the start cursor; the pre-cursor call is an earlier turn's spend.
		const before = [
			{ id: "e1", type: "model_change", timestamp: new Date(turnStart - 60_000).toISOString() },
			{
				id: "e2",
				type: "message",
				timestamp: new Date(turnStart - 30_000).toISOString(),
				message: { role: "assistant", usage: { cost: { total: 7 } } },
			},
			{ id: "e3", type: "message", timestamp: new Date(turnStart).toISOString(), message: { role: "user" } },
			{
				id: "e4",
				type: "message",
				timestamp: new Date(turnStart + 1_000).toISOString(),
				message: { role: "assistant", usage: { cost: { total: 1 } } },
			},
		];
		writeFileSync(sessionFile, `${before.map((record) => JSON.stringify(record)).join("\n")}\n`);
		// Sub-agent transcripts beside the session: one record inside the turn window, one from hours earlier.
		const subFile = join(dir, "sessions", "session", "sub-1.jsonl");
		mkdirSync(dirname(subFile), { recursive: true });
		writeFileSync(
			subFile,
			`${[
				{ type: "model_usage", timestamp: new Date(turnStart + 2_000).toISOString(), usage: { cost: { total: 1.5 } } },
				{
					type: "message",
					timestamp: new Date(turnStart + 3_000).toISOString(),
					message: { role: "assistant", usage: { cost: { total: 0.5 } } },
				},
				{
					type: "model_usage",
					timestamp: new Date(turnStart - 7_200_000).toISOString(),
					usage: { cost: { total: 5 } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		sessionStore = new FakeSessionStore();
		router = buildRouter({ sessionFile });
		const driver = await startTurn("하위 에이전트를 쓰는 턴");
		driver.emitTestEvent(usageEvent(1));
		clock.advance(10_000);
		await finishTurn(driver);

		const day = localDay(turnStart, "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3, 6);
		expect(logLines.some((line) => line.includes("event=usage_daily_failed"))).toBe(false);
	});

	// r67 F1: the final charge reads the sub-agent transcripts through `sessionWindowCost`, which used to swallow
	// their read errors. A transcript that cannot be read now logs `usage_daily_failed` and the main session's
	// spend is still charged.
	test("r67 F1: a turn whose sub-agent transcript cannot be read still charges the main session and logs usage_daily_failed", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = join(dir, "sessions", "session.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		const before = [
			{ id: "e1", type: "model_change", timestamp: new Date(turnStart - 60_000).toISOString() },
			{
				id: "e2",
				type: "message",
				timestamp: new Date(turnStart - 30_000).toISOString(),
				message: { role: "assistant", usage: { cost: { total: 7 } } },
			},
			{ id: "e3", type: "message", timestamp: new Date(turnStart).toISOString(), message: { role: "user" } },
			{
				id: "e4",
				type: "message",
				timestamp: new Date(turnStart + 1_000).toISOString(),
				message: { role: "assistant", usage: { cost: { total: 1 } } },
			},
		];
		writeFileSync(sessionFile, `${before.map((record) => JSON.stringify(record)).join("\n")}\n`);
		const subFile = join(dir, "sessions", "session", "sub-1.jsonl");
		mkdirSync(dirname(subFile), { recursive: true });
		writeFileSync(
			subFile,
			`${[
				{ type: "model_usage", timestamp: new Date(turnStart + 2_000).toISOString(), usage: { cost: { total: 1.5 } } },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		sessionStore = new FakeSessionStore();
		router = buildRouter({ sessionFile });
		const driver = await startTurn("하위 에이전트를 쓰는 턴");
		driver.emitTestEvent(usageEvent(1));
		clock.advance(10_000);
		const original = { ...fsPromises };
		await mock.module("node:fs/promises", () => ({
			...original,
			readFile: ((path: string, ...args: unknown[]) => {
				if (path === subFile) throw new Error("EACCES: permission denied (injected)");
				return (original.readFile as (...a: unknown[]) => unknown)(path, ...args);
			}) as typeof fsPromises.readFile,
		}));
		try {
			await finishTurn(driver);
		} finally {
			await mock.module("node:fs/promises", () => original);
		}

		const day = localDay(turnStart, "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1, 6);
		expect(logLines.some((line) => line.includes("event=usage_daily_failed"))).toBe(true);
		expect(logLines.some((line) => line.includes("event=usage_daily_failed") && line.includes("sub-1.jsonl"))).toBe(
			true,
		);
	});

	test("a turn straddling KST midnight charges each day its own spend, not all of it to the new day", async () => {
		// 2026-11-10T14:59:00Z is 23:59 KST; the turn's two calls land on either side of midnight.
		clock.t = Date.parse("2026-11-10T14:59:00Z");
		const turnStart = clock.now();
		const sessionFile = join(dir, "sessions", "session.jsonl");
		// `e2` is the leaf the fake store reports as the start cursor; `a1` is the old day's call, `a2` the new day's.
		seedSessionFile(sessionFile, turnStart, [
			assistantEntry("a1", turnStart + 30_000, 1),
			assistantEntry("a2", turnStart + 90_000, 2),
		]);
		sessionStore = new FakeSessionStore();
		router = buildRouter({ sessionFile });
		const driver = await startTurn("자정을 넘는 턴");
		driver.emitTestEvent(usageEvent(1));
		clock.advance(120_000);
		await finishTurn(driver);

		const oldDay = localDay(turnStart, "Asia/Seoul");
		const newDay = localDay(turnStart + 120_000, "Asia/Seoul");
		expect(newDay).not.toBe(oldDay);
		expect(store.dailyCost(oldDay, ORIGIN)).toBeCloseTo(1, 6);
		expect(store.dailyCost(newDay, ORIGIN)).toBeCloseTo(2, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${sessionFile}\ta2`);
		expect(logLines.some((line) => line.includes("event=usage_daily_failed"))).toBe(false);
	});

	test("depth 2 sub-agents count once each: own $1 + child $1 + grandchild $2 = $4, past the depth cap skipped", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const usageLine = (ms: number, total: number): string =>
			`${JSON.stringify({ type: "model_usage", timestamp: at(ms), usage: { cost: { total } } })}\n`;
		const sessionFile = join(dir, "sessions", "session.jsonl");
		const stem = join(dir, "sessions", "session");
		mkdirSync(join(stem, "sub-a", "nested-b"), { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ id: "u0", type: "message", timestamp: at(-1_000), message: { role: "user" } },
				{
					id: "a1",
					type: "message",
					timestamp: at(1_000),
					message: { role: "assistant", usage: { cost: { total: 1 } } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		writeFileSync(join(stem, "sub-a.jsonl"), usageLine(2_000, 1));
		writeFileSync(join(stem, "sub-a", "nested-b.jsonl"), usageLine(3_000, 2));
		writeFileSync(join(stem, "sub-a", "nested-b", "too-deep.jsonl"), usageLine(4_000, 8));

		const got = await sessionWindowCost({
			sessionFile,
			afterEntryId: "u0",
			from: t0,
			to: t0 + 10_000,
			timezone: "Asia/Seoul",
		});
		expect(got).toEqual({ cost: 4, calls: 3, lastEntryId: "a1", byDay: [{ day: "20261110", cost: 4, calls: 3 }] });
	});

	// r67 F1: the final charge used to pass `undefined` for `onReadError`, so an unreadable sub-agent
	// transcript counted $0 with no trace. The read failure is now reported and the main session still charges.
	test("r67 F1: an unreadable sub-agent transcript is reported to onReadError and counts $0", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "session.jsonl");
		const stem = join(dir, "sessions", "session");
		mkdirSync(stem, { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ id: "u0", type: "message", timestamp: at(-1_000), message: { role: "user" } },
				{
					id: "a1",
					type: "message",
					timestamp: at(1_000),
					message: { role: "assistant", usage: { cost: { total: 1 } } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		const subFile = join(stem, "sub-a.jsonl");
		writeFileSync(
			subFile,
			`${JSON.stringify({ type: "model_usage", timestamp: at(2_000), usage: { cost: { total: 5 } } })}\n`,
		);
		const original = { ...fsPromises };
		const readErrors: string[] = [];
		await mock.module("node:fs/promises", () => ({
			...original,
			readFile: ((path: string, ...args: unknown[]) => {
				if (path === subFile) throw new Error("EACCES: permission denied (injected)");
				return (original.readFile as (...a: unknown[]) => unknown)(path, ...args);
			}) as typeof fsPromises.readFile,
		}));
		try {
			const got = await sessionWindowCost({
				sessionFile,
				afterEntryId: "u0",
				from: t0,
				to: t0 + 10_000,
				timezone: "Asia/Seoul",
				onReadError: (file) => readErrors.push(file),
			});
			expect(got).toEqual({ cost: 1, calls: 1, lastEntryId: "a1", byDay: [{ day: "20261110", cost: 1, calls: 1 }] });
			expect(readErrors).toEqual([subFile]);
		} finally {
			await mock.module("node:fs/promises", () => original);
		}
	});

	// r67 F1: the `statSync` failure path (gone between listing and reading) is reported the same way.
	test("r67 F1: a sub-agent transcript gone between listing and reading is reported to onReadError", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "session.jsonl");
		const stem = join(dir, "sessions", "session");
		mkdirSync(stem, { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ id: "u0", type: "message", timestamp: at(-1_000), message: { role: "user" } },
				{
					id: "a1",
					type: "message",
					timestamp: at(1_000),
					message: { role: "assistant", usage: { cost: { total: 1 } } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		const subFile = join(stem, "sub-a.jsonl");
		writeFileSync(
			subFile,
			`${JSON.stringify({ type: "model_usage", timestamp: at(2_000), usage: { cost: { total: 5 } } })}\n`,
		);
		const original = { ...nodeFs };
		const readErrors: string[] = [];
		await mock.module("node:fs", () => ({
			...original,
			statSync: ((path: string, ...args: unknown[]) => {
				if (path === subFile) throw new Error("ENOENT: no such file or directory (injected)");
				return (original.statSync as (...a: unknown[]) => unknown)(path, ...args);
			}) as typeof nodeFs.statSync,
		}));
		try {
			const got = await sessionWindowCost({
				sessionFile,
				afterEntryId: "u0",
				from: t0,
				to: t0 + 10_000,
				timezone: "Asia/Seoul",
				onReadError: (file) => readErrors.push(file),
			});
			expect(got).toEqual({ cost: 1, calls: 1, lastEntryId: "a1", byDay: [{ day: "20261110", cost: 1, calls: 1 }] });
			expect(readErrors).toEqual([subFile]);
		} finally {
			await mock.module("node:fs", () => original);
		}
	});

	test("bad lines (broken JSON, blank, a bare number) are skipped: only the good lines' cost is summed, no throw", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const usageLine = (ms: number, total: number): string =>
			JSON.stringify({ type: "model_usage", timestamp: at(ms), usage: { cost: { total } } });
		const messy = `${[usageLine(1_000, 1), '{"type":"model_usage",', "", "   ", "42", usageLine(2_000, 2)].join("\n")}\n`;
		const sessionFile = join(dir, "sessions", "messy.jsonl");
		const stem = join(dir, "sessions", "messy");
		mkdirSync(stem, { recursive: true });
		writeFileSync(sessionFile, messy);
		writeFileSync(join(stem, "sub-a.jsonl"), messy);
		const window = { sessionFile, from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" };

		expect(await mainModelUsageCost(window)).toEqual({
			cost: 3,
			calls: 2,
			byDay: [{ day: "20261110", cost: 3, calls: 2 }],
		});
		const readErrors: string[] = [];
		expect(await subAgentWindowCost({ ...window, onReadError: (file) => readErrors.push(file) })).toEqual({
			cost: 3,
			calls: 2,
			byDay: [{ day: "20261110", cost: 3, calls: 2 }],
		});
		expect(readErrors).toEqual([]);
	});

	test("a timestamp-less sub-agent record charges to the charge day instead of dropping to $0", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const sessionFile = join(dir, "sessions", "undated.jsonl");
		const stem = join(dir, "sessions", "undated");
		mkdirSync(stem, { recursive: true });
		writeFileSync(sessionFile, "");
		// No `timestamp`: the priced record used to be skipped by `inWindowAt` in both the live and the
		// final charge. It now falls back to the charge day, like the main file's `dayOf`.
		writeFileSync(
			join(stem, "sub-a.jsonl"),
			`${JSON.stringify({ type: "model_usage", usage: { cost: { total: 2.5 } } })}\n`,
		);
		expect(await subAgentWindowCost({ sessionFile, from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" })).toEqual({
			cost: 2.5,
			calls: 1,
			byDay: [{ day: "20261110", cost: 2.5, calls: 1 }],
		});
	});

	test("sessionWindowCost charges a timestamp-less sub-agent record onto the charge day", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "session2.jsonl");
		const stem = join(dir, "sessions", "session2");
		mkdirSync(stem, { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ id: "u0", type: "message", timestamp: at(-1_000), message: { role: "user" } },
				{
					id: "a1",
					type: "message",
					timestamp: at(1_000),
					message: { role: "assistant", usage: { cost: { total: 1 } } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		writeFileSync(
			join(stem, "sub-a.jsonl"),
			`${JSON.stringify({ type: "model_usage", usage: { cost: { total: 2.5 } } })}\n`,
		);
		const got = await sessionWindowCost({
			sessionFile,
			afterEntryId: "u0",
			from: t0,
			to: t0 + 10_000,
			timezone: "Asia/Seoul",
		});
		expect(got).toEqual({ cost: 3.5, calls: 2, lastEntryId: "a1", byDay: [{ day: "20261110", cost: 3.5, calls: 2 }] });
	});

	test("parseChargedCursor keeps the 2- and 3-field forms and round-trips sub-agent marks (r73 C2 F1)", () => {
		const sessionFile = join(dir, "sessions", "session.jsonl");
		const subFile = join(dir, "sessions", "session", "sub-a.jsonl");
		expect(parseChargedCursor(`${sessionFile}\te4`)).toEqual({ sessionFile, entryId: "e4" });
		expect(parseChargedCursor(`${sessionFile}\te4\t3`)).toEqual({ sessionFile, entryId: "e4", endOffset: 3 });
		const marks = [{ file: subFile, records: 1 }];
		expect(parseChargedCursor(formatChargedCursor(sessionFile, "e4", undefined, marks))).toEqual({
			sessionFile,
			entryId: "e4",
			subAgentCharged: marks,
		});
		expect(parseChargedCursor(formatChargedCursor(sessionFile, "e4", 2, marks))).toEqual({
			sessionFile,
			entryId: "e4",
			endOffset: 2,
			subAgentCharged: marks,
		});
		expect(parseChargedCursor(formatChargedCursor(sessionFile, "e4"))).toEqual({ sessionFile, entryId: "e4" });
		expect(parseChargedCursor(`${sessionFile}\te4\tgarbage`)).toBeUndefined();
		expect(parseChargedCursor(`${sessionFile}\te4\t1\tgarbage`)).toBeUndefined();
		expect(parseChargedCursor(`${sessionFile}\te4\t1\t{}\tmore`)).toBeUndefined();
	});

	test("sessionWindowCost charges a timestamp-less sub-agent record once across two windows (r73 C2 F1)", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "session3.jsonl");
		const stem = join(dir, "sessions", "session3");
		mkdirSync(stem, { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ id: "u0", type: "message", timestamp: at(-1_000), message: { role: "user" } },
				{
					id: "a1",
					type: "message",
					timestamp: at(1_000),
					message: { role: "assistant", usage: { cost: { total: 1 } } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		const subFile = join(stem, "sub-a.jsonl");
		writeFileSync(subFile, `${JSON.stringify({ type: "model_usage", usage: { cost: { total: 2.5 } } })}\n`);
		const first = await sessionWindowCost({
			sessionFile,
			afterEntryId: "u0",
			from: t0,
			to: t0 + 10_000,
			timezone: "Asia/Seoul",
			chargedSubAgent: new Map(),
		});
		expect(first.cost).toBeCloseTo(3.5, 6);
		expect(first.calls).toBe(2);
		expect(first.subAgentCharged).toEqual([{ file: subFile, records: 1 }]);
		appendFileSync(
			sessionFile,
			`${JSON.stringify({
				id: "a2",
				type: "message",
				timestamp: at(11_000),
				message: { role: "assistant", usage: { cost: { total: 0.25 } } },
			})}\n`,
		);
		const charged = new Map((first.subAgentCharged ?? []).map(({ file, records }) => [file, records] as const));
		const second = await sessionWindowCost({
			sessionFile,
			afterEntryId: "a1",
			from: t0 + 10_000,
			to: t0 + 20_000,
			timezone: "Asia/Seoul",
			chargedSubAgent: charged,
		});
		expect(second).toEqual({
			cost: 0.25,
			calls: 1,
			lastEntryId: "a2",
			byDay: [{ day: "20261110", cost: 0.25, calls: 1 }],
			subAgentCharged: [{ file: subFile, records: 1 }],
		});
	});

	test("a missing stem with the session file present is a turn without sub-agents: {0,0}, no error (r64 r-lists F7)", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		mkdirSync(join(dir, "sessions"), { recursive: true });
		const sessionFile = join(dir, "sessions", "plain.jsonl");
		writeFileSync(sessionFile, "");
		const readErrors: string[] = [];
		expect(
			await subAgentWindowCost({
				sessionFile,
				from: t0,
				to: t0 + 10_000,
				timezone: "Asia/Seoul",
				onReadError: (file) => readErrors.push(file),
			}),
		).toEqual({ cost: 0, calls: 0, byDay: [] });
		expect(readErrors).toEqual([]);
	});

	test("a new session omp has not written yet passes without a read error", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const sessionFile = join(dir, "sessions", "new-session.jsonl");
		const readErrors: Array<{ file: string; error: unknown }> = [];
		expect(
			await subAgentWindowCost({
				sessionFile,
				from: t0,
				to: t0 + 10_000,
				timezone: "Asia/Seoul",
				onReadError: (file, error) => readErrors.push({ file, error }),
			}),
		).toEqual({ cost: 0, calls: 0, byDay: [] });
		expect(readErrors).toEqual([]);
	});

	// r56 C-F3: `mainModelUsageCost` reads the tail, not the whole file. The fillers are priced `model_usage`
	// records, so a scan that returned too much (or too little) of the file would miscount.
	test("mainModelUsageCost reads the tail: a large file's pre-window records never count", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		// ~110 bytes per filler line: 2000 lines push the file well past the 64 KiB first tail window.
		const filler = (i: number): string =>
			JSON.stringify({
				type: "model_usage",
				timestamp: at(-1_000),
				usage: { cost: { total: 7 } },
				note: `fill-${i}`,
			});
		const fillers = Array.from({ length: 2000 }, (_, i) => filler(i));
		const sessionFile = join(dir, "sessions", "main-usage-tail.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				...fillers,
				{ type: "model_usage", timestamp: at(-7_200_000), usage: { cost: { total: 5 } } },
				{ type: "model_usage", timestamp: at(1_000), usage: { cost: { total: 1 } } },
				{ type: "model_usage", timestamp: at(2_000), usage: { cost: { total: 2 } } },
				{
					id: "a1",
					type: "message",
					timestamp: at(3_000),
					message: { role: "assistant", usage: { cost: { total: 9 } } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		expect(await mainModelUsageCost({ sessionFile, from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" })).toEqual({
			cost: 3,
			calls: 2,
			byDay: [{ day: "20261110", cost: 3, calls: 2 }],
		});
	});

	test("mainModelUsageCost grows the tail window past records after the window", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		// Post-window records push the in-window records past the 64 KiB first tail window.
		const filler = (i: number): string =>
			JSON.stringify({
				type: "model_usage",
				timestamp: at(20_000),
				usage: { cost: { total: 7 } },
				note: `fill-${i}`,
			});
		const fillers = Array.from({ length: 2000 }, (_, i) => filler(i));
		const sessionFile = join(dir, "sessions", "main-usage-deep.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ type: "model_usage", timestamp: at(-7_200_000), usage: { cost: { total: 5 } } },
				{ type: "model_usage", timestamp: at(1_000), usage: { cost: { total: 1 } } },
				{ type: "model_usage", timestamp: at(2_000), usage: { cost: { total: 2 } } },
				...fillers,
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		expect(await mainModelUsageCost({ sessionFile, from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" })).toEqual({
			cost: 3,
			calls: 2,
			byDay: [{ day: "20261110", cost: 3, calls: 2 }],
		});
	});

	// r71 F2: a timestamp-less `model_usage` counts in the live total. The ledger charges it at turn end
	// (`dayOf` in cost-cap.ts drops it onto the charge day), so the live cap must see the same spend, or a
	// turn's compaction/extension calls run past the cap unseen. An unparseable timestamp counts the same way.
	test("mainModelUsageCost counts timestamp-less model_usage inside the window (r71 F2)", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "main-usage-undated.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ type: "model_usage", usage: { cost: { total: 2.5 } } },
				{ type: "model_usage", timestamp: "not-a-date", usage: { cost: { total: 0.5 } } },
				{ type: "model_usage", timestamp: at(1_000), usage: { cost: { total: 1.25 } } },
				{
					id: "a1",
					type: "message",
					timestamp: at(2_000),
					message: { role: "assistant", usage: { cost: { total: 9 } } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		expect(await mainModelUsageCost({ sessionFile, from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" })).toEqual({
			cost: 4.25,
			calls: 3,
			byDay: [{ day: "20261110", cost: 4.25, calls: 3 }],
		});
	});

	// r73 C2 F2: an undated `model_usage` before the window's first timestamped record, when that record
	// predates `from`, is an earlier turn's compaction — it must not leak into this turn's live total.
	test("mainModelUsageCost drops a timestamp-less model_usage before a pre-window timestamped record (r73 C2 F2)", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "main-usage-stale-undated.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ type: "model_usage", usage: { cost: { total: 5 } } },
				{ id: "m0", type: "message", timestamp: at(-1_000), message: { role: "user" } },
				{ type: "model_usage", timestamp: at(1_000), usage: { cost: { total: 1 } } },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		expect(await mainModelUsageCost({ sessionFile, from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" })).toEqual({
			cost: 1,
			calls: 1,
			byDay: [{ day: "20261110", cost: 1, calls: 1 }],
		});
	});

	test("sessionWindowCost returns lastEntryId across non-usage entries, ignores session headers, and throws EntryNotFoundError", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "last-id.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ type: "session", id: "sess-hdr", timestamp: at(-5_000) },
				{ id: "u0", type: "message", timestamp: at(0), message: { role: "user" } },
				{
					id: "mu1",
					type: "model_usage",
					timestamp: at(1_000),
					purpose: "compaction:soft",
					usage: { cost: { total: 0.5 } },
				},
				{ id: "c1", type: "compaction", timestamp: at(2_000) },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		expect(
			await sessionWindowCost({ sessionFile, afterEntryId: "u0", from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" }),
		).toEqual({
			cost: 0.5,
			calls: 1,
			lastEntryId: "c1",
			byDay: [{ day: "20261110", cost: 0.5, calls: 1 }],
		});
		expect(
			await sessionWindowCost({ sessionFile, afterEntryId: "c1", from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" }),
		).toEqual({
			cost: 0,
			calls: 0,
			lastEntryId: "c1",
			byDay: [],
		});
		await expect(
			sessionWindowCost({ sessionFile, afterEntryId: "missing", from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" }),
		).rejects.toThrow(EntryNotFoundError);

		const headerOnly = join(dir, "sessions", "header-only.jsonl");
		writeFileSync(headerOnly, `${JSON.stringify({ type: "session", id: "sess-hdr", timestamp: at(0) })}\n`);
		expect(
			await sessionWindowCost({
				sessionFile: headerOnly,
				afterEntryId: null,
				from: t0,
				to: t0 + 10_000,
				timezone: "Asia/Seoul",
			}),
		).toEqual({
			cost: 0,
			calls: 0,
			byDay: [],
		});
	});

	test("sessionWindowCost defers usage past the last id-bearing record and charges it once on the next call", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "trailing-usage.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ id: "u0", type: "message", timestamp: at(0), message: { role: "user" } },
				{
					id: "a1",
					type: "message",
					timestamp: at(1000),
					message: { role: "assistant", usage: { cost: { total: 1 } } },
				},
				{ type: "model_usage", timestamp: at(2000), usage: { cost: { total: 0.5 } } },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		expect(
			await sessionWindowCost({ sessionFile, afterEntryId: "u0", from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" }),
		).toEqual({
			cost: 1,
			calls: 1,
			lastEntryId: "a1",
			byDay: [{ day: "20261110", cost: 1, calls: 1 }],
		});
		appendFileSync(
			sessionFile,
			`${JSON.stringify({
				id: "a2",
				type: "message",
				timestamp: at(3000),
				message: { role: "assistant", usage: { cost: { total: 0.25 } } },
			})}\n`,
		);
		expect(
			await sessionWindowCost({ sessionFile, afterEntryId: "a1", from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" }),
		).toEqual({
			cost: 0.75,
			calls: 2,
			lastEntryId: "a2",
			byDay: [{ day: "20261110", cost: 0.75, calls: 2 }],
		});
	});

	// r71 F7: with `chargeTrailing` the usage past the last id-bearing record is settled by this charge
	// instead of held for a later id that may never come — and `endOffset` moves the cursor past it, so a
	// later charge that starts from the composite cursor never sees it again. Without the option the hold
	// above still applies (the test before this one).
	test("sessionWindowCost with chargeTrailing settles trailing id-less usage once, never twice", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "trailing-usage-settled.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ id: "u0", type: "message", timestamp: at(0), message: { role: "user" } },
				{
					id: "a1",
					type: "message",
					timestamp: at(1000),
					message: { role: "assistant", usage: { cost: { total: 1 } } },
				},
				{ type: "model_usage", timestamp: at(2000), usage: { cost: { total: 0.5 } } },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		// Base behavior would charge only $1 here and hold the $0.50: with the option it settles.
		expect(
			await sessionWindowCost({
				sessionFile,
				afterEntryId: "u0",
				from: t0,
				to: t0 + 10_000,
				timezone: "Asia/Seoul",
				chargeTrailing: true,
			}),
		).toEqual({
			cost: 1.5,
			calls: 2,
			lastEntryId: "a1",
			endOffset: 1,
			byDay: [{ day: "20261110", cost: 1.5, calls: 2 }],
		});
		// A new id-bearing record arrives later: the next charge starts past the settled usage, so it counts
		// only the new record — the $0.50 is not charged a second time.
		appendFileSync(
			sessionFile,
			`${JSON.stringify({
				id: "a2",
				type: "message",
				timestamp: at(3000),
				message: { role: "assistant", usage: { cost: { total: 0.25 } } },
			})}\n`,
		);
		expect(
			await sessionWindowCost({
				sessionFile,
				afterEntryId: "a1",
				afterEntryOffset: 1,
				from: t0,
				to: t0 + 10_000,
				timezone: "Asia/Seoul",
			}),
		).toEqual({
			cost: 0.25,
			calls: 1,
			lastEntryId: "a2",
			byDay: [{ day: "20261110", cost: 0.25, calls: 1 }],
		});
	});

	test("sessionWindowCost with chargeTrailing alone does not settle trailing usage without a cursor", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "trailing-usage-no-cursor.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ id: "u0", type: "message", timestamp: at(0), message: { role: "user" } },
				{
					id: "a1",
					type: "message",
					timestamp: at(1000),
					message: { role: "assistant", usage: { cost: { total: 1 } } },
				},
				{ type: "model_usage", timestamp: at(2000), usage: { cost: { total: 0.5 } } },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		expect(
			await sessionWindowCost({
				sessionFile,
				afterEntryId: null,
				from: t0,
				to: t0 + 10_000,
				timezone: "Asia/Seoul",
				chargeTrailing: true,
			}),
		).toEqual({
			cost: 1,
			calls: 1,
			lastEntryId: "a1",
			byDay: [{ day: "20261110", cost: 1, calls: 1 }],
		});
	});

	test("sessionWindowCost on a large file reads the tail: cursor near the tail, deep cursor, missing cursor", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		// ~110 bytes per filler line: 2000 lines push the file well past the 64 KiB first tail window.
		const filler = (i: number): string =>
			JSON.stringify({ id: `fill-${i}`, type: "message", timestamp: at(-1_000), message: { role: "user" } });
		const fillers = Array.from({ length: 2000 }, (_, i) => filler(i));

		// Cursor near the tail: only the tail is read, the fillers before it never count.
		const nearTail = join(dir, "sessions", "near-tail.jsonl");
		mkdirSync(dirname(nearTail), { recursive: true });
		writeFileSync(
			nearTail,
			`${[
				...fillers,
				{ id: "u0", type: "message", timestamp: at(0), message: { role: "user" } },
				{
					id: "a1",
					type: "message",
					timestamp: at(1_000),
					message: { role: "assistant", usage: { cost: { total: 1 } } },
				},
				{ id: "c1", type: "compaction", timestamp: at(2_000) },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		expect(
			await sessionWindowCost({
				sessionFile: nearTail,
				afterEntryId: "u0",
				from: t0,
				to: t0 + 10_000,
				timezone: "Asia/Seoul",
			}),
		).toEqual({
			cost: 1,
			calls: 1,
			lastEntryId: "c1",
			byDay: [{ day: "20261110", cost: 1, calls: 1 }],
		});

		// Cursor deep in the file: past the first 64 KiB window, found only by growing the window.
		const deep = join(dir, "sessions", "deep-cursor.jsonl");
		writeFileSync(
			deep,
			`${[
				{ id: "u0", type: "message", timestamp: at(0), message: { role: "user" } },
				...fillers,
				{
					id: "a1",
					type: "message",
					timestamp: at(1_000),
					message: { role: "assistant", usage: { cost: { total: 2 } } },
				},
				{
					id: "a2",
					type: "message",
					timestamp: at(2_000),
					message: { role: "assistant", usage: { cost: { total: 0.5 } } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		expect(
			await sessionWindowCost({
				sessionFile: deep,
				afterEntryId: "u0",
				from: t0,
				to: t0 + 10_000,
				timezone: "Asia/Seoul",
			}),
		).toEqual({
			cost: 2.5,
			calls: 2,
			lastEntryId: "a2",
			byDay: [{ day: "20261110", cost: 2.5, calls: 2 }],
		});

		// Missing cursor on a large file still throws after the window grows to the whole file.
		await expect(
			sessionWindowCost({
				sessionFile: deep,
				afterEntryId: "missing",
				from: t0,
				to: t0 + 10_000,
				timezone: "Asia/Seoul",
			}),
		).rejects.toThrow(EntryNotFoundError);
	});

	// r56 C-F2: the ledger charge reuses the turn's sub-agent cache instead of re-reading every transcript.
	test("sessionWindowCost reuses a sub-agent cache: an unchanged (size, mtimeMs) transcript is not re-parsed", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "cached-sub.jsonl");
		const stem = join(dir, "sessions", "cached-sub");
		mkdirSync(stem, { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ id: "u0", type: "message", timestamp: at(0), message: { role: "user" } },
				{
					id: "a1",
					type: "message",
					timestamp: at(1_000),
					message: { role: "assistant", usage: { cost: { total: 1 } } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		const subFile = join(stem, "sub-a.jsonl");
		// Both contents are the same byte length and share one fixed mtime, so only the cache can tell them apart.
		const fixedTime = new Date(Date.UTC(2026, 10, 10, 12, 0, 0));
		const subLine = (total: number): string =>
			`${JSON.stringify({ type: "model_usage", timestamp: at(2_000), usage: { cost: { total } } })}\n`;
		writeFileSync(subFile, subLine(2));
		utimesSync(subFile, fixedTime, fixedTime);
		const window = { sessionFile, afterEntryId: "u0", from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" };
		const cache = createSubAgentCostCache();
		const first = await sessionWindowCost({ ...window, cache });
		expect(first).toEqual({
			cost: 3,
			calls: 2,
			lastEntryId: "a1",
			byDay: [{ day: "20261110", cost: 3, calls: 2 }],
		});
		// The transcript now says $8 at the same size and mtime: the cached charge still reports $2.
		writeFileSync(subFile, subLine(8));
		utimesSync(subFile, fixedTime, fixedTime);
		expect(await sessionWindowCost({ ...window, cache })).toEqual(first);
		// A fresh cache reads the file again and sees the $8, so the hit above came from the cache.
		expect(await sessionWindowCost({ ...window, cache: createSubAgentCostCache() })).toEqual({
			cost: 9,
			calls: 2,
			lastEntryId: "a1",
			byDay: [{ day: "20261110", cost: 9, calls: 2 }],
		});
	});

	test("a child dying mid-turn still adds the turn's live total to the day, once (#49)", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const driver = await startTurn("도중에 죽는 턴");
		driver.emitTestEvent(usageEvent(1.25));
		driver.crash(137);
		await router.mailbox(ORIGIN).sweepIdle();
		// A second exit of the same child finds no turn left to charge.
		driver.crash(137);
		await router.mailbox(ORIGIN).sweepIdle();

		const day = localDay(clock.now(), "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.25, 6);
		expect(bodies()).toEqual(["[turn failed] omp_exited code=137 — 다시 보내 주세요"]);
	});

	test("a turn settled by its final and then exiting is charged once (#49)", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		router = buildRouter({ sessionFile: join(dir, "gone", "session.jsonl") });
		const driver = await startTurn("끝난 뒤 죽는 턴");
		driver.emitTestEvent(usageEvent(0.75));
		await finishTurn(driver);
		driver.crash(137);
		await router.mailbox(ORIGIN).sweepIdle();

		expect(store.dailyCost(localDay(clock.now(), "Asia/Seoul"), ORIGIN)).toBeCloseTo(0.75, 6);
	});

	test("an unreadable session file falls back to the turn's live total and logs usage_daily_failed", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const sessionFile = join(dir, "gone", "session.jsonl");
		router = buildRouter({ sessionFile });
		const driver = await startTurn("세션 파일이 사라진 턴");
		driver.emitTestEvent(usageEvent(1.25));
		await finishTurn(driver);

		const day = localDay(clock.now(), "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.25, 6);
		expect(logLines.some((line) => line.includes("event=usage_daily_failed"))).toBe(true);
	});

	test("a failing charge transaction drops the charge, still settles the turn, and the next turn charges the window once", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const sessionFile = join(dir, "sessions", "session.jsonl");
		const seed = (records: readonly Record<string, unknown>[]): void => appendFileSync(sessionFile, jsonl(records));
		const t = clock.now();
		seedSessionFile(sessionFile, t, [], [0, 0]);
		router = buildRouter({ sessionFile });
		const day = localDay(t, "Asia/Seoul");
		// A cursor from an earlier turn: the failed charge must not advance it, so the next turn re-reads the window.
		store.setCursor(`charged:${ORIGIN}`, `${sessionFile}\te2`);
		const origCharge = store.chargeDailyUsage.bind(store);
		store.chargeDailyUsage = () => {
			throw new Error("SQLITE_BUSY: database is locked");
		};
		const driver1 = await startTurn("첫 턴");
		seed([
			{ id: "e3", type: "message", timestamp: new Date(t + 1000).toISOString(), message: { role: "user" } },
			assistantEntry("e4", t + 2000, 1),
		]);
		driver1.emitTestEvent(usageEvent(1));
		await finishTurn(driver1);
		expect(logLines.some((line) => line.includes("event=usage_daily_failed"))).toBe(true);
		expect(store.dailyCost(day, ORIGIN)).toBe(0);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${sessionFile}\te2`);
		expect(bodies()).toHaveLength(1);
		store.chargeDailyUsage = origCharge;
		const driver2 = await startTurn("둘째 턴");
		seed([
			{ id: "e5", type: "message", timestamp: new Date(t + 3000).toISOString(), message: { role: "user" } },
			assistantEntry("e6", t + 4000, 0.5),
		]);
		driver2.emitTestEvent(usageEvent(0.5));
		await finishTurn(driver2);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.5, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${sessionFile}\te6`);
		expect(bodies()).toHaveLength(2);
	});

	test("a failing first-day write in a midnight-split charge does not charge the later day", async () => {
		// 2026-11-10T14:00:00Z is 23:00 KST: the turn straddles midnight into 2026-11-11 KST.
		clock.t = Date.parse("2026-11-10T14:00:00Z");
		const sessionFile = join(dir, "sessions", "session.jsonl");
		const seed = (records: readonly Record<string, unknown>[]): void => appendFileSync(sessionFile, jsonl(records));
		const t = clock.now();
		seedSessionFile(sessionFile, t, [], [0, 0]);
		router = buildRouter({ sessionFile });
		const day0 = localDay(t, "Asia/Seoul");
		const day1 = localDay(t + 2 * 3_600_000, "Asia/Seoul");
		expect(day1).not.toBe(day0);
		// A cursor from an earlier turn: the failed charge must not advance it, so the next turn re-reads the window.
		store.setCursor(`charged:${ORIGIN}`, `${sessionFile}\te2`);
		// Only the first day's write fails: with the loop continuing, the second day would land and then be
		// charged again on the retry.
		let charges = 0;
		const origCharge = store.chargeDailyUsage.bind(store);
		store.chargeDailyUsage = (...args: Parameters<Store["chargeDailyUsage"]>) => {
			charges += 1;
			if (charges === 1) throw new Error("SQLITE_BUSY: database is locked");
			return origCharge(...args);
		};
		const driver1 = await startTurn("자정을 넘는 턴");
		seed([
			{ id: "e3", type: "message", timestamp: new Date(t + 1_800_000).toISOString(), message: { role: "user" } },
			assistantEntry("e4", t + 1_800_000, 10),
			assistantEntry("e5", t + 5_400_000, 4),
		]);
		driver1.emitTestEvent(usageEvent(1));
		await finishTurn(driver1);
		expect(logLines.some((line) => line.includes("event=usage_daily_failed"))).toBe(true);
		expect(store.dailyCost(day0, ORIGIN)).toBe(0);
		expect(store.dailyCost(day1, ORIGIN)).toBe(0);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${sessionFile}\te2`);
		expect(bodies()).toHaveLength(1);
		store.chargeDailyUsage = origCharge;
		const driver2 = await startTurn("다시 세는 턴");
		driver2.emitTestEvent(usageEvent(0.5));
		await finishTurn(driver2);
		expect(store.dailyCost(day0, ORIGIN)).toBeCloseTo(10, 6);
		expect(store.dailyCost(day1, ORIGIN)).toBeCloseTo(4, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${sessionFile}\te5`);
		expect(bodies()).toHaveLength(2);
	});

	test("r72 F1: a failed first-day charge retries the failed window's sub-agent spend, not just the main session", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const sessionFile = join(dir, "sessions", "session.jsonl");
		const seed = (records: readonly Record<string, unknown>[]): void => appendFileSync(sessionFile, jsonl(records));
		const t = clock.now();
		seedSessionFile(sessionFile, t, [], [0, 0]);
		// A sub-agent call inside turn 1's window: the retry reads from the kept cursor with turn 2's
		// `from`, so timestamp-windowing by that `from` would drop it.
		const subFile = join(dir, "sessions", "session", "sub-1.jsonl");
		mkdirSync(dirname(subFile), { recursive: true });
		writeFileSync(
			subFile,
			`${JSON.stringify({ type: "model_usage", timestamp: new Date(t + 2_000).toISOString(), usage: { cost: { total: 2 } } })}\n`,
		);
		router = buildRouter({ sessionFile });
		const day = localDay(t, "Asia/Seoul");
		// A cursor from an earlier turn: the failed charge must not advance it, so the next turn re-reads the window.
		store.setCursor(`charged:${ORIGIN}`, `${sessionFile}\te2`);
		const origCharge = store.chargeDailyUsage.bind(store);
		store.chargeDailyUsage = () => {
			throw new Error("SQLITE_BUSY: database is locked");
		};
		const driver1 = await startTurn("첫 턴");
		seed([
			{ id: "e3", type: "message", timestamp: new Date(t + 1_000).toISOString(), message: { role: "user" } },
			assistantEntry("e4", t + 2_000, 10),
			{
				id: "mu1",
				type: "model_usage",
				timestamp: new Date(t + 2_500).toISOString(),
				usage: { cost: { total: 5 } },
			},
			assistantEntry("e5", t + 3_000, 1),
		]);
		driver1.emitTestEvent(usageEvent(1));
		await finishTurn(driver1);
		expect(logLines.some((line) => line.includes("event=usage_daily_failed"))).toBe(true);
		expect(store.dailyCost(day, ORIGIN)).toBe(0);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${sessionFile}\te2`);
		store.chargeDailyUsage = origCharge;
		// Turn 2 starts after the sub-agent call, so the retry's `from` is past it: only the cursor
		// position still recovers it.
		clock.advance(60_000);
		const driver2 = await startTurn("다시 세는 턴");
		seed([
			{ id: "e6", type: "message", timestamp: new Date(t + 61_000).toISOString(), message: { role: "user" } },
			assistantEntry("e7", t + 62_000, 0.5),
		]);
		driver2.emitTestEvent(usageEvent(0.5));
		await finishTurn(driver2);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(18.5, 6);
		// The retry's cursor carries the sub-agent marks too (r73 C2 F1): the read transcript is charged.
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(
			formatChargedCursor(sessionFile, "e7", undefined, [{ file: subFile, records: 1 }]),
		);
		expect(bodies()).toHaveLength(2);
	});

	test("r73 F1: an endOffset cursor retry recovers the failed turn's sub-agent spend, not just the main session", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const sessionFile = join(dir, "sessions", "session.jsonl");
		const seed = (records: readonly Record<string, unknown>[]): void => appendFileSync(sessionFile, jsonl(records));
		const t = clock.now();
		seedSessionFile(sessionFile, t, [], [0, 0]);
		router = buildRouter({ sessionFile });
		const day = localDay(t, "Asia/Seoul");
		// Turn 1 settles trailing id-less usage, so its cursor carries an endOffset.
		store.setCursor(`charged:${ORIGIN}`, `${sessionFile}\te2`);
		const driver1 = await startTurn("첫 턴");
		seed([
			{ id: "e3", type: "message", timestamp: new Date(t + 1_000).toISOString(), message: { role: "user" } },
			assistantEntry("e4", t + 2_000, 1),
			{ type: "model_usage", timestamp: new Date(t + 2_500).toISOString(), usage: { cost: { total: 0.5 } } },
		]);
		driver1.emitTestEvent(usageEvent(1));
		await finishTurn(driver1);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.5, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${sessionFile}\te4\t1`);
		// Turn 2 spends $2 through a sub-agent; its first-day write fails, so the cursor stays and
		// nothing of it lands.
		clock.advance(60_000);
		const subFile = join(dir, "sessions", "session", "sub-1.jsonl");
		mkdirSync(dirname(subFile), { recursive: true });
		writeFileSync(
			subFile,
			`${JSON.stringify({ type: "model_usage", timestamp: new Date(t + 61_500).toISOString(), usage: { cost: { total: 2 } } })}\n`,
		);
		const origCharge = store.chargeDailyUsage.bind(store);
		store.chargeDailyUsage = () => {
			throw new Error("SQLITE_BUSY: database is locked");
		};
		const driver2 = await startTurn("실패하는 턴");
		seed([
			{ id: "e5", type: "message", timestamp: new Date(t + 61_000).toISOString(), message: { role: "user" } },
			assistantEntry("e6", t + 62_000, 0.25),
		]);
		driver2.emitTestEvent(usageEvent(0.25));
		await finishTurn(driver2);
		expect(logLines.some((line) => line.includes("event=usage_daily_failed"))).toBe(true);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.5, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${sessionFile}\te4\t1`);
		store.chargeDailyUsage = origCharge;
		// Turn 3 retries from the kept endOffset cursor: its `from` is past the sub-agent call, so only
		// the cursor entry's own timestamp still recovers the failed turn's sub-agent spend.
		clock.advance(60_000);
		const driver3 = await startTurn("다시 세는 턴");
		seed([
			{ id: "e7", type: "message", timestamp: new Date(t + 121_000).toISOString(), message: { role: "user" } },
			assistantEntry("e8", t + 122_000, 0.5),
		]);
		driver3.emitTestEvent(usageEvent(0.5));
		await finishTurn(driver3);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(4.25, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(
			formatChargedCursor(sessionFile, "e8", undefined, [{ file: subFile, records: 1 }]),
		);
		expect(bodies()).toHaveLength(3);
	});
	test("r72 F2: a lost cursor entry falls back to the file's timestamp-windowed spend, not the live total", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const turnStart = clock.now();
		const sessionFile = join(dir, "sessions", "session.jsonl");
		seedSessionFile(sessionFile, turnStart, [], [0, 0]);
		const subFile = join(dir, "sessions", "session", "sub-1.jsonl");
		mkdirSync(dirname(subFile), { recursive: true });
		writeFileSync(
			subFile,
			`${JSON.stringify({ type: "model_usage", timestamp: new Date(turnStart + 2_000).toISOString(), usage: { cost: { total: 2 } } })}\n`,
		);
		sessionStore = new FakeSessionStore();
		router = buildRouter({ sessionFile });
		const driver = await startTurn("커서가 사라진 턴");
		driver.emitTestEvent(usageEvent(11));
		// Compaction rewrote the file in place: the turn's records survive, but the cursor entry `e2` is gone.
		writeFileSync(
			sessionFile,
			jsonl([
				{ id: "c1", type: "message", timestamp: new Date(turnStart + 1_000).toISOString(), message: { role: "user" } },
				assistantEntry("c2", turnStart + 2_000, 10),
				{
					id: "mu1",
					type: "model_usage",
					timestamp: new Date(turnStart + 2_500).toISOString(),
					usage: { cost: { total: 5 } },
				},
				assistantEntry("c3", turnStart + 3_000, 1),
			]),
		);
		clock.advance(10_000);
		await finishTurn(driver);

		const day = localDay(turnStart, "Asia/Seoul");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(18, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
		expect(logLines.some((line) => line.includes("event=usage_daily_failed"))).toBe(true);
	});

	test("r72 F3: a state-read failure with a midnight-straddling file charges each day its own spend", async () => {
		// 2026-11-10T14:00:00Z is 23:00 KST: the turn straddles midnight into 2026-11-11 KST.
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T14:00:00Z");
		const turnStart = clock.now();
		const sessionFile = join(dir, "sessions", "session.jsonl");
		seedSessionFile(sessionFile, turnStart, [
			assistantEntry("a1", turnStart + 1_800_000, 10),
			assistantEntry("a2", turnStart + 5_400_000, 4),
		]);
		sessionStore = new FakeSessionStore();
		router = buildRouter({ sessionFile });
		const driver = await startTurn("자정을 넘는 폴백 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file for the fallback re-read
		driver.state = async () => {
			throw new OmpDriverError("rpc_error", "state failed");
		};
		clock.advance(5_400_000);
		await finishTurn(driver);

		const day0 = localDay(turnStart, "Asia/Seoul");
		const day1 = localDay(turnStart + 2 * 3_600_000, "Asia/Seoul");
		expect(day1).not.toBe(day0);
		expect(store.dailyCost(day0, ORIGIN)).toBeCloseTo(10, 6);
		expect(store.dailyCost(day1, ORIGIN)).toBeCloseTo(4, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});

	test("r72 F3: a wedged turn straddling midnight charges each day its own file spend", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T14:00:00Z");
		const turnStart = clock.now();
		const sessionFile = join(dir, "sessions", "session.jsonl");
		seedSessionFile(sessionFile, turnStart, [
			assistantEntry("a1", turnStart + 1_800_000, 0.5),
			{
				id: "mu1",
				type: "model_usage",
				timestamp: new Date(turnStart + 1_800_000).toISOString(),
				usage: { cost: { total: 0.7 } },
			},
			{
				id: "mu2",
				type: "model_usage",
				timestamp: new Date(turnStart + 5_400_000).toISOString(),
				usage: { cost: { total: 1.3 } },
			},
		]);
		const subFile = join(dir, "sessions", "session", "sub-1.jsonl");
		mkdirSync(dirname(subFile), { recursive: true });
		writeFileSync(
			subFile,
			`${[
				{
					type: "model_usage",
					timestamp: new Date(turnStart + 1_800_000).toISOString(),
					usage: { cost: { total: 2 } },
				},
				{
					type: "model_usage",
					timestamp: new Date(turnStart + 5_400_000).toISOString(),
					usage: { cost: { total: 3 } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		sessionStore = new FakeSessionStore();
		router = buildRouter({ sessionFile });
		const driver = await startTurn("자정을 넘는 멈춘 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file for the wedged charge
		driver.abortAndClearQueue = async () => {
			driver.calls.push("abort-rejected");
			throw new OmpDriverError("rpc_error", "abort timed out");
		};
		clock.advance(5_400_000);
		await router.route(msg("!stop"));
		await router.mailbox(ORIGIN).sweepIdle();

		const day0 = localDay(turnStart, "Asia/Seoul");
		const day1 = localDay(turnStart + 2 * 3_600_000, "Asia/Seoul");
		expect(day1).not.toBe(day0);
		expect(store.dailyCost(day0, ORIGIN)).toBeCloseTo(2.7, 6);
		expect(store.dailyCost(day1, ORIGIN)).toBeCloseTo(4.8, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});

	test("r72 F3: a state-read failure whose file re-read fails still splits the sub-agent spend by day", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T14:00:00Z");
		const turnStart = clock.now();
		const sessionFile = join(dir, "sessions", "session.jsonl");
		seedSessionFile(sessionFile, turnStart, [], [0, 0]);
		const subFile = join(dir, "sessions", "session", "sub-1.jsonl");
		mkdirSync(dirname(subFile), { recursive: true });
		writeFileSync(
			subFile,
			`${[
				{
					type: "model_usage",
					timestamp: new Date(turnStart + 1_800_000).toISOString(),
					usage: { cost: { total: 2 } },
				},
				{
					type: "model_usage",
					timestamp: new Date(turnStart + 5_400_000).toISOString(),
					usage: { cost: { total: 3 } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		sessionStore = new FakeSessionStore();
		router = buildRouter({ sessionFile });
		const driver = await startTurn("자정을 넘는 폴백 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file for the fallback re-read
		// The cached file lost its cursor entry too, so the fallback's file re-read fails as well: only the
		// live total plus the timestamp-windowed sub-agent spend remain, and the sub-agent part still splits.
		writeFileSync(
			sessionFile,
			jsonl([
				{ id: "c1", type: "message", timestamp: new Date(turnStart + 1_000).toISOString(), message: { role: "user" } },
			]),
		);
		driver.state = async () => {
			throw new OmpDriverError("rpc_error", "state failed");
		};
		clock.advance(5_400_000);
		await finishTurn(driver);

		const day0 = localDay(turnStart, "Asia/Seoul");
		const day1 = localDay(turnStart + 2 * 3_600_000, "Asia/Seoul");
		expect(day1).not.toBe(day0);
		expect(store.dailyCost(day0, ORIGIN)).toBeCloseTo(2, 6);
		expect(store.dailyCost(day1, ORIGIN)).toBeCloseTo(3.5, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});

	// r71 F7: the trailing id-less usage is settled by the first turn's own final charge now (it used to be
	// held until the next turn's id covered it, so a session ending there dropped it for good). The charged
	// cursor carries how many records past the last id were settled (`e4	1`), so the second turn counts only
	// its own records — still charged once across the two turns, not twice (total $1.75 either way).
	test("a trailing id-less model_usage is charged once across two turns, not twice", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const sessionFile = join(dir, "sessions", "session.jsonl");
		const seed = (records: readonly Record<string, unknown>[]): void => appendFileSync(sessionFile, jsonl(records));
		const t = clock.now();
		seedSessionFile(sessionFile, t, [], [0, 0]);
		router = buildRouter({ sessionFile });
		const day = localDay(t, "Asia/Seoul");
		store.setCursor(`charged:${ORIGIN}`, `${sessionFile}\te2`);
		const driver1 = await startTurn("첫 턴");
		seed([
			{ id: "e3", type: "message", timestamp: new Date(t + 1000).toISOString(), message: { role: "user" } },
			assistantEntry("e4", t + 2000, 1),
			{ type: "model_usage", timestamp: new Date(t + 2500).toISOString(), usage: { cost: { total: 0.5 } } },
		]);
		driver1.emitTestEvent(usageEvent(1));
		await finishTurn(driver1);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.5, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${sessionFile}\te4\t1`);
		const driver2 = await startTurn("둘째 턴");
		seed([
			{ id: "e5", type: "message", timestamp: new Date(t + 3000).toISOString(), message: { role: "user" } },
			assistantEntry("e6", t + 4000, 0.25),
		]);
		driver2.emitTestEvent(usageEvent(0.25));
		await finishTurn(driver2);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.75, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${sessionFile}\te6`);
	});

	test("a timestamp-less sub-agent record is charged to usage_daily once across two turns (r73 C2 F1)", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		const sessionFile = join(dir, "sessions", "session.jsonl");
		const seed = (records: readonly Record<string, unknown>[]): void => appendFileSync(sessionFile, jsonl(records));
		const t = clock.now();
		seedSessionFile(sessionFile, t, [], [0, 0]);
		const subFile = join(dir, "sessions", "session", "sub-a.jsonl");
		mkdirSync(dirname(subFile), { recursive: true });
		writeFileSync(subFile, `${JSON.stringify({ type: "model_usage", usage: { cost: { total: 2.5 } } })}\n`);
		router = buildRouter({ sessionFile });
		const day = localDay(t, "Asia/Seoul");
		store.setCursor(`charged:${ORIGIN}`, `${sessionFile}\te2`);
		const driver1 = await startTurn("첫 턴");
		seed([
			{ id: "e3", type: "message", timestamp: new Date(t + 1000).toISOString(), message: { role: "user" } },
			assistantEntry("e4", t + 2000, 1),
		]);
		driver1.emitTestEvent(usageEvent(1));
		await finishTurn(driver1);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3.5, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toContain("sub-a.jsonl");
		const driver2 = await startTurn("둘째 턴");
		seed([
			{ id: "e5", type: "message", timestamp: new Date(t + 3000).toISOString(), message: { role: "user" } },
			assistantEntry("e6", t + 4000, 0.25),
		]);
		driver2.emitTestEvent(usageEvent(0.25));
		await finishTurn(driver2);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3.75, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toContain("sub-a.jsonl");
	});
});

describe("agy turns in the daily ledger", () => {
	const AGY_TURN: OmpTurnUsage = {
		calls: 3,
		input: 3000,
		cacheRead: 207_000,
		output: 30,
		contextTokens: 70_000,
		rotated: false,
	};

	/** The origin's ledger row read straight from the database file (the store has no calls reader). */
	function ledgerRow(day: string): { cost: number; calls: number } | null {
		const db = new Database(join(dir, "jabbu.db"), { readonly: true });
		try {
			return db.query("SELECT cost, calls FROM usage_daily WHERE day = ? AND origin_key = ?").get(day, ORIGIN) as {
				cost: number;
				calls: number;
			} | null;
		} finally {
			db.close();
		}
	}

	test("an agy turn adds its model calls at cost 0 and logs agy_usage; the cost caps judge as before", async () => {
		clock.t = Date.parse("2026-11-10T12:00:00Z");
		costCap = { turnUsd: 1, dailyUsd: 10 };
		router = buildRouter({ turnUsage: () => AGY_TURN });
		const day = localDay(clock.now(), "Asia/Seoul");

		await finishTurn(await startTurn("피어 검토 한 번"));
		expect(ledgerRow(day)).toEqual({ cost: 0, calls: 3 });
		await finishTurn(await startTurn("두 번째 턴"));
		expect(ledgerRow(day)).toEqual({ cost: 0, calls: 6 });

		expect(store.dailyCost(day, ORIGIN)).toBe(0);
		expect(capWarnings).toEqual([]);
		expect(drivers.flatMap((driver) => driver.calls).filter((call) => call.startsWith("steer:"))).toEqual([]);
		const usage = logLines.filter((line) => line.includes("event=agy_usage"));
		expect(usage).toHaveLength(2);
		for (const field of [`origin=${ORIGIN}`, "input=3000", "cacheRead=207000", "output=30", "contextTokens=70000"]) {
			expect(usage[0]).toContain(field);
		}
		expect(logLines.some((line) => line.includes("event=usage_daily_failed"))).toBe(false);
	});
});
