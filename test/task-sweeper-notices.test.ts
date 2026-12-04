import { describe, expect, test } from "bun:test";
import { type TaskRow, taskPausedAt } from "../src/tasks/ledger";
import { agyLimitHeld, nudgeBase, pruneNotices } from "../src/tasks/sweeper-notices";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-04T00:00:00Z");
/** Past the 90-day retention: a mark this old must still survive when it is task state. */
const OLD = NOW - 100 * DAY;

/** A row with only the fields the notice readers look at. */
const row = (notices: Record<string, number>, createdAt = OLD - 30 * DAY): TaskRow =>
	({ createdAt, notices }) as TaskRow;

describe("pruneNotices state-mark exemption (r49 F2)", () => {
	test("a 100-day-old resume: mark survives pruning and keeps nudgeBase off createdAt", () => {
		const notices = { [`resume:${OLD}`]: OLD };
		expect(pruneNotices(notices, NOW)).toEqual(notices);
		expect(nudgeBase(row(pruneNotices(notices, NOW)))).toBe(OLD);
	});

	test("a 100-day-old pause: mark survives pruning and the task stays paused", () => {
		const notices = { [`pause:${OLD}`]: OLD };
		expect(pruneNotices(notices, NOW)).toEqual(notices);
		expect(taskPausedAt(row(pruneNotices(notices, NOW)))).toBe(OLD);
	});

	test("an old agylimit: key does not hold the gate once a newer resume mark sets the window", () => {
		// The limit was recorded before the latest resume, so it predates the nudge window.
		const notices = { [`resume:${OLD}`]: OLD, [`agylimit:${OLD - 10 * DAY}`]: OLD - 10 * DAY };
		const pruned = pruneNotices(notices, NOW);
		expect(pruned).toEqual(notices);
		expect(agyLimitHeld(row(pruned))).toBe(false);
	});

	test("state marks are still capped at the newest 10", () => {
		const notices: Record<string, number> = {};
		for (let n = 0; n < 12; n += 1) notices[`resume:${OLD - n * DAY}`] = OLD - n * DAY;
		const pruned = pruneNotices(notices, NOW);
		expect(Object.keys(pruned)).toHaveLength(10);
		expect(`resume:${OLD}` in pruned).toBe(true);
		expect(`resume:${OLD - 11 * DAY}` in pruned).toBe(false);
		expect(`resume:${OLD - 10 * DAY}` in pruned).toBe(false);
	});
});

describe("pruneNotices dead families (r49 F3)", () => {
	test("old blockcleared: keys are pruned past the cap and the retention; the newest is kept", () => {
		const notices: Record<string, number> = { [`blockcleared:${NOW - DAY}`]: NOW - DAY };
		for (let n = 0; n < 11; n += 1) notices[`blockcleared:${OLD - n * DAY}`] = OLD - n * DAY;
		const pruned = pruneNotices(notices, NOW);
		expect(pruned).toEqual({ [`blockcleared:${NOW - DAY}`]: NOW - DAY });
	});

	test("a blockcleared: family over the cap keeps only its newest 10, even when all are recent", () => {
		const notices: Record<string, number> = {};
		for (let n = 0; n < 12; n += 1) notices[`blockcleared:${NOW - n * DAY}`] = NOW - n * DAY;
		const pruned = pruneNotices(notices, NOW);
		expect(Object.keys(pruned)).toHaveLength(10);
		expect(`blockcleared:${NOW}` in pruned).toBe(true);
		expect(`blockcleared:${NOW - 11 * DAY}` in pruned).toBe(false);
	});

	test("old gate: keys are pruned by retention while a current key is kept", () => {
		const sha = "a".repeat(40);
		const notices = {
			[`gate:${sha}:rt:review:1`]: OLD,
			[`gate:${sha}:rt:exhausted`]: OLD,
			[`gate:${sha}:rt2:review:1`]: NOW - DAY,
		};
		expect(pruneNotices(notices, NOW)).toEqual({ [`gate:${sha}:rt2:review:1`]: NOW - DAY });
	});

	test("old reached:rework:, rework_defer: and stop: keys are pruned by retention", () => {
		const notices = {
			[`reached:rework:${"b".repeat(40)}`]: OLD,
			"rework_defer:stale:c0ffee": OLD,
			"stop:run-old": OLD,
			[`reached:rework:${"c".repeat(40)}`]: NOW - DAY,
			"stop:run-new": NOW - DAY,
		};
		expect(pruneNotices(notices, NOW)).toEqual({
			[`reached:rework:${"c".repeat(40)}`]: NOW - DAY,
			"stop:run-new": NOW - DAY,
		});
	});

	test("retention still applies to the other event families", () => {
		const notices = {
			[`blockretry:${OLD}`]: OLD,
			[`model-change:${OLD}`]: OLD,
			[`restated-before:${OLD}`]: OLD,
			[`blockretry:${NOW - DAY}`]: NOW - DAY,
		};
		expect(pruneNotices(notices, NOW)).toEqual({ [`blockretry:${NOW - DAY}`]: NOW - DAY });
	});

	test("dedup keys stay untouched, however old", () => {
		const notices = {
			"blocked:1:deadbeef": OLD,
			"silence:2:deadbeef": OLD,
			"unmet:stale-check": OLD,
			"reached:some-reach-key": OLD,
		};
		expect(pruneNotices(notices, NOW)).toEqual(notices);
	});
});
