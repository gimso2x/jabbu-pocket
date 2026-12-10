// Round 51 (quota & fallback): `chargeSessionWindow` and the session-file tail reader, tested directly
// against a real store instead of through the mailbox harness.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chargeSessionWindow } from "../src/core/mailbox-ledger";
import type { MailboxDeps } from "../src/core/mailbox-types";
import { readSessionEntriesSince } from "../src/core/tool-free-recovery";
import { createLogger } from "../src/log";
import type { OmpSessionDriver, OmpState } from "../src/omp/driver";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { localDay } from "../src/time";
import { formatChargedCursor } from "../src/turn/cost-cap";
import { FakeClock } from "./helpers/fake-clock";
import { useTempDirs } from "./helpers/tracked-temp-dir";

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
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock, redact });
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
