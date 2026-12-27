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
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

const ORIGIN = "discord/dm/200000000000000009";
/** 2026-11-10T12:00:00Z (21:00 KST): every test's clock starts here, and the cost windows below are measured from it. */
const T0 = Date.UTC(2026, 10, 10, 12, 0, 0);

const iso = (ms: number): string => new Date(ms).toISOString();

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
let capWarnings: Array<{ originKey: string; threadRef: string; text: string; kind: "cost" | "model" }>;
let costCap: { turnUsd?: number; dailyUsd?: number } | undefined;
let escalateAfter: number | undefined;
let sessionStore: FakeSessionStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-cost-cap-"));
	clock = new FakeClock(T0);
	store = openStore({ path: join(dir, "jabbu.db"), clock, redact });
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

/** Starts a held turn on a fresh router whose child reports `sessionFile` as its session. */
function startTurnOn(sessionFile: string, text: string): Promise<FakeOmpDriver> {
	router = buildRouter({ sessionFile });
	return startTurn(text);
}

/** The opRef the mailbox gave the latest routed message. */
function lastOpRef(): string | null {
	const opRef = store.getInbound(`m${counter}`)?.opRef;
	if (opRef === undefined) throw new Error("the turn has no opRef");
	return opRef;
}

const jsonl = (records: readonly unknown[]): string => `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

const userEntry = (id: string, ms: number) => ({ id, type: "message", timestamp: iso(ms), message: { role: "user" } });

const assistantEntry = (id: string, ms: number, total: number) => ({
	id,
	type: "message",
	timestamp: iso(ms),
	message: { role: "assistant", usage: { cost: { total } } },
});

/** A priced `model_usage` record (compaction or sub-agent spend); `ms` undefined leaves it without a timestamp. */
const modelUsage = (ms: number | undefined, total: number, id?: string) => ({
	...(id === undefined ? {} : { id }),
	type: "model_usage",
	...(ms === undefined ? {} : { timestamp: iso(ms) }),
	usage: { cost: { total } },
});

const sessionPath = (name: string): string => join(dir, "sessions", `${name}.jsonl`);

/** Writes `records` to `path` as JSONL (making its directory) and returns `path`. */
function writeJsonl(path: string, records: readonly unknown[]): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, jsonl(records));
	return path;
}

/** Writes the sub-agent transcript `<name>/<sub>.jsonl` beside session `<name>` and returns its path. */
const writeSubAgent = (name: string, records: readonly unknown[], sub = "sub-1"): string =>
	writeJsonl(join(dir, "sessions", name, `${sub}.jsonl`), records);

/** Writes `file` as the `e1`/`e2` entries the fake store reports as the turn's cursor, then `extra`; returns `file`. */
function seedSessionFile(
	file: string,
	baseMs: number,
	extra: readonly unknown[] = [],
	offsets: [number, number] = [-60_000, -30_000],
): string {
	return writeJsonl(file, [
		{ id: "e1", type: "model_change", timestamp: iso(baseMs + offsets[0]) },
		{ id: "e2", type: "thinking_level_change", timestamp: iso(baseMs + offsets[1]) },
		...extra,
	]);
}

/** The 10-second KST window from T0 over `sessionFile`. */
const span = (sessionFile: string) => ({ sessionFile, from: T0, to: T0 + 10_000, timezone: "Asia/Seoul" });

/** A window-cost result whose whole spend lands on 2026-11-10 KST. */
const onDay = (cost: number, calls: number, rest: object = {}) => ({
	cost,
	calls,
	...rest,
	byDay: [{ day: "20261110", cost, calls }],
});

function nextFinal(driver: FakeOmpDriver): Promise<void> {
	const settled = Promise.withResolvers<void>();
	const off = driver.onFinal(() => {
		off();
		settled.resolve();
	});
	return settled.promise;
}

/** Runs `act`, then waits for the turn's final and the mailbox's settlement after it. */
async function settleAfter(driver: FakeOmpDriver, act: () => unknown): Promise<void> {
	const settled = nextFinal(driver);
	await act();
	await settled;
	await router.mailbox(ORIGIN).sweepIdle();
}

/** Lets a held turn finish and waits for the mailbox's final path (the ledger write happens inside it). */
const finishTurn = (driver: FakeOmpDriver): Promise<void> => settleAfter(driver, () => driver.release());

/** Lets a held turn go without waiting for its final. */
async function releaseTurn(driver: FakeOmpDriver): Promise<void> {
	driver.release();
	await router.mailbox(ORIGIN).sweepIdle();
}

async function routeAndSweep(text: string): Promise<void> {
	await router.route(msg(text));
	await router.mailbox(ORIGIN).sweepIdle();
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
	});
}

/** Makes the driver's `method` time out: a turn it is asked to stop settles wedged. */
function wedgeAbort(driver: FakeOmpDriver, method: "abort" | "abortAndClearQueue"): void {
	driver[method] = async () => {
		driver.calls.push("abort-rejected");
		throw new OmpDriverError("rpc_error", "abort timed out");
	};
}

/** Makes the settlement's state() read fail. */
function failState(driver: FakeOmpDriver): void {
	driver.state = async () => {
		throw new OmpDriverError("rpc_error", "state failed");
	};
}

const bodies = (): string[] => store.listDeliveries({ originKey: ORIGIN }).map((row) => row.body);

const chargedCursor = (): string | undefined => store.getCursor(`charged:${ORIGIN}`);

const kstDay = (ms = clock.now()): string => localDay(ms, "Asia/Seoul");

const logged = (event: string): boolean => logLines.some((line) => line.includes(`event=${event}`));

/** The thread's only delivery is the 3x cost-cap stop notice, naming the turn's `total` when given. */
function expectCapStopNotice(total?: string): void {
	expect(bodies()).toHaveLength(1);
	expect(bodies()[0]).toContain("비용 상한 $1.00의 3배를 넘어 턴을 멈췄습니다");
	if (total !== undefined) expect(bodies()[0]).toContain(`이번 턴 ${total}`);
}

/** The KST days of `start` and `later` differ, and the origin's spend on them is `first` and `second`. */
function expectMidnightSplit(start: number, first: number, second: number, later = start + 2 * 3_600_000): void {
	const day0 = kstDay(start);
	const day1 = kstDay(later);
	expect(day1).not.toBe(day0);
	expect(store.dailyCost(day0, ORIGIN)).toBeCloseTo(first, 6);
	expect(store.dailyCost(day1, ORIGIN)).toBeCloseTo(second, 6);
}

/**
 * Runs `body` while `fn` throws for `failing` — `readFile` (node:fs/promises) as EACCES, `statSync` (node:fs) as a file
 * gone between listing and reading — and every other path reaches the real function.
 */
async function whileFailing(fn: "readFile" | "statSync", failing: string, body: () => Promise<unknown>): Promise<void> {
	const [specifier, real, error] =
		fn === "readFile"
			? (["node:fs/promises", fsPromises, "EACCES: permission denied (injected)"] as const)
			: (["node:fs", nodeFs, "ENOENT: no such file or directory (injected)"] as const);
	const original: Record<string, unknown> = { ...real };
	const target = original[fn] as (...args: unknown[]) => unknown;
	await mock.module(specifier, () => ({
		...original,
		[fn]: (path: string, ...args: unknown[]) => {
			if (path === failing) throw new Error(error);
			return target(path, ...args);
		},
	}));
	try {
		await body();
	} finally {
		await mock.module(specifier, () => original);
	}
}

describe("AC-1: per-turn cost cap", () => {
	test("turnUsd=1: $0.6+$0.5 warns the thread once, never steers, and the turn goes on past 1.5x", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startTurn("비싼 작업");
		driver.emitTestEvent(usageEvent(0.6));
		expect(capWarnings).toHaveLength(0);
		driver.emitTestEvent(usageEvent(0.5));
		expect(capWarnings).toHaveLength(1);
		expect(capWarnings[0]).toMatchObject({ originKey: ORIGIN, kind: "cost" });
		expect(capWarnings[0]?.threadRef).toBe(`m${counter}`);
		expect(capWarnings[0]?.text).toContain("턴 상한 $1.00");
		expect(capWarnings[0]?.text).toContain("$3.00에서 멈춥니다");
		// $1.1 -> $2.0 is past 1.5x and still below 3x: no second warning, no steer, no abort.
		driver.emitTestEvent(usageEvent(0.9));
		await router.mailbox(ORIGIN).sweepIdle();
		expect(capWarnings).toHaveLength(1);
		expect(driver.calls.filter((call) => call.startsWith("steer:"))).toHaveLength(0);
		expect(driver.calls).not.toContain("abort");
		expect(logged("cost_cap_turn_soft")).toBe(true);
		await releaseTurn(driver);
	});

	test("reaching 3x aborts the turn: one `cost_cap` failure notice, no consecutive-failure escalation", async () => {
		costCap = { turnUsd: 1 };
		// With escalateAfter=1 any counted failure escalates at once: the exclusion is what keeps this at zero.
		// It is read when a mailbox is built, so the router is rebuilt before the first message is routed.
		escalateAfter = 1;
		await router.close();
		router = buildRouter();
		const driver = await startTurn("폭주하는 작업");
		await settleAfter(driver, () => driver.emitTestEvent(usageEvent(3.2)));
		expect(driver.calls).toContain("abort");
		// An abort leaves omp's background sub-agents running, and their result would wake the child after the notice.
		expect(router.mailbox(ORIGIN).state.driverRunning).toBe(false);
		expectCapStopNotice("$3.20");
		expect(escalations).toHaveLength(0);
		expect(logged("turn_failures_escalated")).toBe(false);
	});

	test("a 3x abort whose abort throws still settles as cost_cap and stops the child", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startTurn("폭주하는 작업");
		wedgeAbort(driver, "abort");
		driver.emitTestEvent(usageEvent(3.2));
		await router.mailbox(ORIGIN).sweepIdle();
		expect(driver.calls).toContain("abort-rejected");
		expect(router.mailbox(ORIGIN).state.driverRunning).toBe(false);
		expectCapStopNotice();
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
		await releaseTurn(driver);
	});

	test("turnUsd=1: steers once at 2.5x with wrap-up checkpoint guidance, never repeats at 2.8x, then aborts at 3x", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startTurn("길어지는 작업");
		driver.emitTestEvent(usageEvent(1.1));
		driver.emitTestEvent(usageEvent(0.9));
		await router.mailbox(ORIGIN).sweepIdle();
		expect(capWarnings).toHaveLength(1);
		expect(driver.calls.filter((call) => call.startsWith("steer:"))).toHaveLength(0);

		driver.emitTestEvent(usageEvent(0.5));
		await router.mailbox(ORIGIN).sweepIdle();
		const steers = driver.calls.filter((call) => call.startsWith("steer:"));
		expect(steers).toHaveLength(1);
		expect(steers[0]).toContain("$2.50");
		expect(steers[0]).toContain("$3.00");
		expect(steers[0]).toContain("체크포인트");
		expect(logged("cost_cap_turn_wrapup_steer")).toBe(true);

		driver.emitTestEvent(usageEvent(0.3));
		await router.mailbox(ORIGIN).sweepIdle();
		expect(driver.calls.filter((call) => call.startsWith("steer:"))).toHaveLength(1);
		expect(driver.calls).not.toContain("abort");

		await settleAfter(driver, () => driver.emitTestEvent(usageEvent(0.3)));
		expect(driver.calls).toContain("abort");
		expectCapStopNotice("$3.10");
	});

	test("single jump to 2.6x sends both soft warning and wrap-up steer", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startTurn("급등 2.6");
		driver.emitTestEvent(usageEvent(2.6));
		await router.mailbox(ORIGIN).sweepIdle();
		expect(capWarnings).toHaveLength(1);
		expect(driver.calls.filter((call) => call.startsWith("steer:"))).toHaveLength(1);
		expect(driver.calls).not.toContain("abort");
		await releaseTurn(driver);
	});

	test("single jump to 3.2x aborts without steering", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startTurn("급등 3.2");
		await settleAfter(driver, () => driver.emitTestEvent(usageEvent(3.2)));
		expect(driver.calls.filter((call) => call.startsWith("steer:"))).toHaveLength(0);
		expect(driver.calls).toContain("abort");
		expectCapStopNotice("$3.20");
	});
});

/**
 * Sub-agent spend inside the turn window is part of the turn's total for `costCap.turnUsd`: the session's own
 * assistant calls alone can stay under the ceiling while a `task` child spends past it.
 */
describe("AC-3: sub-agent cost in the turn total", () => {
	/** A record 2s into the turn, and one from two hours before it (an earlier turn's spend). */
	const inTurn = (usd: number) => modelUsage(T0 + 2_000, usd);
	const beforeTurn = modelUsage(T0 - 7_200_000, 5);
	/** The turn's own $0.5 call after the `e2` cursor, then a $0.7 `model_usage` that never produced a `message_end`. */
	const FILE_SPEND = [assistantEntry("a1", T0 + 1_000, 0.5), modelUsage(T0 + 2_000, 0.7, "mu1")];

	/**
	 * Starts a held turn over session `<name>`: `sub` becomes its sub-agent transcript `sub-1`, and `file` (when given)
	 * follows the `e1`/`e2` entries the fake store reports as the turn's cursor.
	 */
	function startSessionTurn(
		name: string,
		text: string,
		spend: { sub?: readonly unknown[]; file?: readonly unknown[] },
	): Promise<FakeOmpDriver> {
		if (spend.sub !== undefined) writeSubAgent(name, spend.sub);
		if (spend.file !== undefined) seedSessionFile(sessionPath(name), T0, spend.file);
		return startTurnOn(sessionPath(name), text);
	}

	/** A held turn over `<name>` with in-window sub-agent $2 (and `file` spend), swept once after $0.5 of live spend. */
	async function sweptTurn(name: string, text: string, file?: readonly unknown[]): Promise<FakeOmpDriver> {
		const driver = await startSessionTurn(name, text, { sub: [inTurn(2)], file });
		await spendAndSweep(driver, 0.5); // the refresh caches the session file and reads sub-agent $2
		return driver;
	}

	/** The day's charge is `usd`, settled without a charged cursor (a wedged or fallback charge). */
	function expectCursorlessCharge(usd: number): void {
		expect(store.dailyCost(kstDay(), ORIGIN)).toBeCloseTo(usd, 6);
		expect(chargedCursor()).toBeUndefined();
	}

	test("own $0.5 + in-window sub-agent $2.1 crosses 2.5x turnUsd=1: steers once with summed total", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startSessionTurn("sub-wrapup", "하위 비용 2.5배 턴", { sub: [inTurn(2.1)] });
		clock.advance(5_000);
		driver.emitTestEvent(usageEvent(0.5));
		await router.mailbox(ORIGIN).sweepIdle();
		await router.mailbox(ORIGIN).sweepIdle();
		expect(capWarnings).toHaveLength(1);
		const steers = driver.calls.filter((call) => call.startsWith("steer:"));
		expect(steers).toHaveLength(1);
		expect(steers[0]).toContain("$2.60");
		expect(driver.calls).not.toContain("abort");
		await releaseTurn(driver);
	});

	test("own $0.5 stays under turnUsd=1, but + in-window sub-agent $0.6 crosses it: one warning with the summed total", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startSessionTurn("sub-warn", "하위를 돌리는 턴", { sub: [inTurn(0.6)] });
		clock.advance(5_000);
		driver.emitTestEvent(usageEvent(0.5));
		expect(capWarnings).toHaveLength(0);
		await router.mailbox(ORIGIN).sweepIdle();
		expect(capWarnings).toHaveLength(1);
		expect(capWarnings[0]?.text).toContain("이번 턴 비용 $1.10");
		expect(capWarnings[0]?.text).toContain("턴 상한 $1.00");
		expect(driver.calls).not.toContain("abort");
		await releaseTurn(driver);
	});

	test("own $0.2 + in-window sub-agent $3.0 reaches 3x turnUsd=1: the turn stops as cost_cap", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startSessionTurn("sub-stop", "폭주하는 하위를 돌리는 턴", { sub: [inTurn(3)] });
		await settleAfter(driver, () => {
			clock.advance(5_000);
			driver.emitTestEvent(usageEvent(0.2));
		});
		expect(driver.calls).toContain("abort");
		expectCapStopNotice("$3.20");
	});

	test("a sub-agent record from before the turn start is not added: own $0.5 + in-window $0.1 stays under", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startSessionTurn("sub-before", "앞선 턴의 하위 기록이 있는 턴", {
			sub: [beforeTurn, inTurn(0.1)],
		});
		await spendAndSweep(driver, 0.5);
		expect(capWarnings).toHaveLength(0);
		expect(driver.calls).not.toContain("abort");
		await releaseTurn(driver);
	});

	test("a `task` tool result re-reads the sub-agents: the warning lands without a later assistant message", async () => {
		costCap = { turnUsd: 1 };
		// The transcript holds only a pre-turn record at first, so the message alone leaves the turn under the cap.
		const driver = await startSessionTurn("sub-task-end", "하위 결과를 기다리는 턴", { sub: [beforeTurn] });
		await spendAndSweep(driver, 0.4);
		expect(capWarnings).toHaveLength(0);
		// The child's spend lands in the transcript; only the `task` result re-reads it before the next message.
		appendFileSync(join(dir, "sessions", "sub-task-end", "sub-1.jsonl"), jsonl([inTurn(0.7)]));
		driver.emitTestEvent({ type: "tool_execution_end", toolCallId: "t1", toolName: "task", result: "ok" });
		await router.mailbox(ORIGIN).sweepIdle();
		expect(capWarnings).toHaveLength(1);
		expect(capWarnings[0]?.text).toContain("이번 턴 비용 $1.10");
		await releaseTurn(driver);
	});

	test("usage_daily counts the sub-agent part once: own $1 + in-window $2 with the cap judging the same $3", async () => {
		costCap = { turnUsd: 10 };
		// The turn's own call sits in its session file after the cursor the fake store reports as its leaf (`e2`).
		const driver = await startSessionTurn("sub-ledger", "장부를 두 번 세지 않는 턴", {
			sub: [inTurn(2)],
			file: [assistantEntry("a1", T0 + 1_000, 1)],
		});
		await spendAndSweep(driver, 1);
		expect(capWarnings).toHaveLength(0);
		await finishTurn(driver);

		expect(store.dailyCost(kstDay(), ORIGIN)).toBeCloseTo(3, 6);
	});

	for (const how of ["!stop", "a pause"] as const) {
		test(`${how} whose abort worked charges own $1 + in-window sub-agent $2 once, then stops the child`, async () => {
			const driver = await startSessionTurn("sub-stopped", "하위를 돌리다 멈춘 턴", {
				sub: [inTurn(2)],
				file: [assistantEntry("a1", T0 + 1_000, 1)],
			});
			await spendAndSweep(driver, 1);
			if (how === "!stop") await routeAndSweep("!stop");
			else await router.mailbox(ORIGIN).pauseTurn();
			await router.mailbox(ORIGIN).sweepIdle(); // the abort's own final, queued behind the settlement
			expect(router.mailbox(ORIGIN).state.driverRunning).toBe(false);
			expect(store.dailyCost(kstDay(), ORIGIN)).toBeCloseTo(3, 6);
			// The whole window was read from the session file (not the live-total fallback of a wedged child).
			expect(chargedCursor()).toStartWith(`${sessionPath("sub-stopped")}\ta1`);
		});
	}

	test("a 3x crossing found after the final was queued still settles as cost_cap", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startSessionTurn("sub-race", "마지막에 끝나는 하위 턴", { sub: [inTurn(3)] });
		await settleAfter(driver, () => {
			clock.advance(5_000);
			driver.emitTestEvent(usageEvent(0.2));
			// The child finishes while the sub-agent re-read is still in flight: the final queues behind the refresh.
			driver.release();
		});
		// The abort lost the race (the settlement already happened) — but the settlement carries the reason.
		expect(driver.calls).not.toContain("abort");
		expectCapStopNotice("$3.20");
	});

	test("a turn whose sub-agent spends while the child is quiet is stopped by the sweep", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startSessionTurn("sub-quiet", "조용히 하위를 돌리는 턴", { sub: [inTurn(3)] });
		await settleAfter(driver, () => {
			clock.advance(5_000);
			// No omp event at all: the sub-agent works while the child is silent, so only the sweep can judge.
			expect(router.sweepStalls()).toBe(0);
		});
		expect(driver.calls).toContain("abort");
		expectCapStopNotice("$3.00");
	});

	test("a turn whose own session gains in-window model_usage is stopped by the sweep", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startSessionTurn("main-usage-stop", "도중에 압축되는 턴", { file: [] });
		await settleAfter(driver, async () => {
			await spendAndSweep(driver, 0.5);
			expect(capWarnings).toHaveLength(0);
			// The compaction spend lands in the session file after the last message: only the sweep's re-read sees it.
			appendFileSync(sessionPath("main-usage-stop"), jsonl([inTurn(2.6)]));
			expect(router.sweepStalls()).toBe(0);
		});
		expect(driver.calls).toContain("abort");
		expectCapStopNotice("$3.10");
	});

	test("a model_usage record from before the turn start is not added: own $0.5 + in-window $0.1 stays under", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startSessionTurn("main-usage-before", "앞선 턴의 압축 기록이 있는 턴", {
			file: [beforeTurn, inTurn(0.1)],
		});
		await spendAndSweep(driver, 0.5);
		expect(capWarnings).toHaveLength(0);
		expect(driver.calls).not.toContain("abort");
		await releaseTurn(driver);
	});

	test("a tail-waiting turn whose sub-agent spends is still stopped by the sweep", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startSessionTurn("sub-tail", "꼬리 대기 중 하위를 돌리는 턴", { sub: [inTurn(3)] });
		const opRef = lastOpRef();
		await settleAfter(driver, () => {
			clock.advance(5_000);
			// The prompt yielded and the driver entered its tail wait: the silence is expected, so no stall begins —
			// but the sweep still re-reads the sub-agent spend and judges the turn cap.
			driver.emitTestEvent({ type: "tail_wait_start", opRef });
			expect(router.sweepStalls()).toBe(0);
		});
		expect(driver.calls).toContain("abort");
		expectCapStopNotice("$3.00");
	});

	test("a turn aborted at 3x still delivers the complete answer it had already written", async () => {
		costCap = { turnUsd: 1 };
		const driver = await startSessionTurn("sub-abort-answer", "답을 쓰고 멈추는 턴", { sub: [inTurn(3)] });
		const opRef = lastOpRef();
		const answer = "배포 완료: 단계 12개를 모두 확인했고 오류는 없습니다.";
		// A stop-ended answer is held as pendingAnswer until the next flush event; the cost-cap abort that
		// follows comes from the sub-agent re-read, with no message_end in between to flush it.
		await settleAfter(driver, () => {
			clock.advance(5_000);
			driver.emitTestEvent({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" },
			});
		});
		expect(driver.calls).toContain("abort");
		const rows = store.listDeliveries({ originKey: ORIGIN }).map((d) => [d.opRef, d.body]);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toEqual([`${opRef}:interim:0`, answer]);
		expect(rows[1]).toEqual([opRef, expect.stringContaining("비용 상한 $1.00의 3배를 넘어 턴을 멈췄습니다")]);
	});

	test("a wedged turn still charges in-window sub-agent spend from the cached session file", async () => {
		costCap = { turnUsd: 10 };
		const driver = await sweptTurn("sub-wedged", "하위 지출이 있는 멈춘 턴");
		// The owner's !stop aborts, and the abort throws: the turn settles wedged.
		wedgeAbort(driver, "abort");
		await routeAndSweep("!stop");
		expectCursorlessCharge(2.5); // live $0.5 + sub-agent $2
	});

	test("a wedged turn still charges the session file's unaccrued model_usage, not just the live total", async () => {
		costCap = { turnUsd: 10 };
		const driver = await sweptTurn("sub-wedged-usage", "파일에만 남은 지출이 있는 멈춘 턴", FILE_SPEND);
		// The owner's !stop aborts, and the abort throws: the turn settles wedged. `abortForStop` prefers
		// `abortAndClearQueue`, so that is the one that must throw — overriding `abort` alone never reaches
		// the wedged branch.
		wedgeAbort(driver, "abortAndClearQueue");
		await routeAndSweep("!stop");
		expectCursorlessCharge(3.2); // live $0.5 + sub-agent $2 + model_usage $0.7
	});

	test("a wedged turn still charges file spend with no turn cap configured", async () => {
		// costCap stays undefined: the refresh must cache the session file anyway, or the wedged charge
		// sees only the live total.
		const driver = await sweptTurn("sub-wedged-nocap", "상한 없이 멈춘 턴", FILE_SPEND);
		wedgeAbort(driver, "abortAndClearQueue");
		await routeAndSweep("!stop");
		expectCursorlessCharge(3.2); // live $0.5 + sub-agent $2 + model_usage $0.7
	});

	test("a failed /new abort charges from live + file spend without asking the wedged child", async () => {
		costCap = { turnUsd: 10 };
		const driver = await sweptTurn("sub-new-wedged", "멈춘 턴에서 새 대화", FILE_SPEND);
		// `#newEpoch` aborts with `abort()`, not `abortAndClearQueue`: that is the one that must throw.
		wedgeAbort(driver, "abort");
		let stateCalls = 0;
		driver.state = async () => {
			stateCalls += 1;
			throw new OmpDriverError("rpc_error", "state timed out");
		};
		await routeAndSweep("/new-jabbu");
		expect(stateCalls).toBe(0); // the wedged charge never asks the unresponsive child for its state
		expectCursorlessCharge(3.2); // live $0.5 + sub-agent $2 + model_usage $0.7
	});

	test("a state-read failure still charges in-window sub-agent spend from the cached session file", async () => {
		costCap = { turnUsd: 10 };
		const driver = await sweptTurn("sub-state-failed", "상태 조회가 실패하는 턴");
		// The settlement's state() read now fails: the fallback charges the live total plus the sub-agent files.
		failState(driver);
		await finishTurn(driver);
		expectCursorlessCharge(2.5); // live $0.5 + sub-agent $2
	});

	test("a state-read failure charges the session file's unaccrued model_usage, not just the live total", async () => {
		costCap = { turnUsd: 10 };
		const driver = await sweptTurn("sub-fallback-file", "파일에만 남은 지출이 있는 턴", FILE_SPEND);
		// The settlement's state() read now fails: the fallback reads the cached session file instead of
		// charging only the live total ($0.5 + sub-agent $2 = $2.5).
		failState(driver);
		await finishTurn(driver);
		expectCursorlessCharge(3.2); // file $0.5 + $0.7 + sub-agent $2
	});

	test("a state read with no session file still charges the live total plus cached sub-agent spend", async () => {
		costCap = { turnUsd: 10 };
		const driver = await sweptTurn("sub-no-file", "세션 파일 없는 상태로 끝나는 턴");
		clearSessionFile(driver);
		await finishTurn(driver);
		expectCursorlessCharge(2.5); // live $0.5 + sub-agent $2
	});

	test("a state read with no session file charges the cached file's unaccrued model_usage", async () => {
		costCap = { turnUsd: 10 };
		const driver = await sweptTurn("sub-no-file-usage", "파일에만 남은 지출이 있는 폴백 턴", FILE_SPEND);
		clearSessionFile(driver);
		await finishTurn(driver);
		expectCursorlessCharge(3.2); // file $0.5 + $0.7 + sub-agent $2
	});

	test("state reports the running turn's live spend for the council daily-cap gate", async () => {
		costCap = { turnUsd: 10 };
		const driver = await sweptTurn("sub-state-live", "진행 중 지출이 있는 턴"); // live $0.5 + sub-agent $2 re-read
		expect(router.mailbox(ORIGIN).state.liveCostUsd).toBeCloseTo(2.5, 6);
		await releaseTurn(driver);
	});
});

describe("AC-2: daily ledger", () => {
	/** A session `<name>.jsonl` holding a user `u0` at `u0At` (from T0) and a $1 assistant call `a1` 1s into the window. */
	const writeU0A1 = (name: string, u0At = -1_000): string =>
		writeJsonl(sessionPath(name), [userEntry("u0", T0 + u0At), assistantEntry("a1", T0 + 1_000, 1)]);

	/** `session.jsonl` whose `e2` is an earlier turn's $7 call before the start cursor and `e4` the turn's own $1 call. */
	const writePriorTurnSession = (): string =>
		writeJsonl(sessionPath("session"), [
			{ id: "e1", type: "model_change", timestamp: iso(T0 - 60_000) },
			assistantEntry("e2", T0 - 30_000, 7),
			userEntry("e3", T0),
			assistantEntry("e4", T0 + 1_000, 1),
		]);

	/** `u0`, a $1 assistant call `a1`, then a $0.50 `model_usage` past the last id-bearing record. */
	const writeTrailing = (name: string): string =>
		writeJsonl(sessionPath(name), [
			userEntry("u0", T0),
			assistantEntry("a1", T0 + 1_000, 1),
			modelUsage(T0 + 2_000, 0.5),
		]);

	/** 2000 ~110-byte priced filler lines at `ms`: they push a file well past the 64 KiB first tail window. */
	const usageFillers = (ms: number): string[] =>
		Array.from({ length: 2000 }, (_, i) => JSON.stringify({ ...modelUsage(ms, 7), note: `fill-${i}` }));

	/**
	 * Seeds `session.jsonl` with its `e1`/`e2` entries at `t`, routes a fresh router over it, and records `e2` as the
	 * cursor an earlier turn charged up to.
	 */
	function openLedgerSession(t: number): string {
		const sessionFile = seedSessionFile(sessionPath("session"), t, [], [0, 0]);
		router = buildRouter({ sessionFile });
		store.setCursor(`charged:${ORIGIN}`, `${sessionFile}\te2`);
		return sessionFile;
	}

	/** Starts a turn, appends `records` to `session.jsonl` while it runs, reports `usd` live and settles its charge. */
	async function chargedTurn(text: string, usd: number, records: readonly unknown[] = []): Promise<void> {
		const driver = await startTurn(text);
		if (records.length > 0) appendFileSync(sessionPath("session"), jsonl(records));
		driver.emitTestEvent(usageEvent(usd));
		await finishTurn(driver);
	}

	/** Makes the first `times` `chargeDailyUsage` writes throw SQLITE_BUSY; the returned function restores the store. */
	function failCharges(times = Number.POSITIVE_INFINITY): () => void {
		let charges = 0;
		const origCharge = store.chargeDailyUsage.bind(store);
		store.chargeDailyUsage = (...args: Parameters<Store["chargeDailyUsage"]>) => {
			charges += 1;
			if (charges <= times) throw new Error("SQLITE_BUSY: database is locked");
			return origCharge(...args);
		};
		return () => {
			store.chargeDailyUsage = origCharge;
		};
	}

	/**
	 * r67 F1: a session `u0`/`a1` beside a $5 sub-agent `sub-a` whose read fails through `fn`: the window charges the
	 * main session's $1 and reports the transcript to `onReadError`.
	 */
	async function expectReportedReadError(fn: "readFile" | "statSync"): Promise<void> {
		const sessionFile = writeU0A1("session");
		const subFile = writeSubAgent("session", [modelUsage(T0 + 2_000, 5)], "sub-a");
		const readErrors: string[] = [];
		await whileFailing(fn, subFile, async () => {
			const got = await sessionWindowCost({
				...span(sessionFile),
				afterEntryId: "u0",
				onReadError: (file) => readErrors.push(file),
			});
			expect(got).toEqual(onDay(1, 1, { lastEntryId: "a1" }));
			expect(readErrors).toEqual([subFile]);
		});
	}

	test("addDailyUsage accumulates one row per day and origin, and KST midnight starts a new row", () => {
		// 2026-11-10T14:59:00Z is 23:59 KST; one minute later is the next KST day (same UTC date).
		clock.t = Date.parse("2026-11-10T14:59:00Z");
		const late = kstDay();
		store.addDailyUsage({ day: late, originKey: ORIGIN, cost: 1.5, calls: 2 });
		store.addDailyUsage({ day: late, originKey: ORIGIN, cost: 0.5, calls: 1 });
		store.addDailyUsage({ day: late, originKey: "monitor/daily", cost: 2, calls: 1 });
		expect(store.dailyCost(late)).toBe(4);
		expect(store.dailyCost(late, ORIGIN)).toBe(2);

		clock.advance(60_000);
		const next = kstDay();
		expect(next).not.toBe(late);
		expect(store.dailyCost(next)).toBe(0);
		store.addDailyUsage({ day: next, originKey: ORIGIN, cost: 3, calls: 1 });
		expect(store.dailyCost(next)).toBe(3);
		expect(store.dailyCost(late)).toBe(4);
	});

	test("a finished turn adds its session-window cost: own $1 + in-window sub-agent $2, out-of-window $5 skipped", async () => {
		// The turn's own call sits after the start cursor; the pre-cursor call is an earlier turn's spend.
		const sessionFile = writePriorTurnSession();
		// Sub-agent transcripts beside the session: one record inside the turn window, one from hours earlier.
		writeSubAgent("session", [
			modelUsage(T0 + 2_000, 1.5),
			{ type: "message", timestamp: iso(T0 + 3_000), message: { role: "assistant", usage: { cost: { total: 0.5 } } } },
			modelUsage(T0 - 7_200_000, 5),
		]);
		const driver = await startTurnOn(sessionFile, "하위 에이전트를 쓰는 턴");
		driver.emitTestEvent(usageEvent(1));
		clock.advance(10_000);
		await finishTurn(driver);

		expect(store.dailyCost(kstDay(T0), ORIGIN)).toBeCloseTo(3, 6);
		expect(logged("usage_daily_failed")).toBe(false);
	});

	// r67 F1: the final charge reads the sub-agent transcripts through `sessionWindowCost`, which used to swallow
	// their read errors. A transcript that cannot be read now logs `usage_daily_failed` and the main session's
	// spend is still charged.
	test("r67 F1: a turn whose sub-agent transcript cannot be read still charges the main session and logs usage_daily_failed", async () => {
		const sessionFile = writePriorTurnSession();
		const subFile = writeSubAgent("session", [modelUsage(T0 + 2_000, 1.5)]);
		const driver = await startTurnOn(sessionFile, "하위 에이전트를 쓰는 턴");
		driver.emitTestEvent(usageEvent(1));
		clock.advance(10_000);
		await whileFailing("readFile", subFile, () => finishTurn(driver));

		expect(store.dailyCost(kstDay(T0), ORIGIN)).toBeCloseTo(1, 6);
		expect(logged("usage_daily_failed")).toBe(true);
		expect(logLines.some((line) => line.includes("event=usage_daily_failed") && line.includes("sub-1.jsonl"))).toBe(
			true,
		);
	});

	test("a turn straddling KST midnight charges each day its own spend, not all of it to the new day", async () => {
		// 2026-11-10T14:59:00Z is 23:59 KST; the turn's two calls land on either side of midnight.
		clock.t = Date.parse("2026-11-10T14:59:00Z");
		const turnStart = clock.now();
		// `e2` is the leaf the fake store reports as the start cursor; `a1` is the old day's call, `a2` the new day's.
		const sessionFile = seedSessionFile(sessionPath("session"), turnStart, [
			assistantEntry("a1", turnStart + 30_000, 1),
			assistantEntry("a2", turnStart + 90_000, 2),
		]);
		const driver = await startTurnOn(sessionFile, "자정을 넘는 턴");
		driver.emitTestEvent(usageEvent(1));
		clock.advance(120_000);
		await finishTurn(driver);

		expectMidnightSplit(turnStart, 1, 2, turnStart + 120_000);
		expect(chargedCursor()).toBe(`${sessionFile}\ta2`);
		expect(logged("usage_daily_failed")).toBe(false);
	});

	test("depth 2 sub-agents count once each: own $1 + child $1 + grandchild $2 = $4, past the depth cap skipped", async () => {
		const sessionFile = writeU0A1("session");
		writeSubAgent("session", [modelUsage(T0 + 2_000, 1)], "sub-a");
		writeSubAgent("session", [modelUsage(T0 + 3_000, 2)], "sub-a/nested-b");
		writeSubAgent("session", [modelUsage(T0 + 4_000, 8)], "sub-a/nested-b/too-deep");

		const got = await sessionWindowCost({ ...span(sessionFile), afterEntryId: "u0" });
		expect(got).toEqual(onDay(4, 3, { lastEntryId: "a1" }));
	});

	// r67 F1: the final charge used to pass `undefined` for `onReadError`, so an unreadable sub-agent
	// transcript counted $0 with no trace. The read failure is now reported and the main session still charges.
	test("r67 F1: an unreadable sub-agent transcript is reported to onReadError and counts $0", () =>
		expectReportedReadError("readFile"));

	// r67 F1: the `statSync` failure path (gone between listing and reading) is reported the same way.
	test("r67 F1: a sub-agent transcript gone between listing and reading is reported to onReadError", () =>
		expectReportedReadError("statSync"));

	test("bad lines (broken JSON, blank, a bare number) are skipped: only the good lines' cost is summed, no throw", async () => {
		const good = (ms: number, total: number): string => JSON.stringify(modelUsage(ms, total));
		const messy = `${[good(T0 + 1_000, 1), '{"type":"model_usage",', "", "   ", "42", good(T0 + 2_000, 2)].join("\n")}\n`;
		const sessionFile = sessionPath("messy");
		const stem = join(dir, "sessions", "messy");
		mkdirSync(stem, { recursive: true });
		writeFileSync(sessionFile, messy);
		writeFileSync(join(stem, "sub-a.jsonl"), messy);

		expect(await mainModelUsageCost(span(sessionFile))).toEqual(onDay(3, 2));
		const readErrors: string[] = [];
		expect(await subAgentWindowCost({ ...span(sessionFile), onReadError: (file) => readErrors.push(file) })).toEqual(
			onDay(3, 2),
		);
		expect(readErrors).toEqual([]);
	});

	test("a timestamp-less sub-agent record charges to the charge day instead of dropping to $0", async () => {
		// No `timestamp`: the priced record used to be skipped by `inWindowAt` in both the live and the
		// final charge. It now falls back to the charge day, like the main file's `dayOf`.
		writeSubAgent("undated", [modelUsage(undefined, 2.5)], "sub-a");
		writeFileSync(sessionPath("undated"), "");
		expect(await subAgentWindowCost(span(sessionPath("undated")))).toEqual(onDay(2.5, 1));
	});

	test("sessionWindowCost charges a timestamp-less sub-agent record onto the charge day", async () => {
		const sessionFile = writeU0A1("session2");
		writeSubAgent("session2", [modelUsage(undefined, 2.5)], "sub-a");
		const got = await sessionWindowCost({ ...span(sessionFile), afterEntryId: "u0" });
		expect(got).toEqual(onDay(3.5, 2, { lastEntryId: "a1" }));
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
		const sessionFile = writeU0A1("session3");
		const subFile = writeSubAgent("session3", [modelUsage(undefined, 2.5)], "sub-a");
		const first = await sessionWindowCost({ ...span(sessionFile), afterEntryId: "u0", chargedSubAgent: new Map() });
		expect(first.cost).toBeCloseTo(3.5, 6);
		expect(first.calls).toBe(2);
		expect(first.subAgentCharged).toEqual([{ file: subFile, records: 1 }]);
		appendFileSync(sessionFile, jsonl([assistantEntry("a2", T0 + 11_000, 0.25)]));
		const charged = new Map((first.subAgentCharged ?? []).map(({ file, records }) => [file, records] as const));
		const second = await sessionWindowCost({
			sessionFile,
			afterEntryId: "a1",
			from: T0 + 10_000,
			to: T0 + 20_000,
			timezone: "Asia/Seoul",
			chargedSubAgent: charged,
		});
		expect(second).toEqual(onDay(0.25, 1, { lastEntryId: "a2", subAgentCharged: [{ file: subFile, records: 1 }] }));
	});

	test("a missing stem with the session file present is a turn without sub-agents: {0,0}, no error (r64 r-lists F7)", async () => {
		mkdirSync(join(dir, "sessions"), { recursive: true });
		const sessionFile = sessionPath("plain");
		writeFileSync(sessionFile, "");
		const readErrors: string[] = [];
		expect(await subAgentWindowCost({ ...span(sessionFile), onReadError: (file) => readErrors.push(file) })).toEqual({
			cost: 0,
			calls: 0,
			byDay: [],
		});
		expect(readErrors).toEqual([]);
	});

	test("a new session omp has not written yet passes without a read error", async () => {
		const readErrors: Array<{ file: string; error: unknown }> = [];
		expect(
			await subAgentWindowCost({
				...span(sessionPath("new-session")),
				onReadError: (file, error) => readErrors.push({ file, error }),
			}),
		).toEqual({ cost: 0, calls: 0, byDay: [] });
		expect(readErrors).toEqual([]);
	});

	// r56 C-F3: `mainModelUsageCost` reads the tail, not the whole file. The fillers are priced `model_usage`
	// records, so a scan that returned too much (or too little) of the file would miscount.
	test("mainModelUsageCost reads the tail: a large file's pre-window records never count", async () => {
		const sessionFile = writeJsonl(sessionPath("main-usage-tail"), [
			...usageFillers(T0 - 1_000),
			modelUsage(T0 - 7_200_000, 5),
			modelUsage(T0 + 1_000, 1),
			modelUsage(T0 + 2_000, 2),
			assistantEntry("a1", T0 + 3_000, 9),
		]);
		expect(await mainModelUsageCost(span(sessionFile))).toEqual(onDay(3, 2));
	});

	test("mainModelUsageCost grows the tail window past records after the window", async () => {
		// Post-window records push the in-window records past the 64 KiB first tail window.
		const sessionFile = writeJsonl(sessionPath("main-usage-deep"), [
			modelUsage(T0 - 7_200_000, 5),
			modelUsage(T0 + 1_000, 1),
			modelUsage(T0 + 2_000, 2),
			...usageFillers(T0 + 20_000),
		]);
		expect(await mainModelUsageCost(span(sessionFile))).toEqual(onDay(3, 2));
	});

	// r71 F2: a timestamp-less `model_usage` counts in the live total. The ledger charges it at turn end
	// (`dayOf` in cost-cap.ts drops it onto the charge day), so the live cap must see the same spend, or a
	// turn's compaction/extension calls run past the cap unseen. An unparseable timestamp counts the same way.
	test("mainModelUsageCost counts timestamp-less model_usage inside the window (r71 F2)", async () => {
		const sessionFile = writeJsonl(sessionPath("main-usage-undated"), [
			modelUsage(undefined, 2.5),
			{ type: "model_usage", timestamp: "not-a-date", usage: { cost: { total: 0.5 } } },
			modelUsage(T0 + 1_000, 1.25),
			assistantEntry("a1", T0 + 2_000, 9),
		]);
		expect(await mainModelUsageCost(span(sessionFile))).toEqual(onDay(4.25, 3));
	});

	// r73 C2 F2: an undated `model_usage` before the window's first timestamped record, when that record
	// predates `from`, is an earlier turn's compaction — it must not leak into this turn's live total.
	test("mainModelUsageCost drops a timestamp-less model_usage before a pre-window timestamped record (r73 C2 F2)", async () => {
		const sessionFile = writeJsonl(sessionPath("main-usage-stale-undated"), [
			modelUsage(undefined, 5),
			userEntry("m0", T0 - 1_000),
			modelUsage(T0 + 1_000, 1),
		]);
		expect(await mainModelUsageCost(span(sessionFile))).toEqual(onDay(1, 1));
	});

	test("sessionWindowCost returns lastEntryId across non-usage entries, ignores session headers, and throws EntryNotFoundError", async () => {
		const sessionFile = writeJsonl(sessionPath("last-id"), [
			{ type: "session", id: "sess-hdr", timestamp: iso(T0 - 5_000) },
			userEntry("u0", T0),
			{
				id: "mu1",
				type: "model_usage",
				timestamp: iso(T0 + 1_000),
				purpose: "compaction:soft",
				usage: { cost: { total: 0.5 } },
			},
			{ id: "c1", type: "compaction", timestamp: iso(T0 + 2_000) },
		]);
		expect(await sessionWindowCost({ ...span(sessionFile), afterEntryId: "u0" })).toEqual(
			onDay(0.5, 1, { lastEntryId: "c1" }),
		);
		expect(await sessionWindowCost({ ...span(sessionFile), afterEntryId: "c1" })).toEqual({
			cost: 0,
			calls: 0,
			lastEntryId: "c1",
			byDay: [],
		});
		await expect(sessionWindowCost({ ...span(sessionFile), afterEntryId: "missing" })).rejects.toThrow(
			EntryNotFoundError,
		);

		const headerOnly = writeJsonl(sessionPath("header-only"), [
			{ type: "session", id: "sess-hdr", timestamp: iso(T0) },
		]);
		expect(await sessionWindowCost({ ...span(headerOnly), afterEntryId: null })).toEqual({
			cost: 0,
			calls: 0,
			byDay: [],
		});
	});

	test("a long cursor line the usage gate would skip still holds the window: the record after it is charged", async () => {
		// `start` counts the cursor line as record 0, so parsing every line of that tail is what keeps the charge
		// aligned: a leaf entry is often a big `toolResult`, a line no usage reader would parse for its own sake.
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const at = (ms: number): string => new Date(t0 + ms).toISOString();
		const sessionFile = join(dir, "sessions", "long-cursor.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(
			sessionFile,
			`${[
				{ id: "r0", type: "toolResult", timestamp: at(0), output: "가".repeat(100_000) },
				{
					id: "a1",
					type: "message",
					timestamp: at(1_000),
					message: { role: "assistant", content: [], usage: { cost: { total: 0.25 } } },
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		expect(
			await sessionWindowCost({ sessionFile, afterEntryId: "r0", from: t0, to: t0 + 10_000, timezone: "Asia/Seoul" }),
		).toEqual({ cost: 0.25, calls: 1, lastEntryId: "a1", byDay: [{ day: "20261110", cost: 0.25, calls: 1 }] });
	});

	test("sessionWindowCost defers usage past the last id-bearing record and charges it once on the next call", async () => {
		const sessionFile = writeTrailing("trailing-usage");
		expect(await sessionWindowCost({ ...span(sessionFile), afterEntryId: "u0" })).toEqual(
			onDay(1, 1, { lastEntryId: "a1" }),
		);
		appendFileSync(sessionFile, jsonl([assistantEntry("a2", T0 + 3_000, 0.25)]));
		expect(await sessionWindowCost({ ...span(sessionFile), afterEntryId: "a1" })).toEqual(
			onDay(0.75, 2, { lastEntryId: "a2" }),
		);
	});

	// r71 F7: with `chargeTrailing` the usage past the last id-bearing record is settled by this charge
	// instead of held for a later id that may never come — and `endOffset` moves the cursor past it, so a
	// later charge that starts from the composite cursor never sees it again. Without the option the hold
	// above still applies (the test before this one).
	test("sessionWindowCost with chargeTrailing settles trailing id-less usage once, never twice", async () => {
		const sessionFile = writeTrailing("trailing-usage-settled");
		// Base behavior would charge only $1 here and hold the $0.50: with the option it settles.
		expect(await sessionWindowCost({ ...span(sessionFile), afterEntryId: "u0", chargeTrailing: true })).toEqual(
			onDay(1.5, 2, { lastEntryId: "a1", endOffset: 1 }),
		);
		// A new id-bearing record arrives later: the next charge starts past the settled usage, so it counts
		// only the new record — the $0.50 is not charged a second time.
		appendFileSync(sessionFile, jsonl([assistantEntry("a2", T0 + 3_000, 0.25)]));
		expect(await sessionWindowCost({ ...span(sessionFile), afterEntryId: "a1", afterEntryOffset: 1 })).toEqual(
			onDay(0.25, 1, { lastEntryId: "a2" }),
		);
	});

	test("sessionWindowCost with chargeTrailing alone does not settle trailing usage without a cursor", async () => {
		const sessionFile = writeTrailing("trailing-usage-no-cursor");
		expect(await sessionWindowCost({ ...span(sessionFile), afterEntryId: null, chargeTrailing: true })).toEqual(
			onDay(1, 1, { lastEntryId: "a1" }),
		);
	});

	test("sessionWindowCost on a large file reads the tail: cursor near the tail, deep cursor, missing cursor", async () => {
		// ~110 bytes per filler line: 2000 lines push the file well past the 64 KiB first tail window.
		const fillers = Array.from({ length: 2000 }, (_, i) => JSON.stringify(userEntry(`fill-${i}`, T0 - 1_000)));

		// Cursor near the tail: only the tail is read, the fillers before it never count.
		const nearTail = writeJsonl(sessionPath("near-tail"), [
			...fillers,
			userEntry("u0", T0),
			assistantEntry("a1", T0 + 1_000, 1),
			{ id: "c1", type: "compaction", timestamp: iso(T0 + 2_000) },
		]);
		expect(await sessionWindowCost({ ...span(nearTail), afterEntryId: "u0" })).toEqual(
			onDay(1, 1, { lastEntryId: "c1" }),
		);

		// Cursor deep in the file: past the first 64 KiB window, found only by growing the window.
		const deep = writeJsonl(sessionPath("deep-cursor"), [
			userEntry("u0", T0),
			...fillers,
			assistantEntry("a1", T0 + 1_000, 2),
			assistantEntry("a2", T0 + 2_000, 0.5),
		]);
		expect(await sessionWindowCost({ ...span(deep), afterEntryId: "u0" })).toEqual(
			onDay(2.5, 2, { lastEntryId: "a2" }),
		);

		// Missing cursor on a large file still throws after the window grows to the whole file.
		await expect(sessionWindowCost({ ...span(deep), afterEntryId: "missing" })).rejects.toThrow(EntryNotFoundError);
	});

	// r56 C-F2: the ledger charge reuses the turn's sub-agent cache instead of re-reading every transcript.
	test("sessionWindowCost reuses a sub-agent cache: an unchanged (size, mtimeMs) transcript is not re-parsed", async () => {
		const sessionFile = writeU0A1("cached-sub", 0);
		// Both contents are the same byte length and share one fixed mtime, so only the cache can tell them apart.
		const fixedTime = new Date(T0);
		const writeSub = (total: number): void =>
			utimesSync(writeSubAgent("cached-sub", [modelUsage(T0 + 2_000, total)], "sub-a"), fixedTime, fixedTime);
		writeSub(2);
		const window = { ...span(sessionFile), afterEntryId: "u0" };
		const cache = createSubAgentCostCache();
		const first = await sessionWindowCost({ ...window, cache });
		expect(first).toEqual(onDay(3, 2, { lastEntryId: "a1" }));
		// The transcript now says $8 at the same size and mtime: the cached charge still reports $2.
		writeSub(8);
		expect(await sessionWindowCost({ ...window, cache })).toEqual(first);
		// A fresh cache reads the file again and sees the $8, so the hit above came from the cache.
		expect(await sessionWindowCost({ ...window, cache: createSubAgentCostCache() })).toEqual(
			onDay(9, 2, { lastEntryId: "a1" }),
		);
	});

	test("a child dying mid-turn still adds the turn's live total to the day, once (#49)", async () => {
		const driver = await startTurn("도중에 죽는 턴");
		driver.emitTestEvent(usageEvent(1.25));
		driver.crash(137);
		await router.mailbox(ORIGIN).sweepIdle();
		// A second exit of the same child finds no turn left to charge.
		driver.crash(137);
		await router.mailbox(ORIGIN).sweepIdle();

		expect(store.dailyCost(kstDay(), ORIGIN)).toBeCloseTo(1.25, 6);
		expect(bodies()).toEqual(["[turn failed] omp_exited code=137 — 다시 보내 주세요"]);
	});

	test("a turn settled by its final and then exiting is charged once (#49)", async () => {
		const driver = await startTurnOn(join(dir, "gone", "session.jsonl"), "끝난 뒤 죽는 턴");
		driver.emitTestEvent(usageEvent(0.75));
		await finishTurn(driver);
		driver.crash(137);
		await router.mailbox(ORIGIN).sweepIdle();

		expect(store.dailyCost(kstDay(), ORIGIN)).toBeCloseTo(0.75, 6);
	});

	test("an unreadable session file falls back to the turn's live total and logs usage_daily_failed", async () => {
		const driver = await startTurnOn(join(dir, "gone", "session.jsonl"), "세션 파일이 사라진 턴");
		driver.emitTestEvent(usageEvent(1.25));
		await finishTurn(driver);

		expect(store.dailyCost(kstDay(), ORIGIN)).toBeCloseTo(1.25, 6);
		expect(logged("usage_daily_failed")).toBe(true);
	});

	test("a failing charge transaction drops the charge, still settles the turn, and the next turn charges the window once", async () => {
		// A cursor from an earlier turn: the failed charge must not advance it, so the next turn re-reads the window.
		const sessionFile = openLedgerSession(T0);
		const day = kstDay(T0);
		const restoreCharges = failCharges();
		await chargedTurn("첫 턴", 1, [userEntry("e3", T0 + 1000), assistantEntry("e4", T0 + 2000, 1)]);
		expect(logged("usage_daily_failed")).toBe(true);
		expect(store.dailyCost(day, ORIGIN)).toBe(0);
		expect(chargedCursor()).toBe(`${sessionFile}\te2`);
		expect(bodies()).toHaveLength(1);
		restoreCharges();
		await chargedTurn("둘째 턴", 0.5, [userEntry("e5", T0 + 3000), assistantEntry("e6", T0 + 4000, 0.5)]);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.5, 6);
		expect(chargedCursor()).toBe(`${sessionFile}\te6`);
		expect(bodies()).toHaveLength(2);
	});

	test("a failing first-day write in a midnight-split charge does not charge the later day", async () => {
		// 2026-11-10T14:00:00Z is 23:00 KST: the turn straddles midnight into 2026-11-11 KST.
		clock.t = Date.parse("2026-11-10T14:00:00Z");
		const t = clock.now();
		// A cursor from an earlier turn: the failed charge must not advance it, so the next turn re-reads the window.
		const sessionFile = openLedgerSession(t);
		const day0 = kstDay(t);
		const day1 = kstDay(t + 2 * 3_600_000);
		expect(day1).not.toBe(day0);
		// Only the first day's write fails: with the loop continuing, the second day would land and then be
		// charged again on the retry.
		const restoreCharges = failCharges(1);
		await chargedTurn("자정을 넘는 턴", 1, [
			userEntry("e3", t + 1_800_000),
			assistantEntry("e4", t + 1_800_000, 10),
			assistantEntry("e5", t + 5_400_000, 4),
		]);
		expect(logged("usage_daily_failed")).toBe(true);
		expect(store.dailyCost(day0, ORIGIN)).toBe(0);
		expect(store.dailyCost(day1, ORIGIN)).toBe(0);
		expect(chargedCursor()).toBe(`${sessionFile}\te2`);
		expect(bodies()).toHaveLength(1);
		restoreCharges();
		await chargedTurn("다시 세는 턴", 0.5);
		expect(store.dailyCost(day0, ORIGIN)).toBeCloseTo(10, 6);
		expect(store.dailyCost(day1, ORIGIN)).toBeCloseTo(4, 6);
		expect(chargedCursor()).toBe(`${sessionFile}\te5`);
		expect(bodies()).toHaveLength(2);
	});

	test("r72 F1: a failed first-day charge retries the failed window's sub-agent spend, not just the main session", async () => {
		// A cursor from an earlier turn: the failed charge must not advance it, so the next turn re-reads the window.
		const sessionFile = openLedgerSession(T0);
		// A sub-agent call inside turn 1's window: the retry reads from the kept cursor with turn 2's
		// `from`, so timestamp-windowing by that `from` would drop it.
		const subFile = writeSubAgent("session", [modelUsage(T0 + 2_000, 2)]);
		const day = kstDay(T0);
		const restoreCharges = failCharges();
		await chargedTurn("첫 턴", 1, [
			userEntry("e3", T0 + 1_000),
			assistantEntry("e4", T0 + 2_000, 10),
			modelUsage(T0 + 2_500, 5, "mu1"),
			assistantEntry("e5", T0 + 3_000, 1),
		]);
		expect(logged("usage_daily_failed")).toBe(true);
		expect(store.dailyCost(day, ORIGIN)).toBe(0);
		expect(chargedCursor()).toBe(`${sessionFile}\te2`);
		restoreCharges();
		// Turn 2 starts after the sub-agent call, so the retry's `from` is past it: only the cursor
		// position still recovers it.
		clock.advance(60_000);
		await chargedTurn("다시 세는 턴", 0.5, [userEntry("e6", T0 + 61_000), assistantEntry("e7", T0 + 62_000, 0.5)]);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(18.5, 6);
		// The retry's cursor carries the sub-agent marks too (r73 C2 F1): the read transcript is charged.
		expect(chargedCursor()).toBe(formatChargedCursor(sessionFile, "e7", undefined, [{ file: subFile, records: 1 }]));
		expect(bodies()).toHaveLength(2);
	});

	test("r73 F1: an endOffset cursor retry recovers the failed turn's sub-agent spend, not just the main session", async () => {
		const sessionFile = openLedgerSession(T0);
		const day = kstDay(T0);
		// Turn 1 settles trailing id-less usage, so its cursor carries an endOffset.
		await chargedTurn("첫 턴", 1, [
			userEntry("e3", T0 + 1_000),
			assistantEntry("e4", T0 + 2_000, 1),
			modelUsage(T0 + 2_500, 0.5),
		]);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.5, 6);
		expect(chargedCursor()).toBe(`${sessionFile}\te4\t1`);
		// Turn 2 spends $2 through a sub-agent; its first-day write fails, so the cursor stays and
		// nothing of it lands.
		clock.advance(60_000);
		const subFile = writeSubAgent("session", [modelUsage(T0 + 61_500, 2)]);
		const restoreCharges = failCharges();
		await chargedTurn("실패하는 턴", 0.25, [userEntry("e5", T0 + 61_000), assistantEntry("e6", T0 + 62_000, 0.25)]);
		expect(logged("usage_daily_failed")).toBe(true);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.5, 6);
		expect(chargedCursor()).toBe(`${sessionFile}\te4\t1`);
		restoreCharges();
		// Turn 3 retries from the kept endOffset cursor: its `from` is past the sub-agent call, so only
		// the cursor entry's own timestamp still recovers the failed turn's sub-agent spend.
		clock.advance(60_000);
		await chargedTurn("다시 세는 턴", 0.5, [userEntry("e7", T0 + 121_000), assistantEntry("e8", T0 + 122_000, 0.5)]);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(4.25, 6);
		expect(chargedCursor()).toBe(formatChargedCursor(sessionFile, "e8", undefined, [{ file: subFile, records: 1 }]));
		expect(bodies()).toHaveLength(3);
	});
	test("r72 F2: a lost cursor entry falls back to the file's timestamp-windowed spend, not the live total", async () => {
		const sessionFile = seedSessionFile(sessionPath("session"), T0, [], [0, 0]);
		writeSubAgent("session", [modelUsage(T0 + 2_000, 2)]);
		const driver = await startTurnOn(sessionFile, "커서가 사라진 턴");
		driver.emitTestEvent(usageEvent(11));
		// Compaction rewrote the file in place: the turn's records survive, but the cursor entry `e2` is gone.
		writeJsonl(sessionFile, [
			userEntry("c1", T0 + 1_000),
			assistantEntry("c2", T0 + 2_000, 10),
			modelUsage(T0 + 2_500, 5, "mu1"),
			assistantEntry("c3", T0 + 3_000, 1),
		]);
		clock.advance(10_000);
		await finishTurn(driver);

		expect(store.dailyCost(kstDay(T0), ORIGIN)).toBeCloseTo(18, 6);
		expect(chargedCursor()).toBeUndefined();
		expect(logged("usage_daily_failed")).toBe(true);
	});

	test("r72 F3: a state-read failure with a midnight-straddling file charges each day its own spend", async () => {
		// 2026-11-10T14:00:00Z is 23:00 KST: the turn straddles midnight into 2026-11-11 KST.
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T14:00:00Z");
		const turnStart = clock.now();
		const sessionFile = seedSessionFile(sessionPath("session"), turnStart, [
			assistantEntry("a1", turnStart + 1_800_000, 10),
			assistantEntry("a2", turnStart + 5_400_000, 4),
		]);
		const driver = await startTurnOn(sessionFile, "자정을 넘는 폴백 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file for the fallback re-read
		failState(driver);
		clock.advance(5_400_000);
		await finishTurn(driver);

		expectMidnightSplit(turnStart, 10, 4);
		expect(chargedCursor()).toBeUndefined();
	});

	test("r72 F3: a wedged turn straddling midnight charges each day its own file spend", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T14:00:00Z");
		const turnStart = clock.now();
		const sessionFile = seedSessionFile(sessionPath("session"), turnStart, [
			assistantEntry("a1", turnStart + 1_800_000, 0.5),
			modelUsage(turnStart + 1_800_000, 0.7, "mu1"),
			modelUsage(turnStart + 5_400_000, 1.3, "mu2"),
		]);
		writeSubAgent("session", [modelUsage(turnStart + 1_800_000, 2), modelUsage(turnStart + 5_400_000, 3)]);
		const driver = await startTurnOn(sessionFile, "자정을 넘는 멈춘 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file for the wedged charge
		wedgeAbort(driver, "abortAndClearQueue");
		clock.advance(5_400_000);
		await routeAndSweep("!stop");

		expectMidnightSplit(turnStart, 2.7, 4.8);
		expect(chargedCursor()).toBeUndefined();
	});

	test("r72 F3: a state-read failure whose file re-read fails still splits the sub-agent spend by day", async () => {
		costCap = { turnUsd: 10 };
		clock.t = Date.parse("2026-11-10T14:00:00Z");
		const turnStart = clock.now();
		const sessionFile = seedSessionFile(sessionPath("session"), turnStart, [], [0, 0]);
		writeSubAgent("session", [modelUsage(turnStart + 1_800_000, 2), modelUsage(turnStart + 5_400_000, 3)]);
		const driver = await startTurnOn(sessionFile, "자정을 넘는 폴백 턴");
		await spendAndSweep(driver, 0.5); // the refresh caches the session file for the fallback re-read
		// The cached file lost its cursor entry too, so the fallback's file re-read fails as well: only the
		// live total plus the timestamp-windowed sub-agent spend remain, and the sub-agent part still splits.
		writeJsonl(sessionFile, [userEntry("c1", turnStart + 1_000)]);
		failState(driver);
		clock.advance(5_400_000);
		await finishTurn(driver);

		expectMidnightSplit(turnStart, 2, 3.5);
		expect(chargedCursor()).toBeUndefined();
	});

	// r71 F7: the trailing id-less usage is settled by the first turn's own final charge now (it used to be
	// held until the next turn's id covered it, so a session ending there dropped it for good). The charged
	// cursor carries how many records past the last id were settled (`e4	1`), so the second turn counts only
	// its own records — still charged once across the two turns, not twice (total $1.75 either way).
	test("a trailing id-less model_usage is charged once across two turns, not twice", async () => {
		const sessionFile = openLedgerSession(T0);
		const day = kstDay(T0);
		await chargedTurn("첫 턴", 1, [
			userEntry("e3", T0 + 1000),
			assistantEntry("e4", T0 + 2000, 1),
			modelUsage(T0 + 2500, 0.5),
		]);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.5, 6);
		expect(chargedCursor()).toBe(`${sessionFile}\te4\t1`);
		await chargedTurn("둘째 턴", 0.25, [userEntry("e5", T0 + 3000), assistantEntry("e6", T0 + 4000, 0.25)]);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.75, 6);
		expect(chargedCursor()).toBe(`${sessionFile}\te6`);
	});

	test("a timestamp-less sub-agent record is charged to usage_daily once across two turns (r73 C2 F1)", async () => {
		openLedgerSession(T0);
		writeSubAgent("session", [modelUsage(undefined, 2.5)], "sub-a");
		const day = kstDay(T0);
		await chargedTurn("첫 턴", 1, [userEntry("e3", T0 + 1000), assistantEntry("e4", T0 + 2000, 1)]);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3.5, 6);
		expect(chargedCursor()).toContain("sub-a.jsonl");
		await chargedTurn("둘째 턴", 0.25, [userEntry("e5", T0 + 3000), assistantEntry("e6", T0 + 4000, 0.25)]);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3.75, 6);
		expect(chargedCursor()).toContain("sub-a.jsonl");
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
		costCap = { turnUsd: 1, dailyUsd: 10 };
		router = buildRouter({ turnUsage: () => AGY_TURN });
		const day = kstDay();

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
		expect(logged("usage_daily_failed")).toBe(false);
	});
});
