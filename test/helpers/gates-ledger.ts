import { Database } from "bun:sqlite";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../../src/config";
import type { DaemonContext } from "../../src/daemon/daemon-context";
import { GateSweep } from "../../src/daemon/daemon-sweeps";
import type { DaemonOptions } from "../../src/daemon/daemon-types";
import { createLogger } from "../../src/log";
import { STAMP_FILE } from "../../src/ops/backup";
import { collectGates } from "../../src/ops/gates";
import { redact } from "../../src/redact";
import { Store } from "../../src/store/db";

export const GATES_LEDGER_DDL = `
CREATE TABLE inbound (
	inbound_id INTEGER PRIMARY KEY AUTOINCREMENT,
	platform_message_id TEXT NOT NULL UNIQUE,
	origin_key TEXT NOT NULL,
	epoch INTEGER NOT NULL,
	text_ref TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'pending',
	created_at INTEGER NOT NULL,
	dispatched_at INTEGER,
	last_event_at INTEGER
);
CREATE TABLE deliveries (
	delivery_id INTEGER PRIMARY KEY AUTOINCREMENT,
	origin_key TEXT NOT NULL,
	op_ref TEXT NOT NULL,
	part INTEGER NOT NULL,
	thread_ref TEXT NOT NULL,
	body TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'pending',
	attempts INTEGER NOT NULL DEFAULT 0,
	next_at INTEGER NOT NULL,
	redelivered INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	last_error TEXT,
	UNIQUE (origin_key, op_ref, part)
);
CREATE TABLE lanes (
	name TEXT PRIMARY KEY,
	status TEXT NOT NULL DEFAULT 'working',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE monitors (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	enabled INTEGER NOT NULL DEFAULT 1,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE monitor_events (
	event_id INTEGER PRIMARY KEY AUTOINCREMENT,
	monitor_id TEXT NOT NULL,
	slot_at INTEGER NOT NULL,
	stage TEXT NOT NULL,
	payload TEXT,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_attempt_at INTEGER,
	inbound_id TEXT,
	answer TEXT,
	error TEXT,
	delivery_id INTEGER,
	skipped_by INTEGER,
	manual INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
`;

export function seedLedger(dir: string, mutate: (db: Database) => void = () => {}): void {
	const db = new Database(join(dir, "jabbu.db"), { create: true, strict: true });
	db.run(GATES_LEDGER_DDL);
	mutate(db);
	db.close();
}

export function writeStampAt(dir: string, ts: Date, mtime?: Date): void {
	mkdirSync(join(dir, "backups"), { recursive: true });
	// The stamp names a file the gate now checks exists (r31 F1): a stamp alone is no evidence.
	writeFileSync(join(dir, "backups", "jabbu-x.db"), "x");
	const path = join(dir, "backups", STAMP_FILE);
	writeFileSync(path, `ts=${ts.toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`);
	if (mtime) utimesSync(path, mtime, mtime);
}

export function gateOf(dir: string, now: number, name: string): { state: string; detail: string } {
	const found = collectGates({ homeDir: dir, now }).find((g) => g.name === name);
	if (found === undefined) throw new Error(`gate ${name} not found`);
	return { state: found.state, detail: found.detail };
}

/** What the gate sweep sees of the host: its load (`loadavg`, no memory pressure) and each path's free space (`statfs`). */
export interface GateSweepHost {
	loadavg: () => number[];
	statfs: NonNullable<DaemonOptions["statfs"]>;
}

/**
 * A `GateSweep` over an in-memory store and `config`, with one Discord adapter whose `postNotice` pushes each text onto
 * `notices`. `clock` is shared by the store and the logger, so the test moves time by changing what it returns.
 * `failPost` (optional) makes `postNotice` fail for matching texts, so a test can drive the notice-retry path.
 */
export function makeGateSweep(
	config: Record<string, unknown>,
	clock: { now: () => number },
	host: GateSweepHost,
	notices: string[],
	failPost?: (text: string) => boolean,
): { store: Store; sweep: GateSweep } {
	const store = new Store({ path: ":memory:", clock, timezone: "UTC", redact });
	const options = {
		config: config as unknown as JabbuConfig,
		gateSweepMs: 1000,
		// The fake clock is wall and mono at once (r48 F1/F2): without this the sweep throttle would read
		// the real performance.now() and a fake-clock advance would not re-evaluate the gates.
		monoNow: clock.now,
		hostLoad: {
			loadavg: host.loadavg,
			cpuCount: () => 4,
			meminfo: () => undefined,
			cgroup: () => undefined,
		},
		statfs: host.statfs,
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
						if (failPost?.(text)) return false;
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
	return { store, sweep: new GateSweep(ctx) };
}
