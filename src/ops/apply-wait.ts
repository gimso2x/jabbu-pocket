import { BOOT_BACKUP_TIMEOUT_MS } from "../daemon/boot-backup";
import type { SweepHeartbeat } from "../daemon/heartbeat";

/**
 * After `ready`, how long the new daemon gets to write a heartbeat (after the restart) with no chat transport down.
 * Covers the Discord connect plus one sweep (15 s); a stamp the old daemon wrote never counts.
 */
export const TRANSPORTS_TIMEOUT_MS = 120_000;
/** Hard cap when IPC `status` reports `phase === "boot_backup"` (up to `BOOT_BACKUP_TIMEOUT_MS` + transport grace). */
export const BOOT_BACKUP_MAX_WAIT_MS = BOOT_BACKUP_TIMEOUT_MS + TRANSPORTS_TIMEOUT_MS;

export interface WaitTransportsDeps {
	now: () => number;
	sleep: (ms: number) => Promise<void>;
	heartbeat: () => SweepHeartbeat | undefined;
	callDaemon: (request: unknown, timeoutMs: number) => Promise<unknown>;
}

async function readDaemonPhase(
	callDaemon: (request: unknown, timeoutMs: number) => Promise<unknown>,
): Promise<string | undefined> {
	try {
		const response = await callDaemon({ op: "status" }, 5_000);
		if (typeof response !== "object" || response === null) return undefined;
		if (!("ok" in response) || response.ok !== true) return undefined;
		if (!("status" in response) || typeof response.status !== "object" || response.status === null) return undefined;
		if (!("phase" in response.status) || typeof response.status.phase !== "string") return undefined;
		return response.status.phase;
	} catch {
		return undefined;
	}
}

/**
 * Waits for a post-restart heartbeat with all chat transports up.
 * While no post-restart heartbeat exists and `status.phase === "boot_backup"`, the deadline slides up to `BOOT_BACKUP_MAX_WAIT_MS`.
 */
export async function waitTransports(
	restartAt: number,
	deps: WaitTransportsDeps,
	pollMs: number,
): Promise<{ ok: boolean; detail: string }> {
	const startedAt = deps.now();
	let deadline = startedAt + TRANSPORTS_TIMEOUT_MS;
	const maxDeadline = startedAt + BOOT_BACKUP_MAX_WAIT_MS;
	let last = "no heartbeat";
	for (;;) {
		const beat = deps.heartbeat();
		if (beat !== undefined && beat.ts.getTime() > restartAt) {
			const down = beat.discord?.state === "down" ? ["discord"] : [];
			const states = `discord=${beat.discord?.state ?? "off"}`;
			if (down.length === 0) return { ok: true, detail: states };
			last = `down: ${down.join(",")} (${states})`;
		} else {
			const baseLast =
				beat === undefined ? "no heartbeat" : `heartbeat ${beat.ts.toISOString()} is from before the restart`;
			const phase = await readDaemonPhase(deps.callDaemon);
			if (phase === "boot_backup") {
				deadline = Math.min(deps.now() + TRANSPORTS_TIMEOUT_MS, maxDeadline);
				last = `boot_backup in progress (${baseLast})`;
			} else {
				last = baseLast;
			}
		}
		if (deps.now() >= deadline) {
			const waitedSec = Math.round((deps.now() - startedAt) / 1000);
			return { ok: false, detail: `transports not up within ${waitedSec}s: ${last}` };
		}
		await deps.sleep(pollMs);
	}
}
