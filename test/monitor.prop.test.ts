import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { type CronSchedule, nextFire, parseCron, wallClock } from "../src/cron";
import type { PortableContext } from "../src/monitors/portable";
import { parseMonitorSpec } from "../src/monitors/spec";
import { redact } from "../src/redact";
import { MONITOR_CHECK_ERROR_OP_PREFIX, MONITOR_NOTICE_OP_PREFIX, openStore } from "../src/store/db";
import { incidentSignature } from "../src/store/incidents";
import { OWNER_DM } from "./helpers/bot-home";
import { assertProp } from "./helpers/prop";

describe("monitor-notice-aggregate.prop", () => {
	const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
	// Two normalized errors per path: monitors assigned the same one must share exactly one notice.
	const TERMINAL_ERRORS = ["[turn failed] boom", "[turn failed] crash"];
	const CHECK_ERRORS = ["spawn EACCES", "spawn ENOENT"];

	/** A fresh store with an owner home; the caller owns the temp dir until `close` runs. */
	function setup() {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-monitor-notice-aggregate-prop-"));
		mkdirSync(join(dir, "scripts"));
		mkdirSync(join(dir, "workspace"));
		const ctx: PortableContext = {
			scriptsRoot: join(dir, "scripts"),
			workspaceDir: join(dir, "workspace"),
			defaultTimezone: "Asia/Seoul",
		};
		let now = 1_700_000_000_000;
		const dbPath = join(dir, "jabbu.db");
		const store = openStore({ path: dbPath, clock: { now: () => now }, timezone: "Asia/Seoul", redact });
		const raw = new Database(dbPath, { readonly: true, strict: true });
		store.ensureOrigin(DM_ORIGIN, "sess/e1");
		store.recordInbound({
			originKey: DM_ORIGIN,
			platformMessageId: `${OWNER_DM}:1`,
			textRef: "hi",
			threadRef: `${OWNER_DM}:1`,
		});
		const close = () => {
			store.close();
			raw.close();
			rmSync(dir, { recursive: true, force: true });
		};
		const advance = () => {
			now += 60_000;
		};
		const addMonitor = (name: string) =>
			store.monitors.addMonitor(
				parseMonitorSpec({ name, trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "check" }, ctx),
			);
		const incidents = (monitorId: string) =>
			raw
				.query("SELECT signature, status FROM monitor_incidents WHERE monitor_id = ? ORDER BY incident_id")
				.all(monitorId) as Array<{ signature: string; status: string }>;
		return { store, close, advance, addMonitor, incidents };
	}

	/** One notice per distinct error, naming exactly the monitors that failed on it, each with its own incident. */
	function checkAggregation(
		notices: Array<{ body: string }>,
		monitors: Array<{ id: string; name: string }>,
		errors: readonly string[],
		errorOf: (i: number) => string,
		signatureOf: (monitorId: string, error: string) => string,
		incidents: (monitorId: string) => Array<{ signature: string; status: string }>,
	): void {
		const distinct = [...new Set(monitors.map((_, i) => errorOf(i)))];
		expect(notices).toHaveLength(distinct.length);
		for (const error of distinct) {
			const named = monitors.filter((_, i) => errorOf(i) === error).map((m) => m.name);
			const notice = notices.find((n) => named.every((name) => n.body.includes(name)));
			if (notice === undefined) throw new Error(`no notice names ${named.join(", ")}`);
			expect(notice.body.split("\n")[0]).toBe(`⏰ ${named.join(", ")}`);
			if (named.length > 1) expect(notice.body).toContain(`영향받은 모니터 ${named.length}개`);
		}
		for (let i = 0; i < monitors.length; i++) {
			expect(incidents(monitors[i]?.id ?? "")).toEqual([
				{ signature: signatureOf(monitors[i]?.id ?? "", errorOf(i)), status: "alerted" },
			]);
		}
		expect(errors).toHaveLength(2);
	}

	describe("monitor notice aggregation (r61 F6, property)", () => {
		test("terminal failures coalesce into one notice per normalized error", () => {
			assertProp(
				fc.property(fc.array(fc.integer({ min: 0, max: 1 }), { minLength: 1, maxLength: 4 }), (errIndexes) => {
					const { store, close, advance, addMonitor, incidents } = setup();
					try {
						const monitors = errIndexes.map((_, i) => addMonitor(`m${i}`));
						for (let i = 0; i < monitors.length; i++) {
							advance();
							const event = store.monitors.admitManual(monitors[i]?.id ?? "", "p");
							store.monitors.markDispatched(event.eventId, `monitor:${monitors[i]?.id}:${event.eventId}:1`);
							store.failMonitorEvent(event.eventId, TERMINAL_ERRORS[errIndexes[i] ?? 0] ?? "", {
								retry: false,
							});
						}
						const notices = store.listDeliveries().filter((d) => d.opRef.startsWith(MONITOR_NOTICE_OP_PREFIX));
						checkAggregation(
							notices,
							monitors,
							TERMINAL_ERRORS,
							(i) => TERMINAL_ERRORS[errIndexes[i] ?? 0] ?? "",
							(monitorId, error) => incidentSignature(monitorId, error),
							incidents,
						);
					} finally {
						close();
					}
				}),
				10,
			);
		}, 15_000);

		test("check-error streaks coalesce into one notice per normalized error", () => {
			assertProp(
				fc.property(fc.array(fc.integer({ min: 0, max: 1 }), { minLength: 1, maxLength: 4 }), (errIndexes) => {
					const { store, close, advance, addMonitor, incidents } = setup();
					try {
						const monitors = errIndexes.map((_, i) => addMonitor(`m${i}`));
						for (let i = 0; i < monitors.length; i++) {
							for (let k = 0; k < 3; k++) {
								advance();
								store.monitors.recordCheckError(monitors[i]?.id ?? "", CHECK_ERRORS[errIndexes[i] ?? 0] ?? "");
							}
						}
						const notices = store.listDeliveries().filter((d) => d.opRef.startsWith(MONITOR_CHECK_ERROR_OP_PREFIX));
						checkAggregation(
							notices,
							monitors,
							CHECK_ERRORS,
							(i) => CHECK_ERRORS[errIndexes[i] ?? 0] ?? "",
							(monitorId, error) => incidentSignature(monitorId, `check_error: ${error}`),
							incidents,
						);
					} finally {
						close();
					}
				}),
				10,
			);
		}, 15_000);
	});
});

describe("monitor-schedule.prop", () => {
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
});
