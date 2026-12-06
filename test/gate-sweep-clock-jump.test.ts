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
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import { seedLedger } from "./helpers/gates-ledger";

/**
 * r50 F7: the gate sweep judges the SQL windows on a jump-guarded now. A forward wall step must not open
 * `lanes_stuck` for a lane that is fresh in monotonic time; once the monotonic clock also advances past the
 * 24 h window, the same lane genuinely is stuck and the gate opens. The sweep itself only runs once the
 * monotonic throttle (r48) passes, so each step advances `mono` past `gateSweepMs` — the guard, not the
 * throttle, is what keeps the window from jumping.
 */
describe("GateSweep jump-guarded SQL windows", () => {
	const DAY = 24 * 60 * 60_000;
	let home: string;
	let now: number;
	let mono: number;
	let store: Store;
	let notices: string[];
	let config: Record<string, unknown>;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-clock-jump-"));
		now = Date.now();
		mono = 1_000;
		// A fresh backup stamp so only the jump itself can open a gate on the later sweeps.
		mkdirSync(join(home, "backups"), { recursive: true });
		writeFileSync(join(home, "backups", "jabbu-x.db"), "x");
		writeFileSync(
			join(home, "backups", STAMP_FILE),
			`ts=${new Date(now).toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
		);
		// One working lane, fresh at the anchor time: no running turn, no pending approval, no history column,
		// so its activity is `updated_at` and nothing exempts it once it genuinely ages past a day.
		seedLedger(home, (db) => {
			db.run("INSERT INTO lanes (name, status, created_at, updated_at) VALUES ('L-1', 'working', ?, ?)", [now, now]);
		});
		store = new Store({ path: ":memory:", clock: { now: () => now }, timezone: "UTC", redact });
		notices = [];
		config = {
			homeDir: home,
			channels: { discord: { alertChannelId: "alert-channel" } },
		};
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	function boot(monoNow: () => number): GateSweep {
		const clock = { now: () => now };
		const options = {
			config: config as unknown as JabbuConfig,
			gateSweepMs: 1000,
			monoNow,
			hostLoad: {
				loadavg: () => [0, 0, 0],
				cpuCount: () => 4,
				meminfo: () => undefined,
				cgroup: () => undefined,
			},
			statfs: (_path: string) => ({ bavail: 50 * 262_144, blocks: 100 * 262_144, bsize: 4096 }),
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
		return new GateSweep(ctx);
	}

	const lanesStuckNotices = () => notices.filter((text) => text.includes("lanes_stuck"));

	test("a forward wall jump with only seconds of monotonic time does not open lanes_stuck", async () => {
		const sweep = boot(() => mono);
		await sweep.sweep(); // anchors the guard and the throttle at (wall now, mono)
		expect(lanesStuckNotices()).toHaveLength(0);
		now += 37 * 60 * 60_000; // the wall jumps 37 h...
		mono += 2_000; // ...while only 2 s of monotonic time pass: the throttle (1 s) lets the sweep run,
		// but the guard clamps its window to ~7 s after the anchor, so the lane is not stuck.
		await sweep.sweep();
		// The sweep really evaluated: the raw-wall backup_age gate opens on the 37 h-old stamp (36 h max).
		expect(notices.some((text) => text.includes("backup_age"))).toBe(true);
		expect(lanesStuckNotices()).toHaveLength(0);
	});

	test("once the monotonic clock also advances past the window, lanes_stuck opens", async () => {
		const sweep = boot(() => mono);
		await sweep.sweep(); // anchors the guard at (wall now, mono)
		expect(lanesStuckNotices()).toHaveLength(0);
		now += DAY + 60_000; // wall jump only: the lane only looks stuck
		mono += 2_000; // throttle passes (2 s > 1 s gateSweepMs); the guard still clamps the window
		await sweep.sweep();
		expect(lanesStuckNotices()).toHaveLength(0);
		mono += DAY + 60_000; // the monotonic clock catches up: the lane genuinely is a day old
		await sweep.sweep();
		expect(lanesStuckNotices()).toHaveLength(1);
		expect(lanesStuckNotices()[0]).toContain("working_old=1");
	});
});
