import { BACKUP_FUTURE_TOLERANCE_MS, SWEEP_STALLED_MS } from "./gate-thresholds";
import type { Gate } from "./gates";
import type { SweepHeartbeat } from "./heartbeat";

/** Minimum divergence between wall-clock delta and monotonic delta treated as a system clock jump. */
export const CLOCK_JUMP_DETECT_MS = 5_000;

/** One stretch of wall time between two clock jumps: `offset` is wall minus monotonic, `end` its last wall value. */
interface WallStretch {
	start: number;
	end: number;
	offset: number;
}

/** Older stretches are dropped past this many jumps (bounded memory); the oldest kept one then covers what came before. */
const MAX_WALL_STRETCHES = 32;

/**
 * How long ago persisted wall stamps were written, in time that really passed. Without a clock jump this is `now - stamp`.
 * After one, a stamp is read on the wall stretch it was written in, so a jump neither ages the rows stored before it
 * nor hides them. A backward jump repeats wall times: a stamp both stretches cover counts as the newer (younger) one.
 */
export class WallElapsed {
	readonly #now: number;
	readonly #mono: number;
	/** Wall value at which the current stretch began; stretches before it, newest first. */
	readonly #start: number;
	readonly #past: readonly WallStretch[];

	constructor(now: number, mono = now, start: number = Number.MIN_SAFE_INTEGER, past: readonly WallStretch[] = []) {
		this.#now = now;
		this.#mono = mono;
		this.#start = start;
		this.#past = past;
	}

	/** Milliseconds since `stamp`; negative for a time still ahead. */
	since(stamp: number): number {
		if (stamp >= this.#start && stamp <= this.#now) return this.#now - stamp;
		const past = this.#past.find((stretch) => stamp >= stretch.start && stamp <= stretch.end);
		if (past !== undefined) return this.#nowOn(past) - stamp;
		// Still ahead, or a wall time the jump skipped over: such a due time cannot be overdue for longer than the jump is old.
		return this.#now - Math.max(stamp, this.#start);
	}

	/** SQL condition: at least `ms` passed since the stamp in `column` (`since(column) >= ms`). */
	atLeast(column: string, ms: number): string {
		return this.#past.length === 0 ? `${column} <= ${this.#now - ms}` : `${this.#sinceSql(column)} >= ${ms}`;
	}

	/** SQL condition: less than `ms` passed since the stamp in `column` (`since(column) < ms`). */
	under(column: string, ms: number): string {
		return this.#past.length === 0 ? `${column} > ${this.#now - ms}` : `${this.#sinceSql(column)} < ${ms}`;
	}

	/** What the wall clock would read now had `stretch` never ended. */
	#nowOn(stretch: WallStretch): number {
		return Math.round(this.#mono + stretch.offset);
	}

	#sinceSql(column: string): string {
		const cases = this.#past.map(
			(s) => `WHEN ${column} BETWEEN ${s.start} AND ${s.end} THEN ${this.#nowOn(s)} - ${column}`,
		);
		return `(CASE WHEN ${column} BETWEEN ${this.#start} AND ${this.#now} THEN ${this.#now} - ${column} ${cases.join(" ")} ELSE ${this.#now} - MAX(${column}, ${this.#start}) END)`;
	}
}

/**
 * Notices wall-clock jumps for one stateful consumer by comparing each observation with the one before it: a wall step
 * more than `CLOCK_JUMP_DETECT_MS` off the monotonic one starts a new wall stretch. `guard` returns the elapsed-time
 * reading for persisted wall stamps and the monotonic reading for throttles; the mono source is `options.monoNow`
 * (production, wired in `run.ts`) else `clock.monoNow` (fake clocks in tests) else the wall clock itself, which never
 * shows a jump. One instance per consumer, observed on every pass: a jump is only dated to between two observations.
 */
export class JumpGuardedClock {
	#last: { wall: number; mono: number } | undefined;
	#start: number | undefined;
	#past: WallStretch[] = [];

	guard(
		wallNow: number,
		clock: { monoNow?: () => number; now(): number },
		options: { monoNow?: () => number } = {},
	): { elapsed: WallElapsed; mono: number } {
		const mono = options.monoNow?.() ?? clock.monoNow?.() ?? wallNow;
		const last = this.#last;
		if (last !== undefined) {
			const passed = mono - last.mono;
			const jump = wallNow - last.wall - passed;
			if (Math.abs(jump) > CLOCK_JUMP_DETECT_MS) {
				const start = this.#start ?? Number.MIN_SAFE_INTEGER;
				const ended = { start, end: Math.round(last.wall + passed), offset: last.wall - last.mono };
				this.#past = [ended, ...this.#past].slice(0, MAX_WALL_STRETCHES);
				this.#start = Math.round(last.wall + jump);
			}
		}
		this.#last = { wall: wallNow, mono };
		return { elapsed: new WallElapsed(wallNow, mono, this.#start, this.#past), mono };
	}
}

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
