import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discordQuarantineKey } from "../src/channel/backfill";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonReviewSweep } from "../src/daemon/daemon-review";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import { alertConfig, bootSweep, gateIncident } from "./helpers/gate-sweep-rig";
import { seedLedger, writeStampAt } from "./helpers/gates-ledger";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = 1_800_000_000_000;

describe("window gate: discord_channels_unreadable", () => {
	let home: string;
	let now: number;
	let mono: number;
	let store: Store;
	let notices: string[];

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-unreadable-"));
		now = T0;
		mono = 1_000;
		writeStampAt(home, new Date(now), new Date(now));
		seedLedger(home, (db) => {
			db.run(
				"CREATE TABLE slack_cursors (cursor_key TEXT PRIMARY KEY, last_ts TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			);
		});
		store = new Store({ path: ":memory:", clock: { now: () => now }, redact });
		notices = [];
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const quarantine = (): void => {
		const db = new Database(join(home, "jabbu.db"));
		db.run("INSERT OR REPLACE INTO slack_cursors (cursor_key, last_ts, updated_at) VALUES (?, ?, ?)", [
			discordQuarantineKey("alert-channel"),
			String(now),
			now,
		]);
		db.close();
	};
	const about = (gate: string, word: "열림" | "회복"): string[] =>
		notices.filter((text) => text.includes(`게이트 ${gate} ${word}`));

	test("closing because the quarantine window elapsed sends no recovery DM, and a recurrence alerts again", async () => {
		const sweep = bootSweep({
			config: alertConfig(home),
			store,
			clock: { now: () => now },
			monoNow: () => mono,
			notices,
			quietHost: true,
		});
		const step = async (ms: number): Promise<void> => {
			now += ms;
			mono += ms;
			writeStampAt(home, new Date(now), new Date(now));
			await sweep.sweep();
		};
		quarantine();
		await step(0);
		expect(about("discord_channels_unreadable", "열림")).toHaveLength(1);
		await step(DAY);
		await step(2_000);
		await step(2_000);
		expect(about("discord_channels_unreadable", "회복")).toEqual([]);
		expect(gateIncident(store, "discord_channels_unreadable")).toMatchObject({ status: "resolved" });
		quarantine();
		await step(2_000);
		expect(about("discord_channels_unreadable", "열림")).toHaveLength(2);
	});

	test("a gate that is not a window gate still sends its recovery DM", async () => {
		const sweep = bootSweep({
			config: alertConfig(home),
			store,
			clock: { now: () => now },
			monoNow: () => mono,
			notices,
			quietHost: true,
		});
		writeStampAt(home, new Date(now - 3 * DAY), new Date(now - 3 * DAY));
		await sweep.sweep();
		expect(about("backup_age", "열림")).toHaveLength(1);
		writeStampAt(home, new Date(now), new Date(now));
		mono += 2_000;
		await sweep.sweep();
		expect(about("backup_age", "회복")).toHaveLength(1);
	});
});

describe("skill map under freeze", () => {
	let dir: string;
	let now: number;
	let frozen: boolean;
	let draining: boolean;
	let lines: string[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-skillmap-freeze-"));
		mkdirSync(join(dir, "workspace"));
		now = Date.now();
		new Store({ path: join(dir, "jabbu.db"), clock: { now: () => now }, redact }).close();
		frozen = false;
		draining = false;
		lines = [];
	});

	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const map = (): string => join(dir, "workspace", "skill-map.md");
	const age = (): void => {
		writeFileSync(map(), "old");
		const before = new Date(now - 2 * DAY);
		utimesSync(map(), before, before);
	};
	const refreshes = (): number => lines.filter((line) => line.includes("event=skill_map_refreshed")).length;

	function review(): DaemonReviewSweep {
		return new DaemonReviewSweep({
			options: { config: { homeDir: dir, workspaceDir: join(dir, "workspace") } },
			clock: { now: () => now },
			log: createLogger({ sink: (line) => lines.push(line), clock: { now: () => now }, redact }),
			frozen: () => (frozen ? { since: "now", reason: "점검", by: "cli" } : undefined),
			get router() {
				return { draining };
			},
		} as unknown as DaemonContext);
	}

	test("a frozen or draining daemon leaves skill-map.md alone; the first sweep after that refreshes it once", () => {
		age();
		const sweep = review();
		frozen = true;
		sweep.maybeSweep();
		expect(readFileSync(map(), "utf8")).toBe("old");
		frozen = false;
		draining = true;
		sweep.maybeSweep();
		expect(readFileSync(map(), "utf8")).toBe("old");
		draining = false;
		sweep.maybeSweep();
		sweep.maybeSweep();
		expect(readFileSync(map(), "utf8")).not.toBe("old");
		expect(refreshes()).toBe(1);
	});

	test("an unfrozen daemon still writes a missing map and refreshes a day-old one", () => {
		const sweep = review();
		sweep.maybeSweep();
		expect(existsSync(map())).toBe(true);
		age();
		sweep.maybeSweep();
		expect(readFileSync(map(), "utf8")).not.toBe("old");
		expect(refreshes()).toBe(2);
	});
});
