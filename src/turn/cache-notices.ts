/**
 * The owner-facing lines of the prompt cache monitor (`cache-monitor.ts`): a large unexpected miss and a new turn
 * on a cold cache. A number that is not a sane count (NaN, Infinity, negative — a poisoned record upstream) is
 * left out of the line instead of printed.
 */

/** A count or amount as a line prints it: a finite non-negative number. */
export const isCount = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0;

const kTokens = (tokens: number): string => `${Math.round(tokens / 1000)}k`;

/** Thread line for a large unexpected miss: "재작성" with the tokens written back, else "미스" with the tokens not read. */
export function formatCacheMissNotice(miss: {
	reason: string;
	missedTokens: number;
	cacheWrite: number;
	costCacheWrite: number;
}): string {
	const rewritten = isCount(miss.cacheWrite) && miss.cacheWrite > 0;
	const missed = isCount(miss.missedTokens) ? miss.missedTokens : 0;
	const size = rewritten ? miss.cacheWrite : missed;
	const cost = isCount(miss.costCacheWrite) && miss.costCacheWrite > 0 ? `(≈$${miss.costCacheWrite.toFixed(2)})` : "";
	const tokens = size === 0 ? "" : ` ${kTokens(size)} 토큰`;
	return `⚠️ 프롬프트 캐시 ${rewritten ? "재작성" : "미스"}${tokens}${cost} — 원인 ${miss.reason}`;
}

/** An unexpected cache write or miss whose size or price is worth a look (`cache-monitor.ts` `classifyCacheEconomics`). */
export interface CacheEconomicsAlert {
	kind: "expensive_cache_miss" | "cache_write_spike";
	cacheWrite: number;
	cacheRead: number;
	costCacheWrite: number;
	hitRate: number;
}

/** One-line summary of a cache economics alert; a figure that is not a sane count is left out of the line. */
export function formatCacheEconomicsNotice(alert: CacheEconomicsAlert): string {
	const label = alert.kind === "expensive_cache_miss" ? "비싼 캐시 미스" : "캐시 쓰기 급증";
	const parts = [
		isCount(alert.cacheWrite) ? `쓰기 ${kTokens(alert.cacheWrite)} 토큰` : "",
		isCount(alert.cacheRead) ? `읽기 ${kTokens(alert.cacheRead)} 토큰` : "",
		isCount(alert.hitRate) ? `적중률 ${Math.round(alert.hitRate * 100)}%` : "",
		isCount(alert.costCacheWrite) && alert.costCacheWrite > 0 ? `≈$${alert.costCacheWrite.toFixed(2)}` : "",
	].filter((part) => part !== "");
	return `⚠️ 캐시 경제성 ${label}${parts.length === 0 ? "" : ` — ${parts.join(", ")}`}`;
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
