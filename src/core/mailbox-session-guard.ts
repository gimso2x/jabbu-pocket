import type { Logger } from "../log";
import { OmpDriverError, type OmpSessionDriver } from "../omp/driver";
import type { SessionLeaseStatus } from "../omp/session-lease";
import type { Store } from "../store/db";
import type { OriginRow } from "../store/db-rows";
import { classifyFailure } from "./failure-kind";
import { failedNotice, NO_MODEL_NOTICE, NO_MODEL_SIGN, type TurnPeer } from "./mailbox-notices";
import type { ThreadSource } from "./mailbox-thread-context";
import { failureSign, type MailboxDeps, openOriginSession, type SessionOpenCheck } from "./mailbox-types";

/** Consecutive session creation/open failures before an origin stops spawning until `/new-jabbu` or `/resume-jabbu`. */
export const SESSION_CREATE_MAX_FAILURES = 3;
/** Cursor key prefix holding per-origin session creation failure counts and hold state. */
export const SESSION_CREATE_BUDGET_CURSOR_PREFIX = "session_create_budget:";

/** Error thrown before driver spawn once an origin exhausts its session creation failure budget. */
export class SessionCreateHeldError extends OmpDriverError {
	readonly failures: number;
	readonly lastReason: string;

	constructor(failures: number, lastReason: string) {
		super(
			"not_started",
			`세션 생성이 연속 실패해 보류 중입니다(${failures}회). 원인을 확인한 뒤 !resume 으로 쓰던 세션을 골라 이어가거나 !new 로 새 세션을 시작해 주세요`,
		);
		this.failures = failures;
		this.lastReason = lastReason;
	}
}

const SESSION_LEASE_HELD_MESSAGES: Record<Exclude<SessionLeaseStatus, "free">, string> = {
	held: "다른 omp 터미널이 이 세션을 잡고 있어 재개하지 않았습니다. 그 터미널에서 세션을 닫은 뒤 다시 보내 주세요.",
	unknown:
		"세션 점유 상태를 확인하지 못해 재개를 멈췄습니다(안전을 위해 보류). 잠시 뒤 다시 보내거나 !new 로 새 세션을 시작해 주세요.",
	timed_out: "세션 점유 확인이 제한 시간 안에 끝나지 않아 재개를 보류했습니다. 잠시 뒤 다시 보내 주세요.",
};

/** Error thrown before driver spawn when another omp process holds (or may hold) the session file about to be resumed. */
export class SessionLeaseHeldError extends OmpDriverError {
	readonly outcome: Exclude<SessionLeaseStatus, "free">;
	readonly detail: string | undefined;

	constructor(outcome: Exclude<SessionLeaseStatus, "free">, detail?: string) {
		super("not_started", SESSION_LEASE_HELD_MESSAGES[outcome]);
		this.outcome = outcome;
		this.detail = detail;
	}
}

/** Persisted per-origin session creation failure budget. */
export interface SessionCreateBudget {
	failures: number;
	exhausted: boolean;
	reason: string;
	updatedAt: number;
}

function createBudgetKey(originKey: string): string {
	return `${SESSION_CREATE_BUDGET_CURSOR_PREFIX}${originKey}`;
}

/** Reads the persisted session creation failure budget for `originKey`, or `undefined` when clean or malformed. */
export function readSessionCreateBudget(store: Store, originKey: string): SessionCreateBudget | undefined {
	const raw = store.getCursor(createBudgetKey(originKey));
	if (raw === undefined) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const { failures, exhausted, reason, updatedAt } = parsed as Partial<SessionCreateBudget>;
		if (
			typeof failures !== "number" ||
			!Number.isSafeInteger(failures) ||
			failures < 0 ||
			typeof exhausted !== "boolean" ||
			typeof reason !== "string" ||
			typeof updatedAt !== "number"
		) {
			return undefined;
		}
		return { failures, exhausted, reason, updatedAt };
	} catch {
		return undefined;
	}
}

/** Returns the budget iff `originKey` has exhausted its session creation failure budget and is held. */
export function isSessionCreateHeld(store: Store, originKey: string): SessionCreateBudget | undefined {
	const budget = readSessionCreateBudget(store, originKey);
	return budget?.exhausted === true ? budget : undefined;
}

/** Throws {@link SessionCreateHeldError} when `originKey` has exhausted its session creation budget. */
export function assertSessionCreateAllowed(store: Store, originKey: string, log: Logger): void {
	const held = isSessionCreateHeld(store, originKey);
	if (held === undefined) return;
	log.warn("session_create_held", { origin: originKey, failures: held.failures });
	throw new SessionCreateHeldError(held.failures, held.reason);
}

/**
 * Spawns a driver and opens the origin session while enforcing and updating the session-create failure budget. A child
 * taken over ready (`standbyOmp`) that fails either step is replaced once by one started now, and only that one's
 * failure counts. Only a new session is offered one; `stopping` (the mailbox opens nothing anymore) skips the replacement.
 */
export async function openOriginWithBudget(
	deps: Pick<MailboxDeps, "store" | "originKey" | "driverFactory" | "clock" | "log" | "checkSessionLease">,
	origin: OriginRow,
	expected: string | undefined,
	stopping: () => boolean = () => false,
): Promise<{ driver: OmpSessionDriver; check: SessionOpenCheck }> {
	const { store, originKey, driverFactory, clock, log } = deps;
	assertSessionCreateAllowed(store, originKey, log);
	// 재개할 세션 파일이 있을 때만 점유를 묻는다. 여기서 던지면 생성 실패 예산에 기록되지 않는다.
	let leaseFree = false;
	if (expected !== undefined) {
		const lease = await deps.checkSessionLease?.(originKey, expected);
		if (lease !== undefined && lease.status !== "free") {
			log.warn("session_lease_held", { origin: originKey, status: lease.status, detail: lease.detail });
			throw new SessionLeaseHeldError(lease.status, lease.detail);
		}
		leaseFree = lease?.status === "free";
	}
	for (let standby = expected === undefined && origin.sessionFile === null; ; standby = false) {
		const driver = driverFactory(originKey, origin.sessionDir, { standby });
		let started = false;
		try {
			await driver.start();
			started = true;
			const check = await openOriginSession(driver, origin, expected, { leaseFree });
			if (check.healed === true && check.skipped !== undefined)
				log.info("session_resume_healed", { origin: originKey, expected: check.expected, skipped: check.skipped });
			clearSessionCreateBudget(store, originKey);
			return { driver, check };
		} catch (error) {
			const adopted = standby && driver.adopted === true;
			if (started || adopted) await driver.stop().catch(() => undefined);
			if (!adopted) {
				recordSessionCreateFailure(store, originKey, failureSign(error), clock.now(), log);
				throw error;
			}
			if (stopping()) throw error;
			log.warn("standby_cold_retry", { origin: originKey, error: failureSign(error) });
		}
	}
}

/** Formats dispatch failure code, raw reason, and notice (keeping held-session guidance clear for the owner). */
export function dispatchFailureOutcome(
	failure: unknown,
	peer: TurnPeer | undefined,
	source: ThreadSource | undefined,
): { code: string; rawReason: string; notice: string } {
	const rawReason = failureSign(failure);
	if (failure instanceof SessionLeaseHeldError) {
		return {
			code: "session_lease_held",
			rawReason,
			notice:
				peer === undefined ? `[turn failed] ${rawReason}` : failedNotice("session_lease_held", peer, source, rawReason),
		};
	}
	if (failure instanceof SessionCreateHeldError) {
		return {
			code: "session_create_held",
			rawReason,
			notice:
				peer === undefined
					? `[turn failed] ${rawReason}`
					: failedNotice("session_create_held", peer, source, rawReason),
		};
	}
	const code = failure instanceof OmpDriverError ? failure.code : "dispatch_error";
	const notice =
		peer === undefined && NO_MODEL_SIGN.test(rawReason) ? NO_MODEL_NOTICE : failedNotice(code, peer, source, rawReason);
	return { code, rawReason, notice };
}

/** Increments consecutive session creation failures and marks the origin held once `maxFailures` is reached. */
export function recordSessionCreateFailure(
	store: Store,
	originKey: string,
	reason: string,
	now: number,
	log: Logger,
	maxFailures = SESSION_CREATE_MAX_FAILURES,
): SessionCreateBudget {
	const prev = readSessionCreateBudget(store, originKey);
	const failures = (prev?.failures ?? 0) + 1;
	const exhausted = failures >= maxFailures;
	const next: SessionCreateBudget = {
		failures,
		exhausted,
		reason: reason.slice(0, 240),
		updatedAt: now,
	};
	store.setCursor(createBudgetKey(originKey), JSON.stringify(next));
	if (exhausted && prev?.exhausted !== true) {
		log.error("session_create_budget_exhausted", { origin: originKey, failures, reason: next.reason });
	}
	return next;
}

/**
 * Gives a held origin exactly one more open attempt after a successful model heal: one failure is forgiven and the hold
 * lifted. A retry that fails again records the failure back up to the maximum and re-locks the origin. No-op without a
 * budget or with no failures.
 */
export function releaseSessionCreateBudgetForRetry(store: Store, originKey: string): void {
	const prev = readSessionCreateBudget(store, originKey);
	if (prev === undefined || prev.failures <= 0) return;
	const next: SessionCreateBudget = { ...prev, failures: Math.max(0, prev.failures - 1), exhausted: false };
	store.setCursor(createBudgetKey(originKey), JSON.stringify(next));
}

/** Clears the session creation failure budget after a healthy open or explicit epoch reset (`/new`, `/resume`). */
export function clearSessionCreateBudget(store: Store, originKey: string): void {
	store.deleteCursor(createBudgetKey(originKey));
}

/** Max non-transient failures for the same persisted preset value before it is abandoned until re-set. */
export const PRESET_MAX_NON_TRANSIENT_FAILURES = 2;
/** Max transient failures for an in-memory refusal fallback restore before dropping the pending restore. */
export const PRESET_MAX_TRANSIENT_FAILURES = 3;
/** Cursor key prefix tracking per-origin preset application failures. */
export const PRESET_GUARD_CURSOR_PREFIX = "preset_guard:";

export type PresetKind = "model" | "thinking";

interface PresetGuardEntry {
	value: string;
	failures: number;
	abandoned: boolean;
}

function presetKey(originKey: string, kind: PresetKind): string {
	return `${PRESET_GUARD_CURSOR_PREFIX}${kind}:${originKey}`;
}

function readPresetGuard(store: Store, originKey: string, kind: PresetKind): PresetGuardEntry | undefined {
	const raw = store.getCursor(presetKey(originKey, kind));
	if (raw === undefined) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const { value, failures, abandoned } = parsed as Partial<PresetGuardEntry>;
		if (typeof value !== "string" || typeof failures !== "number" || typeof abandoned !== "boolean") return undefined;
		return { value, failures, abandoned };
	} catch {
		return undefined;
	}
}

/** Whether a preset application error looks transient (timeout, dead child, throttle, or 5xx) rather than permanent. */
export function isTransientPresetFailure(error: unknown): boolean {
	if (error instanceof OmpDriverError && (error.code === "request_timeout" || error.code === "not_started")) {
		return true;
	}
	const { kind } = classifyFailure(failureSign(error));
	return kind === "transient" || kind === "provider_limit";
}

/** Whether applying `(kind, value)` on `originKey` has already been abandoned after repeated non-transient errors. */
export function isPresetAbandoned(store: Store, originKey: string, kind: PresetKind, value: string): boolean {
	const entry = readPresetGuard(store, originKey, kind);
	return entry !== undefined && entry.value === value && entry.abandoned;
}

/** Records a preset application error; transient failures do not consume the non-transient abandonment budget. */
export function recordPresetFailure(
	store: Store,
	originKey: string,
	kind: PresetKind,
	value: string,
	error: unknown,
	log: Logger,
): { failures: number; abandoned: boolean } {
	if (isTransientPresetFailure(error)) return { failures: 0, abandoned: false };
	const prev = readPresetGuard(store, originKey, kind);
	const failures = prev?.value === value ? prev.failures + 1 : 1;
	const abandoned = failures >= PRESET_MAX_NON_TRANSIENT_FAILURES;
	store.setCursor(
		presetKey(originKey, kind),
		JSON.stringify({ value, failures, abandoned } satisfies PresetGuardEntry),
	);
	if (abandoned && !(prev?.value === value && prev.abandoned)) {
		log.warn("preset_apply_abandoned", { origin: originKey, kind, value, failures });
	}
	return { failures, abandoned };
}

/** Clears the stored failure guard for `(originKey, kind)` after a successful apply or explicit user change. */
export function clearPresetFailure(store: Pick<Store, "deleteCursor">, originKey: string, kind: PresetKind): void {
	store.deleteCursor(presetKey(originKey, kind));
}

/** Materializes a freshly opened session file on disk before the first prompt; failures warn without dropping the turn. */
export async function persistFresh(
	driver: Pick<OmpSessionDriver, "ensureSessionOnDisk">,
	deps: Pick<MailboxDeps, "originKey" | "log">,
): Promise<string | undefined> {
	if (driver.ensureSessionOnDisk === undefined) return undefined;
	try {
		return await driver.ensureSessionOnDisk();
	} catch (error) {
		deps.log.warn("fresh_session_persist_failed", { origin: deps.originKey, error: String(error) });
		return undefined;
	}
}
