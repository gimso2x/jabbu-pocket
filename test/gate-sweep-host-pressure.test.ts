import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { GateSweep } from "../src/daemon/daemon-sweeps";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { createLogger } from "../src/log";
import { STAMP_FILE } from "../src/ops/backup";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import { localDay } from "../src/time";
import { seedLedger } from "./helpers/gates-ledger";

/** `host_pressure` alerts and recovers through the ordinary gate path: open notice, recovery notice, incident resolved. */
describe("GateSweep host_pressure", () => {
	let home: string;
	let now: number;
	let load15: number;
	let store: Store;
	let notices: string[];
	let config: Record<string, unknown>;
	let sweep: GateSweep;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-handover-"));
		now = Date.now();
		load15 = 100;
		// A fresh backup stamp so only host_pressure opens on the first sweep (a missing stamp opens backup_age).
		mkdirSync(join(home, "backups"), { recursive: true });
		// The stamped file itself must exist: main's r31 F1 opens backup_age when the stamped file is gone.
		writeFileSync(join(home, "backups", "jabbu-x.db"), "x");
		writeFileSync(
			join(home, "backups", STAMP_FILE),
			`ts=${new Date(now).toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
		);
		const clock = { now: () => now };
		store = new Store({ path: ":memory:", clock, timezone: "UTC", redact });
		notices = [];
		config = {
			homeDir: home,
			channels: { discord: { alertChannelId: "alert-channel" } },
		};
		const options = {
			config: config as unknown as JabbuConfig,
			gateSweepMs: 1000,
			// The fake clock is wall and mono at once (r48 F1/F2): without this the sweep throttle would read
			// the real performance.now() and a fake-clock advance would not re-evaluate the gates.
			monoNow: () => now,
			hostLoad: {
				loadavg: () => [0, 0, load15],
				cpuCount: () => 4,
				meminfo: () => undefined,
				cgroup: () => undefined,
			},
			statfs: ROOMY_STATFS,
		} as unknown as DaemonOptions;
		const ctx = {
			options,
			clock,
			clockFormat: new Intl.DateTimeFormat("en-US", { timeZone: "UTC" }),
			log: createLogger({ sink: () => {}, clock, redact }),
			channels: {},
			adapters: new Map([
				[
					"discord",
					{
						postNotice: async (_channel: string, text: string) => {
							notices.push(text);
							return true;
						},
					},
				],
			]),
			frozen: () => undefined,
			store,
			router: undefined,
			lanes: undefined,
			broker: undefined,
			wikiNotes: undefined,
			taskGates: undefined,
			lander: undefined,
			checkRunner: undefined,
			remoteCheckRunner: undefined,
			taskSweeper: undefined,
			requestIdleSweep: () => {},
		} as unknown as DaemonContext;
		sweep = new GateSweep(ctx);
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const hostPressureRow = () =>
		(store as unknown as { db: Database }).db
			.query("SELECT status FROM alert_incidents WHERE scope = 'gate:host_pressure'")
			.get() as { status: string } | null;

	const costCapRow = () =>
		(store as unknown as { db: Database }).db
			.query("SELECT status FROM alert_incidents WHERE scope = 'gate:cost_cap'")
			.get() as { status: string } | null;

	const ledgerUnreadableRow = () =>
		(store as unknown as { db: Database }).db
			.query("SELECT status FROM alert_incidents WHERE scope = 'gate:ledger_unreadable'")
			.get() as { status: string } | null;

	test("an open gate alerts once, quiet repeats stay silent, and recovery posts one notice then resolves the incident", async () => {
		await sweep.sweep();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("게이트 host_pressure 열림");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(1);

		load15 = 0;
		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("게이트 host_pressure 회복");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		for (let i = 0; i < 2; i++) {
			now += 2000;
			await sweep.sweep();
		}
		expect(notices).toHaveLength(2);
		expect(hostPressureRow()).toMatchObject({ status: "resolved" });
	});

	test("a gate that stops being evaluated has its incident resolved silently, with no recovery DM", async () => {
		seedLedger(home, (db) => {
			db.run(
				"CREATE TABLE usage_daily (day TEXT NOT NULL, origin_key TEXT NOT NULL, cost REAL NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY(day, origin_key))",
			);
			db.run(
				"INSERT INTO usage_daily (day, origin_key, cost, calls) VALUES (?, 'discord/dm/200000000000000001', 12.5, 3)",
				[localDay(now, "UTC")],
			);
		});
		config.timezone = "UTC";
		config.costCap = { dailyUsd: 10 };
		await sweep.sweep();
		expect(notices.some((notice) => notice.includes("게이트 cost_cap 열림"))).toBe(true);
		expect(costCapRow()).toMatchObject({ status: "alerted" });

		// The owner removes the cap: the gate vanishes from the evaluation instead of closing.
		delete config.costCap;
		now += 2000;
		await sweep.sweep();
		expect(costCapRow()).toMatchObject({ status: "resolved" });
		expect(notices.some((notice) => notice.includes("게이트 cost_cap 회복"))).toBe(false);

		// A further sweep stays quiet: nothing re-alerts, nothing re-resolves.
		const noticeCount = notices.length;
		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(noticeCount);
		expect(costCapRow()).toMatchObject({ status: "resolved" });
	});

	test("a ledger_unreadable sweep keeps standing ledger-gate incidents and does not re-alert when the ledger returns", async () => {
		const seedCostCap = () => {
			seedLedger(home, (db) => {
				db.run(
					"CREATE TABLE usage_daily (day TEXT NOT NULL, origin_key TEXT NOT NULL, cost REAL NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY(day, origin_key))",
				);
				db.run(
					"INSERT INTO usage_daily (day, origin_key, cost, calls) VALUES (?, 'discord/dm/200000000000000001', 12.5, 3)",
					[localDay(now, "UTC")],
				);
			});
		};
		seedCostCap();
		config.timezone = "UTC";
		config.costCap = { dailyUsd: 10 };
		await sweep.sweep();
		expect(notices.some((notice) => notice.includes("게이트 cost_cap 열림"))).toBe(true);
		expect(costCapRow()).toMatchObject({ status: "alerted" });

		// The ledger turns unreadable mid-episode: the standing cost_cap incident must survive the sweep, with no recovery DM.
		writeFileSync(join(home, "jabbu.db"), "not a database at all\n".repeat(500));
		now += 2000;
		await sweep.sweep();
		expect(notices.some((notice) => notice.includes("게이트 ledger_unreadable 열림"))).toBe(true);
		expect(costCapRow()).toMatchObject({ status: "alerted" });
		expect(notices.some((notice) => notice.includes("게이트 cost_cap 회복"))).toBe(false);

		// The ledger returns with the cap still breached: no second open DM — the sweep kept the #gateStates entry, so
		// the standing incident re-arms instead of re-alerting; the ledger_unreadable incident resolves silently.
		rmSync(join(home, "jabbu.db"));
		seedCostCap();
		now += 2000;
		const beforeRestore = notices.length;
		await sweep.sweep();
		expect(notices).toHaveLength(beforeRestore);
		expect(costCapRow()).toMatchObject({ status: "alerted" });
		expect(ledgerUnreadableRow()).toMatchObject({ status: "resolved" });

		// Dropping the cap after the unreadable episode still resolves the incident (removal, not unreadability).
		delete config.costCap;
		now += 2000;
		await sweep.sweep();
		expect(costCapRow()).toMatchObject({ status: "resolved" });
		expect(notices.some((notice) => notice.includes("게이트 cost_cap 회복"))).toBe(false);
	});
});
