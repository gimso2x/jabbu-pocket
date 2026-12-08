// Round 51 (quota & fallback): `chargeSessionWindow` and the session-file tail reader, tested directly
// against a real store instead of through the mailbox harness.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chargeSessionWindow } from "../src/core/mailbox-ledger";
import type { MailboxDeps } from "../src/core/mailbox-types";
import { readSessionEntriesSince } from "../src/core/tool-free-recovery";
import { type ProcessRunner, realProcessRunner } from "../src/dispatch/omp";
import { createLogger } from "../src/log";
import type { OmpSessionDriver, OmpState } from "../src/omp/driver";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { localDay } from "../src/time";
import { FakeClock } from "./helpers/fake-clock";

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

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-ledger-"));
		clock = new FakeClock(Date.UTC(2026, 10, 10, 12, 0, 0));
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
		rmSync(dir, { recursive: true, force: true });
	});

	const stubDriver = (state: () => Promise<OmpState>): OmpSessionDriver => ({ state }) as unknown as OmpSessionDriver;

	test("F3: when the live total wins on cost, the file's main-session calls are still counted", async () => {
		const from = clock.now();
		const file = join(dir, "session.jsonl");
		writeJsonl(file, [
			{ type: "session", version: 3, id: "s1", timestamp: ts(from) },
			mainCall("e1", from + 1_000, 0.1),
			mainCall("e2", from + 2_000, 0.1),
			mainCall("e3", from + 3_000, 0.1),
		]);
		// Two sub-agent calls beside the session file (the window already includes them).
		writeJsonl(join(dir, "session", "sub.jsonl"), [subCall(from + 1_500, 0.05), subCall(from + 2_500, 0.05)]);
		clock.advance(60_000);
		const failing = stubDriver(() => Promise.reject(new Error("child gone")));
		await chargeSessionWindow(deps, {
			driver: failing,
			opRef: "op-f3",
			fallbackAfterEntryId: null,
			from,
			fallbackCost: 10,
			sessionFile: file,
		});
		// File cost 0.4 (3 x 0.1 main + 2 x 0.05 sub) loses to the live total 10.1, so cost is the live
		// total — but calls are the file window's 5, not 1 + 2 sub-agent calls.
		expect(charged).toHaveLength(1);
		expect(charged[0]?.cost).toBeCloseTo(10.1, 6);
		expect(charged[0]?.calls).toBe(5);
		expect(store.dailyCost(localDay(clock.now(), "Asia/Seoul"), ORIGIN)).toBeCloseTo(10.1, 6);
	});

	test("F6: a side-tagged cursor reads the window from the bare entry id", async () => {
		const from = clock.now();
		const file = join(dir, "session.jsonl");
		writeJsonl(file, [
			{ type: "session", version: 3, id: "s1", timestamp: ts(from) },
			{ id: "e1", type: "model_change", timestamp: ts(from) },
			mainCall("e2", from + 1_000, 0.4),
			mainCall("e3", from + 2_000, 0.6),
		]);
		clock.advance(60_000);
		const driver = stubDriver(() =>
			Promise.resolve({
				sessionId: "s1",
				sessionFile: file,
				idle: true,
				settled: true,
				queuedMessageCount: 0,
				messageCount: 3,
			}),
		);
		await chargeSessionWindow(deps, {
			driver,
			opRef: "op-f6",
			// What the fallback wrapper hands over: `driver.leafId()` carries the `fallback:` side tag.
			fallbackAfterEntryId: "fallback:e1",
			from,
		});
		expect(charged).toEqual([{ cost: 1, calls: 2 }]);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${file}\te3`);
	});

	test("F1 (r70): a failed state() with no fallback keeps the charged cursor for retry", async () => {
		const from = clock.now();
		const file = join(dir, "session.jsonl");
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
		const failing = stubDriver(() => Promise.reject(new Error("child gone")));
		await chargeSessionWindow(deps, {
			driver: failing,
			opRef: "op-r70-f1",
			fallbackAfterEntryId: "e1",
			from,
		});
		// Nothing was read and nothing was charged, so the cursor must survive for the retry.
		expect(charged).toEqual([]);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${file}\te1`);
		// The retry reads the window from the kept cursor and charges the compaction spend.
		const driver = stubDriver(() =>
			Promise.resolve({
				sessionId: "s1",
				sessionFile: file,
				idle: true,
				settled: true,
				queuedMessageCount: 0,
				messageCount: 4,
			}),
		);
		await chargeSessionWindow(deps, {
			driver,
			opRef: "op-r70-f1-retry",
			fallbackAfterEntryId: "e1",
			from,
		});
		expect(charged).toEqual([{ cost: 1.2, calls: 2 }]);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${file}\tm2`);
	});
});

describe("readSessionEntriesSince", () => {
	test("F6: side-tagged cursors read from the bare entry id", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-tail-"));
		try {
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
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("chargeSessionWindow with a remote lane (r63 remote-primitives F6)", () => {
	/** The fake ssh: the stdin program runs with the local `python3 -`, ignoring the ssh target. */
	const fakeSsh: ProcessRunner = async (_cmd, opts) =>
		realProcessRunner(["python3", "-"], { stdin: opts.stdin, stdoutCap: opts.stdoutCap, timeoutMs: 30_000 });

	let dir: string;
	let remoteRoot: string;
	let clock: FakeClock;
	let store: Store;
	let deps: MailboxDeps;
	let charged: Array<{ cost: number; calls: number }>;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-ledger-remote-"));
		remoteRoot = join(dir, "remote");
		clock = new FakeClock(Date.UTC(2026, 10, 10, 12, 0, 0));
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock, redact });
		deps = {
			originKey: ORIGIN,
			store,
			clock,
			timezone: "Asia/Seoul",
			log: createLogger({ sink: () => {}, clock, redact }),
			remoteSessionTarget: () => ({ sshTarget: "node2", sessionDir: remoteRoot, run: fakeSsh }),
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
		rmSync(dir, { recursive: true, force: true });
	});

	const stubDriver = (state: () => Promise<OmpState>): OmpSessionDriver => ({ state }) as unknown as OmpSessionDriver;

	test("the host window sum is charged and the cursor is deleted, never advanced to the host file", async () => {
		const from = clock.now();
		const file = join(remoteRoot, "session.jsonl");
		writeJsonl(file, [
			{ type: "session", version: 3, id: "s1", timestamp: ts(from) },
			mainCall("e1", from + 1_000, 0.4),
			mainCall("e2", from + 2_000, 0.6),
		]);
		writeJsonl(join(remoteRoot, "session", "sub.jsonl"), [subCall(from + 1_500, 0.05)]);
		clock.advance(60_000);
		const driver = stubDriver(() =>
			Promise.resolve({
				sessionId: "s1",
				sessionFile: file,
				idle: true,
				settled: true,
				queuedMessageCount: 0,
				messageCount: 3,
			}),
		);
		await chargeSessionWindow(deps, { driver, opRef: "op-remote", fallbackAfterEntryId: null, from });
		expect(charged).toEqual([{ cost: 1.05, calls: 3 }]);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
		expect(store.dailyCost(localDay(clock.now(), "Asia/Seoul"), ORIGIN)).toBeCloseTo(1.05, 6);
	});

	test("a host failure falls back to the live total and deletes the cursor", async () => {
		const from = clock.now();
		const file = join(remoteRoot, "session.jsonl");
		writeJsonl(file, [mainCall("e1", from + 1_000, 0.4)]);
		clock.advance(60_000);
		const failingDeps = {
			...deps,
			remoteSessionTarget: () => ({
				sshTarget: "node2",
				sessionDir: remoteRoot,
				run: (async () => {
					throw new Error("ssh: connect to host node2: no route");
				}) as ProcessRunner,
			}),
		} as unknown as MailboxDeps;
		const driver = stubDriver(() =>
			Promise.resolve({
				sessionId: "s1",
				sessionFile: file,
				idle: true,
				settled: true,
				queuedMessageCount: 0,
				messageCount: 1,
			}),
		);
		await chargeSessionWindow(failingDeps, {
			driver,
			opRef: "op-remote-fail",
			fallbackAfterEntryId: null,
			from,
			fallbackCost: 2,
		});
		expect(charged).toEqual([{ cost: 2, calls: 1 }]);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
	});
});
