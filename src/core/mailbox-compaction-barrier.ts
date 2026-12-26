import type { Logger } from "../log";
import { type OmpCompactResult, OmpDriverError, type OmpEvent, type OmpSessionDriver } from "../omp/driver";
import { isRecord } from "../omp/type-guards";
import type { Store } from "../store/db";
import { classifyFailure } from "./failure-kind";
import { chargeSessionWindow } from "./mailbox-cost";
import { type MailboxDeps, type MailboxHost, preview } from "./mailbox-types";
import { parseCommand } from "./types";

/**
 * The compaction side this driver currently serves (`"agy"` / `"fallback"`), or `undefined` on drivers
 * that do not report one. The barrier reads it structurally (not via `OmpSessionDriver`: `driver.ts` is
 * already at its LOC baseline, so no interface line can be added there) to scope its "unsupported"
 * latch to the refusing side.
 */
type CompactSideReporter = { compactSide?: () => string | undefined };

/** The side `driver` currently serves for `compact()`, if it reports one. */
function compactSideOf(driver: OmpSessionDriver): string | undefined {
	return (driver as CompactSideReporter).compactSide?.();
}

const COMPACTION_ABORT_OR_TIMEOUT = /\b(?:abort(?:ed)?|cancel(?:led|ed)?|timed?\s*out|timeout)\b|중단|취소/i;

function hasBlankSummary(summary: unknown): boolean {
	return typeof summary !== "string" || summary.trim() === "";
}

function isProvedNothingFailure(msg: string): boolean {
	const kind = classifyFailure(msg).kind;
	return kind === "provider_limit" || kind === "auth" || kind === "transient" || COMPACTION_ABORT_OR_TIMEOUT.test(msg);
}

/** Consecutive unresolved pre-compaction attempts/overflows before stopping re-arms until clean turn or `/new`. */
export const COMPACTION_BARRIER_MAX_UNRESOLVED = 2;

/**
 * A compaction whose start was seen within this long is still legitimately running: omp's auto-compaction retries
 * its summary call (`summarization_retry_*`), so one compaction can span minutes. Past this bound a start with no
 * end is treated as lost, and the barrier force-runs instead of waiting forever.
 */
export const COMPACTION_BARRIER_STALE_MS = 5 * 60_000;

export type CompactionBarrierArmResult = {
	queued: boolean;
	status: "armed" | "already_pending" | "in_flight" | "escalated" | "unsupported";
};

/**
 * Single pre-compaction barrier per origin session: caps pending pre-turn compaction requests at 1, passes over
 * the turn start while omp auto-compaction is running (the barrier stays armed; only an auto-compaction that
 * ends with a `result`, or a stale one past the cap, consumes it), escalates once after repeated unresolved overflow/compact failures,
 * and remembers a driver that refuses compaction as unsupported until the next reset — scoped to the refusing
 * side/driver, so a refusal learned on the agy side does not suppress pre-compaction once the driver serves
 * another side (e.g. the omp fallback) or is replaced.
 */
/** Persistent backing for `PreCompactionBarrier`'s unresolved failure count and escalation latch across restarts. */
export interface CompactionBarrierPersistence {
	load(): { epoch: number; unresolved: number; escalated: boolean } | undefined;
	save(state: { epoch: number; unresolved: number; escalated: boolean }): void;
	clear(): void;
	currentEpoch(): number | undefined;
}

const compactionBarrierCursorKey = (originKey: string): string => `compaction_barrier:${originKey}`;

/** Store cursor adapter backing `PreCompactionBarrier` per origin session (scoped by `epoch`). */
export function createCompactionBarrierPersistence(store: Store, originKey: string): CompactionBarrierPersistence {
	const key = compactionBarrierCursorKey(originKey);
	return {
		load() {
			const raw = store.getCursor(key);
			if (raw === undefined) return undefined;
			try {
				const parsed: unknown = JSON.parse(raw);
				if (!isRecord(parsed)) return undefined;
				const { epoch, unresolved, escalated } = parsed;
				if (
					typeof epoch !== "number" ||
					!Number.isInteger(epoch) ||
					typeof unresolved !== "number" ||
					!Number.isInteger(unresolved) ||
					unresolved < 0 ||
					typeof escalated !== "boolean"
				) {
					return undefined;
				}
				return { epoch, unresolved, escalated };
			} catch {
				return undefined;
			}
		},
		save(state) {
			store.setCursor(key, JSON.stringify(state));
		},
		clear() {
			store.deleteCursor(key);
		},
		currentEpoch() {
			return store.getOrigin(originKey)?.epoch;
		},
	};
}

export class PreCompactionBarrier {
	readonly #persistence: CompactionBarrierPersistence | undefined;
	#persisted = false;
	#pending: { reason: string; instructions?: string; armedAt: number } | undefined;
	#inFlight = false;
	#unresolved = 0;
	#escalated = false;
	#awaitingResolution = false;
	/** Times the armed barrier was passed over because omp's auto-compaction was running; capped by `COMPACTION_BARRIER_MAX_UNRESOLVED`. */
	#skippedAuto = 0;
	/** When the running compaction started (`observeEvent` clock), or `undefined` when no start was ever seen. */
	#lastCompactionStartAt: number | undefined;
	#compactUnsupported = false;
	/** The driver/side the "unsupported" latch was learned on; a different one re-probes instead of trusting it. */
	#unsupportedDriver: OmpSessionDriver | undefined;
	#unsupportedSide: string | undefined;

	constructor(persistence?: CompactionBarrierPersistence) {
		this.#persistence = persistence;
		const loaded = persistence?.load();
		const epoch = persistence?.currentEpoch();
		if (
			loaded !== undefined &&
			epoch !== undefined &&
			loaded.epoch === epoch &&
			(loaded.unresolved > 0 || loaded.escalated)
		) {
			this.#unresolved = loaded.unresolved;
			this.#escalated = loaded.escalated;
			this.#persisted = true;
		}
	}

	#persistState(): void {
		const epoch = this.#persistence?.currentEpoch();
		if (epoch === undefined) return;
		this.#persistence?.save({ epoch, unresolved: this.#unresolved, escalated: this.#escalated });
		this.#persisted = true;
	}

	#clearPersistedState(): void {
		if (!this.#persisted) return;
		this.#persisted = false;
		this.#persistence?.clear();
	}

	get pending(): { reason: string; instructions?: string; armedAt: number } | undefined {
		return this.#pending;
	}

	get inFlight(): boolean {
		return this.#inFlight;
	}

	get unresolved(): number {
		return this.#unresolved;
	}

	get escalated(): boolean {
		return this.#escalated;
	}

	get compactUnsupported(): boolean {
		return this.#compactUnsupported;
	}

	/** Arms at most one pending pre-compaction barrier for the next turn. */
	arm(reason: string, now: number, instructions?: string): CompactionBarrierArmResult {
		if (this.#compactUnsupported) return { queued: false, status: "unsupported" };
		if (this.#escalated) return { queued: false, status: "escalated" };
		if (this.#inFlight) return { queued: false, status: "in_flight" };
		if (this.#pending !== undefined) return { queued: false, status: "already_pending" };
		this.#pending = { reason, armedAt: now, ...(instructions === undefined ? {} : { instructions }) };
		return { queued: true, status: "armed" };
	}

	/** Records a `context_overflow` turn failure: escalates if repeated after compaction, otherwise arms 1 barrier. */
	noteOverflow(deps: Pick<MailboxDeps, "clock" | "log" | "originKey">): {
		queued: boolean;
		escalated: boolean;
		status: string;
	} {
		const { log, originKey } = deps;
		if (this.#compactUnsupported) return { queued: false, escalated: false, status: "unsupported" };
		if (this.#escalated) return { queued: false, escalated: true, status: "escalated" };
		if (this.#awaitingResolution) {
			this.#awaitingResolution = false;
			this.#unresolved += 1;
			if (this.#unresolved >= COMPACTION_BARRIER_MAX_UNRESOLVED) {
				this.#escalated = true;
				this.#pending = undefined;
				this.#skippedAuto = 0;
				this.#persistState();
				this.#logEscalated(log, originKey, "context_overflow");
				return { queued: false, escalated: true, status: "escalated" };
			}
			this.#persistState();
		}
		const armed = this.armWithLog("context_overflow", deps);
		return { queued: armed.queued, escalated: false, status: armed.status };
	}

	armWithLog(
		reason: string,
		deps: Pick<MailboxDeps, "clock" | "log" | "originKey">,
		instructions?: string,
	): CompactionBarrierArmResult {
		const res = this.arm(reason, deps.clock.now(), instructions);
		deps.log.info(res.queued ? "compaction_barrier_armed" : "compaction_barrier_coalesced", {
			origin: deps.originKey,
			reason,
			status: res.status,
		});
		return res;
	}

	/**
	 * Tracks omp auto/manual compaction events so a queued barrier waits while auto-compaction already runs. An
	 * `auto_compaction_end` always ends "compacting", but only one that carries a `result`, was not `aborted`, and
	 * was not `skipped` compacted the session: it marks the cache compacted and consumes an armed barrier (the
	 * compaction it asked for happened). omp also ends a vetoed, failed or `skipped` attempt with no `result`;
	 * that leaves the barrier armed, so the next turn start (when "compacting" is off) runs `compact()`. A
	 * `skipped` end never counts as a success even when it carries a `result` (a skipped attempt did nothing).
	 */
	observeEvent(event: OmpEvent, markCacheCompacted: () => void, now = Date.now()): boolean | undefined {
		if (event.type === "auto_compaction_start" || event.type === "manual_compaction_start") {
			this.#lastCompactionStartAt = now;
			return true;
		}
		if (
			event.type === "auto_compaction_end" &&
			event.aborted !== true &&
			event.skipped !== true &&
			isRecord(event.result) &&
			!("summary" in event.result && hasBlankSummary(event.result.summary))
		) {
			markCacheCompacted();
			if (this.#pending !== undefined) {
				this.#pending = undefined;
				this.#skippedAuto = 0;
				this.#awaitingResolution = true;
			}
		}
		if (event.type === "auto_compaction_end" || event.type === "manual_compaction_end") return false;
		return undefined;
	}

	markManualCompacted(): void {
		this.#pending = undefined;
		this.#skippedAuto = 0;
		this.markTurnCompleted();
	}

	markTurnCompleted(): void {
		this.#unresolved = 0;
		this.#escalated = false;
		this.#awaitingResolution = false;
		this.#clearPersistedState();
	}

	reset(): void {
		this.#inFlight = false;
		this.#compactUnsupported = false;
		this.#unsupportedDriver = undefined;
		this.#unsupportedSide = undefined;
		this.#lastCompactionStartAt = undefined;
		this.markManualCompacted();
	}

	/**
	 * Drops the "unsupported" latch when the driver about to run a turn is not the one that refused: a side
	 * switch under the same fallback driver, or a replaced driver. Runs at the pre-prompt `runIfPending`
	 * call, i.e. between turns, so the next overflow after the switch re-arms and re-probes `compact()`.
	 */
	#clearUnsupportedOnDriverChange(driver: OmpSessionDriver, log: Logger, originKey: string): void {
		if (!this.#compactUnsupported) return;
		const side = compactSideOf(driver);
		const sideChanged = side !== undefined && this.#unsupportedSide !== undefined && side !== this.#unsupportedSide;
		const driverChanged = this.#unsupportedDriver !== undefined && driver !== this.#unsupportedDriver;
		if (!sideChanged && !driverChanged) return;
		this.#compactUnsupported = false;
		log.info("compaction_barrier_unsupported_cleared", {
			origin: originKey,
			from: this.#unsupportedSide,
			to: side,
			reason: sideChanged ? "side_changed" : "driver_replaced",
		});
		this.#unsupportedDriver = undefined;
		this.#unsupportedSide = undefined;
	}

	/**
	 * Runs at most one armed pre-compaction barrier before opening the next prompt. While omp auto-compaction runs
	 * the barrier is kept and the turn goes on; after `COMPACTION_BARRIER_MAX_UNRESOLVED` such passes it runs
	 * anyway — but only when the compaction is stale. A start seen within `COMPACTION_BARRIER_STALE_MS` keeps
	 * the barrier waiting (a retried omp compaction can span minutes), while a start never seen (the end event
	 * was lost) or older than the bound force-runs, so a "compacting" flag whose end never came must not hold
	 * the barrier forever. NOTE: omp's behaviour on a concurrent compact is unverified in-repo — a force-run
	 * into a still-running compaction may be rejected (a spurious step toward escalation) or double-summarise.
	 */
	async runIfPending(
		driver: OmpSessionDriver,
		deps: MailboxDeps,
		isAutoCompacting: () => boolean,
		markCacheCompacted: () => void,
	): Promise<"none" | "ran" | "skipped_auto" | "unsupported" | "failed" | "escalated"> {
		this.#clearUnsupportedOnDriverChange(driver, deps.log, deps.originKey);
		const barrier = this.#pending;
		if (barrier === undefined || this.#inFlight) return "none";
		const { originKey, clock, log } = deps;
		if (isAutoCompacting() && this.#skippedAuto < COMPACTION_BARRIER_MAX_UNRESOLVED) {
			// Kept armed: whether this compaction helps is known only from its end (`observeEvent`).
			this.#skippedAuto += 1;
			log.info("compaction_barrier_skipped_auto", { origin: originKey, reason: barrier.reason });
			return "skipped_auto";
		}
		if (isAutoCompacting()) {
			// Cap hit: force-run only when the compaction is stale — a fresh start is still legitimately running.
			const lastStart = this.#lastCompactionStartAt;
			if (lastStart !== undefined && clock.now() - lastStart < COMPACTION_BARRIER_STALE_MS) {
				log.info("compaction_barrier_skipped_auto", { origin: originKey, reason: barrier.reason });
				return "skipped_auto";
			}
		}
		this.#pending = undefined;
		this.#skippedAuto = 0;
		this.#inFlight = true;
		const startedAt = clock.now();
		const leafBefore = await driver.leafId().catch(() => null);
		try {
			const result = await driver.compact(barrier.instructions);
			if (hasBlankSummary(result.summary)) {
				try {
					await chargeSessionWindow(deps, {
						driver,
						opRef: `precompact:${barrier.armedAt}`,
						fallbackAfterEntryId: leafBefore,
						from: startedAt,
					});
				} catch (error) {
					log.warn("usage_daily_failed", {
						origin: originKey,
						opRef: `precompact:${barrier.armedAt}`,
						error: String(error),
					});
				}
				throw new Error("compaction returned empty summary");
			}
			markCacheCompacted();
			this.#awaitingResolution = true;
			log.info("compaction_barrier_done", {
				origin: originKey,
				reason: barrier.reason,
				tokens_before: result.tokensBefore,
			});
			// The compaction already succeeded: a ledger/store failure charging its cost is not a
			// compaction failure (r71 F4) — log it as usage_daily_failed and still report "ran",
			// so it never consumes the barrier's unresolved budget or escalates it.
			try {
				await chargeSessionWindow(deps, {
					driver,
					opRef: `precompact:${barrier.armedAt}`,
					fallbackAfterEntryId: leafBefore,
					from: startedAt,
				});
			} catch (error) {
				log.warn("usage_daily_failed", {
					origin: originKey,
					opRef: `precompact:${barrier.armedAt}`,
					error: String(error),
				});
			}
			return "ran";
		} catch (error) {
			return this.#handleFailure(driver, error, barrier.reason, log, originKey);
		} finally {
			this.#inFlight = false;
		}
	}

	#handleFailure(
		driver: OmpSessionDriver,
		error: unknown,
		reason: string,
		log: Logger,
		originKey: string,
	): "ran" | "unsupported" | "failed" | "escalated" {
		const msg = error instanceof Error ? error.message : String(error);
		if (/nothing to compact/i.test(msg)) {
			this.#unresolved = 0;
			this.#clearPersistedState();
			log.info("compaction_barrier_noop", { origin: originKey, reason });
			return "ran";
		}
		if (error instanceof OmpDriverError && /compact를 지원하지 않습니다/.test(error.message)) {
			this.#compactUnsupported = true;
			this.#unsupportedDriver = driver;
			this.#unsupportedSide = compactSideOf(driver);
			this.#unresolved = 0;
			this.#clearPersistedState();
			log.info("compaction_barrier_unsupported", { origin: originKey });
			return "unsupported";
		}
		if (isProvedNothingFailure(msg)) {
			log.warn("compaction_barrier_failed", {
				origin: originKey,
				reason,
				unresolved: this.#unresolved,
				counted: false,
				error: msg,
			});
			return "failed";
		}
		this.#unresolved += 1;
		log.warn("compaction_barrier_failed", {
			origin: originKey,
			reason,
			unresolved: this.#unresolved,
			error: msg,
		});
		if (this.#unresolved < COMPACTION_BARRIER_MAX_UNRESOLVED) {
			this.#persistState();
			return "failed";
		}
		this.#escalated = true;
		this.#persistState();
		this.#logEscalated(log, originKey, reason);
		return "escalated";
	}

	#logEscalated(log: Logger, originKey: string, reason: string): void {
		log.warn("compaction_barrier_escalated", { origin: originKey, reason, unresolved: this.#unresolved });
	}
}

/**
 * Coalesces contiguous pending `/compact-jabbu` command rows queued immediately after `afterRowId` so back-to-back
 * compact commands share the single finished compaction instead of invoking `compact()` repeatedly.
 */
export function coalescePendingCompacts(
	deps: Pick<MailboxDeps, "store" | "originKey" | "log">,
	afterRowId: string,
): number {
	const { store, originKey, log } = deps;
	if (store.getInbound(afterRowId)?.state !== "answered") return 0;
	const rows = store.listInbound({ originKey });
	const startIdx = rows.findIndex((row) => row.platformMessageId === afterRowId);
	if (startIdx === -1) return 0;
	let coalesced = 0;
	for (const next of rows.slice(startIdx + 1)) {
		// "Immediately after" ends the run at the first non-pending row: a dispatched/sending row is
		// still running its own compact(), so a pending row behind it must not merge into the
		// finished one (r71 F8).
		if (next.state !== "pending") break;
		if (next.peerUserId !== null || parseCommand(next.textRef)?.kind !== "compact") break;
		const opRef = `compact:${next.platformMessageId}`;
		// The drain keeps the rows it listed, so the claim is the staleness test: a row another writer took first is skipped.
		if (store.claimDispatched(next.platformMessageId, { opRef, entryCursor: null }) === undefined) continue;
		store.recordAnswer({
			originKey,
			opRef,
			threadRef: next.threadRef,
			parts: ["🗜 이미 대기 중인 컨텍스트 압축에 합쳤습니다."],
		});
		coalesced += 1;
		log.info("compaction_barrier_coalesced", { origin: originKey, id: next.platformMessageId, mergedInto: afterRowId });
	}
	return coalesced;
}

/** Handles `/compact-jabbu` when idle: compacts driver context, marks cache/barrier compacted, and charges usage. */
export async function compactCommand(
	host: MailboxHost,
	instructions: string,
	opRef: string,
	threadRef: string,
): Promise<string> {
	const driver = await host.ensureDriver(threadRef);
	const compactStartedAt = host.deps.clock.now();
	// A dead child fails `compact()` next; otherwise the charge falls back to the `[compactStartedAt, now]` window.
	const leafBefore = await driver.leafId().catch(() => null);
	let result: OmpCompactResult;
	try {
		result = await driver.compact(instructions === "" ? undefined : instructions);
	} catch (error) {
		// omp refuses a short session ("Nothing to compact (session too small)"): an answer, not a failure.
		if (error instanceof Error && /nothing to compact/i.test(error.message))
			return "🗜 아직 압축할 만큼 대화가 길지 않습니다.";
		// A driver without compaction (agy) refuses by name: tell the owner, a resend would not help.
		if (error instanceof OmpDriverError && /compact를 지원하지 않습니다/.test(error.message))
			return `🗜 ${error.message}.`;
		throw error;
	}
	if (hasBlankSummary(result.summary)) {
		try {
			await chargeSessionWindow(host.deps, { driver, opRef, fallbackAfterEntryId: leafBefore, from: compactStartedAt });
		} catch (error) {
			host.deps.log.warn("usage_daily_failed", { origin: host.deps.originKey, opRef, error: String(error) });
		}
		host.deps.log.warn("compact_empty_summary", {
			origin: host.deps.originKey,
			tokens_before: result.tokensBefore,
		});
		throw new OmpDriverError("rpc_error", "압축 요약이 비어 있어 완료로 처리하지 않았습니다");
	}
	host.markCompacted();
	host.deps.log.info("compacted", { origin: host.deps.originKey, tokens_before: result.tokensBefore });
	// The compaction already succeeded: a ledger/store failure charging its cost is not a
	// compaction failure (r72 F4) — log it as usage_daily_failed and still return the compacted summary.
	try {
		await chargeSessionWindow(host.deps, { driver, opRef, fallbackAfterEntryId: leafBefore, from: compactStartedAt });
	} catch (error) {
		host.deps.log.warn("usage_daily_failed", { origin: host.deps.originKey, opRef, error: String(error) });
	}
	const summary = preview(result.summary);
	return `🗜 컨텍스트를 압축했습니다 (압축 전 약 ${result.tokensBefore.toLocaleString("en-US")} 토큰).${summary === "" ? "" : `\n요약: ${summary}`}`;
}
