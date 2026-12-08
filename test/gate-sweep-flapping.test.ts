import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateSweep } from "../src/daemon/daemon-sweeps";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import type { Store } from "../src/store/db";
import { makeGateSweep, seedLedger, writeStampAt } from "./helpers/gates-ledger";

/**
 * `host_pressure` flapping (r61 monitor-gates F1): a flap is notification episodes — an open that freshly
 * notifies, a close, and the incident resolving before the next open. Three such episodes in an hour flap
 * once, then stay quiet; a suppressed reopen's close never counts (one recovery DM per alerted open).
 */
describe("GateSweep host_pressure flapping", () => {
	let home: string;
	let now: number;
	let load15: number;
	let store: Store;
	let notices: string[];
	let config: Record<string, unknown>;
	let sweep: GateSweep;
	let flapFailsLeft = 0;

	const failFlapOnce = (text: string): boolean => {
		if (!text.includes("플래핑") || flapFailsLeft <= 0) return false;
		flapFailsLeft -= 1;
		return true;
	};

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-flap-"));
		now = Date.now();
		load15 = 100;
		flapFailsLeft = 0;
		// A fresh backup stamp so only host_pressure opens on the first sweep (a missing stamp opens backup_age).
		writeStampAt(home, new Date(now));
		notices = [];
		config = {
			homeDir: home,
			channels: { discord: { alertChannelId: "alert-channel" } },
		};
		({ store, sweep } = makeGateSweep(
			config,
			{ now: () => now },
			{ loadavg: () => [0, 0, load15], statfs: ROOMY_STATFS },
			notices,
			failFlapOnce,
		));
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const hostPressureRow = () =>
		(store as unknown as { db: Database }).db
			.query("SELECT status FROM alert_incidents WHERE scope = 'gate:host_pressure'")
			.get() as { status: string } | null;

	const tick = async () => {
		now += 2000;
		await sweep.sweep();
	};

	const openGate = async () => {
		load15 = 100;
		await tick();
	};

	const closeGate = async () => {
		load15 = 0;
		await tick();
	};

	/** One notification episode: a fresh open, a close, and two more closed sweeps so the incident resolves. */
	const cycle = async () => {
		await openGate();
		await closeGate();
		await tick(); // closedSweeps=2
		await tick(); // closedSweeps=3 -> incident resolved
	};

	test("three notification episodes in an hour mark the gate flapping: one flapping notice, then per-cycle notices stop and the incident stays standing", async () => {
		// Episode 1: open notice + recovery DM, the ordinary path; the incident resolves.
		await cycle();
		expect(notices).toHaveLength(2);
		expect(notices[0]).toContain("게이트 host_pressure 열림");
		expect(notices[1]).toContain("게이트 host_pressure 회복");
		expect(hostPressureRow()).toMatchObject({ status: "resolved" });

		// Episode 2: a fresh open after the resolve alerts again, then a recovery DM.
		await cycle();
		expect(notices).toHaveLength(4);
		expect(notices[2]).toContain("게이트 host_pressure 열림");
		expect(notices[3]).toContain("게이트 host_pressure 회복");
		expect(hostPressureRow()).toMatchObject({ status: "resolved" });

		// Episode 3: the open still alerts, but the close completes the third episode in the window —
		// one flapping notice instead of a recovery DM, and the incident stays standing.
		await openGate();
		expect(notices).toHaveLength(5);
		expect(notices[4]).toContain("게이트 host_pressure 열림");
		await closeGate();
		expect(notices).toHaveLength(6);
		expect(notices[5]).toContain("게이트 host_pressure 플래핑");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		// Two more episodes while flapping: no open notice, no recovery DM, incident still standing.
		await cycle();
		await cycle();
		expect(notices).toHaveLength(6);
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });
	});

	test("a full quiet window after flapping posts one recovery DM and resolves the incident", async () => {
		await cycle();
		await cycle();
		await openGate();
		await closeGate();
		expect(notices).toHaveLength(6);
		expect(notices[5]).toContain("게이트 host_pressure 플래핑");

		// The gate stays closed for over an hour: the episode ends — one recovery DM, then the incident resolves.
		now += 61 * 60_000;
		await sweep.sweep();
		expect(notices).toHaveLength(7);
		expect(notices[6]).toContain("게이트 host_pressure 회복");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		await tick();
		expect(notices).toHaveLength(7);
		expect(hostPressureRow()).toMatchObject({ status: "resolved" });
	});

	test("a failed flapping notice retries on the next close instead of entering flapping silently", async () => {
		await cycle();
		await cycle();
		await openGate();
		expect(notices).toHaveLength(5);
		flapFailsLeft = 1;
		await closeGate();
		// The notice failed, so the cycle is not recorded: no flapping notice, entry still open for a retry.
		expect(notices).toHaveLength(5);
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });

		await tick(); // still closed: the close retries, the flapping notice lands
		expect(notices).toHaveLength(6);
		expect(notices[5]).toContain("게이트 host_pressure 플래핑");
		expect(hostPressureRow()).toMatchObject({ status: "alerted" });
	});
});

/**
 * `turns_failing` flapping (r69 F4): a window gate's closes stay silent like its recoveries, so a flap must not
 * post a flapping notice either. The gate is driven by three `[turn failed]` deliveries in the file ledger;
 * aging them out of the window closes it (the flap window itself is an hour, the ticks are seconds).
 */
describe("GateSweep turns_failing flapping", () => {
	let home: string;
	let now: number;
	let store: Store;
	let notices: string[];
	let sweep: GateSweep;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-flap-window-"));
		now = Date.now();
		writeStampAt(home, new Date(now));
		notices = [];
		seedLedger(home, (db) => {
			const insert =
				"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at) VALUES ('discord/dm/200000000000000001', ?, 0, 't', ?, 'confirmed', ?, ?)";
			for (const op of ["op1", "op2", "op3"]) {
				db.run(insert, [op, "[turn failed] rpc_error — 다시 보내 주세요", now, now]);
			}
		});
		({ store, sweep } = makeGateSweep(
			{ homeDir: home, channels: { discord: { alertChannelId: "alert-channel" } } },
			{ now: () => now },
			{ loadavg: () => [0, 0, 0], statfs: ROOMY_STATFS },
			notices,
		));
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const turnsRow = () =>
		(store as unknown as { db: Database }).db
			.query("SELECT status FROM alert_incidents WHERE scope = 'gate:turns_failing'")
			.get() as { status: string } | null;

	/** Whether the three failure notices count as recent: open reads them, closed ages them out of the window. */
	const setFailuresRecent = (recent: boolean): void => {
		const db = new Database(join(home, "jabbu.db"), { strict: true });
		db.run("UPDATE deliveries SET created_at = ?", [recent ? now : now - 2 * 3_600_000]);
		db.close();
	};

	const tick = async () => {
		now += 2000;
		await sweep.sweep();
	};

	/** One notification episode: a fresh open, a close, and two more closed sweeps so the incident resolves. */
	const cycle = async () => {
		setFailuresRecent(true);
		await tick(); // open
		setFailuresRecent(false);
		await tick(); // close
		await tick(); // closedSweeps=2
		await tick(); // closedSweeps=3 -> incident resolved
	};

	test("a window gate that flaps gets no flapping notice: its closes stay silent like its recoveries", async () => {
		// Episodes 1–2: an open notice each, no recovery DM — window gates close silently.
		await cycle();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("게이트 turns_failing 열림");
		expect(turnsRow()).toMatchObject({ status: "resolved" });

		await cycle();
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("게이트 turns_failing 열림");
		expect(turnsRow()).toMatchObject({ status: "resolved" });

		// Episode 3: the open still alerts, but the close completes the third episode in the window —
		// no flapping notice (a window gate's close stays silent), and the incident stays standing.
		setFailuresRecent(true);
		await tick();
		expect(notices).toHaveLength(3);
		expect(notices[2]).toContain("게이트 turns_failing 열림");
		setFailuresRecent(false);
		await tick();
		expect(notices).toHaveLength(3);
		expect(notices.some((n) => n.includes("플래핑"))).toBe(false);
		expect(turnsRow()).toMatchObject({ status: "alerted" });
	});
});
