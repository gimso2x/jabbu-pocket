import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import { buildLaneOutcomeCard } from "../src/lanes/card";
import { laneDurationSamples } from "../src/store/lane-duration";
import type { LaneRow } from "../src/store/lane-rows";
import { typicalDuration } from "../src/store/turn-duration";

const NOW = Date.parse("2026-11-21T00:00:00Z");
const MIN = 60_000;
const DAY_MS = 24 * 60 * MIN;

function lanesDb(durationsMin: number[]): Database {
	const db = new Database(":memory:", { strict: true });
	db.run(
		"CREATE TABLE lanes (name TEXT PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
	);
	durationsMin.forEach((minutes, i) => {
		const closedAt = NOW - (i + 1) * MIN;
		db.query("INSERT INTO lanes VALUES (?, 'closed', ?, ?)").run(`lane-${i}`, closedAt - minutes * MIN, closedAt);
	});
	db.query("INSERT INTO lanes VALUES ('open', 'working', ?, ?)").run(NOW - 5 * MIN, NOW);
	return db;
}

describe("lane ETA", () => {
	test("under 10 closed lanes there is no typical duration", () => {
		expect(typicalDuration(laneDurationSamples(lanesDb([5, 6, 7, 8, 9, 10, 11, 12, 13]), NOW))).toBeUndefined();
	});

	test("10 or more closed lanes give median and p90; open lanes are no sample", () => {
		const samples = laneDurationSamples(lanesDb([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]), NOW);
		expect(samples).toHaveLength(10);
		expect(typicalDuration(samples)).toEqual({ medianMs: 50 * MIN, p90Ms: 90 * MIN });
	});

	test("patching a closed lane (discarding its land record) does not move its close time", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-lane-eta-"));
		try {
			let now = NOW - 60 * DAY_MS;
			const clock = { now: () => now };
			const store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
			try {
				const open = (name: string): void => {
					store.insertLane({
						name,
						title: name,
						threadRef: `1:${name}`,
						originKey: `jabbu/work/${name}`,
						cwd: "/c",
						sessionDir: "/s",
						meta: { startedAt: now, lastProgressAt: now, steerSeq: 0 },
					});
				};
				const close = (name: string): number => {
					store.transitionLane(name, "done-claimed", { event: "claim" });
					store.transitionLane(name, "closed", { event: "closed" });
					return now;
				};
				// Lane A: 10 minutes of work, closed 60 days ago; its land record is discarded today.
				open("old");
				now += 10 * MIN;
				const oldClosedAt = close("old");
				// Lane B: 20 minutes of work, closed 10 days ago; patched today too.
				now = NOW - 10 * DAY_MS;
				open("recent");
				now += 20 * MIN;
				const recentClosedAt = close("recent");
				now = NOW;
				for (const name of ["old", "recent"]) {
					store.patchLane(name, { event: "discarded" }, { land: { state: "discarded", attempts: 0 } });
				}
				expect(store.getLane("old")?.updatedAt).toBe(oldClosedAt);
				expect(store.getLane("recent")?.updatedAt).toBe(recentClosedAt);
				// Only the recent lane is a sample, with its true 20-minute duration: the 60-day-old lane
				// does not re-enter the window with an inflated 60-day duration.
				expect(store.laneDurationSamples()).toEqual([20 * MIN]);
			} finally {
				store.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the rework card shows the range only when a typical duration is known", () => {
		const lane = {
			name: "l",
			title: "제목",
			threadRef: "1:2",
			originKey: "o",
			cwd: "/c",
			sessionDir: "/s",
			status: "working",
			history: [],
			meta: { startedAt: NOW, lastProgressAt: NOW, steerSeq: 0 },
			createdAt: NOW,
			updatedAt: NOW,
		} as LaneRow;
		const without = buildLaneOutcomeCard(lane, { kind: "rework", reason: "다시 엽니다" });
		expect(without.text).not.toContain("보통");
		const withEta = buildLaneOutcomeCard(lane, {
			kind: "rework",
			reason: "다시 엽니다",
			typical: { medianMs: 50 * MIN, p90Ms: 90 * MIN },
		});
		expect(withEta.text).toContain("보통 50~90분");
	});
});
