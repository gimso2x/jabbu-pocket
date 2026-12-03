// Pure helpers of `rpc-driver.ts` (kept apart so that file stays under its LOC baseline).
import { OmpDriverError, type OmpEntries, type OmpState } from "./driver";
import { type PromptResultFrame, RpcCommandError, type RpcState } from "./rpc-client";
import { isRecord } from "./type-guards";

/**
 * `leafId()` without moving the whole session through the pipe: reads `get_entries(since=cache.since)` so only the
 * entries after the last-seen cursor are serialized, and remembers the returned `leafId`. An `unknown_since` error
 * (cursor gone after a session switch or compaction) falls back to one full read and re-seeds the cache. A `null`
 * leafId (empty session) is never fed back as a cursor: omp only treats an absent `since` as "everything".
 */
export async function leafIdViaCursor(
	getEntries: (since?: string) => Promise<OmpEntries>,
	cache: { since?: string },
): Promise<string | null> {
	try {
		const slice = await getEntries(cache.since);
		cache.since = slice.leafId ?? undefined;
		return slice.leafId;
	} catch (error) {
		if (!(error instanceof OmpDriverError) || error.code !== "unknown_since") throw error;
		const full = await getEntries(undefined);
		cache.since = full.leafId ?? undefined;
		return full.leafId;
	}
}

export function listen<T>(s: Set<T>, f: T): () => void {
	s.add(f);
	return () => s.delete(f);
}

/** Coalesces concurrent async calls onto one in-flight promise and clears the slot once settled (or reset). */
export function singleFlight<T>(slot: { current?: Promise<T> }, start: () => Promise<T>): Promise<T> {
	if (slot.current !== undefined) return slot.current;
	const run = start().finally(() => {
		if (slot.current === run) slot.current = undefined;
	});
	slot.current = run;
	return run;
}

/** A finite number of at least `min`, else undefined. */
export function countOf(value: unknown, min: number): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= min ? value : undefined;
}

/**
 * `OmpState.context` from omp's `contextUsage`: nothing without a positive window (an unknown model), `tokens`/`percent`
 * null when omp sends no number (right after a compaction it does not know them yet).
 */
export function contextOf(usage: unknown): Pick<OmpState, "context"> {
	if (!isRecord(usage)) return {};
	const window = countOf(usage.contextWindow, 1);
	if (window === undefined) return {};
	const tokens = countOf(usage.tokens, 0) ?? null;
	return { context: { tokens, window, percent: tokens === null ? null : (countOf(usage.percent, 0) ?? null) } };
}

/** Maps raw `get_state` RPC data into normalized `OmpState`. */
export function stateOf(raw: RpcState): OmpState {
	const configured = raw.configuredThinkingLevel;
	return {
		sessionId: raw.sessionId,
		sessionFile: raw.sessionFile,
		idle: !raw.isStreaming && !raw.isCompacting,
		settled: raw.isSettled,
		queuedMessageCount: raw.queuedMessageCount,
		messageCount: raw.messageCount,
		model: raw.model?.id === undefined ? undefined : `${raw.model.provider ?? "?"}/${raw.model.id}`,
		...(raw.thinkingLevel === undefined ? {} : { thinking: raw.thinkingLevel }),
		...(typeof configured === "string" && configured !== raw.thinkingLevel ? { configuredThinking: configured } : {}),
		...contextOf(raw.contextUsage),
		...(typeof raw.fastModeEnabled === "boolean" ? { fastModeEnabled: raw.fastModeEnabled } : {}),
		...(typeof raw.fastModeActive === "boolean" ? { fastModeActive: raw.fastModeActive } : {}),
	};
}

export function toDriverError(error: unknown): unknown {
	if (!(error instanceof RpcCommandError)) return error;
	const code = error.code === "unknown_since" ? "unknown_since" : "rpc_error";
	return new OmpDriverError(code, error.message, { rpcCode: error.code, cause: error });
}

/** A turn's end as `#finalize` reads it (a `prompt_result`, or the end of the wait for an unsettled session). */
export type TurnEnd = Pick<PromptResultFrame, "status" | "error">;

const INCOMPLETE_STOP_REASONS: ReadonlySet<string> = new Set(["refusal", "content_filter", "length", "max_tokens"]);

/**
 * The failure of a run that ended with `agent_end`, read from its last assistant message like omp's own prompt
 * outcome (`error`, `aborted`/`cancelled`, or incomplete `stopReason` such as `refusal`/`content_filter`/`length`/
 * `max_tokens`); undefined when it completed normally.
 */
export function runFailure(messages: unknown): TurnEnd | undefined {
	if (!Array.isArray(messages)) return undefined;
	const last = messages.findLast((message) => isRecord(message) && message.role === "assistant");
	if (!isRecord(last)) return undefined;
	if (last.stopReason === "aborted" || last.stopReason === "cancelled") return { status: "aborted" };
	if (last.stopReason === "error") {
		const message =
			typeof last.errorMessage === "string" && last.errorMessage !== "" ? last.errorMessage : "omp run failed";
		return { status: "error", error: { message } };
	}
	if (typeof last.stopReason === "string" && INCOMPLETE_STOP_REASONS.has(last.stopReason)) {
		const message =
			typeof last.errorMessage === "string" && last.errorMessage !== ""
				? last.errorMessage
				: `omp run ended with stopReason ${last.stopReason}`;
		return { status: "error", error: { message } };
	}
	return undefined;
}
