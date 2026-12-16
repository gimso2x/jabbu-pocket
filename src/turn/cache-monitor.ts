/**
 * Prompt cache miss classifier for omp calls (after jcode's `kv_cache_monitor.rs`): each assistant call's usage is
 * compared with the previous call's reusable prefix, and a large shortfall is named by its likeliest cause.
 * Pure functions plus one small per-origin state object; the mailbox feeds it and decides who hears about it.
 */
import { AGY_PROVIDER } from "../omp/agy-acp-wire";
import { type CacheEconomicsAlert, isCount } from "./cache-notices";

/** A call must have had, and missed, at least this many prefix tokens to count as a miss. */
export const MIN_MISS_TOKENS = 20_000;
/** A `child_restart`/`unexplained` miss this large is told to the owner (once per origin per day). */
export const CACHE_MISS_NOTIFY_TOKENS = 150_000;
/** How long one origin stays quiet after a cache miss notice. */
export const CACHE_MISS_NOTIFY_MS = 24 * 60 * 60_000;
/** A conversation this large resumed past its cache TTL gets a warning line at its new turn. */
export const COLD_CACHE_WARN_TOKENS = 200_000;
/** A call that writes this many tokens to the cache while reading fewer back is a cache write spike. */
export const CACHE_WRITE_SPIKE_TOKENS = 25_000;
/** A call whose cache write costs at least this many dollars at a low hit rate is an expensive cache miss. */
export const EXPENSIVE_MISS_COST_USD = 0.05;
/** Hit rate (`cacheRead` of the whole prompt) below which a costly cache write counts as a miss. */
export const EXPENSIVE_MISS_HIT_RATE = 0.25;
/** Anthropic prompt cache lifetime under omp's OAuth "long" cache control (measured: 15-60 min gaps stay warm). */
const ANTHROPIC_CACHE_TTL_MS = 60 * 60_000;

export type CacheMissReason = "model_switch" | "compaction" | "expired" | "child_restart" | "unexplained";

/** One assistant call as the classifier sees it (`costCacheWrite`: dollar cost of its cache write, 0 when unknown). */
export interface CacheCall {
	at: number;
	provider: string;
	model: string;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	costCacheWrite: number;
}

/** Why a cache could have been dropped since the baseline call: a new omp child took the session over / it was compacted. */
export interface CacheFlags {
	childRestarted: boolean;
	compacted: boolean;
}

/** The previous call's reusable prefix (`prefix` = `cacheRead + cacheWrite` of that call). */
export interface CacheBaseline {
	at: number;
	provider: string;
	model: string;
	prefix: number;
}

export interface CacheMiss {
	reason: CacheMissReason;
	/** Baseline prefix the call did not read from the cache. */
	missedTokens: number;
	cacheWrite: number;
	costCacheWrite: number;
	gapMs: number;
	/** The baseline prefix. */
	prefixTokens: number;
}

/** Cache lifetime of a provider; `undefined` when unknown (no `expired` verdict, no cold warning). */
export function cacheTtlMs(provider: string): number | undefined {
	return provider === "anthropic" ? ANTHROPIC_CACHE_TTL_MS : undefined;
}

/**
 * A miss when the baseline prefix and the part of it not read are both at least `MIN_MISS_TOKENS`. A call whose whole
 * prompt is `MIN_MISS_TOKENS` or more shorter than the baseline prefix had its history rewritten: a compaction, also
 * when no `auto_compaction_end` marked it before the call (omp may emit that event detached, after the turn went on).
 */
export function classifyCacheMiss(
	baseline: CacheBaseline | undefined,
	call: CacheCall,
	flags: CacheFlags,
): CacheMiss | undefined {
	if (baseline === undefined || baseline.prefix < MIN_MISS_TOKENS) return undefined;
	const missedTokens = baseline.prefix - call.cacheRead;
	if (missedTokens < MIN_MISS_TOKENS) return undefined;
	const gapMs = call.at - baseline.at;
	const ttl = cacheTtlMs(baseline.provider);
	const shrank = call.input + call.cacheRead + call.cacheWrite + MIN_MISS_TOKENS <= baseline.prefix;
	const reason: CacheMissReason =
		call.provider !== baseline.provider || call.model !== baseline.model
			? "model_switch"
			: flags.compacted
				? "compaction"
				: ttl !== undefined && gapMs > ttl
					? "expired"
					: shrank
						? "compaction"
						: flags.childRestarted
							? "child_restart"
							: "unexplained";
	return {
		reason,
		missedTokens,
		cacheWrite: call.cacheWrite,
		costCacheWrite: call.costCacheWrite,
		gapMs,
		prefixTokens: baseline.prefix,
	};
}

/** Largest count a usage report may carry: above it (1e308, Infinity) is a corrupt record, not a call. */
const MAX_COUNT = Number.MAX_SAFE_INTEGER;

/** A usage count as reported: a sane number at most `MAX_COUNT`; `undefined` for anything else, also when absent. */
const count = (value: unknown): number | undefined =>
	typeof value === "number" && isCount(value) && value <= MAX_COUNT ? value : undefined;

/**
 * The call an omp assistant message (`message_end` payload or session entry message) reports; else `undefined`.
 * The usage must be an object carrying `input`, `cacheRead` and `cacheWrite` as counts — an array, a missing or a
 * negative count, NaN, Infinity or an absurd size is a corrupt record, which is no call: a zero-count call would read
 * as a miss of the whole baseline and a huge one would poison the baseline. All three counts at zero (an `aborted` or
 * `error` message whose request never reached the model) is no call either: nothing was read, written or sent.
 */
export function cacheCallOf(message: unknown, at: number): CacheCall | undefined {
	if (typeof message !== "object" || message === null) return undefined;
	const { role, usage, provider, model } = message as Record<string, unknown>;
	if (role !== "assistant" || provider === AGY_PROVIDER) return undefined; // agy usage sums a whole turn's steps
	if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return undefined;
	const counts = usage as Record<string, unknown>;
	const input = count(counts.input);
	const cacheRead = count(counts.cacheRead);
	const cacheWrite = count(counts.cacheWrite);
	if (input === undefined || cacheRead === undefined || cacheWrite === undefined) return undefined;
	if (input + cacheRead + cacheWrite === 0) return undefined;
	const costCacheWrite =
		counts.cost === undefined ? 0 : count((counts.cost as Record<string, unknown> | null)?.cacheWrite);
	if (costCacheWrite === undefined) return undefined;
	return {
		at,
		provider: typeof provider === "string" ? provider : "",
		model: typeof model === "string" ? model : "",
		input,
		cacheRead,
		cacheWrite,
		costCacheWrite,
	};
}

/** One origin's cache state: the baseline, the pending causes and the last known cache write price. */
export class CacheMonitor {
	#baseline: CacheBaseline | undefined;
	#flags: CacheFlags = { childRestarted: false, compacted: false };
	#writeCostPerToken: number | undefined;

	get baseline(): CacheBaseline | undefined {
		return this.#baseline;
	}

	/** Dollars per cache-write token from the latest call that reported both; `undefined` before one. */
	get writeCostPerToken(): number | undefined {
		return this.#writeCostPerToken;
	}

	/** A new child took the session over: the next call is judged with `childRestarted`. */
	markChildRestart(): void {
		this.#flags.childRestarted = true;
	}

	/** The session was compacted: the next call is judged with `compacted`. */
	markCompacted(): void {
		this.#flags.compacted = true;
	}

	/** Sets the baseline from a call read back from the session, only while none is known. */
	seed(call: CacheCall): void {
		if (this.#baseline !== undefined) return;
		this.#learnPrice(call);
		this.#setBaseline(call);
	}

	/** Classifies one call, clears pending causes, moves baseline (same-model zero-prefix keeps it; uncached model switch clears it). */
	observe(call: CacheCall): CacheMiss | undefined {
		const miss = classifyCacheMiss(this.#baseline, call, this.#flags);
		this.#flags = { childRestarted: false, compacted: false };
		this.#learnPrice(call);
		if (miss?.reason === "model_switch" && call.cacheRead + call.cacheWrite === 0) this.#baseline = undefined;
		else this.#setBaseline(call);
		return miss;
	}

	#setBaseline(call: CacheCall): void {
		const prefix = call.cacheRead + call.cacheWrite;
		// The finite check guards a call handed in directly (a parsed one already carries sane counts).
		if (Number.isFinite(prefix) && prefix > 0)
			this.#baseline = { at: call.at, provider: call.provider, model: call.model, prefix };
	}

	#learnPrice(call: CacheCall): void {
		if (call.cacheWrite > 0 && call.costCacheWrite > 0) this.#writeCostPerToken = call.costCacheWrite / call.cacheWrite;
	}
}

/** Whether a new turn resumes a prefix of `tokens`+ past its provider's cache TTL (TTL unknown: never). */
export function shouldRotateOnColdResume(baseline: CacheBaseline | undefined, now: number, tokens: number): boolean {
	if (baseline === undefined || baseline.prefix < tokens) return false;
	const ttl = cacheTtlMs(baseline.provider);
	return ttl !== undefined && now - baseline.at > ttl;
}

/** Whether a new turn on this baseline starts with a cold cache worth a warning. */
export const isColdCache = (baseline: CacheBaseline | undefined, now: number): boolean =>
	shouldRotateOnColdResume(baseline, now, COLD_CACHE_WARN_TOKENS);

/**
 * An alert when a call's cache write is costly or large against what it read back, with a baseline to compare to.
 * A cold start with a known cause (`compaction`, `model_switch`, `expired`) is normal and raises none.
 */
export function classifyCacheEconomics(
	baseline: CacheBaseline | undefined,
	call: CacheCall,
	options?: { missReason?: string },
): CacheEconomicsAlert | undefined {
	if (baseline === undefined) return undefined;
	const reason = options?.missReason;
	if (reason === "compaction" || reason === "model_switch" || reason === "expired") return undefined;
	const total = call.cacheRead + call.cacheWrite + call.input;
	if (!Number.isFinite(total) || total <= 0) return undefined;
	const hitRate = call.cacheRead / total;
	const { cacheWrite, cacheRead, costCacheWrite } = call;
	const alert = { cacheWrite, cacheRead, costCacheWrite, hitRate };
	if (call.costCacheWrite >= EXPENSIVE_MISS_COST_USD && hitRate < EXPENSIVE_MISS_HIT_RATE) {
		return { kind: "expensive_cache_miss", ...alert };
	}
	if (call.cacheWrite >= CACHE_WRITE_SPIKE_TOKENS && call.cacheRead < call.cacheWrite) {
		return { kind: "cache_write_spike", ...alert };
	}
	return undefined;
}

export type { CacheEconomicsAlert } from "./cache-notices";
export { formatCacheEconomicsNotice, formatCacheMissNotice, formatColdCacheNotice } from "./cache-notices";
