/**
 * The owner-facing lines of the prompt cache monitor (`cache-monitor.ts`): a large unexpected miss and a new turn
 * on a cold cache. A number that is not a sane count (NaN, Infinity, negative — a poisoned record upstream) is
 * left out of the line instead of printed.
 */

/** A count or amount as a line prints it: a finite non-negative number. */
export const isCount = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0;

const kTokens = (tokens: number): string => `${Math.round(tokens / 1000)}k`;

/** Thread line for a large unexpected miss. */
export function formatCacheMissNotice(miss: {
	reason: string;
	missedTokens: number;
	cacheWrite: number;
	costCacheWrite: number;
}): string {
	const size = [miss.cacheWrite, miss.missedTokens].find((n) => isCount(n) && n > 0);
	const cost = isCount(miss.costCacheWrite) && miss.costCacheWrite > 0 ? `(≈$${miss.costCacheWrite.toFixed(2)})` : "";
	const tokens = size === undefined ? "" : ` ${kTokens(size)} 토큰`;
	return `⚠️ 프롬프트 캐시 재작성${tokens}${cost} — 원인 ${miss.reason}`;
}

/** Thread line for a new turn on a cold cache; the cost part is left out when the price is unknown. */
export function formatColdCacheNotice(info: { prefixTokens: number; idleMs: number; estimatedCost?: number }): string {
	const parts = [
		isCount(info.prefixTokens) ? `컨텍스트 ${kTokens(info.prefixTokens)}` : "",
		isCount(info.idleMs) ? `마지막 호출 ${Math.floor(info.idleMs / 3_600_000)}시간 전` : "",
	].filter((part) => part !== "");
	const detail = parts.length === 0 ? "" : `(${parts.join(", ")})`;
	const cost = isCount(info.estimatedCost) ? `이번 턴에 약 $${info.estimatedCost.toFixed(2)} 재작성 — ` : "";
	return `ℹ️ 캐시가 식은 대화입니다${detail}. ${cost}새로 시작하려면 /new-jabbu`;
}
