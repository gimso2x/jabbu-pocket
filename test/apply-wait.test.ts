import { describe, expect, test } from "bun:test";
import type { SweepHeartbeat } from "../src/daemon/heartbeat";
import { BOOT_BACKUP_MAX_WAIT_MS, TRANSPORTS_TIMEOUT_MS, waitTransports } from "../src/ops/apply-wait";

const POLL_MS = 1_000;
const RESTART_AT = 1_000_000;

function makeHarness(initialClock = RESTART_AT) {
	let clock = initialClock;
	let beat: SweepHeartbeat | undefined;
	let statusCall: () => Promise<unknown> = async () => ({ ok: true, status: { phase: "ready" } });
	return {
		get clock() {
			return clock;
		},
		setBeat(next: SweepHeartbeat | undefined) {
			beat = next;
		},
		setStatus(fn: () => Promise<unknown>) {
			statusCall = fn;
		},
		deps: {
			now: () => clock,
			sleep: async (ms: number) => {
				clock += ms;
			},
			heartbeat: () => beat,
			callDaemon: () => statusCall(),
		},
	};
}

describe("waitTransports", () => {
	test("extends deadline while phase=boot_backup for 5 minutes, then succeeds on fresh up heartbeat", async () => {
		const h = makeHarness();
		h.setStatus(async () => {
			const elapsed = h.clock - RESTART_AT;
			if (elapsed < 300_000) return { ok: true, status: { phase: "boot_backup" } };
			return { ok: true, status: { phase: "ready" } };
		});
		const originalSleep = h.deps.sleep;
		h.deps.sleep = async (ms) => {
			await originalSleep(ms);
			if (h.clock - RESTART_AT >= 315_000) {
				h.setBeat({
					ts: new Date(h.clock),
					loopMs: 1,
					discord: { state: "up", since: new Date(h.clock) },
				});
			}
		};

		const result = await waitTransports(RESTART_AT, h.deps, POLL_MS);
		expect(result).toEqual({ ok: true, detail: "discord=up" });
		expect(h.clock - RESTART_AT).toBe(315_000);
	});

	test("fails after post-backup 120s grace window when boot_backup ends at 3 minutes without heartbeat", async () => {
		const h = makeHarness();
		h.setStatus(async () => ({
			ok: true,
			status: { phase: h.clock - RESTART_AT < 180_000 ? "boot_backup" : "ready" },
		}));

		const result = await waitTransports(RESTART_AT, h.deps, POLL_MS);
		expect(result.ok).toBe(false);
		expect(result.detail).toContain("no heartbeat");
		// Last boot_backup observed at 179s -> deadline slides to 179s + 120s = 299s.
		expect(h.clock - RESTART_AT).toBe(179_000 + TRANSPORTS_TIMEOUT_MS);
	});

	test("stops at BOOT_BACKUP_MAX_WAIT_MS (720s) when phase=boot_backup stays stuck forever", async () => {
		const h = makeHarness();
		h.setStatus(async () => ({ ok: true, status: { phase: "boot_backup" } }));

		const result = await waitTransports(RESTART_AT, h.deps, POLL_MS);
		expect(result).toEqual({
			ok: false,
			detail: `transports not up within ${BOOT_BACKUP_MAX_WAIT_MS / 1000}s: boot_backup in progress (no heartbeat)`,
		});
		expect(h.clock - RESTART_AT).toBe(BOOT_BACKUP_MAX_WAIT_MS);
	});

	test("fails at 120s on normal restart when phase=ready or status throws", async () => {
		const hReady = makeHarness();
		const resReady = await waitTransports(RESTART_AT, hReady.deps, POLL_MS);
		expect(resReady).toEqual({
			ok: false,
			detail: "transports not up within 120s: no heartbeat",
		});
		expect(hReady.clock - RESTART_AT).toBe(TRANSPORTS_TIMEOUT_MS);

		const hThrow = makeHarness();
		hThrow.setStatus(async () => {
			throw new Error("socket closed");
		});
		const resThrow = await waitTransports(RESTART_AT, hThrow.deps, POLL_MS);
		expect(resThrow).toEqual({
			ok: false,
			detail: "transports not up within 120s: no heartbeat",
		});
		expect(hThrow.clock - RESTART_AT).toBe(TRANSPORTS_TIMEOUT_MS);
	});

	test("extends past 120s on stale pre-restart heartbeat while phase=boot_backup until post-restart heartbeat arrives", async () => {
		const h = makeHarness();
		const staleTs = new Date(RESTART_AT - 5_000);
		h.setBeat({
			ts: staleTs,
			loopMs: 1,
			discord: { state: "up", since: staleTs },
		});
		h.setStatus(async () => ({
			ok: true,
			status: { phase: h.clock - RESTART_AT < 200_000 ? "boot_backup" : "ready" },
		}));
		const originalSleep = h.deps.sleep;
		h.deps.sleep = async (ms) => {
			await originalSleep(ms);
			if (h.clock - RESTART_AT >= 210_000) {
				h.setBeat({
					ts: new Date(h.clock),
					loopMs: 1,
					discord: { state: "up", since: new Date(h.clock) },
				});
			}
		};

		const result = await waitTransports(RESTART_AT, h.deps, POLL_MS);
		expect(result).toEqual({ ok: true, detail: "discord=up" });
		expect(h.clock - RESTART_AT).toBe(210_000);
	});
});
