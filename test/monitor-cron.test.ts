import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import { laneOriginKey, monitorOrigin } from "../src/core/origin-prefixes";
import {
	assertTimezone,
	CronError,
	countFiresBetween,
	firesBetween,
	nextFire,
	parseCron,
	wallClock,
} from "../src/cron";
import { renderStatusText } from "../src/daemon/status-render";
import { createLogger } from "../src/log";
import { type MonitorLedger, openMonitorLedger } from "../src/monitors/ledger";
import { buildMonitorTools } from "../src/monitors/tools";
import { zonedToUtc } from "../src/monitors/zoned-time";
import { readStatusFromDb, summarizeMonitors } from "../src/ops/status";
import { redact } from "../src/redact";
import { buildFloorsPrompt } from "../src/safety/prompt";
import { formatLocal } from "../src/time";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import {
	CHANNEL,
	discordBinding,
	makeHome,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { ROOMY_STATFS, testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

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

	test("a field starting with `*` (also `*/N`) makes it AND, like Vixie cron", () => {
		// Odd days that are Mondays (5, 19), not odd days or Mondays.
		expect(days("0 0 */2 * 1")).toEqual([5, 19]);
		// The 15th (a Thursday) when it is Sun/Tue/Thu/Sat.
		expect(days("0 0 15 * */2")).toEqual([15]);
		// Odd days that fall on Sun/Tue/Thu/Sat (the 1st, a Thursday, is the exclusive window start).
		expect(days("0 0 */2 * */2")).toEqual([3, 11, 13, 15, 17, 25, 27, 29, 31]);
		// A leading `*` decides it for a list too; a `*` later in the list does not (then it is OR, Monday the 12th fires).
		expect(days("0 0 */2,4 * 1")).toEqual([5, 19]);
		expect(days("0 0 4,*/2 * 1")).toContain(12);
		// Feb 29 on a Sunday is next in 2032, past the five-year search: it never fires, so registration refuses it.
		expect(nextFire(parseCron("0 0 29 2 */7"), "UTC", utc("2026-12-16T00:00:00Z"))).toBeUndefined();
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

describe.skipIf(process.platform === "win32")("monitor-tools", () => {
	const ORIGIN = `discord/dm/${OWNER_DM}`;
	const CHANNEL_ORIGIN = `discord/ch/${CHANNEL}`;
	/** 2026-10-19 06:00:00 UTC = 15:00 in Asia/Seoul. */
	const NOW = Date.parse("2026-10-19T06:00:00Z");
	const log = createLogger({ sink: () => undefined, clock: { now: () => NOW }, redact });

	let home: TestHome;
	let ledger: MonitorLedger;

	beforeEach(() => {
		home = makeHome("jabbu-monitor-tools-");
		mkdirSync(join(home.dir, "scripts"));
		ledger = openMonitorLedger(join(home.dir, "jabbu.db"), { now: () => NOW });
	});

	afterEach(() => {
		ledger.close();
		home.remove();
	});

	function tools(originKey = ORIGIN) {
		const built = buildMonitorTools({
			timezone: "Asia/Seoul",
			originKey,
			ledger,
			scriptsRoot: join(home.dir, "scripts"),
			log,
		});
		const get = (name: string) => {
			const tool = built.find((candidate) => candidate.name === name);
			if (!tool) throw new Error(`tool missing: ${name}`);
			return (params: Record<string, unknown>) => tool.execute(params, { signal: new AbortController().signal });
		};
		return {
			built,
			add: get("jabbu_monitor_add"),
			list: get("jabbu_monitor_list"),
			remove: get("jabbu_monitor_remove"),
		};
	}

	function tools2() {
		const built = buildMonitorTools({
			timezone: "Asia/Seoul",
			originKey: ORIGIN,
			ledger,
			scriptsRoot: join(home.dir, "scripts"),
			workspaceDir: home.config.workspaceDir,
			log,
		});
		const get = (name: string) => {
			const tool = built.find((candidate) => candidate.name === name);
			if (!tool) throw new Error(`tool missing: ${name}`);
			return (params: Record<string, unknown>) => tool.execute(params, { signal: new AbortController().signal });
		};
		return { add: get("jabbu_monitor_add"), list: get("jabbu_monitor_list") };
	}

	const AT = { kind: "at", at: "2026-10-19T15:05:00+09:00" };

	describe("jabbu_monitor_add / list / remove", () => {
		test("add stores the monitor and returns the id with the next fire in Asia/Seoul", async () => {
			const { add } = tools();
			const result = await add({ name: "reminder", trigger: AT, instruction: "알려줘" });
			const [row] = ledger.listMonitors();
			expect(row).toMatchObject({ name: "reminder", overlap: "queue", enabled: true });
			expect(row?.trigger).toEqual({ kind: "at", at: "2026-10-19T06:05:00.000Z" });
			expect(result).toContain(row?.id ?? "?");
			expect(result).toContain("2026-10-19 15:05:00 Asia/Seoul");
		});

		test("an at without an offset is Seoul wall-clock time; a JSON-text trigger is accepted", async () => {
			const { add } = tools();
			await add({
				name: "local",
				trigger: JSON.stringify({ kind: "at", at: "2026-10-19T16:00:00" }),
				instruction: "x",
			});
			expect(ledger.getMonitor("local")?.trigger).toEqual({ kind: "at", at: "2026-10-19T07:00:00.000Z" });
		});

		test("validation errors are thrown and nothing is stored", async () => {
			const { add } = tools();
			const outside = join(home.dir, "outside.sh");
			writeFileSync(outside, "#!/bin/sh\n");
			chmodSync(outside, 0o755);
			const bad: Array<[Record<string, unknown>, RegExp]> = [
				[{ name: "a", trigger: { kind: "cron", schedule: "61 * * * *" }, instruction: "x" }, /trigger/],
				[{ name: "a", trigger: { kind: "nope" }, instruction: "x" }, /trigger\.kind/],
				[{ name: "a", trigger: AT, instruction: "x".repeat(4001) }, /4000/],
				[{ name: "a", trigger: AT, instruction: "" }, /instruction/],
				[{ name: "a", trigger: AT, instruction: "x", overlap: "maybe" }, /overlap/],
				[{ name: "a", trigger: "{not json", instruction: "x" }, /trigger must be an object/],
				[
					{ name: "a", trigger: { kind: "script", command: [outside], intervalMs: 60_000 }, instruction: "x" },
					/scripts/i,
				],
				[
					{ name: "a", trigger: { kind: "script", command: ["x.sh"], intervalMs: 1000 }, instruction: "x" },
					/intervalMs/,
				],
			];
			for (const [params, message] of bad) await expect(add(params)).rejects.toThrow(message);
			expect(ledger.listMonitors()).toEqual([]);
		});

		test("a script under <home>/scripts is accepted; a duplicate name is refused", async () => {
			const { add } = tools();
			const script = join(home.dir, "scripts", "check.sh");
			writeFileSync(script, "#!/bin/sh\nexit 0\n");
			chmodSync(script, 0o755);
			await add({
				name: "watch",
				trigger: { kind: "script", command: [script], intervalMs: 60_000 },
				instruction: "x",
			});
			expect(ledger.getMonitor("watch")?.trigger.kind).toBe("script");
			await expect(add({ name: "watch", trigger: AT, instruction: "x" })).rejects.toThrow(/already exists/);
			expect(ledger.listMonitors()).toHaveLength(1);
		});

		test("deliver: add stores verbatim for a script and list shows each monitor's deliver mode", async () => {
			const { add, list } = tools();
			const script = join(home.dir, "scripts", "relay.sh");
			writeFileSync(script, "#!/bin/sh\nexit 0\n");
			chmodSync(script, 0o755);
			await add({
				name: "relay",
				trigger: { kind: "script", command: [script], intervalMs: 60_000 },
				instruction: "x",
				deliver: "verbatim",
			});
			await add({ name: "one", trigger: AT, instruction: "x" });
			// Both rows share the fixed clock's created_at, so list order falls back to the random id.
			expect(
				ledger
					.listMonitors()
					.map((row) => [row.name, row.deliver])
					.sort(),
			).toEqual([
				["one", "turn"],
				["relay", "verbatim"],
			]);
			const lines = (await list({})).split("\n");
			expect(lines.find((line) => line.includes('"relay"'))).toContain(" deliver=verbatim ");
			expect(lines.find((line) => line.includes('"one"'))).toContain(" deliver=turn ");
			await expect(add({ name: "bad", trigger: AT, instruction: "x", deliver: "verbatim" })).rejects.toThrow(
				/script trigger/,
			);
		});

		test("add takes a cron command with timeoutMs and deliver verbatim; list shows the command", async () => {
			const { add, list } = tools();
			const script = join(home.dir, "scripts", "brief.sh");
			writeFileSync(script, "#!/bin/sh\necho brief\n");
			chmodSync(script, 0o755);
			const cron = { kind: "cron" as const, schedule: "0 8 * * *", command: [script], timeoutMs: 900_000 };
			await expect(add({ name: "turned", trigger: cron, instruction: "x" })).rejects.toThrow(
				/needs deliver "verbatim"/,
			);
			await add({ name: "brief", trigger: cron, instruction: "x", deliver: "verbatim" });
			const row = ledger.getMonitor("brief");
			expect([row?.trigger, row?.deliver]).toEqual([{ ...cron, timezone: "Asia/Seoul" }, "verbatim"]);
			const line = (await list({})).split("\n").find((text) => text.includes('"brief"'));
			expect(line).toContain(`[cron "0 8 * * *" Asia/Seoul command=${script} timeout=900s]`);
			expect(line).toContain(" deliver=verbatim ");
		});

		test("add accepts enabled: false — the schema declares what parseMonitorSpec accepts", async () => {
			const { add, built } = tools();
			const addTool = built.find((tool) => tool.name === "jabbu_monitor_add");
			expect(Object.keys((addTool?.parameters.properties ?? {}) as Record<string, unknown>)).toContain("enabled");
			await add({ name: "off", trigger: AT, instruction: "x", enabled: false });
			expect(ledger.getMonitor("off")?.enabled).toBe(false);
		});

		test("add refuses a cron schedule that never fires (r55 operator F1)", async () => {
			const { add } = tools();
			await expect(
				add({ name: "never", trigger: { kind: "cron", schedule: "0 0 31 2 *" }, instruction: "x" }),
			).rejects.toThrow(/never fires/);
			expect(ledger.getMonitor("never")).toBeUndefined();
		});

		test("round 44 F4: the schema declares trigger.suppressUnchanged and the tool stores it", async () => {
			const { add, built } = tools();
			const addTool = built.find((tool) => tool.name === "jabbu_monitor_add");
			if (!addTool) throw new Error("tool missing: jabbu_monitor_add");
			const triggerProps = (addTool.parameters.properties as Record<string, { properties?: Record<string, unknown> }>)
				.trigger?.properties;
			expect(Object.keys(triggerProps ?? {})).toContain("suppressUnchanged");
			const script = join(home.dir, "scripts", "check.sh");
			writeFileSync(script, "#!/bin/sh\nexit 0\n");
			chmodSync(script, 0o755);
			await add({
				name: "quiet",
				trigger: { kind: "script", command: [script], intervalMs: 60_000, suppressUnchanged: true },
				instruction: "x",
			});
			expect(ledger.getMonitor("quiet")?.trigger).toEqual({
				kind: "script",
				command: [script],
				intervalMs: 60_000,
				fire: "edge",
				once: false,
				suppressUnchanged: true,
			});
		});

		test("round 44 F2: registering past 100 monitors is refused and the list shows at most 100", async () => {
			const { add, list } = tools();
			for (let i = 0; i < 100; i += 1) {
				ledger.addMonitor({
					name: `cap-${i}`,
					trigger: { kind: "at", at: "2026-10-19T06:05:00.000Z" },
					instruction: "x",
					overlap: "queue",
					enabled: true,
				});
			}
			await expect(add({ name: "one-too-many", trigger: AT, instruction: "x" })).rejects.toThrow(
				/monitors are capped at 100; remove one first/,
			);
			expect(ledger.listMonitors()).toHaveLength(100);
			const text = await list({});
			expect(text.split("\n")).toHaveLength(100);
			expect(text).not.toContain("more monitor");
		});

		test("round 44 F2: a ledger already past the cap lists the first 100 with a remainder line", async () => {
			const { list } = tools();
			// Seeded by raw SQL: the cap in addMonitor refuses the 101st row, so a pre-cap ledger is the only way here.
			const raw = new Database(join(home.dir, "jabbu.db"));
			try {
				const insert = raw.query(
					"INSERT INTO monitors (id, name, trigger_json, instruction, overlap, enabled, deliver, cursor_at, created_at, updated_at) VALUES (?, ?, ?, 'x', 'queue', 1, 'turn', ?, ?, ?)",
				);
				for (let i = 0; i < 101; i += 1) {
					insert.run(`seed-${i}`, `seed-${i}`, '{"kind":"at","at":"2026-10-19T06:05:00.000Z"}', NOW, NOW, NOW);
				}
			} finally {
				raw.close();
			}
			expect(ledger.listMonitors()).toHaveLength(101);
			const text = await list({});
			const lines = text.split("\n");
			expect(lines).toHaveLength(101);
			expect(lines[100]).toBe("...and 1 more monitor(s)");
			expect(text).toContain('"seed-0"');
		});

		test("list shows each monitor with its next fire; remove works by id or by name", async () => {
			const { add, list, remove } = tools();
			expect(await list({})).toBe("no monitors");
			await add({ name: "one", trigger: AT, instruction: "x" });
			await add({ name: "daily", trigger: { kind: "cron", schedule: "0 9 * * *" }, instruction: "y" });
			const script = join(home.dir, "scripts", "check.sh");
			writeFileSync(script, "#!/bin/sh\nexit 0\n");
			chmodSync(script, 0o755);
			await add({
				name: "watch",
				trigger: { kind: "script", command: [script], intervalMs: 60_000 },
				instruction: "x",
				channel: CHANNEL,
				model: "provider/model",
				thinking: "off",
			});
			const text = await list({});
			expect(text).toContain('"one"');
			// The tool renders an `at` trigger as Asia/Seoul wall clock, like its `next=`.
			expect(text).toContain('"one" [at 2026-10-19 15:05:00 Asia/Seoul]');
			// Shared rendering rule (monitors/ledger describeMonitorTrigger): a script trigger shows its last check state,
			// and pinned options join with the tool's single-space separator.
			expect(text).toContain(`[script ${script} every 60s fire=edge state=-]`);
			expect(text).toContain(`channel=${CHANNEL} model=provider/model thinking=off`);
			expect(text).toContain("next=2026-10-19 15:05:00 Asia/Seoul");
			expect(text).toContain("next=2026-10-20 09:00:00 Asia/Seoul");

			const id = ledger.getMonitor("one")?.id ?? "?";
			expect(await remove({ id })).toContain("removed");
			expect(await remove({ name: "daily" })).toContain("removed");
			expect(ledger.listMonitors()).toHaveLength(1);
			await expect(remove({ name: "daily" })).rejects.toThrow(/not found/);
			await expect(remove({})).rejects.toThrow(/required/);
		});

		test("remove with both id and name refuses when they disagree; agreeing both still removes", async () => {
			const { add, remove } = tools();
			await add({ name: "alpha", trigger: AT, instruction: "x" });
			await add({ name: "beta", trigger: AT, instruction: "y" });
			const id = ledger.getMonitor("alpha")?.id ?? "?";
			await expect(remove({ id, name: "beta" })).rejects.toThrow(/id and name disagree/);
			expect(ledger.listMonitors()).toHaveLength(2);
			expect(await remove({ id, name: "alpha" })).toContain("removed");
			expect(ledger.listMonitors()).toHaveLength(1);
		});

		test("round 35 F1: a wrong-typed id or name is a type error, not 'id or name is required'", async () => {
			const { remove } = tools();
			await expect(remove({ id: 123 })).rejects.toThrow("id must be a string");
			await expect(remove({ name: 123 })).rejects.toThrow("name must be a string");
		});
	});

	describe("who gets the tools", () => {
		test("monitor and lane origins (and non-DM origins) get none, so a monitor cannot register monitors", () => {
			expect(tools().built.map((tool) => tool.name)).toEqual([
				"jabbu_monitor_add",
				"jabbu_monitor_list",
				"jabbu_monitor_remove",
			]);
			for (const origin of [monitorOrigin("mabc12345"), laneOriginKey("work"), CHANNEL_ORIGIN]) {
				expect(
					buildMonitorTools({ timezone: "Asia/Seoul", originKey: origin, ledger, scriptsRoot: home.dir, log }),
				).toEqual([]);
			}
		});

		test("the daemon registers them for the owner DM only", async () => {
			const sessions = new FakeSessionStore();
			const daemon = testDaemon({
				config: home.config,
				channels: [discordBinding(new WaitingDiscordTransport())],
				log,
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			});
			await daemon.start();
			try {
				const names = (origin: string) => daemon.hostToolsFor(origin).map((tool) => tool.name);
				expect(names(ORIGIN)).toContain("jabbu_monitor_add");
				expect(names(monitorOrigin("mabc12345"))).not.toContain("jabbu_monitor_add");
				expect(names(laneOriginKey("work"))).not.toContain("jabbu_monitor_add");
			} finally {
				await daemon.stop();
			}
		});

		test("a Discord owner DM gets the monitor tools, a Discord thread and channel do not", async () => {
			const sessions = new FakeSessionStore();
			const discordDm = ORIGIN;
			const discordThread = `${CHANNEL_ORIGIN}/t/222222222222222222`;
			const daemon = testDaemon({
				config: home.config,
				channels: [discordBinding(new WaitingDiscordTransport())],
				log,
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			});
			await daemon.start();
			try {
				const names = (origin: string) => daemon.hostToolsFor(origin).map((tool) => tool.name);
				const monitorNames = ["jabbu_monitor_add", "jabbu_monitor_list", "jabbu_monitor_remove"];
				const base = ["jabbu_dispatch", "discord_send_file", "jabbu_request_approval"];
				// A server channel or thread can open a lane; the owner DM cannot without channels.discord.laneChannelId. Every Discord conversation also gets the lane board.
				const boardNames = ["jabbu_board_post", "jabbu_board_read"];
				// Every chat conversation of an omp bot also gets the first-run onboarding tool.
				expect(names(discordDm)).toEqual([
					...base,
					...monitorNames,
					...boardNames,
					"jabbu_request_secret",
					"jabbu_onboarding",
				]);
				for (const origin of [discordThread, CHANNEL_ORIGIN]) {
					expect(names(origin)).toEqual([
						...base,
						"jabbu_work_start",
						...boardNames,
						"jabbu_request_secret",
						"jabbu_onboarding",
					]);
				}
			} finally {
				await daemon.stop();
			}
		});

		test("the system prompt mentions the monitor tools for persona sessions only", () => {
			expect(buildFloorsPrompt("/s", ORIGIN)).toContain("jabbu_monitor_add");
			expect(buildFloorsPrompt("/s", `${CHANNEL_ORIGIN}/t/222222222222222222`)).not.toContain("jabbu_monitor_add");
			expect(buildFloorsPrompt("/s", monitorOrigin("mabc12345"))).not.toContain("jabbu_monitor_add");
			expect(buildFloorsPrompt("/s")).not.toContain("jabbu_monitor_add");
		});
	});

	describe("status shows log health", () => {
		test("the read-only report carries the live log file and renders its line", () => {
			const dbPath = join(home.dir, "logs.db");
			const store = openBotStore(dbPath, { now: () => NOW }, "Asia/Seoul");
			try {
				store.ensureOrigin(ORIGIN, "/s/dm");
			} finally {
				store.close();
			}
			const noLog = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS);
			expect(noLog.log).toBeUndefined();
			const dir = join(home.dir, "logs");
			mkdirSync(dir);
			writeFileSync(join(dir, "jabbu.log"), "x".repeat(10));
			const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS);
			expect(report.log).toEqual({ path: join(dir, "jabbu.log"), sizeBytes: 10, writable: true, rotated: 0 });
			expect(renderStatusText(report)).toContain(`로그 ${join(dir, "jabbu.log")} 10바이트 · 회전 0개 · 쓰기 가능`);
		});
	});

	describe("status groups thread sessions", () => {
		test("thread origins collapse into one `<channel> × N스레드` line; DM and channel origins stay listed", () => {
			const dbPath = join(home.dir, "threads.db");
			const store = openBotStore(dbPath, { now: () => NOW }, "Asia/Seoul");
			try {
				store.ensureOrigin(ORIGIN, "/s/dm");
				store.ensureOrigin(CHANNEL_ORIGIN, "/s/ch");
				store.ensureOrigin(`${CHANNEL_ORIGIN}/t/1001`, "/s/t1");
				store.ensureOrigin(`${CHANNEL_ORIGIN}/t/2002`, "/s/t2");
			} finally {
				store.close();
			}
			const text = renderStatusText(
				readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS),
			);
			expect(text).toContain("origin 4개");
			expect(text).toContain(`• ${ORIGIN} epoch=1`);
			expect(text).toContain(`• ${CHANNEL_ORIGIN} epoch=1`);
			expect(text).toContain(`• ${CHANNEL_ORIGIN} × 2스레드`);
			// No per-thread line leaks into the human-readable list.
			expect(text).not.toContain(`${CHANNEL_ORIGIN}/t/`);
		});
	});

	describe("status shows monitors", () => {
		test("summarizeMonitors counts enabled monitors only and names the soonest enabled fire", async () => {
			const { add } = tools();
			expect(summarizeMonitors(ledger.listMonitors())).toEqual({ count: 0, next: null });
			await add({ name: "later", trigger: { kind: "at", at: "2026-10-19T18:00:00+09:00" }, instruction: "x" });
			await add({ name: "soon", trigger: AT, instruction: "x" });
			await add({
				name: "off",
				trigger: { kind: "at", at: "2026-10-19T15:01:00+09:00" },
				instruction: "x",
				enabled: false,
			});
			expect(summarizeMonitors(ledger.listMonitors())).toEqual({
				count: 2,
				next: { name: "soon", at: "2026-10-19T06:05:00.000Z" },
			});
		});

		test("the text and the read-only database report show count, name and Seoul time", async () => {
			const dbPath = join(home.dir, "full.db");
			const store = openBotStore(dbPath, { now: () => NOW }, "Asia/Seoul");
			try {
				const built = buildMonitorTools({
					timezone: "Asia/Seoul",
					originKey: ORIGIN,
					ledger: store.monitors,
					scriptsRoot: home.dir,
					log,
				});
				await built[0]?.execute(
					{ name: "soon", trigger: AT, instruction: "x" },
					{ signal: new AbortController().signal },
				);
			} finally {
				store.close();
			}
			const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS);
			expect(report.monitors).toEqual({ count: 1, next: { name: "soon", at: "2026-10-19T06:05:00.000Z" } });
			expect(renderStatusText(report)).toContain("모니터 1개 · 다음 발사 soon 2026-10-19 15:05:00 (Asia/Seoul)");
			expect(renderStatusText({ ...report, monitors: { count: 0, next: null } })).toContain("모니터 0개");
		});
	});

	describe("removed trigger kinds and procedureFiles through the tool", () => {
		test("the removed webhook and watcher kinds are refused and the tool schema lists only at, cron and script", async () => {
			const { add } = tools2();
			for (const kind of ["webhook", "watcher"]) {
				await expect(add({ name: kind, trigger: { kind }, instruction: "x" })).rejects.toThrow(
					'trigger.kind must be "cron", "at" or "script"',
				);
			}
			expect(ledger.listMonitors()).toEqual([]);
			const addTool = buildMonitorTools({
				timezone: "Asia/Seoul",
				originKey: ORIGIN,
				ledger,
				scriptsRoot: join(home.dir, "scripts"),
				log,
			}).find((candidate) => candidate.name === "jabbu_monitor_add");
			expect(JSON.stringify(addTool?.parameters)).not.toMatch(/webhook|watcher/);
			expect(addTool?.description).not.toMatch(/webhook|watcher/);
		});

		test("procedureFiles are stored for a workspace file and refused outside the workspace", async () => {
			const { add } = tools2();
			const inside = join(home.config.workspaceDir, "proc.md");
			writeFileSync(inside, "steps");
			await add({ name: "proc", trigger: AT, instruction: "x", procedureFiles: [inside] });
			expect(ledger.getMonitor("proc")?.procedureFiles).toEqual([inside]);
			const outside = join(home.dir, "outside.md");
			writeFileSync(outside, "x");
			await expect(add({ name: "bad", trigger: AT, instruction: "x", procedureFiles: [outside] })).rejects.toThrow(
				/must live under/,
			);
		});
	});
});
