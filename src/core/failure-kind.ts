/*
 * Turn failure reason classification.
 * Pure functions: no clock, no I/O. `provider_limit` is checked before `transient` because `TRANSIENT` in
 * `stuck.ts` also matches 429 / rate-limit / too many requests.
 */

import * as p from "./failure-patterns";
import { STUCK_LOOP_PREFIX, TRANSIENT } from "./stuck";

export { exitReason, PROVIDER_LIMIT } from "./failure-patterns";

export type FailureKind =
	| "provider_limit"
	| "context_overflow"
	| "auth"
	| "payload_too_large"
	| "model_rejected"
	| "tool_history_rejected"
	| "provider_refusal"
	| "schema_enforcement_failed"
	| "transient"
	| "omp_silent_exit"
	| "stuck_loop"
	| "unknown";

export interface FailureClassification {
	kind: FailureKind;
	/** Sub-classification for `provider_limit`: durable `quota` vs short-window `rate_limited`. */
	limitScope?: p.ProviderLimitScope;
	/** Raw extracted reset moment (e.g. `"2026-11-20 12:15:02"`) or relative text (`"<기간> 뒤"`), only for `provider_limit`. */
	resetAt?: string;
}

const RESET_HHMM_PATTERN =
	/^(?:\d{4}-\d{2}-\d{2}[ T])?(\d{1,2}:\d{2})(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/i;

/** Extracts a raw reset timestamp or `"<duration> 뒤"` phrase when present. */
export function extractResetAt(reason: string): string | undefined {
	return p.extractResetDurationOrTime(reason);
}

/** Formats an extracted reset value into the notice phrase (`"HH:MM 이후"` or `"<기간> 뒤"`). */
export function formatResetHint(resetAt: string): string {
	if (resetAt.endsWith(" 뒤")) return resetAt;
	const hhmm = RESET_HHMM_PATTERN.exec(resetAt)?.[1];
	return `${hhmm ?? resetAt} 이후`;
}

/** Classifies a turn failure reason into one of the twelve failure kinds. */
export function classifyFailure(reason: string): FailureClassification {
	if (reason.startsWith(STUCK_LOOP_PREFIX)) return { kind: "stuck_loop" };
	if (p.PROMPT_FINGERPRINT_REJECTED.test(reason)) return { kind: "unknown" };
	if (
		p.REQUEST_TOO_LARGE_FOR.test(reason) &&
		!p.isBillingExhausted(reason) &&
		!p.CONTEXT_OVERFLOW.test(reason) &&
		!p.isAuthError(reason)
	) {
		return { kind: "payload_too_large" };
	}
	if (p.isBillingExhausted(reason) || p.IN_FLIGHT_CREDIT_HOLD.test(reason) || p.PROVIDER_LIMIT.test(reason)) {
		const limitScope = p.classifyLimitScope(reason);
		const resetAt = extractResetAt(reason);
		return { kind: "provider_limit", limitScope, ...(resetAt === undefined ? {} : { resetAt }) };
	}
	if (p.CONTEXT_OVERFLOW.test(reason)) return { kind: "context_overflow" };
	if (p.isSoftThrottle403(reason)) {
		const resetAt = extractResetAt(reason);
		return { kind: "provider_limit", limitScope: "rate_limited", ...(resetAt === undefined ? {} : { resetAt }) };
	}
	if (p.OAUTH_REFRESH_STALLED.test(reason)) return { kind: "transient" };
	if (p.isAuthError(reason)) return { kind: "auth" };
	if (p.isPayloadTooLarge(reason)) return { kind: "payload_too_large" };
	if (p.MODEL_REJECTED.test(reason)) return { kind: "model_rejected" };
	if (p.TOOL_HISTORY_REJECTED.test(reason)) return { kind: "tool_history_rejected" };
	if (p.PROVIDER_REFUSAL.test(reason)) return { kind: "provider_refusal" };
	if (p.SCHEMA_ENFORCEMENT_FAILED.test(reason)) return { kind: "schema_enforcement_failed" };
	if (
		TRANSIENT.test(reason) ||
		p.SERVER_UNAVAILABLE.test(reason) ||
		p.OMP_RPC_BROKEN.test(reason) ||
		p.MALFORMED_PROVIDER_STREAM.test(reason)
	)
		return { kind: "transient" };
	if (p.OMP_SILENT_EXIT.test(reason)) return { kind: "omp_silent_exit" };
	return { kind: "unknown" };
}
