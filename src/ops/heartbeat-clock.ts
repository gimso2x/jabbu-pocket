import type { SweepHeartbeat } from "../daemon/heartbeat";
import { BACKUP_FUTURE_TOLERANCE_MS, SWEEP_STALLED_MS } from "./gate-thresholds";
import type { Gate } from "./gates";

/** Minimum divergence between wall-clock delta and monotonic delta treated as a system clock jump. */
export const CLOCK_JUMP_DETECT_MS = 5_000;
/** Maximum distinct home/peer keys kept in one observer (bounded memory). */
export const MAX_OBSERVED_HOMES = 64;

/** Prior heartbeat stamp and dual wall/monotonic observation timestamps for one home. */
export interface HeartbeatObservation {
	stampTsMs: number;
	stampSeq: number | undefined;
	observedMonoMs: number;
	observedWallMs: number;
	provenAlive: boolean;
}

/** Verdict for a sweep heartbeat accounting for stamp advancement and monotonic clock progression. */
export interface HeartbeatVerdict {
	status: "missing" | "fresh" | "stalled" | "future";
	rawAgeMs?: number;
	ageMs?: number;
	advanced: boolean;
	clockJump: boolean;
}

/** Bounded per-home memory comparing subsequent heartbeat polls against monotonic elapsed time. */
export class HeartbeatObserver {
	readonly #entries = new Map<string, HeartbeatObservation>();

	get(key: string): HeartbeatObservation | undefined {
		return this.#entries.get(key);
	}

	set(key: string, entry: HeartbeatObservation): void {
		if (!this.#entries.has(key) && this.#entries.size >= MAX_OBSERVED_HOMES) {
			const oldest = this.#entries.keys().next().value;
			if (oldest !== undefined) this.#entries.delete(oldest);
		}
		this.#entries.set(key, entry);
	}

	delete(key: string): void {
		this.#entries.delete(key);
	}

	clear(): void {
		this.#entries.clear();
	}
}

/** Whether `curr` represents a newly written heartbeat compared to `prev` (`seq` handles restart resets too). */
export function didHeartbeatAdvance(prev: HeartbeatObservation, curr: SweepHeartbeat): boolean {
	if (prev.stampSeq !== undefined && curr.seq !== undefined) {
		return curr.seq > prev.stampSeq || (curr.seq !== prev.stampSeq && curr.ts.getTime() !== prev.stampTsMs);
	}
	return curr.ts.getTime() > prev.stampTsMs;
}

function rawVerdict(rawAgeMs: number, rawFuture: boolean, rawStalled: boolean): HeartbeatVerdict {
	if (rawFuture) return { status: "future", rawAgeMs, ageMs: rawAgeMs, advanced: false, clockJump: false };
	if (rawStalled)
		return { status: "stalled", rawAgeMs, ageMs: Math.max(0, rawAgeMs), advanced: false, clockJump: false };
	return { status: "fresh", rawAgeMs, ageMs: Math.max(0, rawAgeMs), advanced: false, clockJump: false };
}

/**
 * Evaluates a sweep heartbeat against wall `now`, pairing stamp progression (`seq`/`ts`) and monotonic elapsed time
 * when an `observer` is provided so NTP/VM wall-clock jumps do not misclassify live daemons while real stalls still
 * open after `stalledMs` of monotonic silence and unverified future stamps still fail closed.
 */
export function judgeSweepHeartbeat(
	key: string,
	heartbeat: SweepHeartbeat | undefined,
	now: number,
	options: {
		observer?: HeartbeatObserver | undefined;
		monoNow?: number | undefined;
		stalledMs?: number;
		futureToleranceMs?: number;
	} = {},
): HeartbeatVerdict {
	const observer = options.observer;
	if (heartbeat === undefined) {
		observer?.delete(key);
		return { status: "missing", advanced: false, clockJump: false };
	}
	const stalledMs = options.stalledMs ?? SWEEP_STALLED_MS;
	const futureToleranceMs = options.futureToleranceMs ?? BACKUP_FUTURE_TOLERANCE_MS;
	const monoNow = options.monoNow ?? performance.now();
	const stampTsMs = heartbeat.ts.getTime();
	const rawAgeMs = now - stampTsMs;
	const rawFuture = rawAgeMs < -futureToleranceMs;
	const rawStalled = rawAgeMs > stalledMs;
	const rawHealthy = !rawFuture && !rawStalled;
	if (observer === undefined) return rawVerdict(rawAgeMs, rawFuture, rawStalled);

	const prev = observer.get(key);
	if (prev === undefined) {
		observer.set(key, {
			stampTsMs,
			stampSeq: heartbeat.seq,
			observedMonoMs: monoNow,
			observedWallMs: now,
			provenAlive: rawHealthy,
		});
		return rawVerdict(rawAgeMs, rawFuture, rawStalled);
	}

	if (didHeartbeatAdvance(prev, heartbeat)) {
		observer.set(key, {
			stampTsMs,
			stampSeq: heartbeat.seq,
			observedMonoMs: monoNow,
			observedWallMs: now,
			provenAlive: true,
		});
		const clockJump = rawFuture || rawStalled || rawAgeMs < 0;
		return { status: "fresh", rawAgeMs, ageMs: clockJump ? 0 : Math.max(0, rawAgeMs), advanced: true, clockJump };
	}

	const monoElapsed = Math.max(0, monoNow - prev.observedMonoMs);
	if (rawHealthy) {
		if (!prev.provenAlive) {
			observer.set(key, {
				stampTsMs,
				stampSeq: heartbeat.seq,
				observedMonoMs: monoNow,
				observedWallMs: now,
				provenAlive: true,
			});
		}
		return { status: "fresh", rawAgeMs, ageMs: Math.max(0, rawAgeMs), advanced: false, clockJump: false };
	}

	const skewMs = Math.abs(now - prev.observedWallMs - monoElapsed);
	if (prev.provenAlive && skewMs > CLOCK_JUMP_DETECT_MS && monoElapsed <= stalledMs) {
		return { status: "fresh", rawAgeMs, ageMs: monoElapsed, advanced: false, clockJump: true };
	}
	return rawVerdict(rawAgeMs, rawFuture, rawStalled);
}

/** Projects the `sweep_stalled` gate from {@link judgeSweepHeartbeat}. */
export function sweepStalledGate(
	homeDir: string,
	heartbeat: SweepHeartbeat | undefined,
	now: number,
	options: { observer?: HeartbeatObserver | undefined; monoNow?: number | undefined } = {},
): Gate {
	const verdict = judgeSweepHeartbeat(homeDir, heartbeat, now, options);
	if (verdict.status === "missing") return { name: "sweep_stalled", state: "unknown", detail: "stamp=missing" };
	if (verdict.status === "future") return { name: "sweep_stalled", state: "open", detail: "ts_in_future" };
	const seconds = Math.max(0, Math.round((verdict.ageMs ?? 0) / 1000));
	if (verdict.status === "stalled") return { name: "sweep_stalled", state: "open", detail: `seconds=${seconds}` };
	return {
		name: "sweep_stalled",
		state: "closed",
		detail: `seconds=${seconds}${verdict.clockJump ? " clock_jump=1" : ""}`,
	};
}

/**
 * Jump-guarded wall clock for elapsed-window comparisons (r50 F7): anchors wall time to a monotonic reading on
 * first sight and thereafter reports `min(wallNow, anchorWall + monoElapsed + CLOCK_JUMP_DETECT_MS)`, so a forward
 * NTP/VM step cannot manufacture age for the SQL windows `collectGates` judges. The anchor never moves: in normal
 * operation wall and monotonic time advance together, so the projection tracks the wall. A backward step is not
 * clamped — the guarded value follows the wall back, as today — and with no monotonic source the wall passes through.
 */
export class JumpGuardedClock {
	#anchorWall: number | undefined;
	#anchorMono: number | undefined;

	/** Wall time with forward jumps clamped to monotonic elapsed time plus the jump-detection tolerance. */
	effectiveNow(wallNow: number, monoNow: (() => number) | undefined = () => performance.now()): number {
		const mono = monoNow();
		if (this.#anchorWall === undefined || this.#anchorMono === undefined) {
			this.#anchorWall = wallNow;
			this.#anchorMono = mono;
			return wallNow;
		}
		const projected = this.#anchorWall + Math.max(0, mono - this.#anchorMono) + CLOCK_JUMP_DETECT_MS;
		return Math.min(wallNow, projected);
	}
}
