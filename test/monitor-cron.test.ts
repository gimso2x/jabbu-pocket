import { describe, expect, test } from "bun:test";
import {
	assertTimezone,
	CronError,
	countFiresBetween,
	firesBetween,
	nextFire,
	parseCron,
	wallClock,
} from "../src/monitors/cron";
import { zonedToUtc } from "../src/monitors/zoned-time";
import { formatLocal } from "../src/time";

const utc = (iso: string): number => Date.parse(iso);
const iso = (ms: number | undefined): string | undefined => (ms === undefined ? undefined : new Date(ms).toISOString());

describe("cron: Asia/Seoul (no DST)", () => {
	test("daily 09:30 KST is 00:30Z, then exactly 24h later", () => {
		const cron = parseCron("30 9 * * *");
		const first = nextFire(cron, "Asia/Seoul", utc("2026-03-10T00:00:00Z"));
		expect(iso(first)).toBe("2026-03-10T00:30:00.000Z");
		expect(iso(nextFire(cron, "Asia/Seoul", first as number))).toBe("2026-03-11T00:30:00.000Z");
	});

	test("strictly after the given instant, also mid-minute", () => {
		const cron = parseCron("* * * * *");
		expect(iso(nextFire(cron, "Asia/Seoul", utc("2026-03-10T00:00:00Z")))).toBe("2026-03-10T00:01:00.000Z");
		expect(iso(nextFire(cron, "Asia/Seoul", utc("2026-03-10T00:00:30Z")))).toBe("2026-03-10T00:01:00.000Z");
	});

	test("the same wall-clock time across the US DST change days stays 24h apart", () => {
		const cron = parseCron("0 0 * * *");
		const fires = firesBetween(cron, "Asia/Seoul", utc("2026-03-07T00:00:00Z"), utc("2026-03-11T00:00:00Z"), 10);
		const gaps = fires.slice(1).map((at, i) => at - (fires[i] as number));
		expect(gaps.length).toBeGreaterThan(0);
		for (const gap of gaps) expect(gap).toBe(24 * 3_600_000);
	});

	test("countFiresBetween counts past the firesBetween cap", () => {
		const cron = parseCron("* * * * *");
		const from = utc("2026-03-10T00:00:00Z");
		const to = utc("2026-03-10T02:00:00Z");
		expect(firesBetween(cron, "Asia/Seoul", from, to, 10)).toHaveLength(10);
		expect(countFiresBetween(cron, "Asia/Seoul", from, to)).toBe(120);
		expect(countFiresBetween(cron, "Asia/Seoul", to, to)).toBe(0);
	});

	test("countFiresBetween stops at the cap instead of walking a year-long gap", () => {
		const cron = parseCron("* * * * *");
		const from = utc("2025-03-10T00:00:00Z");
		// A year of minutely fires is ~527k `nextFire` calls (~2 s of blocked event loop); the count stops at 10k.
		expect(countFiresBetween(cron, "Asia/Seoul", from, utc("2026-03-10T00:00:00Z"))).toBe(10_000);
		// Below the cap the count stays exact: 48 h of minutely fires.
		expect(countFiresBetween(cron, "Asia/Seoul", from, utc("2025-03-12T00:00:00Z"))).toBe(2880);
	});

	test("formatLocal and zonedToUtc round-trip a Seoul wall clock", () => {
		const at = zonedToUtc({ year: 2026, month: 5, day: 4, hour: 9, minute: 15, second: 0, ms: 0 }, "Asia/Seoul");
		expect(iso(at)).toBe("2026-05-04T00:15:00.000Z");
		expect(formatLocal(at, "Asia/Seoul")).toBe("2026-05-04 09:15:00");
	});
});

describe("cron: America/New_York DST", () => {
	test("spring forward: a 02:30 wall time that does not exist on 2026-03-08 is skipped", () => {
		const cron = parseCron("30 2 * * *");
		const fires = firesBetween(
			cron,
			"America/New_York",
			utc("2026-03-06T12:00:00Z"),
			utc("2026-03-10T12:00:00Z"),
			10,
		).map(iso);
		expect(fires).toEqual([
			"2026-03-07T07:30:00.000Z", // 02:30 EST
			// 2026-03-08 02:30 never happens
			"2026-03-09T06:30:00.000Z", // 02:30 EDT
			"2026-03-10T06:30:00.000Z",
		]);
	});

	test("spring forward: 03:30 fires once on the change day", () => {
		const cron = parseCron("30 3 * * *");
		const fires = firesBetween(
			cron,
			"America/New_York",
			utc("2026-03-07T12:00:00Z"),
			utc("2026-03-08T12:00:00Z"),
			10,
		).map(iso);
		expect(fires).toEqual(["2026-03-08T07:30:00.000Z"]); // 03:30 EDT
	});

	test("fall back: 01:30 happens twice on 2026-11-01 and fires at both distinct instants", () => {
		const cron = parseCron("30 1 * * *");
		const fires = firesBetween(
			cron,
			"America/New_York",
			utc("2026-10-31T12:00:00Z"),
			utc("2026-11-02T12:00:00Z"),
			10,
		).map(iso);
		expect(fires).toEqual([
			"2026-11-01T05:30:00.000Z", // 01:30 EDT
			"2026-11-01T06:30:00.000Z", // 01:30 EST
			"2026-11-02T06:30:00.000Z",
		]);
	});

	test("spring forward: a weekly 00:30 right after the 23-hour day is not skipped", () => {
		const cron = parseCron("30 0 * * 1");
		// 2026-03-02 00:30 EST is a Monday slot; the next one sits just past the 2026-03-08 change day.
		expect(iso(nextFire(cron, "America/New_York", utc("2026-03-02T05:30:00Z")))).toBe("2026-03-09T04:30:00.000Z");
	});

	test("a zone whose local midnight does not exist still moves past the change day", () => {
		// Chile springs forward at 24:00 on 2026-09-05, so 2026-09-06 starts at 01:00.
		const cron = parseCron("0 12 * * 0");
		expect(
			formatLocal(nextFire(cron, "America/Santiago", utc("2026-08-31T12:00:00Z")) as number, "America/Santiago"),
		).toBe("2026-09-06 12:00:00");
	});

	test("an `at` wall time inside the spring-forward gap resolves to just after the gap", () => {
		const at = zonedToUtc({ year: 2026, month: 3, day: 8, hour: 2, minute: 30, second: 0, ms: 0 }, "America/New_York");
		expect(formatLocal(at, "America/New_York")).toMatch(/^2026-03-08 03:/);
		// The gap is 02:00→03:00, so 02:30 shifts forward by the hour to 03:30, not to the gap end 03:00.
		expect(iso(at)).toBe("2026-03-08T07:30:00.000Z");
	});

	test("a gap time in a 30-minute-shift zone resolves forward by the shift, not before the gap", () => {
		// Lord Howe springs forward 02:00→02:30 on 2025-10-05: 02:15 does not exist. The old fixed-point
		// iteration returned 15:15Z (wall 01:45, before the gap); the shift rule gives 02:45.
		const at = zonedToUtc(
			{ year: 2025, month: 10, day: 5, hour: 2, minute: 15, second: 0, ms: 0 },
			"Australia/Lord_Howe",
		);
		expect(iso(at)).toBe("2025-10-04T15:45:00.000Z");
		expect(formatLocal(at, "Australia/Lord_Howe")).toBe("2025-10-05 02:45:00");
		expect(
			iso(zonedToUtc({ year: 2025, month: 10, day: 5, hour: 2, minute: 0, second: 0, ms: 0 }, "Australia/Lord_Howe")),
		).toBe("2025-10-04T15:30:00.000Z");
	});

	test("a gap time in a whole-day skip resolves to the same wall time on the next existing day", () => {
		// Apia skipped 2011-12-30 entirely (dateline jump): noon on the skipped day is noon on Dec 31.
		const at = zonedToUtc({ year: 2011, month: 12, day: 30, hour: 12, minute: 0, second: 0, ms: 0 }, "Pacific/Apia");
		expect(iso(at)).toBe("2011-12-30T22:00:00.000Z");
		expect(formatLocal(at, "Pacific/Apia")).toBe("2011-12-31 12:00:00");
	});

	test("an ambiguous `at` wall time takes the earlier instant, also for a 30-minute repeat", () => {
		// Lord Howe falls back 02:00→01:30 on 2025-04-06, so 01:45 occurs twice; the old iteration took the second.
		const at = zonedToUtc(
			{ year: 2025, month: 4, day: 6, hour: 1, minute: 45, second: 0, ms: 0 },
			"Australia/Lord_Howe",
		);
		expect(iso(at)).toBe("2025-04-05T14:45:00.000Z");
		expect(formatLocal(at, "Australia/Lord_Howe")).toBe("2025-04-06 01:45:00");
		// The same earlier-instant rule for a 60-minute repeat (New York, first 01:30 is EDT).
		const ny = zonedToUtc({ year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0, ms: 0 }, "America/New_York");
		expect(iso(ny)).toBe("2026-11-01T05:30:00.000Z");
	});
});

describe("cron: day-of-month / day-of-week", () => {
	const days = (schedule: string): number[] =>
		firesBetween(parseCron(schedule), "UTC", utc("2026-10-01T00:00:00Z"), utc("2026-10-31T23:59:00Z"), 100).map((at) =>
			new Date(at).getUTCDate(),
		);

	test("both restricted: either one matches (OR)", () => {
		// 2026-10-15 is a Thursday; Mondays are 5, 12, 19, 26.
		expect(days("0 0 15 * 1")).toEqual([5, 12, 15, 19, 26]);
	});

	test("only day-of-month restricted", () => {
		expect(days("0 0 15 * *")).toEqual([15]);
	});

	test("only day-of-week restricted", () => {
		expect(days("0 0 * * 1")).toEqual([5, 12, 19, 26]);
	});

	test("7 means Sunday, names work", () => {
		expect(days("0 0 * * 7")).toEqual(days("0 0 * * sun"));
		expect(days("0 0 * * 7")).toEqual([4, 11, 18, 25]);
	});

	test("lists, ranges and steps", () => {
		const cron = parseCron("0,30 8-9 * * *");
		const fires = firesBetween(cron, "UTC", utc("2026-10-01T00:00:00Z"), utc("2026-10-01T23:59:00Z"), 10).map(iso);
		expect(fires).toEqual([
			"2026-10-01T08:00:00.000Z",
			"2026-10-01T08:30:00.000Z",
			"2026-10-01T09:00:00.000Z",
			"2026-10-01T09:30:00.000Z",
		]);
		const stepped = firesBetween(
			parseCron("*/20 * * * *"),
			"UTC",
			utc("2026-10-01T00:00:00Z"),
			utc("2026-10-01T01:00:00Z"),
			10,
		);
		expect(stepped).toHaveLength(3);
	});

	test("a schedule that never matches gives up", () => {
		expect(nextFire(parseCron("0 0 31 2 *"), "UTC", utc("2026-01-01T00:00:00Z"))).toBeUndefined();
	});

	test("the cap bounds firesBetween", () => {
		const fires = firesBetween(
			parseCron("* * * * *"),
			"UTC",
			utc("2026-10-01T00:00:00Z"),
			utc("2026-10-02T00:00:00Z"),
			5,
		);
		expect(fires).toHaveLength(5);
	});
});

describe("cron: parse errors", () => {
	test.each([
		["wrong field count", "* * * *"],
		["too many fields", "* * * * * *"],
		["minute out of range", "60 * * * *"],
		["hour out of range", "0 24 * * *"],
		["day of month zero", "0 0 0 * *"],
		["month 13", "0 0 1 13 *"],
		["day of week 8", "0 0 * * 8"],
		["zero step", "*/0 * * * *"],
		["backwards range", "5-1 * * * *"],
		["garbage token", "a * * * *"],
		["empty list item", "1,,2 * * * *"],
		["double step", "*/2/3 * * * *"],
		["empty string", ""],
	])("%s is rejected", (_label, source) => {
		expect(() => parseCron(source)).toThrow(CronError);
	});

	test("unknown time zone is rejected", () => {
		expect(() => assertTimezone("Mars/Olympus")).toThrow(CronError);
		expect(() => assertTimezone("Asia/Seoul")).not.toThrow();
	});
});

describe("cron: a jump inside the hour lands where a minute-by-minute walk does", () => {
	/** The reference: every minute after `after` judged on its own wall clock (day and month fields are `*`). */
	const walk = (source: string, zone: string, after: number): number | undefined => {
		const cron = parseCron(source);
		for (let t = (Math.floor(after / 60_000) + 1) * 60_000; t < after + 3 * 86_400_000; t += 60_000) {
			const w = wallClock(t, zone);
			if (cron.hours.has(w.hour) && cron.minutes.has(w.minute)) return t;
		}
		return undefined;
	};
	// Days a clock changes in 2026: by 30 minutes (Lord Howe), on a half-hour offset (St. John's), at 02:45 (Chatham).
	const days = ["2026-03-08", "2026-04-04", "2026-09-26", "2026-10-03", "2026-11-01"];
	test.each(["Australia/Lord_Howe", "America/St_Johns", "Pacific/Chatham", "Asia/Seoul"])("%s", (zone) => {
		for (const day of days) {
			const from = utc(`${day}T00:00:00Z`);
			for (let n = 0, at = from; at < from + 36 * 3_600_000; n += 1, at += 97 * 60_000) {
				// The hour-bound one walks up to a day in the reference, so it is asked at every sixth start only.
				const sources = ["2,47,50 * * * *", "29,31 * * * *", ...(n % 6 === 0 ? ["59 1-3 * * *"] : [])];
				for (const source of sources) {
					expect([source, at, nextFire(parseCron(source), zone, at)]).toEqual([source, at, walk(source, zone, at)]);
				}
			}
		}
	});

	// Caracas went from 02:30 to 03:00 on 2016-05-01 (07:00Z): the minute numbers break inside the hour, so a jump
	// from 02:10 by "50 minutes to :00" would land on 03:30 and skip the 03:00 fire.
	test("a half-hour shift inside the hour is walked, not jumped", () => {
		const from = utc("2016-05-01T05:00:00Z");
		for (let at = from; at < from + 4 * 3_600_000; at += 60_000) {
			for (const source of ["0 * * * *", "2,47,50 * * * *"]) {
				expect([source, at, nextFire(parseCron(source), "America/Caracas", at)]).toEqual([
					source,
					at,
					walk(source, "America/Caracas", at),
				]);
			}
		}
		expect(nextFire(parseCron("0 * * * *"), "America/Caracas", utc("2016-05-01T06:40:00Z"))).toBe(
			utc("2016-05-01T07:00:00Z"),
		);
	});
});
