import { classifyFailure } from "../core/failure-kind";
import { isBillingExhausted } from "../core/failure-patterns";
import { parseResetAtMs } from "../ops/quota-recovery";
import { COST_CAP_STOP_PREFIX } from "../turn/turn-cap";

/** Upper cap on reset-hint or caller-requested monitor backoff delay (6 hours). */
export const MONITOR_RESET_BACKOFF_CAP_MS = 6 * 60 * 60_000;

function extractMonitorFailureCore(error: string): string {
	const firstLine = error.split("\n", 1)[0] ?? error;
	return firstLine
		.replace(/^\[(?:turn|command|report|verbatim) failed\]\s*/, "")
		.replace(/\s+—.*$/, "")
		.trim();
}

/**
 * Decides the retry delay (ms) for a failed monitor event, or `undefined` when it must settle terminally as
 * `failed_no_retry`. Permanent errors (`auth`, `model_rejected`, `payload_too_large`, `provider_refusal`,
 * `schema_enforcement_failed`, `cost_cap`, billing exhaustion) and turns where tools may have run (`toolsMayHaveRun: true`) end
 * immediately unless `retry: true` is
 * explicitly passed; `provider_limit` reset hints extend the base backoff up to `MONITOR_RESET_BACKOFF_CAP_MS`.
 */
export function monitorRetryDelayMs(input: {
	error: string;
	attempts: number;
	baseBackoffs: readonly number[];
	now: number;
	timezone: string;
	retry?: boolean;
	minDelayMs?: number;
	toolsMayHaveRun?: boolean;
}): number | undefined {
	if (input.retry === false) return undefined;
	const core = extractMonitorFailureCore(input.error);
	const classified = classifyFailure(core);
	const permanent =
		classified.kind === "auth" ||
		classified.kind === "model_rejected" ||
		classified.kind === "payload_too_large" ||
		classified.kind === "provider_refusal" ||
		classified.kind === "schema_enforcement_failed" ||
		core.startsWith(COST_CAP_STOP_PREFIX) ||
		(classified.kind === "provider_limit" && isBillingExhausted(core));
	if (input.retry !== true && (input.toolsMayHaveRun === true || permanent)) return undefined;
	const base = input.baseBackoffs[input.attempts - 1];
	if (base === undefined) return undefined;
	const explicitMin =
		input.minDelayMs !== undefined && Number.isFinite(input.minDelayMs) && input.minDelayMs > 0
			? Math.min(Math.round(input.minDelayMs), MONITOR_RESET_BACKOFF_CAP_MS)
			: 0;
	let resetDelay = 0;
	if (classified.kind === "provider_limit" && classified.resetAt !== undefined) {
		const resetMs = parseResetAtMs(classified.resetAt, input.now, input.timezone);
		if (resetMs !== undefined && resetMs > input.now) {
			resetDelay = Math.min(resetMs - input.now, MONITOR_RESET_BACKOFF_CAP_MS);
		}
	}
	return Math.max(base, explicitMin, resetDelay);
}
