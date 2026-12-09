import { MONITOR_ORIGIN_PREFIX } from "../monitors/ledger";
import { turnAnswerParts } from "../omp/answers";
import { entryText, type OmpEntry, type OmpEvent } from "../omp/driver";
import { TAIL_WAIT_END_EVENT, TAIL_WAIT_START_EVENT } from "../omp/rpc-driver";
import { isRecord } from "../omp/type-guards";
import {
	type ActiveTurn,
	type MailboxDeps,
	type MailboxHost,
	minutes,
	type StallEscalation,
	type StallPhase,
	sessionToResume,
} from "./mailbox-types";
import { hasToolBlock, readSessionEntriesSince } from "./tool-free-recovery";
import {
	FIRST_EVENT_STALL_MS,
	isTurnPromptFor,
	MONITOR_FIRST_EVENT_ABORT_MS,
	MONITOR_STALL_ABORT_MS,
	promptTextOf,
	STALL_NOTIFY_COUNT,
	STALL_NOTIFY_MS,
	type TurnTimeouts,
} from "./types";

/** Proven completed answer read from the origin's session JSONL before a stall abort. */
export interface StalledAnswerProof {
	text: string;
	parts: string[];
	assistantEntryId: string;
}

/** Stall-abort notice retries: the post reports not delivered, so the abort waits this long between tries. */
const STALL_ABORT_NOTICE_ATTEMPTS = 3;
const STALL_ABORT_NOTICE_RETRY_MS = 250;

/**
 * Verifies from session entries that every prompt of the turn landed in order and the last message after the final
 * prompt is a non-empty, error-free assistant `stop` reply without pending tool blocks. Fails closed (`undefined`)
 * on any missing prompt, incomplete stopReason, errorMessage, tool block, or empty text.
 */
export function proveCompletedAnswer(
	entries: readonly OmpEntry[],
	prompts: readonly string[],
	lastOnly: boolean,
): StalledAnswerProof | undefined {
	if (prompts.length === 0) return undefined;
	let searchFrom = 0;
	let firstPromptAt = -1;
	let lastPromptAt = -1;
	for (const prompt of prompts) {
		let matchedAt = -1;
		for (let i = searchFrom; i < entries.length; i++) {
			const entry = entries[i];
			if (
				entry !== undefined &&
				entry.type === "message" &&
				entry.message?.role === "user" &&
				isTurnPromptFor(entryText(entry), prompt)
			) {
				matchedAt = i;
				break;
			}
		}
		if (matchedAt === -1) return undefined;
		if (firstPromptAt === -1) firstPromptAt = matchedAt;
		lastPromptAt = matchedAt;
		searchFrom = matchedAt + 1;
	}
	const afterLast = entries.slice(lastPromptAt + 1);
	const last = afterLast.findLast((entry) => entry.type === "message");
	const msg: unknown = last?.message;
	if (last === undefined || !isRecord(msg)) return undefined;
	if (msg.role !== "assistant" || msg.stopReason !== "stop") return undefined;
	if (typeof msg.errorMessage === "string" && msg.errorMessage.trim() !== "") return undefined;
	if (hasToolBlock(msg.content)) return undefined;
	const lastText = entryText(last);
	if (lastText.trim() === "") return undefined;
	if (lastOnly) return { text: lastText, parts: [lastText], assistantEntryId: last.id };
	const parts = turnAnswerParts(entries.slice(firstPromptAt + 1));
	return parts.length === 0 ? undefined : { text: parts.join("\n\n"), parts, assistantEntryId: last.id };
}

/** Reads the turn's session JSONL on disk and probes whether a concluded reply already landed for all dispatched rows. */
export function probeStalledAnswer(
	deps: Pick<MailboxDeps, "store" | "log" | "originKey">,
	turn: ActiveTurn,
	sessionFile: string | undefined,
): StalledAnswerProof | undefined {
	const origin = deps.store.getOrigin(deps.originKey);
	const file = origin?.sessionFile ?? sessionFile ?? (origin === undefined ? undefined : sessionToResume(origin));
	if (file === undefined) return undefined;
	const prompts = deps.store
		.listInbound({ originKey: deps.originKey, state: "dispatched" })
		.filter((row) => row.opRef === turn.opRef)
		.map((row) => promptTextOf(row.textRef));
	if (prompts.length === 0) return undefined;
	try {
		const entries = readSessionEntriesSince(file, turn.entryCursor);
		if (entries === undefined) return undefined;
		return proveCompletedAnswer(entries, prompts, deps.originKey.startsWith(MONITOR_ORIGIN_PREFIX));
	} catch (error) {
		deps.log.warn("stall_probe_failed", { origin: deps.originKey, opRef: turn.opRef, file, error: String(error) });
		return undefined;
	}
}

/**
 * Before aborting a stalled monitor turn, probes the session JSONL while the child context is still intact; if a
 * completed reply is proven, settles the turn as completed (stopping the wedged child) without posting a failure notice.
 */
export async function abortStalledTurn(
	host: MailboxHost,
	turn: ActiveTurn,
	info: StallEscalation,
	sessionFile: string | undefined,
	abortWith: (turn: ActiveTurn, error: string, stopFirst: boolean, warnEvent: string) => Promise<void>,
): Promise<void> {
	const driver = host.driver();
	if (!driver || host.turn() !== turn || turn.finalArrived) return;
	const { originKey, log, onStallEscalate } = host.deps;
	const proof = probeStalledAnswer(host.deps, turn, sessionFile);
	if (proof !== undefined) {
		log.info("stall_abort_recovered", {
			origin: originKey,
			opRef: turn.opRef,
			entry: proof.assistantEntryId,
			silentMs: info.totalSilentMs,
			chars: proof.text.length,
		});
		await host.onFinal(driver, { opRef: turn.opRef, status: "completed", text: proof.text }, true);
		return;
	}
	log.warn("stall_escalated", {
		origin: originKey,
		opRef: turn.opRef,
		kind: info.kind,
		phase: info.phase,
		count: info.count,
		totalSilentMs: info.totalSilentMs,
	});
	// The abort notice is the owner's only trace of the abort, and the turn never judges again: retry it while
	// the post reports not delivered (the incident is already un-resolved, so a retry re-notifies). A throw
	// still only logs, as before.
	const escalate = async (): Promise<boolean | undefined> => {
		try {
			return await onStallEscalate?.(info);
		} catch (error) {
			log.warn("stall_escalate_failed", { origin: originKey, opRef: turn.opRef, error: String(error) });
			return undefined;
		}
	};
	let delivered = await escalate();
	for (let attempt = 1; delivered === false && attempt < STALL_ABORT_NOTICE_ATTEMPTS; attempt += 1) {
		await new Promise<void>((resolve) => setTimeout(resolve, STALL_ABORT_NOTICE_RETRY_MS));
		delivered = await escalate();
	}
	if (delivered === false)
		log.warn("stall_abort_notice_failed", {
			origin: originKey,
			opRef: turn.opRef,
			attempts: STALL_ABORT_NOTICE_ATTEMPTS,
		});
	await abortWith(turn, `stall_abort silent=${minutes(info.totalSilentMs)}`, true, "stall_abort_failed");
}

/** Evaluates accumulated silence against notify/abort thresholds; aborts probe the session JSONL first. */
export async function judgeStallTurn(input: {
	host: MailboxHost;
	turn: ActiveTurn;
	stalled: boolean;
	lastEventAt: number;
	sessionFile: string | undefined;
	now: number;
	abortWith: (turn: ActiveTurn, error: string, stopFirst: boolean, warnEvent: string) => Promise<void>;
}): Promise<void> {
	const { host, turn, stalled, lastEventAt, sessionFile, now, abortWith } = input;
	if (turn.stallEscalated) return;
	const { originKey, log, onStallEscalate, turnTimeouts } = host.deps;
	const phase = stallPhaseOf(turn);
	const kind = originKey.startsWith(MONITOR_ORIGIN_PREFIX) ? "abort" : "notify";
	// A-1: a monitor turn that never produced output aborts early on silence measured from its start, bypassing the
	// `stallCount === 0` guard (the first stall may not have begun yet); after the first response the usual
	// accumulated-silence thresholds apply.
	const totalSilentMs =
		phase === "first_event" && kind === "abort"
			? now - turn.startedMono
			: turn.stallSilentMs + (stalled ? now - lastEventAt : 0);
	const over =
		phase === "first_event" && kind === "abort"
			? totalSilentMs >= monitorFirstEventAbortMs(turnTimeouts?.())
			: turn.stallCount > 0 &&
				((kind === "abort" && totalSilentMs >= MONITOR_STALL_ABORT_MS) ||
					(kind === "notify" && (turn.stallCount >= STALL_NOTIFY_COUNT || totalSilentMs >= STALL_NOTIFY_MS)));
	if (!over) return;
	const info: StallEscalation = {
		originKey,
		threadRef: turn.threadRef,
		opRef: turn.opRef,
		kind,
		phase,
		count: turn.stallCount,
		totalSilentMs,
	};
	if (kind === "abort") {
		turn.stallEscalated = true;
		host.background("stall_abort_settle_failed", () => abortStalledTurn(host, turn, info, sessionFile, abortWith));
		return;
	}
	log.warn("stall_escalated", { origin: originKey, opRef: turn.opRef, kind, phase, count: info.count, totalSilentMs });
	const outcome = onStallEscalate?.(info);
	turn.stallEscalated = true;
	if ((await outcome) === false) turn.stallEscalated = false;
}

/**
 * A-1 first-response events: the driver events that prove the turn's model or tools produced output. Until one
 * arrives, the turn is in the `first_event` stall phase and start lifecycle frames must not refresh its clocks.
 * Assistant `message_end` is not in the set: its `message` payload decides, via `isFirstResponseEvent`.
 */
export const FIRST_RESPONSE_EVENT_TYPES: ReadonlySet<string> = new Set([
	"message_update",
	"tool_execution_start",
	"tool_execution_update",
	"tool_stream_update",
	"tool_execution_end",
]);

/** Turn-start frames that carry no model/tool output; before the first response they end neither the wait nor a stall. */
export const START_LIFECYCLE_EVENTS: ReadonlySet<string> = new Set(["agent_start", "turn_start", "message_start"]);

/** Whether the event is the turn's first proof of output (assistant `message_end` included). */
export function isFirstResponseEvent(event: OmpEvent): boolean {
	return (
		FIRST_RESPONSE_EVENT_TYPES.has(event.type) ||
		(event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant")
	);
}

/** Which stall clock the turn is on: `first_event` until its first output, `stream` after (`StallPhase` in `./mailbox-types`). */
export function stallPhaseOf(turn: Pick<ActiveTurn, "firstResponseAt">): StallPhase {
	return turn.firstResponseAt === undefined ? "first_event" : "stream";
}

/** First-response wait that turns the first `stall_alert` on (ms; default `FIRST_EVENT_STALL_MS`). */
export function firstEventStallMs(t: TurnTimeouts | undefined): number {
	return (t?.firstEventSeconds ?? FIRST_EVENT_STALL_MS / 1000) * 1000;
}

/** Monitor first-event abort ceiling measured from turn start (ms; default `MONITOR_FIRST_EVENT_ABORT_MS`). */
export function monitorFirstEventAbortMs(t: TurnTimeouts | undefined): number {
	return (t?.monitorFirstEventAbortSeconds ?? MONITOR_FIRST_EVENT_ABORT_MS / 1000) * 1000;
}

/**
 * Correlation of a driver event with the active turn:
 * - `"foreign"`: belongs to a different `opRef` (or `tail_wait_*` missing/mismatched `opRef`) and must be dropped.
 * - `"hint"`: uncorrelated lifecycle/idle broadcast or post-final event; may feed status/interim without extending stall or lease clocks.
 * - `"activity"`: correlated active-turn work/output that advances `#lastEventAt`, `touchDispatched`, and stall recovery.
 */
export type DriverEventCorrelation = "foreign" | "hint" | "activity";

const UNCORRELATED_HINT_TYPES: ReadonlySet<string> = new Set([
	"agent_end",
	"agent_failed",
	"session_settled",
	"queue_update",
	"notice",
	"thinking_level_changed",
	"model_changed",
	"goal_updated",
]);

function isIdleActivityEvent(event: OmpEvent): boolean {
	return event.type === "activity" && (event.idle === true || event.state === "idle");
}

/**
 * Failed omp auto-compaction ends (`aborted`, `skipped`, or no `result`) per turn that may still refresh the silence
 * clock. One real compaction showed three start/end pairs, two of them failed (the third had the `result`), so six
 * covers two such compactions in a turn. a compaction that keeps failing and retrying, each pair refreshing the
 * clock, would keep `STALL_MS` (120 s) from ever elapsing; past this count the compaction events are only hints.
 */
export const COMPACTION_FAILED_REFRESH_MAX = 6;
const failedCompactionEnds = new WeakMap<ActiveTurn, number>();

/** `activity` until the turn used up its failed-compaction refreshes; counts the failed ends it classifies. */
function compactionEventCorrelation(event: OmpEvent, turn: ActiveTurn): DriverEventCorrelation {
	const failed = failedCompactionEnds.get(turn) ?? 0;
	if (event.type === "auto_compaction_start") return failed >= COMPACTION_FAILED_REFRESH_MAX ? "hint" : "activity";
	// A `skipped` end never counts as a success even when it carries a `result`: the attempt did nothing.
	if (event.aborted !== true && event.skipped !== true && isRecord(event.result)) return "activity";
	failedCompactionEnds.set(turn, failed + 1);
	return failed + 1 > COMPACTION_FAILED_REFRESH_MAX ? "hint" : "activity";
}

/** Classifies a driver event against the active turn so uncorrelated or foreign frames never extend stall clocks. */
export function classifyDriverEvent(event: OmpEvent, turn: ActiveTurn | undefined): DriverEventCorrelation {
	const eventOpRef = typeof event.opRef === "string" && event.opRef.trim() !== "" ? event.opRef : undefined;
	if (event.type === TAIL_WAIT_START_EVENT || event.type === TAIL_WAIT_END_EVENT) {
		return turn !== undefined && !turn.finalArrived && eventOpRef === turn.opRef ? "activity" : "foreign";
	}
	if (eventOpRef !== undefined) {
		if (turn === undefined || eventOpRef !== turn.opRef) return "foreign";
		return turn.finalArrived || isIdleActivityEvent(event) ? "hint" : "activity";
	}
	if (turn === undefined || turn.finalArrived) return "hint";
	if (UNCORRELATED_HINT_TYPES.has(event.type) || isIdleActivityEvent(event)) return "hint";
	if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end")
		return compactionEventCorrelation(event, turn);
	return "activity";
}

/** Whether a correlated active-turn event represents completed tool or model work of the running turn. */
export function isTurnWorkEvent(event: OmpEvent): boolean {
	return (
		event.type === "tool_execution_end" ||
		event.type === "turn_end" ||
		(event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant")
	);
}

/**
 * Conversation turns that sustained completed work through a full `STALL_RELEASE_MS` window reset their stall count
 * and accumulated silence so a single healthy long turn is not escalated as stuck.
 */
export function shouldResetStallOnRelease(originKey: string, turn: ActiveTurn): boolean {
	return (
		!originKey.startsWith(MONITOR_ORIGIN_PREFIX) &&
		!turn.stallEscalated &&
		turn.lastWorkAt !== undefined &&
		turn.lastWorkAt >= turn.stallClearedAt
	);
}
