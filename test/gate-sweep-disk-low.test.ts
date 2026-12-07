import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateSweep } from "../src/daemon/daemon-sweeps";
import type { Store } from "../src/store/db";
import { makeGateSweep, seedLedger, writeStampAt } from "./helpers/gates-ledger";

/** The gate sweep judges an open lane's repo disk: a repo disk filling up mid-run opens `disk_low` (r47 L-F4). */
describe("GateSweep disk_low for lane repos", () => {
	let home: string;
	let now: number;
	let repoFreeGib: number;
	let store: Store;
	let notices: string[];
	let config: Record<string, unknown>;
	let sweep: GateSweep;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-disk-low-"));
		now = Date.now();
		repoFreeGib = 1;
		// A fresh backup stamp so only disk_low opens on the first sweep (a missing stamp opens backup_age).
		writeStampAt(home, new Date(now));
		seedLedger(home, (db) => {
			db.run("ALTER TABLE lanes ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'");
			db.run("ALTER TABLE lanes ADD COLUMN cwd TEXT NOT NULL DEFAULT ''");
			db.run(
				"INSERT INTO lanes (name, status, created_at, updated_at, meta, cwd) VALUES ('L-1', 'working', ?, ?, ?, ?)",
				[now, now, JSON.stringify({ repo: "/repo" }), "/repo"],
			);
		});
		notices = [];
		config = {
			homeDir: home,
			channels: { discord: { alertChannelId: "alert-channel" } },
		};
		({ store, sweep } = makeGateSweep(
			config,
			{ now: () => now },
			{
				loadavg: () => [0, 0, 0],
				// The lane repo is tight; every other filesystem is roomy.
				statfs: (path: string) => {
					const freeGib = path === "/repo" ? repoFreeGib : 50;
					return { bavail: freeGib * 262_144, blocks: 100 * 262_144, bsize: 4096 };
				},
			},
			notices,
		));
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const diskLowRow = () =>
		(store as unknown as { db: Database }).db
			.query("SELECT status FROM alert_incidents WHERE scope = 'gate:disk_low'")
			.get() as { status: string } | null;

	test("a low lane-repo disk alerts once, and recovery posts one notice then resolves the incident", async () => {
		await sweep.sweep();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("게이트 disk_low 열림");
		expect(notices[0]).toContain("/repo");
		expect(diskLowRow()).toMatchObject({ status: "alerted" });

		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(1);

		repoFreeGib = 50;
		now += 2000;
		await sweep.sweep();
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("게이트 disk_low 회복");
		expect(diskLowRow()).toMatchObject({ status: "alerted" });

		for (let i = 0; i < 2; i++) {
			now += 2000;
			await sweep.sweep();
		}
		expect(notices).toHaveLength(2);
		expect(diskLowRow()).toMatchObject({ status: "resolved" });
	});
});
