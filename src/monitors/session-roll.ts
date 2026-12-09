import { statSync } from "node:fs";
import { sessionToResume } from "../core/mailbox-types";
import { monitorOrigin } from "../core/origin-prefixes";
import type { Logger } from "../log";
import type { OriginRow } from "../store/db-rows";
import type { EventStage, MonitorEventRow, MonitorRow } from "./ledger";

/** A monitor session file this large rolls at the next idle tick: long lives must not outgrow one context cheaply. */
export const SESSION_ROLL_MAX_BYTES = 2 * 1024 * 1024;
/** Consecutive failed turn attempts (since the last success) that roll the session at the next idle tick. */
export const SESSION_ROLL_FAILURE_LIMIT = 3;
/** Newest events the streak read may scan: past this the streak is a lower bound (the roll threshold is unaffected). */
export const SESSION_ROLL_STREAK_LIMIT = 256;

/** Turn stages that end a failure streak: a completed successful turn (report delivered or none needed). */
const SUCCESS_STAGES: Record<string, true> = { authored: true, delivered: true, no_report: true };
/** Turn stages that count failed attempts toward the streak. */
const FAILURE_STAGES: Record<string, true> = { failed: true, failed_no_retry: true };

/** Store surface the roller reads (a full `Store` satisfies it structurally). */
export interface SessionRollStore {
	getOrigin(originKey: string): OriginRow | undefined;
	/** Bounded streak read: newest-first `(stage, attempts)` since the last success, capped at `limit`. */
	monitors: { streakEvents(monitorId: string, limit: number): Array<{ stage: EventStage; attempts: number }> };
}

/** Router surface the roller needs (the scheduler's `deps.router` satisfies it). */
export interface SessionRollRouter {
	/** Bumps the origin's session epoch when no turn runs; false keeps the current session. */
	newEpochIfIdle(originKey: string): Promise<boolean>;
}

export interface SessionRollDeps {
	store: SessionRollStore;
	router: SessionRollRouter;
	log: Logger;
}

/**
 * Bytes of the origin's active session file (the pinned one, else the newest of its session dir): the same file the
 * next turn would resume. 0 when the origin has no session yet or the file cannot be read.
 */
export function sessionBytesOf(origin: OriginRow): number {
	const file = sessionToResume(origin);
	if (file === undefined) return 0;
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

/**
 * Failed turn attempts of one monitor since its last completed success: the streak a session roll reacts to. `events`
 * is ascending (the streak read's newest-first rows, reversed); scanned newest → oldest until the first success stage.
 * `admitted`, `dispatched` and `skipped` rows are neither: a running or held event does not end the streak behind it.
 */
export function consecutiveTurnFailures(events: ReadonlyArray<Pick<MonitorEventRow, "stage" | "attempts">>): number {
	let streak = 0;
	for (let index = events.length - 1; index >= 0; index -= 1) {
		const event = events[index];
		if (event === undefined || SUCCESS_STAGES[event.stage]) break;
		if (FAILURE_STAGES[event.stage]) streak += event.attempts;
	}
	return streak;
}

/**
 * Monitor fire path: bumps the origin's epoch when idle. A rejection (or a running turn) leaves the fire in its
 * current (stale) session — `false` means the fire stays stale; the epoch failure is logged here.
 */
export async function freshEpochIfIdle(
	router: SessionRollRouter,
	originKey: string,
	log: Logger,
	monitorId: string,
): Promise<boolean> {
	try {
		return await router.newEpochIfIdle(originKey);
	} catch (error) {
		log.error("monitor_epoch_failed", { monitor: monitorId, error: String(error) });
		return false;
	}
}

/**
 * Idle-fenced session rolling for long-lived monitor sessions: a monitor whose active session file grew past
 * {@link SESSION_ROLL_MAX_BYTES}, or that collected {@link SESSION_ROLL_FAILURE_LIMIT} consecutive failed turn
 * attempts, rolls at the first tick where `newEpochIfIdle` reports idle. A busy tick skips the roll and keeps the
 * condition; the next idle tick retries. The streak each roll reacted to is remembered per monitor (memory only) so
 * one settled failure does not re-roll every tick; a success (the streak falling back below it) forgets the memory,
 * and the rolled session's fresh file also clears the size condition on its own.
 */
export class SessionRoller {
	/** Per monitor id: the failure streak the last roll reacted to (memory only). */
	readonly #rolledAtStreak = new Map<string, number>();
	readonly #maxBytes: number;
	readonly #failureLimit: number;

	constructor(options: { maxBytes?: number; failureLimit?: number } = {}) {
		this.#maxBytes = options.maxBytes ?? SESSION_ROLL_MAX_BYTES;
		this.#failureLimit = options.failureLimit ?? SESSION_ROLL_FAILURE_LIMIT;
	}

	/** Checks every enabled monitor and rolls the oversized or failure-streaked ones whose origin is idle. */
	async sweep(monitors: readonly MonitorRow[], deps: SessionRollDeps): Promise<void> {
		const { store, router, log } = deps;
		for (const monitor of monitors) {
			if (!monitor.enabled) continue;
			const originKey = monitorOrigin(monitor.id);
			const origin = store.getOrigin(originKey);
			if (origin === undefined) continue;
			// Bounded read, not the whole history: only the streak tail (newest first) is scanned, reversed back to
			// ascending for `consecutiveTurnFailures`.
			const streak = consecutiveTurnFailures(
				store.monitors.streakEvents(monitor.id, SESSION_ROLL_STREAK_LIMIT).toReversed(),
			);
			const rolled = this.#rolledAtStreak.get(monitor.id);
			if (rolled !== undefined && streak < rolled) this.#rolledAtStreak.delete(monitor.id);
			const bytes = sessionBytesOf(origin);
			const bySize = bytes > this.#maxBytes;
			const byFailures = streak >= this.#failureLimit && streak > (rolled ?? Number.NEGATIVE_INFINITY);
			if (!bySize && !byFailures) continue;
			// Busy (or the epoch bump failed): keep the condition, the next idle tick retries — a running turn is
			// never interrupted.
			if (!(await freshEpochIfIdle(router, originKey, log, monitor.id))) continue;
			this.#rolledAtStreak.set(monitor.id, streak);
			log.info("monitor_session_rolled", {
				monitor: monitor.id,
				epoch: store.getOrigin(originKey)?.epoch,
				bytes,
				failures: streak,
				reason: bySize && byFailures ? "size+failures" : bySize ? "size" : "failures",
			});
		}
	}
}
