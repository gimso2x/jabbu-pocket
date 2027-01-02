import { isRecord, num } from "../omp/type-guards";
import { mergeResetCredits, parseResetCredits, type UsageResetCredits } from "../omp/usage-json";
import type { UsageRow } from "../ops/usage-limits-agy";
import { clampPct } from "../ops/usage-limits-agy";

/** Used percent (0..100) of one `amount` of `omp usage --json`; undefined when it cannot be computed. */
function usedPercent(amount: Record<string, unknown>): number | undefined {
	// What is spent: the used figure, else the whole less what remains.
	const spent = (used: unknown, remaining: unknown, whole: number): number | undefined => {
		const left = num(remaining);
		return num(used) ?? (left === undefined ? undefined : whole - left);
	};
	const byFraction = spent(amount.usedFraction, amount.remainingFraction, 1);
	if (byFraction !== undefined) return clampPct(byFraction * 100);
	const whole = num(amount.limit) ?? 0;
	const ofLimit = whole > 0 ? spent(amount.used, amount.remaining, whole) : undefined;
	if (ofLimit !== undefined) return clampPct((ofLimit / whole) * 100);
	const percent = amount.unit === "percent" ? spent(amount.used, amount.remaining, 100) : undefined;
	return percent === undefined ? undefined : clampPct(percent);
}

/** Weekly `window.id`s: `7d` is Anthropic's, `1w` Zai's (2026-11-16 `omp usage --json`). */
const WEEKLY_IDS: Record<string, true> = { weekly: true, "7d": true, "1w": true };

/**
 * `omp usage --json` rows of every report (one provider per command), or the path of the first mismatching field.
 * `window.id` `5h` is the five-hour window, {@link WEEKLY_IDS} the weekly one, anything else `other`; a limit with
 * no `window` is a cap with no reset window, so it reads as
 * `other` with the limit label instead of blanking the provider's card. A present window still requires an `id`.
 */
export function parseOmp(value: unknown): UsageRow[] | string {
	if (!isRecord(value) || !Array.isArray(value.reports)) return "reports";
	const rows: UsageRow[] = [];
	for (const [r, report] of value.reports.entries()) {
		if (!isRecord(report) || !Array.isArray(report.limits)) return `reports.${r}.limits`;
		for (const [l, limit] of report.limits.entries()) {
			const at = `reports.${r}.limits.${l}`;
			if (!isRecord(limit) || typeof limit.label !== "string") return `${at}.label`;
			// A limit with no window is a cap with no reset window: read it as `other`, labelled as omp wrote it.
			const window = limit.window === undefined ? { id: "other", label: limit.label } : limit.window;
			if (!isRecord(window) || typeof window.id !== "string") return `${at}.window.id`;
			const usedPct = isRecord(limit.amount) ? usedPercent(limit.amount) : undefined;
			if (usedPct === undefined) return `${at}.amount`;
			if (window.resetsAt !== undefined && (typeof window.resetsAt !== "number" || !Number.isFinite(window.resetsAt))) {
				return `${at}.window.resetsAt`;
			}
			rows.push({
				label: limit.label,
				window: window.id === "5h" ? "5h" : WEEKLY_IDS[window.id] === true ? "weekly" : "other",
				windowLabel: typeof window.label === "string" ? window.label : window.id,
				remainingPct: clampPct(Math.round(100 - usedPct)),
				...(typeof window.resetsAt === "number" ? { resetsAt: window.resetsAt } : {}),
			});
		}
	}
	return value.reports.length === 0 ? "reports" : rows;
}

/** Merges saved reset credit inventories across every report in an `omp usage --json` response. */
export function parseOmpResetCredits(value: unknown): UsageResetCredits | undefined {
	if (!isRecord(value) || !Array.isArray(value.reports)) return undefined;
	const entries: UsageResetCredits[] = [];
	for (const report of value.reports) {
		if (!isRecord(report)) continue;
		const parsed = parseResetCredits(report.resetCredits);
		if (parsed !== undefined) entries.push(parsed);
	}
	return mergeResetCredits(entries);
}
