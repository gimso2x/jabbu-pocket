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

/**
 * R32 F2: skipping `host_pressure` while `config.opsPanel` is set froze the gate's `#gateStates` entry and its
 * `gate:host_pressure` incident row — a hold alerted before the panel was enabled stayed `alerted` in the ledger
 * indefinitely, and disabling the panel later resumed from the frozen entry and posted a stale recovery DM.
 * The skip is now a handover: the state entry is dropped and the incident resolved, so a later un-skip starts from
 * a clean first observation (like the `closed_at_boot` path).
 */
describe("GateSweep host_pressure handover to the #ops panel", () => {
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

	const hostPressureRow = () => store.opsIncidents(5).recent.find((row) => row.scope === "gate:host_pressure");

	test("enabling opsPanel resolves the alerted incident and a later un-skip posts no stale recovery", async () => {
		// Pressure open with no panel: one open alert, incident alerted.
		await sweep.sweep();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("게이트 host_pressure 열림");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		// The panel takes over mid-lifetime (opsPanel is a live reload field): the skip hands the gate over.
		config.opsPanel = { channelId: "ops-channel" };
		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(1);
		expect(hostPressureRow()).toMatchObject({ status: "resolved" });

		// The panel is disabled again and the pressure has cleared under its watch: a clean first observation,
		// not a stale recovery DM for the hold the panel already owned.
		delete config.opsPanel;
		load15 = 0;
		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(1);
		expect(hostPressureRow()).toMatchObject({ status: "resolved" });
	});

	test("pressure still open after the panel is disabled re-alerts as a fresh first observation", async () => {
		await sweep.sweep();
		expect(notices).toHaveLength(1);
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		config.opsPanel = { channelId: "ops-channel" };
		now += 2000;
		await sweep.sweep();
		expect(hostPressureRow()).toMatchObject({ status: "resolved" });

		delete config.opsPanel;
		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("게이트 host_pressure 열림");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });
	});
});
