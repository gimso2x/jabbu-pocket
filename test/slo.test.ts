import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import type { Logger } from "../src/log";
import { evaluateSlo, SLO_GAP_MS, SLO_TICK_MS, type SloRow } from "../src/ops/slo";
import { SloRecorder } from "../src/ops/slo-recorder";
import { readSlo } from "../src/ops/slo-store";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Date.UTC(2026, 11, 2);

/** A tick every five minutes from `from` to `to`, skipping the ticks strictly between `holes`. */
function ticks(from: number, to: number, holes: ReadonlyArray<readonly [number, number]> = []): SloRow[] {
	const rows: SloRow[] = [];
	for (let at = from; at <= to; at += SLO_TICK_MS) {
		if (holes.some(([a, b]) => at > a && at < b)) continue;
		rows.push({ at, kind: "alive" });
	}
	return rows;
}

describe("evaluateSlo", () => {
	test("a ledger with no gap is 100% with no restarts", () => {
		const r = evaluateSlo(ticks(NOW - 7 * DAY, NOW), NOW);
		expect(r).toMatchObject({ availabilityPct: 100, unplannedGaps: 0, maxGapMs: 0, restarts: 0 });
	});

	test("an empty ledger reports no availability", () => {
		expect(evaluateSlo([], NOW)).toMatchObject({ availabilityPct: null, unplannedGaps: 0, restarts: 0 });
	});

	test("an unplanned two-hour gap and a planned restart over seven days", () => {
		const start = NOW - 7 * DAY;
		const lost = NOW - 3 * DAY; // last tick before the crash; the daemon boots again two hours later
		const planned = NOW - 1 * DAY; // apply starts; the daemon is away 25 minutes between two ticks
		const rows: SloRow[] = [
			...ticks(start, NOW, [
				[lost, lost + 120 * MIN],
				[planned, planned + 25 * MIN],
			]),
			{ at: lost + 120 * MIN, kind: "boot" },
			{ at: planned + 25 * MIN, kind: "boot" },
			{ at: planned, kind: "restart" },
		];
		const r = evaluateSlo(rows, NOW);
		expect(r.unplannedGaps).toBe(1);
		expect(r.maxGapMs).toBe(115 * MIN);
		expect(r.restarts).toBe(2);
		expect(r.availabilityPct).toBe(Math.round((1 - (115 * MIN) / (7 * DAY)) * 10_000) / 100);
	});

	test("the same planned gap without its window is counted", () => {
		const planned = NOW - DAY;
		const rows = [...ticks(NOW - 7 * DAY, NOW, [[planned, planned + 25 * MIN]])];
		expect(evaluateSlo(rows, NOW).unplannedGaps).toBe(1);
	});

	test("a gap shorter than the threshold is not a gap, and a dead daemon's open stretch is", () => {
		const short = NOW - DAY;
		expect(evaluateSlo(ticks(NOW - 7 * DAY, NOW, [[short, short + SLO_GAP_MS]]), NOW).unplannedGaps).toBe(0);
		const dead = evaluateSlo(ticks(NOW - 7 * DAY, NOW - 60 * MIN), NOW);
		expect(dead.unplannedGaps).toBe(1);
		expect(dead.maxGapMs).toBe(55 * MIN);
	});

	test("rows older than the window do not count, and the first boot is not a restart", () => {
		const rows: SloRow[] = [
			{ at: NOW - 9 * DAY, kind: "boot" },
			{ at: NOW - 2 * DAY, kind: "boot" },
			...ticks(NOW - 2 * DAY, NOW),
		];
		const r = evaluateSlo(rows, NOW);
		expect(r.restarts).toBe(1);
		expect(r.unplannedGaps).toBe(1);
		expect(r.availabilityPct).toBeLessThan(100);
	});
});

describe("SloRecorder", () => {
	let home: string;
	const log: Logger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-slo-"));
		openBotStore(join(home, "jabbu.db"), { now: () => NOW }, "Asia/Seoul").close();
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	test("writes a tick only when five minutes have passed, and a restart window from the held apply lock", () => {
		writeFileSync(
			join(home, "apply.lock"),
			`${JSON.stringify({ pid: 1, stamp: "20261202-000000", startedAt: new Date(NOW - 2 * MIN).toISOString() })}\n`,
		);
		mkdirSync(join(home, "logs"));
		const recorder = new SloRecorder(home, NOW, log);
		expect(recorder.tick(NOW + MIN)).toBe(false);
		expect(recorder.tick(NOW + SLO_TICK_MS)).toBe(true);
		recorder.close();
		// One run so far: its boot is not a restart.
		const report = readSlo(home, NOW + SLO_TICK_MS);
		expect(report).toMatchObject({ availabilityPct: 100, unplannedGaps: 0, restarts: 0 });
		const second = new SloRecorder(home, NOW + 20 * MIN, log);
		second.close();
		// The second boot follows the tick at NOW+5 by 15 minutes: a restart, not a gap; the lock's window was recorded once.
		expect(readSlo(home, NOW + 20 * MIN)).toMatchObject({ unplannedGaps: 0, restarts: 1 });
	});

	test("a tick is one synchronous write that takes under 10 ms", () => {
		const recorder = new SloRecorder(home, NOW, log);
		let worst = 0;
		for (let i = 1; i <= 20; i++) {
			const t0 = performance.now();
			recorder.tick(NOW + i * SLO_TICK_MS);
			worst = Math.max(worst, performance.now() - t0);
		}
		recorder.close();
		expect(worst).toBeLessThan(10);
	});
});
