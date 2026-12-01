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
});
