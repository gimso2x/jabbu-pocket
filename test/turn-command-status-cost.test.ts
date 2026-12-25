import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OriginRouter } from "../src/core/origin";
import { MONITOR_ORIGIN_PREFIX } from "../src/core/origin-prefixes";
import { MONITOR_STALL_ABORT_MS, STALL_MS } from "../src/core/types";
import { createLogger } from "../src/log";
import { OmpDriverError, type OmpEvent } from "../src/omp/driver";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { localDay } from "../src/time";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

const ORIGIN = "discord/dm/200000000000000009";
const T0 = Date.UTC(2026, 10, 10, 12, 0, 0);

const usageEvent = (total: number): OmpEvent => ({
	type: "message_end",
	message: { role: "assistant", content: [], usage: { input: 10, output: 1, cost: { total } } },
});

let dir: string;
let file: string;
let clock: FakeClock;
let store: Store;
let router: OriginRouter;
let drivers: FakeOmpDriver[];
let settled: PromiseWithResolvers<void>;
let turnUsd: number | undefined;
let counter = 0;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-cost-stop-"));
	file = join(dir, "sessions", "session.jsonl");
	clock = new FakeClock(T0);
	store = openStore({ path: join(dir, "jabbu.db"), clock, redact });
	drivers = [];
	turnUsd = 1;
	settled = Promise.withResolvers<void>();
	const sessions = new FakeSessionStore();
	router = new OriginRouter({
		timezone: "Asia/Seoul",
		store,
		clock,
		log: createLogger({ sink: () => {}, clock, redact }),
		sessionsRoot: join(dir, "sessions"),
		statusProvider: () => "status: ok",
		costCap: () => (turnUsd === undefined ? undefined : { turnUsd }),
		onTurnSettled: () => settled.resolve(),
		driverFactory: (_origin, sessionDir) => {
			const driver = new FakeOmpDriver({ holdTurns: true, sessionDir, store: sessions, sessionFile: file });
			drivers.push(driver);
			return driver;
		},
	});
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "");
	append({ id: "e1", type: "model_change" }, { id: "e2", type: "thinking_level_change" });
});

afterEach(async () => {
	await router.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

function append(...records: object[]): void {
	const at = new Date(clock.now()).toISOString();
	appendFileSync(file, records.map((r) => `${JSON.stringify({ timestamp: at, ...r })}\n`).join(""));
}

const assistant = (id: string, total: number) => ({
	id,
	type: "message",
	message: { role: "assistant", usage: { cost: { total } } },
});

const spent = (origin = ORIGIN): number => store.dailyCost(localDay(clock.now(), "Asia/Seoul"), origin);

const running = (origin = ORIGIN): boolean => router.mailbox(origin).state.driverRunning;

async function startTurn(origin = ORIGIN): Promise<FakeOmpDriver> {
	settled = Promise.withResolvers<void>();
	const id = `m${++counter}`;
	await router.route({ platformMessageId: id, originKey: origin, ownerVerified: true, text: "일", threadRef: id });
	const driver = drivers.at(-1);
	if (driver === undefined) throw new Error("the mailbox started no driver");
	return driver;
}

/** Waits for the settlement and for everything the mailbox does after it (stop, drain). */
async function finished(origin = ORIGIN): Promise<void> {
	await settled.promise;
	await router.mailbox(origin).sweepIdle();
}

/**
 * A turn after an earlier charge (cursor `e2`): $1.5 the live total never saw, then $3.2 of the turn's own calls and
 * $0.3 of a sub-agent. Full window $5.0; live total plus files since the turn start $3.5.
 */
async function capTurn(arrange: (driver: FakeOmpDriver) => void = () => {}): Promise<FakeOmpDriver> {
	store.setCursor(`charged:${ORIGIN}`, `${file}\te2`);
	append(assistant("a0", 1.5));
	clock.advance(60_000);
	const driver = await startTurn();
	clock.advance(1_000);
	const sub = join(dir, "sessions", "session", "sub-1.jsonl");
	mkdirSync(dirname(sub), { recursive: true });
	writeFileSync(
		sub,
		`${JSON.stringify({ type: "model_usage", timestamp: new Date(clock.now()).toISOString(), usage: { cost: { total: 0.3 } } })}\n`,
	);
	append(assistant("a1", 3.2));
	driver.emitTestEvent(usageEvent(0.5));
	await router.mailbox(ORIGIN).sweepIdle();
	arrange(driver);
	driver.emitTestEvent(usageEvent(2.7));
	await finished();
	return driver;
}

/** The turn after the stopped one spends $0.4 and completes. */
async function nextTurn(): Promise<void> {
	// The leaf the fake store reports for the next turn: the stopped turn's prompt entry, written after its spend.
	clock.advance(1_000);
	append({ id: "e3", type: "message", message: { role: "user" } });
	clock.advance(60_000);
	const driver = await startTurn();
	clock.advance(1_000);
	append(assistant("a2", 0.4));
	driver.emitTestEvent(usageEvent(0.4));
	driver.release();
	await finished();
}

const failAbort = (driver: FakeOmpDriver): void => {
	driver.abort = async () => {
		throw new OmpDriverError("rpc_error", "abort timed out");
	};
};

describe("cost cap stop charging", () => {
	test("a stop whose abort worked charges the whole session window, stops the child and counts it once", async () => {
		await capTurn();

		expect(spent()).toBeCloseTo(5, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)?.split("\t")[1]).toBe("a1");
		expect(running()).toBe(false);

		await nextTurn();
		expect(spent()).toBeCloseTo(5.4, 6);
	});

	test("a stop whose abort failed charges the live total plus files and stops the child", async () => {
		await capTurn(failAbort);

		expect(spent()).toBeCloseTo(3.5, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
		expect(running()).toBe(false);

		await nextTurn();
		expect(spent()).toBeCloseTo(3.9, 6);
	});

	test("a state read that fails after a worked abort falls back to the session file", async () => {
		await capTurn((driver) => {
			driver.state = async () => {
				throw new OmpDriverError("rpc_error", "state failed");
			};
		});

		expect(spent()).toBeCloseTo(5, 6);
		expect(running()).toBe(false);
	});

	test("an ordinary completed turn charges its session window and keeps the child", async () => {
		turnUsd = undefined;
		store.setCursor(`charged:${ORIGIN}`, `${file}\te2`);
		append(assistant("a0", 1.5));
		clock.advance(60_000);
		const driver = await startTurn();
		append(assistant("a1", 3.2));
		driver.emitTestEvent(usageEvent(3.2));
		driver.release();
		await finished();

		expect(spent()).toBeCloseTo(4.7, 6);
		expect(running()).toBe(true);
	});

	test("a stall abort still charges without asking the child again and stops it", async () => {
		turnUsd = undefined;
		const origin = `${MONITOR_ORIGIN_PREFIX}stall-cost`;
		store.setCursor(`charged:${origin}`, `${file}\te2`);
		append(assistant("a0", 1.5));
		clock.advance(60_000);
		const driver = await startTurn(origin);
		append(assistant("a1", 0.2));
		driver.emitTestEvent(usageEvent(0.2));
		await router.mailbox(origin).sweepIdle();
		clock.advance(STALL_MS);
		router.mailbox(origin).checkStall();
		clock.advance(MONITOR_STALL_ABORT_MS);
		router.mailbox(origin).checkStall();
		await finished(origin);

		expect(spent(origin)).toBeCloseTo(0.2, 6);
		expect(running(origin)).toBe(false);
	});
});
