import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Daemon } from "../src/daemon/daemon";
import { callDaemon } from "../src/daemon/ipc";
import { renderStatusText } from "../src/daemon/status-render";
import { createLogger } from "../src/log";
import { readStatusFromDb } from "../src/ops/status";
import { redact } from "../src/redact";
import { discordBinding, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

/*
 * The availability ledger (`slo.db`) is a file of its own. When it cannot be read, `status` answers without that one
 * field — from the daemon (chat, IPC, the apply's readiness check) as from the ledger alone — and says so once.
 */

let home: TestHome;
let daemon: Daemon;
let lines: string[];
let clock: FakeClock;

beforeEach(async () => {
	home = makeHome("jabbu-status-slo-unreadable-");
	lines = [];
	clock = new FakeClock(Date.now(), 0);
	const sessions = new FakeSessionStore();
	daemon = testDaemon({
		config: home.config,
		channels: [discordBinding(new WaitingDiscordTransport())],
		log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
		clock,
		bootId: "kernel-boot-id",
		driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		sweepMs: 3_600_000,
		gateSweepMs: 0,
	});
	await daemon.start();
});

afterEach(async () => {
	await daemon.stop();
	home.remove();
});

const onSloDb = (sql: string): void => {
	const db = new Database(join(home.dir, "slo.db"));
	db.run(sql);
	db.close();
};
/** The recorder reuses its last read for a few seconds; a read after this one goes to the file. */
const nextRead = (): void => void clock.advance(10_000);
const failuresLogged = (): number => lines.filter((line) => line.includes("event=slo_read_failed")).length;

test("the daemon answers status without the slo field while slo.db is unreadable, and logs it once per failure", async () => {
	expect(daemon.status().slo).toMatchObject({ restarts: 0 });
	expect(failuresLogged()).toBe(0);

	onSloDb("ALTER TABLE slo_ledger RENAME TO slo_ledger_gone");
	nextRead();
	const report = daemon.status();
	expect(report.slo).toBeUndefined();
	expect(report).toMatchObject({ daemonRunning: true, phase: "ready", inbound: { pending: 0 } });
	expect(renderStatusText(report)).not.toContain("가용성");
	for (let i = 0; i < 5; i++) {
		nextRead();
		// What `apply` waits for after a restart: `ok: true` and the boot phase.
		const response = await callDaemon(daemon.socketPath, { op: "status" });
		expect(response).toMatchObject({ ok: true, status: { phase: "ready" } });
	}
	expect(failuresLogged()).toBe(1);

	onSloDb("ALTER TABLE slo_ledger_gone RENAME TO slo_ledger");
	nextRead();
	expect(daemon.status().slo).toMatchObject({ restarts: 0 });
	onSloDb("ALTER TABLE slo_ledger RENAME TO slo_ledger_gone");
	nextRead();
	expect(daemon.status().slo).toBeUndefined();
	expect(failuresLogged()).toBe(2);
});

test("status from the ledger alone leaves out the same field", () => {
	const read = () => readStatusFromDb(join(home.dir, "jabbu.db"), "omp-test 0", "Asia/Seoul");
	expect(read().slo).toBeDefined();
	onSloDb("ALTER TABLE slo_ledger RENAME TO slo_ledger_gone");
	expect(read().slo).toBeUndefined();
	expect(read().inbound).toMatchObject({ pending: 0 });
});

test("a home without slo.db keeps the field", () => {
	rmSync(join(home.dir, "slo.db"));
	expect(readStatusFromDb(join(home.dir, "jabbu.db"), "omp-test 0", "Asia/Seoul").slo).toMatchObject({
		availabilityPct: null,
	});
});
