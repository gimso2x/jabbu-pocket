import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatOriginKey } from "../src/core/origin-key";
import { buildRecallBlock } from "../src/core/recall";
import { buildSnapshot } from "../src/dashboard/snapshot";
import { createLogger } from "../src/log";
import { nextFireOf, openMonitorLedger } from "../src/monitors/ledger";
import { parseMonitorSpec } from "../src/monitors/spec";
import { buildMonitorTools } from "../src/monitors/tools";
import { redact } from "../src/redact";
import { buildFloorsPrompt, FLOORS_DYNAMIC_HEADING } from "../src/safety/prompt";
import { formatLocal, localDay, localIso, offsetLabel } from "../src/time";
import { ledgerDay } from "../src/turn/cost-cap";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";

const at = (iso: string): number => Date.parse(iso);

describe("localDay", () => {
	test("Asia/Seoul gives the old fixed +9h day key across midnight", () => {
		expect(localDay(at("2026-11-11T15:00:00Z"), "Asia/Seoul")).toBe("20261112");
		expect(localDay(at("2026-11-11T14:59:59Z"), "Asia/Seoul")).toBe("20261111");
	});

	test("America/New_York changes at New York midnight, also on the DST-end day 2026-11-01", () => {
		// EDT (-04:00) midnight that starts Nov 1.
		expect(localDay(at("2026-11-01T03:59:59Z"), "America/New_York")).toBe("20261031");
		expect(localDay(at("2026-11-01T04:00:00Z"), "America/New_York")).toBe("20261101");
		// Clocks fall back at 06:00Z; the next midnight is EST (-05:00) = 05:00Z on Nov 2.
		expect(localDay(at("2026-11-02T04:59:59Z"), "America/New_York")).toBe("20261101");
		expect(localDay(at("2026-11-02T05:00:00Z"), "America/New_York")).toBe("20261102");
	});
});

describe("localIso / offsetLabel / formatLocal", () => {
	test("carry the zone's offset in force at the instant", () => {
		expect(localIso(at("2026-10-26T06:04:05.900Z"), "Asia/Seoul")).toBe("2026-10-26T15:04:05+09:00");
		expect(localIso(at("2026-11-12T00:00:00Z"), "America/New_York")).toBe("2026-11-11T19:00:00-05:00");
		expect(localIso(at("2026-07-01T12:00:00Z"), "America/New_York")).toBe("2026-07-01T08:00:00-04:00");
		expect(offsetLabel(at("2026-11-12T00:00:00Z"), "America/New_York")).toBe("-05:00");
		expect(offsetLabel(at("2026-11-12T00:00:00Z"), "Asia/Kolkata")).toBe("+05:30");
		expect(offsetLabel(at("2026-11-12T00:00:00Z"), "UTC")).toBe("+00:00");
		expect(formatLocal(at("2026-11-12T00:00:00Z"), "Asia/Seoul")).toBe("2026-11-12 09:00:00");
	});
});

describe("timezone-config", () => {
	const NY = "America/New_York";
	/** 2026-11-12T00:00:00Z: 2026-11-11 19:00 in New York (EST, -05:00), 09:00 on the 12th in Seoul. */
	const T = Date.parse("2026-11-12T00:00:00Z");

	let home: string;
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-tz-"));
		mkdirSync(join(home, "scripts"));
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	describe("AC-2: the daily cost ledger day follows config.timezone", () => {
		test("New York: the key changes at New York midnight, also across the DST end on 2026-11-01", () => {
			expect(ledgerDay(Date.parse("2026-11-01T03:59:59Z"), NY)).toBe("20261031");
			expect(ledgerDay(Date.parse("2026-11-01T04:00:00Z"), NY)).toBe("20261101");
			expect(ledgerDay(Date.parse("2026-11-02T04:59:59Z"), NY)).toBe("20261101");
			expect(ledgerDay(Date.parse("2026-11-02T05:00:00Z"), NY)).toBe("20261102");
		});

		test("Asia/Seoul: the same keys the old fixed +9h day gave", () => {
			expect(ledgerDay(Date.parse("2026-11-11T15:00:00Z"), "Asia/Seoul")).toBe("20261112");
			expect(ledgerDay(Date.parse("2026-11-11T14:59:59Z"), "Asia/Seoul")).toBe("20261111");
		});
	});

	describe("AC-3: a monitor without a zone takes config.timezone at registration", () => {
		for (const [zone, expectedNext] of [
			["UTC", "2026-11-12T09:00:00.000Z"],
			["Asia/Seoul", "2026-11-13T00:00:00.000Z"],
		] as const) {
			test(`cron without timezone under ${zone}: stored zone and next fire in it`, () => {
				const ledger = openMonitorLedger(join(home, "jabbu.db"), { now: () => T });
				try {
					const spec = parseMonitorSpec(
						{ name: "daily", trigger: { kind: "cron", schedule: "0 9 * * *" }, instruction: "x" },
						{ scriptsRoot: join(home, "scripts"), defaultTimezone: zone },
					);
					const row = ledger.addMonitor(spec);
					expect(row.trigger).toEqual({ kind: "cron", schedule: "0 9 * * *", timezone: zone });
					expect(new Date(nextFireOf(row) ?? 0).toISOString()).toBe(expectedNext);
				} finally {
					ledger.close();
				}
			});
		}

		test("an `at` without an offset is wall-clock time in config.timezone", () => {
			const spec = parseMonitorSpec(
				{ name: "once", trigger: { kind: "at", at: "2026-11-20T09:00" }, instruction: "x" },
				{ scriptsRoot: join(home, "scripts"), defaultTimezone: NY },
			);
			expect(spec.trigger).toEqual({ kind: "at", at: "2026-11-20T14:00:00.000Z" });
		});
	});

	describe("AC-4: written times carry the configured zone's offset (America/New_York)", () => {
		test("recall dates", () => {
			const result = buildRecallBlock({
				text: "지난번에 얘기한 grafana 대시보드 설정 기억나?",
				candidates: () => [
					{
						kind: "inbound",
						originKey: "discord/dm/200000000000000001",
						threadRef: "200000000000000001:400000000000000001",
						createdAt: T,
						text: "grafana 대시보드 설정 손봐줘",
						opRef: null,
					},
				],
				freshSession: true,
				channel: "200000000000000001",
				timezone: NY,
			});
			expect(result.block).toContain("- 2026-11-11 19:00 오너");
		});

		test("dashboard snapshot generatedAt", async () => {
			const snapshot = await buildSnapshot(
				stubSnapshotDeps({
					homeDir: home,
					repoDir: home,
					timezone: NY,
					now: () => T,
				}),
			);
			expect(snapshot.generatedAt).toBe("2026-11-11T19:00:00-05:00");
			expect(snapshot.timezone).toBe(NY);
		});
	});

	describe("AC-6: prompt and tool texts name config.timezone and its offset", () => {
		const persona = chatOriginKey({ platform: "discord", kind: "dm", conversationId: "200000000000000001" });

		test("monitor tool descriptions", () => {
			const ledger = openMonitorLedger(join(home, "jabbu.db"), { now: () => T });
			try {
				const tools = buildMonitorTools({
					originKey: persona,
					ledger,
					scriptsRoot: join(home, "scripts"),
					timezone: NY,
					now: () => T,
					log: createLogger({ sink: () => undefined, clock: { now: () => T }, redact }),
				});
				const text = JSON.stringify(tools.map((tool) => [tool.description, tool.parameters]));
				expect(text).toContain("<ISO time, America/New_York (now -05:00) unless an offset is given>");
				expect(text).toContain("timezone?:<default America/New_York>");
				expect(text).toContain("e.g. 2026-10-19T15:04:00-05:00");
				expect(text).toContain("next fire time (America/New_York)");
				expect(text).not.toContain("Asia/Seoul");
			} finally {
				ledger.close();
			}
		});

		test("floors MONITOR line of a persona session", () => {
			const floors = buildFloorsPrompt("/home/x/.jabbu/secrets", persona, false, false, {
				timezone: { name: NY, offset: "-05:00" },
			});
			// The static line names the zone; the offset daylight saving moves sits in the dynamic block (I25).
			expect(floors).toContain("America/New_York ISO(오프셋 포함)");
			expect(floors.slice(floors.indexOf(FLOORS_DYNAMIC_HEADING))).toContain("-05:00(America/New_York)");
		});
	});
});
