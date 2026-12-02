import { describe, test } from "bun:test";
import * as fc from "fast-check";
import { type CronSchedule, nextFire, parseCron, wallClock } from "../src/monitors/cron";
import { assertProp } from "./helpers/prop";

const MINUTE = 60_000;
const zones = [
	"UTC",
	"Asia/Seoul",
	"America/New_York",
	"Europe/London",
	"Australia/Lord_Howe",
	"Asia/Kolkata",
	"America/Sao_Paulo",
];
const zoneArb = fc.constantFrom(...zones);

const field = (min: number, max: number): fc.Arbitrary<string> =>
	fc.oneof(
		fc.constant("*"),
		fc.integer({ min, max }).map(String),
		fc.integer({ min: 2, max: 12 }).map((step) => `*/${step}`),
		fc.uniqueArray(fc.integer({ min, max }), { minLength: 2, maxLength: 4 }).map((v) => v.join(",")),
	);
const cronArb = fc
	.tuple(field(0, 59), field(0, 23), field(1, 28), field(1, 12), field(0, 6))
	.map((fields) => parseCron(fields.join(" ")));
// 2020-01-01 .. 2035-01-01, every millisecond possible (mid-minute instants included).
const afterArb = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) });

function matches(cron: CronSchedule, zone: string, ms: number): boolean {
	const w = wallClock(ms, zone);
	const dom = cron.daysOfMonth.has(w.day);
	const dow = cron.daysOfWeek.has(w.weekday);
	const day = cron.domWild || cron.dowWild ? dom && dow : dom || dow;
	return cron.months.has(w.month) && day && cron.hours.has(w.hour) && cron.minutes.has(w.minute);
}

describe("nextFire properties", () => {
	test("the next fire is a whole minute strictly after the base, matches the schedule and is deterministic", () => {
		assertProp(
			fc.property(cronArb, zoneArb, afterArb, (cron, zone, after) => {
				const next = nextFire(cron, zone, after);
				if (next === undefined) return;
				if (!(next > after)) throw new Error(`${next} <= ${after}`);
				if (next % MINUTE !== 0) throw new Error(`${next} is not a whole minute`);
				if (!matches(cron, zone, next))
					throw new Error(`${new Date(next).toISOString()} does not match ${cron.source}`);
				if (nextFire(cron, zone, after) !== next) throw new Error("same input, different answer");
			}),
		);
	});

	test("no matching minute is skipped between the base and the next fire", () => {
		assertProp(
			fc.property(cronArb, zoneArb, afterArb, (cron, zone, after) => {
				const next = nextFire(cron, zone, after);
				if (next === undefined || next - after > 6 * 60 * MINUTE) return;
				for (let t = (Math.floor(after / MINUTE) + 1) * MINUTE; t < next; t += MINUTE) {
					if (matches(cron, zone, t))
						throw new Error(`${new Date(t).toISOString()} matches ${cron.source} but was skipped`);
				}
			}),
			150,
		);
	});

	test("a later base never gives an earlier fire, and chained calls increase strictly", () => {
		assertProp(
			fc.property(
				cronArb,
				zoneArb,
				afterArb,
				fc.integer({ min: 0, max: 7 * 24 * 60 * MINUTE }),
				(cron, zone, after, gap) => {
					const a = nextFire(cron, zone, after);
					const b = nextFire(cron, zone, after + gap);
					if (a !== undefined && b !== undefined && b < a) throw new Error(`monotonic: ${b} < ${a}`);
					let at = after;
					for (let i = 0; i < 5; i += 1) {
						const next = nextFire(cron, zone, at);
						if (next === undefined) return;
						if (!(next > at)) throw new Error(`chain stalled at ${at}`);
						at = next;
					}
				},
			),
			150,
		);
	});
});
